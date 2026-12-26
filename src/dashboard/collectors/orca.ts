import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { querySqliteReadOnly } from "../sqlite-ro";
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
  normalizeTimestamp,
  resolveOrcaBinary,
  resolveRepoInfo,
  runCliJson,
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

export async function collectOrca(options: OrcaCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const orcaDir = options.orcaDataDir ?? join(home, "Library", "Application Support", "orca");
  const botItemsDb = join(orcaDir, "bot-items.sqlite");
  const orchestrationDb = join(orcaDir, "orchestration.db");
  const sessionDomainDb = join(orcaDir, "agent-session-domain.db");

  const detected = existsSync(orcaDir) && (existsSync(botItemsDb) || existsSync(orchestrationDb));
  if (!detected && options.skipCli) {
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

  // 1. Official CLI calls in parallel (non-blocking, best effort, ~214ms total)
  const orcaBin = options.skipCli ? null : (options.orcaBin !== undefined ? options.orcaBin : resolveOrcaBinary(options.env));
  const [agentsRaw, asksRaw, botsRaw] = orcaBin
    ? await Promise.all([
        runCliJson(orcaBin, ["agent", "list", "--json"], 2200, options.env),
        runCliJson(orcaBin, ["bot", "asks", "--json"], 2200, options.env),
        runCliJson(orcaBin, ["bot", "list", "--json"], 2200, options.env),
      ])
    : [null, null, null];

  const botNameById = new Map<string, string>();
  const botsList = Array.isArray((botsRaw as { bots?: unknown[] } | null)?.bots)
    ? ((botsRaw as { bots: Array<Record<string, unknown>> }).bots)
    : Array.isArray(botsRaw)
      ? (botsRaw as Array<Record<string, unknown>>)
      : [];
  for (const bot of botsList) {
    const id = typeof bot.id === "string" ? bot.id : "";
    const name = typeof bot.name === "string" ? bot.name : typeof bot.displayName === "string" ? bot.displayName : "";
    if (id && name) botNameById.set(id, name);
  }

  // Pending asks by item/chat
  const asksList = Array.isArray((asksRaw as { result?: { asks?: unknown[] } } | null)?.result?.asks)
    ? ((asksRaw as { result: { asks: Array<Record<string, unknown>> } }).result.asks)
    : Array.isArray((asksRaw as { asks?: unknown[] } | null)?.asks)
      ? ((asksRaw as { asks: Array<Record<string, unknown>> }).asks)
      : [];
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
    const itemRows = querySqliteReadOnly(
      botItemsDb,
      `SELECT uid, number, title, status, owner_bot_id, chat_id, created_at, updated_at, last_activity_at
       FROM items
       WHERE status != 'planned'
         AND (status IN ('needs_you', 'working', 'waiting', 'in_progress') OR updated_at >= ?)
       ORDER BY updated_at DESC
       LIMIT 40`,
      [cutoffIso],
    );
    const uids = itemRows.map((r) => String(r.uid ?? "")).filter(Boolean);
    const linksByUid = new Map<string, Array<{ kind: string; value: string }>>();
    const askByUid = new Map<string, string>();

    if (uids.length > 0) {
      const placeholders = uids.map(() => "?").join(",");
      const linkRows = querySqliteReadOnly(
        botItemsDb,
        `SELECT item_uid, kind, ref FROM item_links WHERE item_uid IN (${placeholders})`,
        uids,
      );
      for (const row of linkRows) {
        const uid = String(row.item_uid ?? "");
        const kind = String(row.kind ?? "");
        const value = String(row.ref ?? "");
        if (!uid || !kind || !value) continue;
        const arr = linksByUid.get(uid) ?? [];
        arr.push({ kind, value });
        linksByUid.set(uid, arr);
      }

      const waitRows = querySqliteReadOnly(
        botItemsDb,
        `SELECT item_uid, ask FROM item_waiting_asks WHERE item_uid IN (${placeholders})`,
        uids,
      );
      for (const row of waitRows) {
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
      const item: OrcaItemRecord = {
        uid,
        id: itemNum,
        title: truncateText(String(row.title ?? `Item ${itemNum ?? uid.slice(0, 8)}`), 160),
        status: String(row.status ?? "working"),
        ownerBotId,
        ownerBotName: ownerBotId ? (botNameById.get(ownerBotId) ?? "헤드봇") : "헤드봇",
        chatId: typeof row.chat_id === "string" ? row.chat_id : undefined,
        pr: extractPrFromText(prLink) ?? extractPrFromText(String(row.title ?? "")),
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

  // 3. RO SQLite: orchestration.db (recent 50 dispatches, delegations, open question_threads)
  const orcaDispatches: OrcaDispatchEdge[] = [];
  const orcaDelegations: OrcaDelegationEdge[] = [];
  const openQuestionByDispatch = new Map<string, string>();
  const dispatchBySessionId = new Map<string, OrcaDispatchEdge>();

  if (existsSync(orchestrationDb)) {
    const dispatchRows = querySqliteReadOnly(
      orchestrationDb,
      `SELECT id, run_id, task_id, creator_dispatch_id, creator_orca_session_id,
              assignee_orca_session_id, status, termination_reason, depth, created_at,
              COALESCE(progress_updated_at, last_heartbeat_at, completed_at, dispatched_at, created_at) AS updated_at
       FROM dispatch_contexts
       ORDER BY updated_at DESC
       LIMIT 50`,
    );
    for (const row of dispatchRows) {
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

    const delegRows = querySqliteReadOnly(
      orchestrationDb,
      `SELECT source, target, message_id
       FROM worker_dock_delegations
       ORDER BY last_at DESC
       LIMIT 100`,
    );
    for (const row of delegRows) {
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

    const qtRows = querySqliteReadOnly(
      orchestrationDb,
      `SELECT dispatch_id, status, awaiting
       FROM question_threads
       WHERE status NOT IN ('answered', 'closed', 'cancelled')
       ORDER BY created_at DESC
       LIMIT 30`,
    );
    for (const row of qtRows) {
      const did = String(row.dispatch_id ?? "");
      if (did) {
        openQuestionByDispatch.set(did, "Orca 워커 질문 스레드가 응답을 기다리고 있습니다.");
      }
    }
  }

  // Selective `orca orchestration worker-show` for up to 6 currently active dispatches
  const workerWaitByDispatch = new Map<string, { waiting: boolean; evidence: WaitEvidenceKind; text?: string }>();
  if (orcaBin) {
    const activeDispatches = orcaDispatches
      .filter((d) => ["dispatched", "working", "running"].includes(d.status.toLowerCase()))
      .slice(0, 6);
    if (activeDispatches.length > 0) {
      const shows = await Promise.all(
        activeDispatches.map(async (d) => ({
          dispatchId: d.dispatchId,
          data: await runCliJson(orcaBin, ["orchestration", "worker-show", "--dispatch", d.dispatchId, "--json"], 1500, options.env),
        })),
      );
      for (const { dispatchId, data } of shows) {
        if (!data || typeof data !== "object") continue;
        const rec = data as Record<string, unknown>;
        const waitingOnHuman = Boolean(rec.waitingOnHuman);
        const obs = rec.observation as Record<string, unknown> | undefined;
        const agentWait = obs?.agentWait as Record<string, unknown> | null | undefined;
        if (agentWait && typeof agentWait === "object") {
          const rawEv = String(agentWait.evidence ?? "").toLowerCase();
          const evidence: WaitEvidenceKind =
            rawEv === "hook" ? "hook" : rawEv === "title" ? "title" : rawEv === "prompt-text" ? "prompt-text" : "db";
          const txt = typeof agentWait.summary === "string"
            ? agentWait.summary
            : typeof agentWait.prompt === "string"
              ? agentWait.prompt
              : undefined;
          workerWaitByDispatch.set(dispatchId, { waiting: true, evidence, text: txt ? truncateText(txt, 240) : undefined });
        } else if (waitingOnHuman) {
          workerWaitByDispatch.set(dispatchId, { waiting: true, evidence: "db" });
        }
      }
    }
  }

  // 4. Collect target Orca session IDs and do targeted PK lookup in agent-session-domain.db (NEVER full-scan!)
  const liveAgentsList = Array.isArray((agentsRaw as { agents?: unknown[] } | null)?.agents)
    ? ((agentsRaw as { agents: Array<Record<string, unknown>> }).agents)
    : Array.isArray(agentsRaw)
      ? (agentsRaw as Array<Record<string, unknown>>)
      : [];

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
    const domainRows = querySqliteReadOnly(
      sessionDomainDb,
      `SELECT session_id, record_json FROM agent_session_records WHERE session_id IN (${placeholders})`,
      idList,
    );
    for (const row of domainRows) {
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
    const handles = domain ? parseProviderHandles(domain) : [];
    const dispatch = dispatchBySessionId.get(orcaSessionId);
    const item = dispatch ? itemByDispatch.get(dispatch.dispatchId) : undefined;
    const waitInfo = dispatch ? workerWaitByDispatch.get(dispatch.dispatchId) : undefined;
    const openQuestion = (dispatch ? openQuestionByDispatch.get(dispatch.dispatchId) : undefined) ?? waitInfo?.text;

    const app = handles[0]?.provider ?? mapProviderToApp(agent.agent ?? domain?.provider);
    const cwd = typeof agent.workspace === "string" ? agent.workspace : undefined;
    const repoInfo = await resolveRepoInfo(cwd);
    const title = truncateText(
      String(agent.title ?? domain?.conversationName ?? item?.title ?? "Orca 세션"),
      140,
    );
    const status = openQuestion
      ? (waitInfo?.evidence === "prompt-text" ? "needs_reply_check" : "needs_decision")
      : mapOrcaAgentState(String(agent.state ?? dispatch?.status ?? "working"), waitInfo?.evidence);
    const updatedAt = normalizeTimestamp(agent.updatedAt ?? domain?.updatedAt ?? dispatch?.updatedAt);
    const createdAt = normalizeTimestamp(agent.createdAt ?? dispatch?.createdAt ?? updatedAt);

    const terminalHandle = typeof agent.terminalHandle === "string"
      ? agent.terminalHandle
      : typeof agent.terminal === "string"
        ? agent.terminal
        : undefined;
    const chatId = item?.chatId ?? (typeof agent.chatId === "string" ? agent.chatId : undefined);
    const botName = item?.ownerBotName ?? (typeof agent.botName === "string" ? agent.botName : undefined);

    const evidenceParts = [
      dispatch ? `dispatch:${dispatch.dispatchId}` : `orca:${orcaSessionId.slice(0, 12)}`,
      ...(handles[0] ? [`원본 ID ${handles[0].provider}:${handles[0].nativeId.slice(0, 12)} 통합`] : []),
      ...(waitInfo?.evidence ? [`대기 근거:${waitInfo.evidence}`] : []),
    ];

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
      orcaChatId: chatId,
      orcaTerminalHandle: terminalHandle,
      parentDispatchId: dispatch?.creatorDispatchId,
      isSubagent: Boolean(dispatch && dispatch.depth >= 2),
      providerHandles: handles,
      title,
      role: dispatch ? (dispatch.depth >= 2 ? "하위 워커" : botName ?? "Orca 워커") : (botName ?? "Orca 세션"),
      nowWork: openQuestion ?? title,
      detailSummary: openQuestion
        ? openQuestion
        : `${title} (${String(agent.state ?? dispatch?.status ?? "working")})`,
      questionText: openQuestion,
      status,
      waitEvidence: waitInfo?.evidence ?? (openQuestion ? "db" : "none"),
      cwd,
      repo: typeof agent.repo === "string" && agent.repo ? agent.repo : repoInfo.repo,
      repoKey: repoInfo.repoKey,
      branch: typeof agent.branch === "string" && agent.branch ? agent.branch : repoInfo.branch,
      pr: item?.pr,
      createdAt,
      updatedAt,
      evidence: evidenceParts.join(" · "),
      openTarget: {
        kind: "orca",
        chatId,
        botName,
        terminalHandle,
        worktreePath: cwd,
        label: chatId ? "Orca 대화 열기 ↗" : "Orca 세션 열기 ↗",
      },
    });
  }

  // Also include recent dispatched workers not currently returned by `orca agent list`
  for (const dispatch of orcaDispatches) {
    const sid = dispatch.assigneeOrcaSessionId;
    if (!sid || seenOrcaSessionIds.has(sid)) continue;
    seenOrcaSessionIds.add(sid);

    const domain = domainRecordBySession.get(sid);
    const handles = domain ? parseProviderHandles(domain) : [];
    const item = itemByDispatch.get(dispatch.dispatchId);
    const waitInfo = workerWaitByDispatch.get(dispatch.dispatchId);
    const openQuestion = openQuestionByDispatch.get(dispatch.dispatchId) ?? waitInfo?.text;
    const app = handles[0]?.provider ?? mapProviderToApp(domain?.provider);
    const title = truncateText(
      String(domain?.conversationName ?? item?.title ?? `워커 ${dispatch.dispatchId.slice(0, 10)}`),
      140,
    );
    const status = openQuestion
      ? (waitInfo?.evidence === "prompt-text" ? "needs_reply_check" : "needs_decision")
      : mapOrcaAgentState(dispatch.status, waitInfo?.evidence);

    const evidenceParts = [
      `dispatch:${dispatch.dispatchId}`,
      ...(handles[0] ? [`원본 ID ${handles[0].provider}:${handles[0].nativeId.slice(0, 12)} 통합`] : []),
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
      orcaChatId: item?.chatId,
      parentDispatchId: dispatch.creatorDispatchId,
      isSubagent: dispatch.depth >= 2,
      providerHandles: handles,
      title,
      role: dispatch.depth >= 2 ? "하위 워커" : (item?.ownerBotName ?? "Orca 워커"),
      nowWork: openQuestion ?? title,
      detailSummary: openQuestion
        ? openQuestion
        : dispatch.terminationReason
          ? `${title} (종료 사유: ${dispatch.terminationReason})`
          : title,
      questionText: openQuestion,
      status,
      waitEvidence: waitInfo?.evidence ?? "db",
      repo: item?.repo ?? "orca",
      repoKey: (item?.repo ?? "orca").toLowerCase(),
      branch: item?.branch,
      pr: item?.pr,
      createdAt: dispatch.createdAt,
      updatedAt: dispatch.updatedAt,
      evidence: evidenceParts.join(" · "),
      openTarget: {
        kind: "orca",
        chatId: item?.chatId,
        botName: item?.ownerBotName,
        label: "Orca 워커 세션 열기 ↗",
      },
    });
  }

  return {
    app: "orca",
    detected: detected || liveAgentsList.length > 0,
    readMode: "ro",
    sessions,
    orcaItems,
    orcaDispatches,
    orcaDelegations,
    durationMs: Date.now() - started,
  };
}
