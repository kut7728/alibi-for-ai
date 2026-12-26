import type {
  AppId,
  CollectorBundle,
  CustomSubtask,
  DashboardAlertEvent,
  DashboardRequest,
  DashboardSessionView,
  DashboardTimelineEvent,
  FlowLane,
  FlowNode,
  LinkConfidence,
  ManualOverrides,
  MiniEdge,
  MiniLane,
  OrcaDelegationEdge,
  OrcaDispatchEdge,
  OrcaItemRecord,
  RawSession,
  SeqStep,
  SessionStatus,
} from "./types";
import { deduplicateSessions } from "./dedup";
import { formatClockHHMM, formatElapsedKo, formatRelativeKo, truncateText } from "./util";

const APP_LABELS: Record<AppId, string> = {
  orca: "Orca",
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  cursor: "Cursor",
};

export const STATUS_LABELS_KO: Record<SessionStatus | "suspected", string> = {
  needs_decision: "결정 필요",
  needs_reply_check: "답변 확인 필요",
  wait_unverifiable: "결정 대기를 확인할 수 없음",
  running: "진행 중",
  stalled: "정체",
  failed: "실패",
  completed: "완료",
  suspected: "관련 추정",
};

export function appLabel(app: AppId): string {
  return APP_LABELS[app] ?? app;
}

export function statusLabelKo(status: SessionStatus | "suspected"): string {
  return STATUS_LABELS_KO[status] ?? status;
}

function isActiveStatus(status: SessionStatus): boolean {
  return (
    status === "running" ||
    status === "needs_decision" ||
    status === "needs_reply_check" ||
    status === "stalled" ||
    status === "wait_unverifiable"
  );
}

function applyStalledRule(session: RawSession, stalledThresholdMs: number, nowMs: number): RawSession {
  if (session.status !== "running") return session;
  const updatedMs = Date.parse(session.updatedAt);
  if (!Number.isFinite(updatedMs)) return session;
  if (nowMs - updatedMs >= stalledThresholdMs) {
    return {
      ...session,
      status: "stalled",
      statusReason: `${Math.floor((nowMs - updatedMs) / 60_000)}분간 활동 없음`,
    };
  }
  return session;
}

export type BuildGraphOptions = {
  bundles: CollectorBundle[];
  overrides: ManualOverrides;
  stalledMinutes?: number;
  nowMs?: number;
};

type GroupEntry = {
  session: RawSession;
  confidence: LinkConfidence;
  reason?: string;
};

type RequestDraft = {
  id: string;
  title: string;
  repo: string;
  repoKey: string;
  branch: string;
  pr?: string;
  orcaItem?: OrcaItemRecord;
  entries: GroupEntry[];
};

const SUSPECTED_WINDOW_MS = 2 * 60 * 60 * 1000;

function pickDefaultSessionId(sessions: DashboardSessionView[]): string {
  // Per wireframe spec: prefer currently RUNNING session over question/completed!
  const running = sessions.find((s) => s.status === "running");
  if (running) return running.id;
  const decision = sessions.find((s) => s.status === "needs_decision");
  if (decision) return decision.id;
  const failed = sessions.find((s) => s.status === "failed" || s.status === "stalled");
  if (failed) return failed.id;
  return sessions[0]?.id ?? "";
}

function toMiniClass(status: SessionStatus | "suspected"): "running" | "question" | "failed" | "suspected" | undefined {
  if (status === "running") return "running";
  if (status === "needs_decision" || status === "needs_reply_check" || status === "stalled") return "question";
  if (status === "failed") return "failed";
  if (status === "suspected") return "suspected";
  return undefined;
}

function buildMultiBotGraph(
  draft: RequestDraft,
  sessions: DashboardSessionView[],
  dispatches: Map<string, OrcaDispatchEdge>,
  delegations: OrcaDelegationEdge[],
  nowMs: number,
): {
  flowLanes: FlowLane[];
  flowNodes: FlowNode[];
  miniLanes: MiniLane[];
  miniEdges: MiniEdge[];
  latestHandoff: string | null;
  unlinkedNote?: string;
} {
  const confirmedEntries = draft.entries.filter((e) => e.confidence !== "suspected");
  const suspectedEntries = draft.entries.filter((e) => e.confidence === "suspected");

  const flowLanes: FlowLane[] = [];
  const flowNodes: FlowNode[] = [];
  const miniLanes: MiniLane[] = [];
  const miniEdges: MiniEdge[] = [];

  const confirmedSessionIds = new Set(confirmedEntries.map((e) => e.session.orcaSessionId).filter(Boolean));
  const itemDispatchCreators = new Set(
    confirmedEntries
      .map((e) => (e.session.orcaDispatchId ? dispatches.get(e.session.orcaDispatchId)?.creatorOrcaSessionId : undefined))
      .filter(Boolean),
  );

  // Check confirmed delegations scoped strictly to this item's dispatch creators
  const scopedDelegations = delegations.filter(
    (d) =>
      (itemDispatchCreators.has(d.sourceSessionId) || confirmedSessionIds.has(d.sourceSessionId)) &&
      (itemDispatchCreators.has(d.targetSessionId) || confirmedSessionIds.has(d.targetSessionId)),
  );

  const hasOrcaCoordinator = Boolean(draft.orcaItem) || confirmedEntries.some((e) => Boolean(e.session.orcaDispatchId));
  const rootNodeId = `ev-head-${draft.id}`;
  const rootChildIds: string[] = [];

  if (hasOrcaCoordinator) {
    const headName = draft.orcaItem?.ownerBotName ?? "헤드봇";
    flowLanes.push({ id: "head", name: headName, role: "Orca" });
    flowNodes.push({
      id: rootNodeId,
      lane: "head",
      col: 1,
      title: `요청 분배 · ${confirmedEntries.length}개 세션`,
      sub: `${formatClockHHMM(draft.orcaItem?.createdAt ?? confirmedEntries[0]?.session.createdAt ?? new Date(nowMs).toISOString())} · 확인됨`,
      status: draft.orcaItem?.status === "needs_you" ? "needs_decision" : "completed",
      to: rootChildIds,
    });
    miniLanes.push({
      who: `${headName} · Orca`,
      bars: [{ id: "m-head", l: 1, w: 18, t: `분배 · ${confirmedEntries.length}건` }],
    });
  }

  // Group confirmed entries so subagents/same-bot workers appear as indented sub-lanes
  const roleCount = new Map<string, number>();
  for (const e of confirmedEntries) {
    const key = e.session.orcaBotName ?? e.session.role;
    roleCount.set(key, (roleCount.get(key) ?? 0) + 1);
  }

  const nodeIdByNative = new Map<string, string>();
  const nodeIdByDispatch = new Map<string, string>();
  for (const e of confirmedEntries) {
    nodeIdByNative.set(e.session.nativeId, e.session.id);
    if (e.session.orcaDispatchId) nodeIdByDispatch.set(e.session.orcaDispatchId, e.session.id);
  }

  const miniIdBySession = new Map<string, string>();

  confirmedEntries.forEach((entry, idx) => {
    const s = entry.session;
    const view = sessions.find((v) => v.id === s.id);
    const parentNodeId =
      (s.parentDispatchId && nodeIdByDispatch.get(s.parentDispatchId)) ||
      (s.parentNativeId && nodeIdByNative.get(s.parentNativeId)) ||
      undefined;
    const laneId = `lane-${idx}`;
    const sharedBot = (roleCount.get(s.orcaBotName ?? s.role) ?? 0) > 1;
    const isSub = Boolean(s.isSubagent || parentNodeId || sharedBot);

    flowLanes.push({
      id: laneId,
      name: s.role,
      role: `${appLabel(s.app)}${sharedBot && !s.isSubagent ? " (병렬)" : s.isSubagent ? " (하위)" : ""}`,
      sub: isSub,
    });

    const col = parentNodeId ? 3 : hasOrcaCoordinator ? 2 : 1;
    const subText = `${statusLabelKo(s.status)} · ${view?.elapsed ?? formatRelativeKo(s.updatedAt, nowMs)}`;
    flowNodes.push({
      id: s.id,
      lane: laneId,
      col,
      title: truncateText(s.nowWork || s.title, 44),
      sub: subText,
      status: s.status,
      to: [],
    });

    if (parentNodeId) {
      const parentNode = flowNodes.find((n) => n.id === parentNodeId);
      if (parentNode && !parentNode.to.includes(s.id)) parentNode.to.push(s.id);
    } else if (hasOrcaCoordinator) {
      rootChildIds.push(s.id);
    }

    const mId = `m-${idx}`;
    miniIdBySession.set(s.id, mId);
    const left = parentNodeId ? 54 : hasOrcaCoordinator ? 24 : 4;
    const width = parentNodeId ? 42 : hasOrcaCoordinator ? 70 : 88;
    miniLanes.push({
      who: `${s.role} · ${appLabel(s.app)}`,
      bars: [{ id: mId, l: left, w: width, t: truncateText(s.nowWork || s.title, 28), cls: toMiniClass(s.status) }],
    });

    if (parentNodeId && miniIdBySession.has(parentNodeId)) {
      miniEdges.push({
        a: miniIdBySession.get(parentNodeId)!,
        b: mId,
        hi: s.status === "running",
        dec: s.status === "needs_decision",
        fail: s.status === "failed",
      });
    } else if (hasOrcaCoordinator) {
      miniEdges.push({
        a: "m-head",
        b: mId,
        hi: s.status === "running",
        dec: s.status === "needs_decision",
        fail: s.status === "failed",
      });
    }
  });

  // Add suspected sessions strictly into detached dashed lane (never connected with solid arrows!)
  if (suspectedEntries.length > 0) {
    flowLanes.push({
      id: "detached",
      name: suspectedEntries.length === 1 ? appLabel(suspectedEntries[0].session.app) : "관련 추정",
      role: "인계 미확인 · 관련 추정",
      detached: true,
    });
    for (const e of suspectedEntries) {
      flowNodes.push({
        id: e.session.id,
        lane: "detached",
        col: 3,
        title: truncateText(e.session.nowWork || e.session.title, 44),
        sub: "관련 추정 · 순서 미확인",
        status: "suspected",
        to: [],
      });
      miniLanes.push({
        who: `${appLabel(e.session.app)} · 관련 추정`,
        bars: [{ id: `m-sus-${e.session.id}`, l: 68, w: 28, t: `${truncateText(e.session.title, 18)} (추정)`, cls: "suspected" }],
      });
    }
  }

  const actorLabels = [...new Set(confirmedEntries.map((e) => `${e.session.role}(${appLabel(e.session.app)})`))];
  const latestHandoff = hasOrcaCoordinator
    ? `${draft.orcaItem?.ownerBotName ?? "헤드봇"}(Orca) → ${actorLabels.slice(0, 3).join(" · ")}${scopedDelegations.length > 0 ? ` (위임 ${scopedDelegations.length}건 확인)` : ""}`
    : actorLabels.length > 1
      ? actorLabels.slice(0, 3).join(" · ")
      : null;

  const unlinkedNote =
    suspectedEntries.length > 0
      ? `인계 미확인 세션 ${suspectedEntries.length}건 (${[...new Set(suspectedEntries.map((e) => appLabel(e.session.app)))].join(", ")} · ${suspectedEntries[0].reason ?? "같은 브랜치"})`
      : undefined;

  return { flowLanes, flowNodes, miniLanes, miniEdges, latestHandoff, unlinkedNote };
}

export function buildDashboardRequests(options: BuildGraphOptions): DashboardRequest[] {
  const nowMs = options.nowMs ?? Date.now();
  const stalledThresholdMs = Math.max(1, options.stalledMinutes ?? 10) * 60_000;

  const allRaw: RawSession[] = [];
  const orcaItems: OrcaItemRecord[] = [];
  const dispatchMap = new Map<string, OrcaDispatchEdge>();
  const delegations: OrcaDelegationEdge[] = [];

  for (const b of options.bundles) {
    allRaw.push(...b.sessions);
    if (b.orcaItems) orcaItems.push(...b.orcaItems);
    if (b.orcaDispatches) {
      for (const d of b.orcaDispatches) dispatchMap.set(d.dispatchId, d);
    }
    if (b.orcaDelegations) delegations.push(...b.orcaDelegations);
  }

  // Step 1: Check #7 1:1 Deduplication + Stalled rule
  const deduped = deduplicateSessions(allRaw).map((s) => applyStalledRule(s, stalledThresholdMs, nowMs));
  const detachSet = new Set(options.overrides.detaches);

  // Step 2: Seed confirmed request groups from Orca Items (excluding planned already filtered by collector)
  const draftsById = new Map<string, RequestDraft>();
  const itemByUid = new Map<string, OrcaItemRecord>();
  const itemByDispatch = new Map<string, OrcaItemRecord>();

  for (const item of orcaItems) {
    if (item.status === "planned") continue;
    itemByUid.set(item.uid, item);
    for (const d of item.dispatchIds) itemByDispatch.set(d, item);
  }

  // Map native parent sessions so subagents ALWAYS stay attached to their parent's request
  const requestIdByNativeId = new Map<string, string>();
  const requestIdByDispatchId = new Map<string, string>();

  const ensureOrcaItemDraft = (item: OrcaItemRecord, fallbackSession?: RawSession): RequestDraft => {
    const reqId = `req-item-${item.uid.slice(0, 12)}`;
    let draft = draftsById.get(reqId);
    if (!draft) {
      draft = {
        id: reqId,
        title: item.title,
        repo: item.repo ?? fallbackSession?.repo ?? "orca",
        repoKey: (item.repo ?? fallbackSession?.repoKey ?? "orca").toLowerCase(),
        branch: item.branch ?? fallbackSession?.branch ?? "main",
        pr: item.pr ?? fallbackSession?.pr,
        orcaItem: item,
        entries: [],
      };
      draftsById.set(reqId, draft);
    }
    return draft;
  };

  // First pass: assign confirmed non-subagent sessions (Orca Items + manual merges + standalone roots)
  const subagents: RawSession[] = [];
  const unassignedStandalone: RawSession[] = [];

  for (const s of deduped) {
    if (detachSet.has(s.id)) {
      const reqId = `req-${s.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      const draft: RequestDraft = {
        id: reqId,
        title: s.title,
        repo: s.repo ?? "local",
        repoKey: s.repoKey ?? "local",
        branch: s.branch ?? "main",
        pr: s.pr,
        entries: [{ session: s, confidence: "manual", reason: "사용자 분리" }],
      };
      draftsById.set(reqId, draft);
      requestIdByNativeId.set(s.nativeId, reqId);
      if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, reqId);
      continue;
    }

    const manualTarget = options.overrides.merges[s.id];
    if (manualTarget) {
      let target = draftsById.get(manualTarget);
      if (!target) {
        target = {
          id: manualTarget,
          title: s.title,
          repo: s.repo ?? "local",
          repoKey: s.repoKey ?? "local",
          branch: s.branch ?? "main",
          pr: s.pr,
          entries: [],
        };
        draftsById.set(manualTarget, target);
      }
      target.entries.push({ session: s, confidence: "manual", reason: "사용자 연결" });
      requestIdByNativeId.set(s.nativeId, target.id);
      if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, target.id);
      continue;
    }

    if (s.isSubagent && (s.parentNativeId || s.parentDispatchId)) {
      subagents.push(s);
      continue;
    }

    const linkedItem =
      (s.orcaItemUid && itemByUid.get(s.orcaItemUid)) ||
      (s.orcaDispatchId && itemByDispatch.get(s.orcaDispatchId)) ||
      undefined;

    if (linkedItem) {
      const draft = ensureOrcaItemDraft(linkedItem, s);
      if (draft.repo === "orca" && s.repo && s.repo !== "orca") {
        draft.repo = s.repo;
        draft.repoKey = s.repoKey ?? s.repo.toLowerCase();
      } else if (!draft.repoKey.includes("/") && s.repoKey && s.repoKey.includes("/")) {
        draft.repoKey = s.repoKey;
      }
      if ((!draft.branch || draft.branch === "main") && s.branch) draft.branch = s.branch;
      if (!draft.pr && s.pr) draft.pr = s.pr;
      draft.entries.push({ session: s, confidence: "confirmed" });
      requestIdByNativeId.set(s.nativeId, draft.id);
      if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, draft.id);
    } else {
      unassignedStandalone.push(s);
    }
  }

  // Also include Orca items that have pending needs_you/working status even if no worker session is currently attached
  for (const item of orcaItems) {
    if (item.status === "planned") continue;
    const reqId = `req-item-${item.uid.slice(0, 12)}`;
    if (!draftsById.has(reqId) && ["needs_you", "working", "waiting"].includes(item.status.toLowerCase())) {
      const draft = ensureOrcaItemDraft(item);
      draft.entries.push({
        confidence: "confirmed",
        session: {
          id: `orca-item:${item.uid}`,
          app: "orca",
          surface: "orca",
          nativeId: item.uid,
          orcaItemUid: item.uid,
          orcaItemId: item.id,
          orcaBotId: item.ownerBotId,
          orcaBotName: item.ownerBotName ?? "헤드봇",
          orcaChatId: item.chatId,
          title: item.title,
          role: item.ownerBotName ?? "헤드봇",
          nowWork: item.questionText ?? item.waitText ?? item.title,
          detailSummary: item.questionText ?? item.waitText ?? item.title,
          questionText: item.questionText,
          status: item.status === "needs_you" ? "needs_decision" : "running",
          waitEvidence: item.status === "needs_you" ? "db" : "none",
          repo: item.repo ?? "orca",
          repoKey: (item.repo ?? "orca").toLowerCase(),
          branch: item.branch,
          pr: item.pr,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          evidence: `Orca Item #${item.id ?? item.uid.slice(0, 8)} (${item.status})`,
          openTarget: {
            kind: "orca",
            chatId: item.chatId,
            botName: item.ownerBotName,
            label: "Orca 대화 열기 ↗",
          },
        },
      });
    }
  }

  // Second pass: match standalone sessions to existing requests via indirect evidence ('관련 추정')
  // OR create their own standalone request card
  for (const s of unassignedStandalone) {
    let suspectedHost: { draft: RequestDraft; reason: string } | undefined;
    const sTs = Date.parse(s.updatedAt);

    for (const draft of draftsById.values()) {
      const latestDraftTs = draft.entries.reduce((max, e) => Math.max(max, Date.parse(e.session.updatedAt) || 0), 0);
      if (s.pr && draft.pr && s.pr === draft.pr) {
        suspectedHost = { draft, reason: `같은 ${s.pr}` };
        break;
      }
      const sameRepo =
        (s.repoKey && s.repoKey !== "local" && s.repoKey !== "orca" && draft.repoKey === s.repoKey) ||
        (s.repo && s.repo !== "local" && s.repo !== "orca" && draft.repo.toLowerCase() === s.repo.toLowerCase());
      if (
        sameRepo &&
        s.branch &&
        s.branch !== "main" &&
        s.branch !== "master" &&
        draft.branch === s.branch &&
        Math.abs(sTs - latestDraftTs) <= SUSPECTED_WINDOW_MS
      ) {
        suspectedHost = { draft, reason: `같은 브랜치 ${s.branch}` };
        break;
      }
    }

    if (suspectedHost) {
      suspectedHost.draft.entries.push({
        session: s,
        confidence: "suspected",
        reason: suspectedHost.reason,
      });
      requestIdByNativeId.set(s.nativeId, suspectedHost.draft.id);
      if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, suspectedHost.draft.id);
    } else {
      const reqId = `req-${s.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      const draft: RequestDraft = {
        id: reqId,
        title: s.title,
        repo: s.repo ?? "local",
        repoKey: s.repoKey ?? "local",
        branch: s.branch ?? "main",
        pr: s.pr,
        entries: [{ session: s, confidence: "confirmed" }],
      };
      draftsById.set(reqId, draft);
      requestIdByNativeId.set(s.nativeId, reqId);
      if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, reqId);
    }
  }

  // Third pass: attach subagents to their parent request (always expanded per owner spec)
  for (const sub of subagents) {
    const parentReqId =
      (sub.parentDispatchId && requestIdByDispatchId.get(sub.parentDispatchId)) ||
      (sub.parentNativeId && requestIdByNativeId.get(sub.parentNativeId)) ||
      undefined;
    if (parentReqId && draftsById.has(parentReqId)) {
      draftsById.get(parentReqId)!.entries.push({ session: sub, confidence: "confirmed" });
      requestIdByNativeId.set(sub.nativeId, parentReqId);
    } else {
      const reqId = `req-${sub.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      draftsById.set(reqId, {
        id: reqId,
        title: sub.title,
        repo: sub.repo ?? "local",
        repoKey: sub.repoKey ?? "local",
        branch: sub.branch ?? "main",
        pr: sub.pr,
        entries: [{ session: sub, confidence: "confirmed" }],
      });
    }
  }

  // Step 3: Materialize DashboardRequest view models
  const requests: DashboardRequest[] = [];

  for (const draft of draftsById.values()) {
    if (draft.entries.length === 0) continue;

    // Sort entries: confirmed root sessions first, then subagents, then suspected
    draft.entries.sort((a, b) => {
      const confRank = (c: LinkConfidence) => (c === "suspected" ? 2 : 0);
      const subRank = (s: RawSession) => (s.isSubagent ? 1 : 0);
      return (
        confRank(a.confidence) - confRank(b.confidence) ||
        subRank(a.session) - subRank(b.session) ||
        (Date.parse(b.session.updatedAt) || 0) - (Date.parse(a.session.updatedAt) || 0)
      );
    });

    const latestIso = draft.entries.reduce((best, e) => {
      return Date.parse(e.session.updatedAt) > Date.parse(best) ? e.session.updatedAt : best;
    }, draft.entries[0].session.updatedAt);

    const hasActive = draft.entries.some((e) => isActiveStatus(e.session.status));
    const bucket: "active" | "finished" = hasActive ? "active" : "finished";
    const confirmedCount = draft.entries.filter((e) => e.confidence !== "suspected").length;
    const multiBot = Boolean(draft.orcaItem) || draft.entries.length > 1;

    const activeSessions: DashboardSessionView[] = draft.entries.map((entry) => {
      const s = entry.session;
      const isAct = isActiveStatus(s.status);
      const effectiveLabel = entry.confidence === "suspected"
        ? `${statusLabelKo("suspected")} · ${statusLabelKo(s.status)}`
        : statusLabelKo(s.status);
      return {
        id: s.id,
        sessionKey: s.id,
        app: s.app,
        appLabel: appLabel(s.app),
        surface: s.surface,
        role: s.role,
        parentSessionId: s.parentNativeId ?? s.parentDispatchId,
        isSubagent: s.isSubagent,
        status: s.status,
        statusLabel: effectiveLabel,
        linkConfidence: entry.confidence,
        elapsed: formatElapsedKo(s.createdAt, s.updatedAt, isAct, nowMs),
        updatedAtIso: s.updatedAt,
        nowWork: s.nowWork,
        detailSummary: s.detailSummary,
        questionText: s.questionText,
        questionOptions: s.questionOptions,
        evidence: entry.confidence === "suspected"
          ? `간접 근거: ${entry.reason ?? "같은 브랜치"} · 인계 근거 없음 (${s.evidence})`
          : s.evidence,
        files: s.files,
        result: s.result,
        openTarget: s.openTarget,
        limitationNote: s.limitationNote,
      };
    });

    const events: DashboardTimelineEvent[] = [];
    let flowLanes: FlowLane[] | undefined;
    let flowNodes: FlowNode[] | undefined;
    let miniLanes: MiniLane[] | undefined;
    let miniEdges: MiniEdge[] | undefined;
    let seqSteps: SeqStep[] | undefined;
    let latestHandoff: string | null = null;
    let unlinkedNote: string | undefined;

    if (multiBot) {
      const graph = buildMultiBotGraph(draft, activeSessions, dispatchMap, delegations, nowMs);
      flowLanes = graph.flowLanes;
      flowNodes = graph.flowNodes;
      miniLanes = graph.miniLanes;
      miniEdges = graph.miniEdges;
      latestHandoff = graph.latestHandoff;
      unlinkedNote = graph.unlinkedNote;

      if (draft.orcaItem) {
        events.push({
          id: `ev-head-${draft.id}`,
          time: formatClockHHMM(draft.orcaItem.createdAt),
          timeIso: draft.orcaItem.createdAt,
          kind: "handoff",
          kindLbl: "인계",
          actor: `${draft.orcaItem.ownerBotName ?? "헤드봇"} · Orca`,
          app: "orca",
          appLabel: "Orca",
          status: draft.orcaItem.status === "needs_you" ? "needs_decision" : "completed",
          statusLabel: draft.orcaItem.status === "needs_you" ? statusLabelKo("needs_decision") : statusLabelKo("completed"),
          linkConfidence: "confirmed",
          title: `요청 분배 · ${confirmedCount}개 세션`,
          body: draft.orcaItem.questionText ?? `${draft.title} 작업을 ${confirmedCount}개 세션으로 진행합니다.`,
          evidence: `Orca Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)} · dispatch ${draft.orcaItem.dispatchIds.length}건`,
          openTarget: {
            kind: "orca",
            chatId: draft.orcaItem.chatId,
            botName: draft.orcaItem.ownerBotName,
            label: "Orca 헤드봇 대화 열기 ↗",
          },
        });
      }

      for (const entry of draft.entries) {
        const s = entry.session;
        const isSuspected = entry.confidence === "suspected";
        events.push({
          id: s.id,
          sessionKey: s.id,
          time: formatClockHHMM(s.updatedAt),
          timeIso: s.updatedAt,
          kind: isSuspected ? "suspected" : s.status,
          kindLbl: isSuspected ? statusLabelKo("suspected") : statusLabelKo(s.status),
          actor: `${s.role} · ${appLabel(s.app)}`,
          app: s.app,
          appLabel: appLabel(s.app),
          status: isSuspected ? "suspected" : s.status,
          statusLabel: isSuspected ? statusLabelKo("suspected") : statusLabelKo(s.status),
          linkConfidence: entry.confidence,
          title: s.title,
          body: s.detailSummary,
          questionText: s.questionText,
          questionOptions: s.questionOptions,
          evidence: isSuspected
            ? `간접 근거: ${entry.reason ?? "같은 브랜치"} · 인계 근거 없음`
            : s.evidence,
          files: s.files,
          result: s.result,
          suspected: isSuspected,
          openTarget: s.openTarget,
          limitationNote: s.limitationNote,
        });
      }
    } else {
      // Single-session request: sequential turns strip (no invented branches)
      const only = draft.entries[0].session;
      const turns = only.turns && only.turns.length > 0 ? only.turns : [];
      if (turns.length >= 2) {
        seqSteps = turns.slice(-3).map((t) => ({
          id: `${only.id}:${t.id}`,
          idx: formatClockHHMM(t.timeIso),
          kind: t.kindLabel,
          title: t.title,
          sub: t.files && t.files.length > 0 ? `${t.files[0].path}` : appLabel(only.app),
          status: t.kind === "running" ? "running" : t.kind === "failed" ? "failed" : t.kind === "question" ? "needs_decision" : "completed",
        }));
        for (const t of turns) {
          events.push({
            id: `${only.id}:${t.id}`,
            sessionKey: only.id,
            time: formatClockHHMM(t.timeIso),
            timeIso: t.timeIso,
            kind: t.kind,
            kindLbl: t.kindLabel,
            actor: `나 → ${appLabel(only.app)}`,
            app: only.app,
            appLabel: appLabel(only.app),
            status: t.kind === "running" ? "running" : t.kind === "failed" ? "failed" : t.kind === "question" ? "needs_decision" : "completed",
            statusLabel: t.kindLabel,
            linkConfidence: "confirmed",
            title: t.title,
            body: t.summary,
            evidence: only.evidence,
            files: t.files,
            result: t.result,
            openTarget: only.openTarget,
            limitationNote: only.limitationNote,
          });
        }
      } else {
        events.push({
          id: only.id,
          sessionKey: only.id,
          time: formatClockHHMM(only.updatedAt),
          timeIso: only.updatedAt,
          kind: only.status,
          kindLbl: statusLabelKo(only.status),
          actor: appLabel(only.app),
          app: only.app,
          appLabel: appLabel(only.app),
          status: only.status,
          statusLabel: statusLabelKo(only.status),
          linkConfidence: "confirmed",
          title: only.title,
          body: only.detailSummary,
          questionText: only.questionText,
          questionOptions: only.questionOptions,
          evidence: only.evidence,
          files: only.files,
          result: only.result,
          openTarget: only.openTarget,
          limitationNote: only.limitationNote,
        });
      }
    }

    // Confirmed item/PR subtasks + user-specified custom subtasks
    const subtasks: CustomSubtask[] = [];
    if (draft.orcaItem) {
      subtasks.push({
        id: `item-${draft.orcaItem.uid.slice(0, 10)}`,
        title: draft.orcaItem.pr ? `${draft.orcaItem.pr} · ${draft.orcaItem.title}` : `Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)} · ${draft.orcaItem.title}`,
        status:
          draft.orcaItem.status === "needs_you"
            ? "needs_decision"
            : draft.orcaItem.status === "done"
              ? "completed"
              : draft.orcaItem.status === "failed" || draft.orcaItem.status === "canceled"
                ? "failed"
                : "running",
        source: "confirmed",
        evidence: `Orca Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)}`,
        createdAt: draft.orcaItem.createdAt,
      });
    }
    const userSubs = options.overrides.customSubtasks[draft.id] ?? [];
    subtasks.push(...userSubs);

    events.sort((a, b) => (Date.parse(a.timeIso) || 0) - (Date.parse(b.timeIso) || 0));

    requests.push({
      id: draft.id,
      bucket,
      multiBot,
      title: draft.title,
      repo: draft.repo,
      branch: draft.branch,
      ...(draft.pr ? { pr: draft.pr } : {}),
      updatedAt: formatRelativeKo(latestIso, nowMs),
      updatedAtIso: latestIso,
      latestHandoff,
      ...(unlinkedNote ? { unlinkedNote } : {}),
      defaultSessionId: pickDefaultSessionId(activeSessions),
      activeSessions,
      ...(miniLanes ? { miniLanes, miniEdges } : {}),
      ...(flowLanes ? { flowLanes, flowNodes } : {}),
      ...(seqSteps ? { seqSteps } : {}),
      ...(subtasks.length > 0 ? { subtasks } : {}),
      events,
    });
  }

  // Active requests first, sorted by latest activity descending
  requests.sort((a, b) => {
    if (a.bucket !== b.bucket) return a.bucket === "active" ? -1 : 1;
    return (Date.parse(b.updatedAtIso) || 0) - (Date.parse(a.updatedAtIso) || 0);
  });

  return requests;
}

export type TransitionSnapshotState = {
  sessionStatuses: Map<string, SessionStatus>;
  requestBuckets: Map<string, "active" | "finished">;
};

export function createEmptyTransitionState(): TransitionSnapshotState {
  return {
    sessionStatuses: new Map(),
    requestBuckets: new Map(),
  };
}

/**
 * Computes deduplicated alert transition events between the previous and current
 * snapshots (only emits on transitions after initial seeding, preventing alert storms).
 */
export function diffDashboardAlerts(
  previous: TransitionSnapshotState | null,
  requests: DashboardRequest[],
  nowIso: string,
): { alerts: DashboardAlertEvent[]; nextState: TransitionSnapshotState } {
  const nextState = createEmptyTransitionState();
  const alerts: DashboardAlertEvent[] = [];

  for (const req of requests) {
    nextState.requestBuckets.set(req.id, req.bucket);

    // Request-wide completion alert (active -> finished)
    if (previous && previous.requestBuckets.get(req.id) === "active" && req.bucket === "finished") {
      const hasFailed = req.activeSessions.some((s) => s.status === "failed");
      if (!hasFailed) {
        alerts.push({
          id: `alert-done-${req.id}-${Date.parse(nowIso) || 0}`,
          category: "completed",
          requestId: req.id,
          sessionId: req.defaultSessionId,
          title: `Alibai · ${req.repo}`,
          subtitle: "요청 전체 완료",
          body: req.title,
          createdAt: nowIso,
        });
      }
    }

    for (const sess of req.activeSessions) {
      nextState.sessionStatuses.set(sess.sessionKey, sess.status);
      if (!previous) continue;
      const prevStatus = previous.sessionStatuses.get(sess.sessionKey);
      if (prevStatus === sess.status) continue;

      if (sess.status === "needs_decision") {
        alerts.push({
          id: `alert-dec-${sess.sessionKey}-${Date.parse(nowIso) || 0}`,
          category: "decision",
          requestId: req.id,
          sessionId: sess.id,
          title: `Alibai · ${sess.appLabel}`,
          subtitle: "결정 필요",
          body: truncateText(sess.questionText ?? sess.nowWork ?? req.title, 120),
          createdAt: nowIso,
        });
      } else if (sess.status === "failed" || sess.status === "stalled") {
        alerts.push({
          id: `alert-fail-${sess.sessionKey}-${Date.parse(nowIso) || 0}`,
          category: "failure_or_stalled",
          requestId: req.id,
          sessionId: sess.id,
          title: `Alibai · ${sess.appLabel}`,
          subtitle: sess.status === "stalled" ? "세션 정체" : "세션 실패",
          body: truncateText(`${req.title} — ${sess.nowWork}`, 120),
          createdAt: nowIso,
        });
      }
    }
  }

  return { alerts, nextState };
}
