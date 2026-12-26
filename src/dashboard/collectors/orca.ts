import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { querySqliteReadOnlyDetailed } from "../sqlite-ro";
import type {
  AppId,
  CollectorBundle,
  OrcaDelegationEdge,
  OrcaDispatchEdge,
  OrcaItemRecord,
  ProviderHandle,
  RawSession,
  SessionStatus,
  WaitEvidenceKind,
} from "../types";
import {
  extractPrFromText,
  extractPrRef,
  normalizeTimestamp,
  resolveOrcaBinary,
  resolveRepoInfo,
  runCliJsonDetailed,
  truncateText,
} from "../util";

export type OrcaCollectorOptions = {
  homeDir?: string;
  orcaDataDir?: string;
  orcaBin?: string | null;
  skipCli?: boolean;
  env?: NodeJS.ProcessEnv;
};

function mapProviderToApp(provider: unknown): AppId {
  const p = String(provider ?? "").toLowerCase();
  if (p.includes("claude")) return "claude";
  if (p.includes("codex") || p.includes("openai")) return "codex";
  if (p.includes("cursor")) return "cursor";
  if (p.includes("antigravity") || p.includes("agy") || p.includes("gemini")) return "antigravity";
  return "orca";
}

function unwrapEnvelope(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)) {
    return rec.result as Record<string, unknown>;
  }
  return rec;
}

function unwrapList(raw: unknown, key: string): Array<Record<string, unknown>> {
  if (Array.isArray(raw)) return raw as Array<Record<string, unknown>>;
  if (!raw || typeof raw !== "object") return [];
  const rec = raw as Record<string, unknown>;
  const inner = rec.result;
  if (Array.isArray(inner)) return inner as Array<Record<string, unknown>>;
  if (inner && typeof inner === "object" && Array.isArray((inner as Record<string, unknown>)[key])) {
    return (inner as Record<string, unknown>)[key] as Array<Record<string, unknown>>;
  }
  if (Array.isArray(rec[key])) return rec[key] as Array<Record<string, unknown>>;
  return [];
}

function parseProviderHandles(record: Record<string, unknown>): ProviderHandle[] {
  const out: ProviderHandle[] = [];
  const chain = record.providerHandleChain;
  if (Array.isArray(chain)) {
    for (const item of chain) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const provider = mapProviderToApp(entry.provider ?? record.provider);
      const handle = (entry.handle ?? entry) as Record<string, unknown>;
      const nativeId =
        (typeof handle.sessionId === "string" && handle.sessionId) ||
        (typeof handle.threadId === "string" && handle.threadId) ||
        (typeof handle.nativeId === "string" && handle.nativeId) ||
        (typeof handle.conversationId === "string" && handle.conversationId) ||
        "";
      if (nativeId) {
        out.push({
          provider,
          nativeId,
          ...(typeof handle.transport === "string" ? { transport: handle.transport } : {}),
        });
      }
    }
  }
  const titleObj = record.providerConversationTitle as Record<string, unknown> | undefined;
  if (titleObj && typeof titleObj.providerSessionId === "string" && titleObj.providerSessionId) {
    const provider = mapProviderToApp(record.provider);
    if (!out.some((h) => h.nativeId === titleObj.providerSessionId)) {
      out.push({ provider, nativeId: titleObj.providerSessionId });
    }
  }
  return out;
}

function mapOrcaAgentState(
  state: string | undefined,
  agentWaitEvidence?: WaitEvidenceKind,
): SessionStatus {
  const s = (state ?? "").toLowerCase();
  if (agentWaitEvidence === "hook" || agentWaitEvidence === "title") return "needs_decision";
  if (agentWaitEvidence === "prompt-text") return "needs_reply_check";
  if (s === "needs_you" || s === "blocked" || s === "waiting") return "needs_decision";
  if (s === "working" || s === "running" || s === "dispatched" || s === "in_progress") return "running";
  if (s === "failed" || s === "error" || s === "stopped" || s === "canceled" || s === "cancelled") return "failed";
  return "completed";
}

function isValidTerminalHandle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160 || trimmed.startsWith("-")) return undefined;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(trimmed)) return undefined;
  return trimmed;
}

function buildWorkerOpenTarget(options: {
  orcaSessionId: string;
  terminalHandle?: string;
  cwd?: string;
}): RawSession["openTarget"] {
  const validHandle = isValidTerminalHandle(options.terminalHandle);
  if (validHandle) {
    return {
      kind: "orca",
      terminalHandle: validHandle,
      orcaSessionId: options.orcaSessionId,
      worktreePath: options.cwd,
      openScope: "direct",
      label: "Orca 워커 터미널 열기 ↗",
    };
  }
  // Never substitute the Item owner's chatId onto a worker session!
  return {
    kind: "orca",
    orcaSessionId: options.orcaSessionId,
    worktreePath: options.cwd,
    openScope: "app_only",
    label: "Orca 앱 열기 (워커는 앱에서 직접 선택)",
  };
}

export async function collectOrca(options: OrcaCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const orcaDir = options.orcaDataDir ?? join(home, "Library", "Application Support", "orca");
  const botItemsDb = join(orcaDir, "bot-items.sqlite");
  const orchestrationDb = join(orcaDir, "orchestration.db");
  const sessionDomainDb = join(orcaDir, "agent-session-domain.db");

  const errors: string[] = [];
  const warnings: string[] = [];
  const dbDetected = existsSync(orcaDir) && (existsSync(botItemsDb) || existsSync(orchestrationDb));
  const orcaBin = options.skipCli
    ? null
    : options.orcaBin !== undefined
      ? options.orcaBin
      : resolveOrcaBinary(options.env);

  if (!dbDetected && !orcaBin) {
    return {
      app: "orca",
      detected: false,
      readMode: "ro",
      sessions: [],
      orcaItems: [],
      orcaDispatches: [],
      orcaDelegations: [],
      durationMs: Date.now() - started,
    };
  }

  // 1. Official CLI calls in parallel — unwrap real Orca envelopes (`result.agents`, `result.bots`, `result.asks`)
  let cliSucceeded = false;
  let liveAgentsList: Array<Record<string, unknown>> = [];
  let botsList: Array<Record<string, unknown>> = [];
  let asksList: Array<Record<string, unknown>> = [];

  if (orcaBin) {
    const [agentsRes, asksRes, botsRes] = await Promise.all([
      runCliJsonDetailed(orcaBin, ["agent", "list", "--json"], 2200, options.env),
      runCliJsonDetailed(orcaBin, ["bot", "asks", "--json"], 2200, options.env),
      runCliJsonDetailed(orcaBin, ["bot", "list", "--json"], 2200, options.env),
    ]);

    if (agentsRes.ok) {
      cliSucceeded = true;
      liveAgentsList = unwrapList(agentsRes.data, "agents");
    } else {
      errors.push(`orca agent list 실패: ${agentsRes.error}`);
    }

    if (asksRes.ok) {
      cliSucceeded = true;
      asksList = unwrapList(asksRes.data, "asks");
    } else {
      // `orca bot asks` requires running inside a bot chat context; outside a bot chat,
      // `bot-items.sqlite` (`item_waiting_asks`) already supplies waiting asks globally.
      const isBotContextOnly =
        asksRes.errorCode === "invalid_argument" &&
        /bot's chat|lists only its own asks/i.test(asksRes.error);
      if (!isBotContextOnly) {
        errors.push(`orca bot asks 실패: ${asksRes.error}`);
      }
    }

    if (botsRes.ok) {
      cliSucceeded = true;
      botsList = unwrapList(botsRes.data, "bots");
    } else {
      errors.push(`orca bot list 실패: ${botsRes.error}`);
    }
  } else if (dbDetected && !options.skipCli) {
    warnings.push("Orca CLI 래퍼를 찾지 못해 로컬 DB 기준으로만 조회했습니다.");
  }

  const botNameById = new Map<string, string>();
  for (const bot of botsList) {
    const id = typeof bot.id === "string" ? bot.id : "";
    const name = typeof bot.name === "string" ? bot.name : typeof bot.displayName === "string" ? bot.displayName : "";
    if (id && name) botNameById.set(id, name);
  }

  const pendingAskByItem = new Map<string, string>();
  for (const ask of asksList) {
    const st = String(ask.status ?? "").toLowerCase();
    if (st && st !== "pending" && st !== "open" && st !== "waiting") continue;
    const itemKey = String(ask.itemUid ?? ask.item_uid ?? ask.itemId ?? ask.item_id ?? "");
    const q = String(ask.question ?? ask.text ?? ask.prompt ?? "").trim();
    if (itemKey && q) pendingAskByItem.set(itemKey, truncateText(q, 240));
  }

  // 2. RO SQLite: bot-items.sqlite (exclude status='planned' per owner spec)
  const orcaItems: OrcaItemRecord[] = [];
  const itemByDispatch = new Map<string, OrcaItemRecord>();
  const cutoffIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  if (existsSync(botItemsDb)) {
    const itemsRes = querySqliteReadOnlyDetailed(
      botItemsDb,
      `SELECT uid, number, title, status, owner_bot_id, chat_id, created_at, updated_at, last_activity_at
       FROM items
       WHERE status != 'planned'
         AND (status IN ('needs_you', 'working', 'waiting', 'in_progress') OR updated_at >= ?)
       ORDER BY updated_at DESC
       LIMIT 40`,
      [cutoffIso],
    );
    if (!itemsRes.ok) errors.push(`bot-items.sqlite 조회 실패(${itemsRes.code}): ${itemsRes.error}`);
    else if (itemsRes.warning) warnings.push(itemsRes.warning);

    const itemRows = itemsRes.rows;
    const uids = itemRows.map((r) => String(r.uid ?? "")).filter(Boolean);
    const linksByUid = new Map<string, Array<{ kind: string; value: string }>>();
    const askByUid = new Map<string, string>();

    if (uids.length > 0) {
      const placeholders = uids.map(() => "?").join(",");
      const linkRes = querySqliteReadOnlyDetailed(
        botItemsDb,
        `SELECT item_uid, kind, ref FROM item_links WHERE item_uid IN (${placeholders})`,
        uids,
      );
      for (const row of linkRes.rows) {
        const uid = String(row.item_uid ?? "");
        const kind = String(row.kind ?? "");
        const value = String(row.ref ?? "");
        if (!uid || !kind || !value) continue;
        const arr = linksByUid.get(uid) ?? [];
        arr.push({ kind, value });
        linksByUid.set(uid, arr);
      }

      const waitRes = querySqliteReadOnlyDetailed(
        botItemsDb,
        `SELECT item_uid, ask FROM item_waiting_asks WHERE item_uid IN (${placeholders})`,
        uids,
      );
      for (const row of waitRes.rows) {
        const uid = String(row.item_uid ?? "");
        const txt = String(row.ask ?? "").trim();
        if (uid && txt) askByUid.set(uid, truncateText(txt, 240));
      }
    }

    for (const row of itemRows) {
      const uid = String(row.uid ?? "");
      if (!uid) continue;
      const links = linksByUid.get(uid) ?? [];
      const dispatchIds = links.filter((l) => l.kind === "dispatch").map((l) => l.value);
      const prLink = links.find((l) => l.kind === "pr")?.value;
      const ownerBotId = typeof row.owner_bot_id === "string" ? row.owner_bot_id : undefined;
      const itemNum = row.number !== undefined && row.number !== null ? String(row.number) : undefined;
      const prRef = extractPrRef(prLink) ?? extractPrRef(String(row.title ?? ""));
      const item: OrcaItemRecord = {
        uid,
        id: itemNum,
        title: truncateText(String(row.title ?? `Item ${itemNum ?? uid.slice(0, 8)}`), 160),
        status: String(row.status ?? "working"),
        ownerBotId,
        ownerBotName: ownerBotId ? (botNameById.get(ownerBotId) ?? "헤드봇") : "헤드봇",
        chatId: typeof row.chat_id === "string" ? row.chat_id : undefined,
        pr: extractPrFromText(prLink) ?? extractPrFromText(String(row.title ?? "")),
        ...(prRef ? { prRef } : {}),
        ...(prRef?.repo ? { repo: prRef.repo.split("/").pop() } : {}),
        updatedAt: normalizeTimestamp(row.last_activity_at ?? row.updated_at),
        createdAt: normalizeTimestamp(row.created_at),
        questionText: pendingAskByItem.get(uid) ?? askByUid.get(uid),
        dispatchIds,
        linkedSessions: [],
      };
      orcaItems.push(item);
      for (const d of dispatchIds) {
        itemByDispatch.set(d, item);
      }
    }
  }

  // 3. RO SQLite: orchestration.db
  const orcaDispatches: OrcaDispatchEdge[] = [];
  const orcaDelegations: OrcaDelegationEdge[] = [];
  const openQuestionByDispatch = new Map<string, string>();
  const dispatchBySessionId = new Map<string, OrcaDispatchEdge>();

  if (existsSync(orchestrationDb)) {
    const dispatchRes = querySqliteReadOnlyDetailed(
      orchestrationDb,
      `SELECT id, run_id, task_id, creator_dispatch_id, creator_orca_session_id,
              assignee_orca_session_id, status, termination_reason, depth, created_at,
              COALESCE(progress_updated_at, last_heartbeat_at, completed_at, dispatched_at, created_at) AS updated_at
       FROM dispatch_contexts
       ORDER BY updated_at DESC
       LIMIT 50`,
    );
    if (!dispatchRes.ok) errors.push(`orchestration.db 조회 실패(${dispatchRes.code}): ${dispatchRes.error}`);
    else if (dispatchRes.warning) warnings.push(dispatchRes.warning);

    for (const row of dispatchRes.rows) {
      const dispatchId = String(row.id ?? "");
      if (!dispatchId) continue;
      const edge: OrcaDispatchEdge = {
        dispatchId,
        runId: typeof row.run_id === "string" ? row.run_id : undefined,
        taskId: typeof row.task_id === "string" ? row.task_id : undefined,
        creatorDispatchId: typeof row.creator_dispatch_id === "string" ? row.creator_dispatch_id : undefined,
        creatorOrcaSessionId: typeof row.creator_orca_session_id === "string" ? row.creator_orca_session_id : undefined,
        assigneeOrcaSessionId: typeof row.assignee_orca_session_id === "string" ? row.assignee_orca_session_id : undefined,
        status: String(row.status ?? "dispatched"),
        terminationReason: typeof row.termination_reason === "string" ? row.termination_reason : undefined,
        depth: typeof row.depth === "number" ? row.depth : 1,
        createdAt: normalizeTimestamp(row.created_at),
        updatedAt: normalizeTimestamp(row.updated_at),
      };
      orcaDispatches.push(edge);
      if (edge.assigneeOrcaSessionId) {
        dispatchBySessionId.set(edge.assigneeOrcaSessionId, edge);
      }
    }

    const delegRes = querySqliteReadOnlyDetailed(
      orchestrationDb,
      `SELECT source, target, message_id
       FROM worker_dock_delegations
       ORDER BY last_at DESC
       LIMIT 100`,
    );
    for (const row of delegRes.rows) {
      const src = String(row.source ?? "");
      const tgt = String(row.target ?? "");
      if (src && tgt) {
        orcaDelegations.push({
          sourceSessionId: src,
          targetSessionId: tgt,
          messageId: typeof row.message_id === "string" ? row.message_id : undefined,
        });
      }
    }

    const qtRes = querySqliteReadOnlyDetailed(
      orchestrationDb,
      `SELECT dispatch_id, status, awaiting
       FROM question_threads
       WHERE status NOT IN ('answered', 'closed', 'cancelled')
       ORDER BY created_at DESC
       LIMIT 30`,
    );
    for (const row of qtRes.rows) {
      const did = String(row.dispatch_id ?? "");
      if (did) {
        openQuestionByDispatch.set(did, "Orca 워커 질문 스레드가 응답을 기다리고 있습니다.");
      }
    }
  }

  // Selective `orca orchestration worker-show` (unwrap `result` envelope, capture `result.terminal` & waiting state)
  const workerWaitByDispatch = new Map<string, { waiting: boolean; evidence: WaitEvidenceKind; text?: string }>();
  const workerTerminalByDispatch = new Map<string, string>();
  const workerTerminalBySession = new Map<string, string>();
  if (orcaBin) {
    const activeDispatches = orcaDispatches
      .filter((d) => ["dispatched", "working", "running"].includes(d.status.toLowerCase()))
      .slice(0, 6);
    if (activeDispatches.length > 0) {
      const shows = await Promise.all(
        activeDispatches.map(async (d) => ({
          dispatchId: d.dispatchId,
          assigneeSessionId: d.assigneeOrcaSessionId,
          res: await runCliJsonDetailed(
            orcaBin,
            ["orchestration", "worker-show", "--dispatch", d.dispatchId, "--json"],
            1500,
            options.env,
          ),
        })),
      );
      for (const { dispatchId, assigneeSessionId, res } of shows) {
        if (!res.ok) continue;
        const rec = unwrapEnvelope(res.data);
        if (!rec) continue;
        const obs = rec.observation as Record<string, unknown> | undefined;
        const termHandle =
          isValidTerminalHandle(rec.terminal) ??
          isValidTerminalHandle(rec.terminalHandle) ??
          isValidTerminalHandle(obs?.terminal) ??
          isValidTerminalHandle(obs?.terminalHandle);
        if (termHandle) {
          workerTerminalByDispatch.set(dispatchId, termHandle);
          const sid =
            (typeof rec.orcaSessionId === "string" && rec.orcaSessionId) ||
            (typeof rec.sessionId === "string" && rec.sessionId) ||
            assigneeSessionId;
          if (sid) workerTerminalBySession.set(sid, termHandle);
        }

        const waitingOnHuman = Boolean(rec.waitingOnHuman);
        const agentWait = (obs?.agentWait ?? rec.agentWait) as Record<string, unknown> | null | undefined;
        if (agentWait && typeof agentWait === "object" && agentWait.waiting !== false) {
          const rawEv = String(agentWait.evidence ?? "").toLowerCase();
          const evidence: WaitEvidenceKind =
            rawEv === "hook" ? "hook" : rawEv === "title" ? "title" : rawEv === "prompt-text" ? "prompt-text" : "db";
          const txt = typeof agentWait.summary === "string" && agentWait.summary.trim()
            ? agentWait.summary
            : typeof agentWait.prompt === "string" && agentWait.prompt.trim()
              ? agentWait.prompt
              : undefined;
          workerWaitByDispatch.set(dispatchId, { waiting: true, evidence, text: txt ? truncateText(txt, 240) : undefined });
        } else if (waitingOnHuman) {
          workerWaitByDispatch.set(dispatchId, { waiting: true, evidence: "db" });
        }
      }
    }
  }

  // 4. Targeted PK lookup in agent-session-domain.db (NEVER full-scan!)
  const targetSessionIds = new Set<string>();
  for (const a of liveAgentsList) {
    const sid = String(a.orcaSessionId ?? a.sessionId ?? a.id ?? "");
    if (sid) targetSessionIds.add(sid);
  }
  for (const d of orcaDispatches) {
    if (d.assigneeOrcaSessionId) targetSessionIds.add(d.assigneeOrcaSessionId);
  }

  const domainRecordBySession = new Map<string, Record<string, unknown>>();
  if (existsSync(sessionDomainDb) && targetSessionIds.size > 0) {
    const idList = [...targetSessionIds].slice(0, 80);
    const placeholders = idList.map(() => "?").join(",");
    const domainRes = querySqliteReadOnlyDetailed(
      sessionDomainDb,
      `SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (${placeholders})`,
      idList,
    );
    if (!domainRes.ok) errors.push(`agent-session-domain.db 조회 실패(${domainRes.code})`);
    else if (domainRes.warning) warnings.push(domainRes.warning);

    for (const row of domainRes.rows) {
      const sid = String(row.session_id ?? "");
      const rawJson = typeof row.record_json === "string" ? row.record_json : "";
      if (!sid || !rawJson) continue;
      try {
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === "object") {
          domainRecordBySession.set(sid, parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed JSON.
      }
    }
  }

  // 5. Build normalized RawSessions from live agents + dispatched workers
  const sessions: RawSession[] = [];
  const seenOrcaSessionIds = new Set<string>();

  for (const agent of liveAgentsList) {
    const orcaSessionId = String(agent.orcaSessionId ?? agent.sessionId ?? agent.id ?? "");
    if (!orcaSessionId) continue;
    seenOrcaSessionIds.add(orcaSessionId);

    const domain = domainRecordBySession.get(orcaSessionId);
    const handles = domain ? parseProviderHandles(domain) : parseProviderHandles(agent);
    const dispatch = dispatchBySessionId.get(orcaSessionId);
    const item = dispatch ? itemByDispatch.get(dispatch.dispatchId) : undefined;
    const inlineWait = agent.agentWait && typeof agent.agentWait === "object"
      ? (agent.agentWait as Record<string, unknown>)
      : null;
    const inlineWaitEvidence = inlineWait
      ? (String(inlineWait.evidence ?? "").toLowerCase() === "hook"
          ? "hook"
          : String(inlineWait.evidence ?? "").toLowerCase() === "title"
            ? "title"
            : String(inlineWait.evidence ?? "").toLowerCase() === "prompt-text"
              ? "prompt-text"
              : "db")
      : undefined;
    const inlineWaitInfo = inlineWait
      ? {
          waiting: true,
          evidence: inlineWaitEvidence as WaitEvidenceKind,
          text:
            typeof inlineWait.summary === "string"
              ? truncateText(inlineWait.summary, 240)
              : typeof inlineWait.prompt === "string"
                ? truncateText(inlineWait.prompt, 240)
                : undefined,
        }
      : undefined;
    const waitInfo = (dispatch ? workerWaitByDispatch.get(dispatch.dispatchId) : undefined) ?? inlineWaitInfo;
    const openQuestion = (dispatch ? openQuestionByDispatch.get(dispatch.dispatchId) : undefined) ?? waitInfo?.text;

    const app = handles[0]?.provider ?? mapProviderToApp(agent.agent ?? agent.provider ?? domain?.provider);
    const cwd =
      typeof agent.workspace === "string"
        ? agent.workspace
        : typeof agent.cwd === "string"
          ? agent.cwd
          : undefined;
    const repoInfo = await resolveRepoInfo(cwd);
    const title = truncateText(
      String(agent.title ?? domain?.conversationName ?? item?.title ?? "Orca 세션"),
      140,
    );
    const rawState = String(agent.state ?? agent.status ?? dispatch?.status ?? "working");
    const isStructuredWait = Boolean(openQuestion || waitInfo?.waiting);
    const status = isStructuredWait
      ? (waitInfo?.evidence === "prompt-text" ? "needs_reply_check" : "needs_decision")
      : mapOrcaAgentState(rawState, waitInfo?.evidence);
    const waitFallbackText =
      isStructuredWait && !openQuestion
        ? waitInfo?.evidence === "prompt-text"
          ? "에이전트 응답 확인이 필요합니다."
          : "Orca 워커가 사용자 결정 또는 승인을 기다리고 있습니다."
        : undefined;
    const effectiveQuestion = openQuestion ?? waitFallbackText;
    const updatedAt = normalizeTimestamp(agent.updatedAt ?? domain?.updatedAt ?? dispatch?.updatedAt);
    const createdAt = normalizeTimestamp(agent.createdAt ?? dispatch?.createdAt ?? updatedAt);

    const terminalHandle =
      isValidTerminalHandle(agent.terminalHandle) ??
      isValidTerminalHandle(agent.terminal) ??
      isValidTerminalHandle(agent.handle) ??
      (dispatch ? workerTerminalByDispatch.get(dispatch.dispatchId) : undefined) ??
      workerTerminalBySession.get(orcaSessionId);
    const botName = item?.ownerBotName ?? (typeof agent.botName === "string" ? agent.botName : undefined);

    const evidenceParts = [
      dispatch ? `dispatch:${dispatch.dispatchId}` : `orca:${orcaSessionId.slice(0, 12)}`,
      ...(handles[0] ? [`원본 ID ${handles[0].provider}:${handles[0].nativeId.slice(0, 12)} 통합`] : []),
      ...(waitInfo?.evidence ? [`대기 근거:${waitInfo.evidence}`] : []),
    ];

    const pr = item?.pr ?? extractPrFromText(title);
    const prRef = item?.prRef ?? extractPrRef(title, repoInfo.repoKey, repoInfo.repoHost);

    sessions.push({
      id: `orca:${orcaSessionId}`,
      app,
      surface: "orca",
      nativeId: handles[0]?.nativeId ?? orcaSessionId,
      orcaSessionId,
      orcaDispatchId: dispatch?.dispatchId,
      orcaItemUid: item?.uid,
      orcaItemId: item?.id,
      orcaBotId: item?.ownerBotId,
      orcaBotName: botName ?? "Orca 워커",
      orcaTerminalHandle: terminalHandle,
      parentDispatchId: dispatch?.creatorDispatchId,
      isSubagent: Boolean(dispatch && dispatch.depth >= 2),
      providerHandles: handles,
      title,
      role: dispatch ? (dispatch.depth >= 2 ? "하위 워커" : botName ?? "Orca 워커") : (botName ?? "Orca 세션"),
      nowWork: effectiveQuestion ?? title,
      detailSummary: effectiveQuestion
        ? effectiveQuestion
        : `${title} (${rawState})`,
      questionText: effectiveQuestion,
      status,
      waitEvidence: waitInfo?.evidence ?? (isStructuredWait ? "db" : "none"),
      cwd,
      repo: typeof agent.repo === "string" && agent.repo ? agent.repo : repoInfo.repo,
      repoKey: repoInfo.repoKey,
      repoHost: repoInfo.repoHost,
      branch: typeof agent.branch === "string" && agent.branch ? agent.branch : repoInfo.branch,
      pr,
      ...(prRef ? { prRef } : {}),
      createdAt,
      updatedAt,
      evidence: evidenceParts.join(" · "),
      openTarget: buildWorkerOpenTarget({ orcaSessionId, terminalHandle, cwd }),
    });
  }

  // Recent dispatched workers not currently returned by `orca agent list`
  for (const dispatch of orcaDispatches) {
    const sid = dispatch.assigneeOrcaSessionId;
    if (!sid || seenOrcaSessionIds.has(sid)) continue;
    seenOrcaSessionIds.add(sid);

    const domain = domainRecordBySession.get(sid);
    const handles = domain ? parseProviderHandles(domain) : [];
    const item = itemByDispatch.get(dispatch.dispatchId);
    const waitInfo = workerWaitByDispatch.get(dispatch.dispatchId);
    const openQuestion = openQuestionByDispatch.get(dispatch.dispatchId) ?? waitInfo?.text;
    const isStructuredWait = Boolean(openQuestion || waitInfo?.waiting);
    const app = handles[0]?.provider ?? mapProviderToApp(domain?.provider);
    const title = truncateText(
      String(domain?.conversationName ?? item?.title ?? `워커 ${dispatch.dispatchId.slice(0, 10)}`),
      140,
    );
    const status = isStructuredWait
      ? (waitInfo?.evidence === "prompt-text" ? "needs_reply_check" : "needs_decision")
      : mapOrcaAgentState(dispatch.status, waitInfo?.evidence);
    const effectiveQuestion =
      openQuestion ??
      (isStructuredWait
        ? waitInfo?.evidence === "prompt-text"
          ? "에이전트 응답 확인이 필요합니다."
          : "Orca 워커가 사용자 결정 또는 승인을 기다리고 있습니다."
        : undefined);
    const terminalHandle =
      workerTerminalByDispatch.get(dispatch.dispatchId) ??
      workerTerminalBySession.get(sid);

    const evidenceParts = [
      `dispatch:${dispatch.dispatchId}`,
      ...(handles[0] ? [`원본 ID ${handles[0].provider}:${handles[0].nativeId.slice(0, 12)} 통합`] : []),
      ...(waitInfo?.evidence ? [`대기 근거:${waitInfo.evidence}`] : []),
    ];

    sessions.push({
      id: `orca:${sid}`,
      app,
      surface: "orca",
      nativeId: handles[0]?.nativeId ?? sid,
      orcaSessionId: sid,
      orcaDispatchId: dispatch.dispatchId,
      orcaItemUid: item?.uid,
      orcaItemId: item?.id,
      orcaBotId: item?.ownerBotId,
      orcaBotName: item?.ownerBotName ?? "Orca 워커",
      orcaTerminalHandle: terminalHandle,
      parentDispatchId: dispatch.creatorDispatchId,
      isSubagent: dispatch.depth >= 2,
      providerHandles: handles,
      title,
      role: dispatch.depth >= 2 ? "하위 워커" : (item?.ownerBotName ?? "Orca 워커"),
      nowWork: effectiveQuestion ?? title,
      detailSummary: effectiveQuestion
        ? effectiveQuestion
        : dispatch.terminationReason
          ? `${title} (종료 사유: ${dispatch.terminationReason})`
          : title,
      questionText: effectiveQuestion,
      status,
      waitEvidence: waitInfo?.evidence ?? "db",
      repo: item?.repo ?? "orca",
      repoKey: (item?.prRef?.repo ?? item?.repo ?? "orca").toLowerCase(),
      repoHost: item?.prRef?.host,
      branch: item?.branch,
      pr: item?.pr,
      ...(item?.prRef ? { prRef: item.prRef } : {}),
      createdAt: dispatch.createdAt,
      updatedAt: dispatch.updatedAt,
      evidence: evidenceParts.join(" · "),
      openTarget: buildWorkerOpenTarget({ orcaSessionId: sid, terminalHandle }),
    });
  }

  return {
    app: "orca",
    detected: dbDetected || cliSucceeded || liveAgentsList.length > 0,
    readMode: "ro",
    ...(errors.length > 0 ? { error: errors.join(" / ") } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" / ") } : {}),
    sessions,
    orcaItems,
    orcaDispatches,
    orcaDelegations,
    durationMs: Date.now() - started,
  };
}
