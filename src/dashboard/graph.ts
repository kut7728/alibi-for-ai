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
  PrReference,
  RawSession,
  SeqStep,
  SessionStatus,
} from "./types";
import { deduplicateSessions } from "./dedup";
import { expandSessionAliasKeys } from "./storage";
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

function isConfirmedOrcaItemDone(status?: string): boolean {
  const lower = (status ?? "").trim().toLowerCase();
  return lower === "done" || lower === "completed" || lower === "closed";
}

function mapOrcaItemStatusToSessionStatus(status?: string): SessionStatus {
  const lower = (status ?? "").trim().toLowerCase();
  if (lower === "needs_you") return "needs_decision";
  if (lower === "waiting") return "needs_reply_check";
  if (lower === "failed" || lower === "canceled" || lower === "cancelled" || lower === "error") return "failed";
  if (isConfirmedOrcaItemDone(lower)) return "completed";
  return "running";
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
  repoHost?: string;
  branch: string;
  pr?: string;
  prRef?: PrReference;
  orcaItem?: OrcaItemRecord;
  /** The single root session defining this standalone/detached card's identity (never child/member sessions). */
  rootSession?: RawSession;
  /** True when created because a session was explicitly detached by the user. */
  isDetachedCard?: boolean;
  entries: GroupEntry[];
};

const SUSPECTED_WINDOW_MS = 2 * 60 * 60 * 1000;

function isConcreteRepoKey(repoKey?: string): boolean {
  if (!repoKey) return false;
  const lower = repoKey.trim().toLowerCase();
  return Boolean(lower && lower !== "local" && lower !== "orca");
}

function prRefsMatch(a?: PrReference, b?: PrReference): boolean {
  if (!a || !b) return false;
  if (a.number !== b.number) return false;
  if (!isConcreteRepoKey(a.repo) || !isConcreteRepoKey(b.repo)) return false;
  if (a.repo!.toLowerCase() !== b.repo!.toLowerCase()) return false;
  if (a.host && b.host && a.host.toLowerCase() !== b.host.toLowerCase()) return false;
  return true;
}

function sameConcreteRepo(
  aRepoKey: string | undefined,
  aRepo: string | undefined,
  aHost: string | undefined,
  bRepoKey: string | undefined,
  bRepo: string | undefined,
  bHost: string | undefined,
): boolean {
  if (aHost && bHost && aHost.toLowerCase() !== bHost.toLowerCase()) return false;
  if (isConcreteRepoKey(aRepoKey) && isConcreteRepoKey(bRepoKey)) {
    return aRepoKey!.toLowerCase() === bRepoKey!.toLowerCase();
  }
  if (isConcreteRepoKey(aRepo) && isConcreteRepoKey(bRepo)) {
    return aRepo!.toLowerCase() === bRepo!.toLowerCase();
  }
  return false;
}

function buildOrcaItemOwnerSession(item: OrcaItemRecord): RawSession {
  const status = mapOrcaItemStatusToSessionStatus(item.status);
  const defaultWork =
    status === "needs_decision"
      ? "사용자 결정 대기 중"
      : status === "needs_reply_check"
        ? "응답 확인 대기 중"
        : status === "failed"
          ? `요청 종료 (${item.status})`
          : item.title;
  const text = item.questionText ?? item.waitText ?? defaultWork;
  const hasDirectChat = Boolean(item.chatId);
  return {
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
    nowWork: text,
    detailSummary: text,
    questionText: status === "needs_decision" ? item.questionText : undefined,
    status,
    waitEvidence: status === "needs_decision" ? "db" : "none",
    repo: item.repo ?? "orca",
    repoKey: (item.repo ?? "orca").toLowerCase(),
    branch: item.branch,
    pr: item.pr,
    prRef: item.prRef,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    evidence: `Orca Item #${item.id ?? item.uid.slice(0, 8)} (${item.status})`,
    openTarget: {
      kind: "orca",
      chatId: item.chatId,
      botName: item.ownerBotName,
      openScope: hasDirectChat ? "direct" : "app_only",
      label: hasDirectChat ? "Orca 대화 열기 ↗" : "Orca 앱 열기 ↗",
    },
  };
}

function pickDefaultSessionId(sessions: DashboardSessionView[]): string {
  // Prefer confirmed running/decision/failed sessions over suspected ones
  const confirmed = sessions.filter((s) => s.linkConfidence !== "suspected");
  const pool = confirmed.length > 0 ? confirmed : sessions;
  const running = pool.find((s) => s.status === "running");
  if (running) return running.id;
  const decision = pool.find((s) => s.status === "needs_decision");
  if (decision) return decision.id;
  const failed = pool.find((s) => s.status === "failed" || s.status === "stalled");
  if (failed) return failed.id;
  return pool[0]?.id ?? sessions[0]?.id ?? "";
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

  const confirmedOrcaSessionIds = new Set(confirmedEntries.map((e) => e.session.orcaSessionId).filter(Boolean));
  const itemDispatchCreators = new Set(
    confirmedEntries
      .map((e) => (e.session.orcaDispatchId ? dispatches.get(e.session.orcaDispatchId)?.creatorOrcaSessionId : undefined))
      .filter(Boolean),
  );

  // Scoped confirmed delegations between sessions/creators in this request
  const scopedDelegations = delegations.filter(
    (d) =>
      (itemDispatchCreators.has(d.sourceSessionId) || confirmedOrcaSessionIds.has(d.sourceSessionId)) &&
      (itemDispatchCreators.has(d.targetSessionId) || confirmedOrcaSessionIds.has(d.targetSessionId)),
  );

  const hasOrcaCoordinator = Boolean(draft.orcaItem) || confirmedEntries.some((e) => Boolean(e.session.orcaDispatchId));
  const rootNodeId = `ev-head-${draft.id}`;
  const rootChildIds: string[] = [];

  const nodeIdByNative = new Map<string, string>();
  const nodeIdByDispatch = new Map<string, string>();
  const nodeIdByOrcaSession = new Map<string, string>();
  for (const e of confirmedEntries) {
    nodeIdByNative.set(e.session.nativeId, e.session.id);
    if (e.session.orcaDispatchId) nodeIdByDispatch.set(e.session.orcaDispatchId, e.session.id);
    if (e.session.orcaSessionId) nodeIdByOrcaSession.set(e.session.orcaSessionId, e.session.id);
  }

  // Build parent map for confirmed entries (supports parentDispatchId, parentNativeId, dispatch creator, delegation source)
  const parentBySessionId = new Map<string, string>();
  for (const e of confirmedEntries) {
    const s = e.session;
    const byDispatch = s.parentDispatchId ? nodeIdByDispatch.get(s.parentDispatchId) : undefined;
    const byNative = s.parentNativeId ? nodeIdByNative.get(s.parentNativeId) : undefined;
    const dispEdge = s.orcaDispatchId ? dispatches.get(s.orcaDispatchId) : undefined;
    const byCreator = dispEdge?.creatorOrcaSessionId ? nodeIdByOrcaSession.get(dispEdge.creatorOrcaSessionId) : undefined;
    const candidate = byDispatch ?? byNative ?? byCreator;
    if (candidate && candidate !== s.id) {
      parentBySessionId.set(s.id, candidate);
    }
  }
  for (const del of scopedDelegations) {
    const srcNode = nodeIdByOrcaSession.get(del.sourceSessionId);
    const tgtNode = nodeIdByOrcaSession.get(del.targetSessionId);
    if (srcNode && tgtNode && srcNode !== tgtNode && !parentBySessionId.has(tgtNode)) {
      parentBySessionId.set(tgtNode, srcNode);
    }
  }

  // Compute topological depth for each confirmed node (guards against cycles)
  const depthMemo = new Map<string, number>();
  const getDepth = (id: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(id)) return depthMemo.get(id)!;
    const p = parentBySessionId.get(id);
    if (!p || visiting.has(p)) {
      depthMemo.set(id, 0);
      return 0;
    }
    visiting.add(id);
    const d = getDepth(p, visiting) + 1;
    depthMemo.set(id, d);
    return d;
  };

  if (hasOrcaCoordinator) {
    const headName = draft.orcaItem?.ownerBotName ?? "헤드봇";
    const headStatus: SessionStatus = draft.orcaItem
      ? mapOrcaItemStatusToSessionStatus(draft.orcaItem.status)
      : "completed";
    flowLanes.push({ id: "head", name: headName, role: "Orca" });
    flowNodes.push({
      id: rootNodeId,
      lane: "head",
      col: 1,
      title: `요청 분배 · ${confirmedEntries.length}개 세션`,
      sub: `${formatClockHHMM(draft.orcaItem?.createdAt ?? confirmedEntries[0]?.session.createdAt ?? new Date(nowMs).toISOString())} · 확인됨`,
      status: headStatus,
      to: rootChildIds,
    });
    miniLanes.push({
      who: `${headName} · Orca`,
      bars: [{ id: "m-head", l: 1, w: 18, t: `분배 · ${confirmedEntries.length}건`, cls: toMiniClass(headStatus) }],
    });
  }

  const roleCount = new Map<string, number>();
  for (const e of confirmedEntries) {
    const key = e.session.orcaBotName ?? e.session.role;
    roleCount.set(key, (roleCount.get(key) ?? 0) + 1);
  }

  const flowNodeById = new Map<string, FlowNode>();
  const miniIdBySession = new Map<string, string>();
  const baseCol = hasOrcaCoordinator ? 2 : 1;

  // PASS 1 (P2-7): Create ALL confirmed flowNodes and miniLanes first so child-before-parent
  // ordering never loses parent -> child arrows!
  confirmedEntries.forEach((entry, idx) => {
    const s = entry.session;
    const view = sessions.find((v) => v.id === s.id);
    const parentNodeId = parentBySessionId.get(s.id);
    const depth = getDepth(s.id);
    const laneId = `lane-${idx}`;
    const sharedBot = (roleCount.get(s.orcaBotName ?? s.role) ?? 0) > 1;
    const isSub = Boolean(s.isSubagent || parentNodeId || sharedBot);

    flowLanes.push({
      id: laneId,
      name: s.role,
      role: `${appLabel(s.app)}${sharedBot && !s.isSubagent ? " (병렬)" : s.isSubagent ? " (하위)" : ""}`,
      sub: isSub,
    });

    const col = Math.min(3, baseCol + depth);
    const subText = `${statusLabelKo(s.status)} · ${view?.elapsed ?? formatRelativeKo(s.updatedAt, nowMs)}`;
    const node: FlowNode = {
      id: s.id,
      lane: laneId,
      col,
      title: truncateText(s.nowWork || s.title, 44),
      sub: subText,
      status: s.status,
      to: [],
    };
    flowNodes.push(node);
    flowNodeById.set(s.id, node);

    const mId = `m-${idx}`;
    miniIdBySession.set(s.id, mId);
    const left = depth > 0 ? Math.min(58, (hasOrcaCoordinator ? 24 : 4) + depth * 30) : hasOrcaCoordinator ? 24 : 4;
    const width = depth > 0 ? Math.max(30, 96 - left) : hasOrcaCoordinator ? 70 : 88;
    miniLanes.push({
      who: `${s.role} · ${appLabel(s.app)}`,
      bars: [{ id: mId, l: left, w: width, t: truncateText(s.nowWork || s.title, 28), cls: toMiniClass(s.status) }],
    });
  });

  // PASS 2 (P2-7): Wire ALL parent -> child and root -> child edges now that every node exists.
  const addedMiniEdges = new Set<string>();
  const pushMiniEdge = (a: string, b: string, status: SessionStatus) => {
    const key = `${a}->${b}`;
    if (addedMiniEdges.has(key)) return;
    addedMiniEdges.add(key);
    miniEdges.push({
      a,
      b,
      hi: status === "running",
      dec: status === "needs_decision",
      fail: status === "failed",
    });
  };

  for (const entry of confirmedEntries) {
    const s = entry.session;
    const parentNodeId = parentBySessionId.get(s.id);
    const childMiniId = miniIdBySession.get(s.id);
    if (parentNodeId) {
      const parentNode = flowNodeById.get(parentNodeId);
      if (parentNode && !parentNode.to.includes(s.id)) {
        parentNode.to.push(s.id);
      }
      const parentMiniId = miniIdBySession.get(parentNodeId);
      if (parentMiniId && childMiniId) {
        pushMiniEdge(parentMiniId, childMiniId, s.status);
      }
    } else if (hasOrcaCoordinator) {
      if (!rootChildIds.includes(s.id)) rootChildIds.push(s.id);
      if (childMiniId) {
        pushMiniEdge("m-head", childMiniId, s.status);
      }
    }
  }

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
    : scopedDelegations.length > 0
      ? `${actorLabels.slice(0, 3).join(" → ")} (위임 ${scopedDelegations.length}건 확인)`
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

  // Step 1: Check #7 + P2-6 Canonical Deduplication + Stalled rule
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

  const requestIdByNativeId = new Map<string, string>();
  const requestIdByDispatchId = new Map<string, string>();
  const requestIdByOrcaSessionId = new Map<string, string>();

  const registerSessionRequest = (s: RawSession, reqId: string) => {
    requestIdByNativeId.set(s.nativeId, reqId);
    if (s.orcaDispatchId) requestIdByDispatchId.set(s.orcaDispatchId, reqId);
    if (s.orcaSessionId) requestIdByOrcaSessionId.set(s.orcaSessionId, reqId);
  };

  const sessionLookupKeys = (s: RawSession): string[] => [
    ...expandSessionAliasKeys(options.overrides, [s.id, ...(s.aliases ?? [])]),
  ];

  const isDetachedSession = (s: RawSession): boolean =>
    sessionLookupKeys(s).some((k) => detachSet.has(k));

  const findManualMergeTarget = (s: RawSession): string | undefined => {
    for (const k of sessionLookupKeys(s)) {
      if (options.overrides.merges[k]) return options.overrides.merges[k];
    }
    return undefined;
  };

  const ensureOrcaItemDraft = (item: OrcaItemRecord, fallbackSession?: RawSession): RequestDraft => {
    const reqId = `req-item-${item.uid.slice(0, 12)}`;
    let draft = draftsById.get(reqId);
    if (!draft) {
      draft = {
        id: reqId,
        title: item.title,
        repo: item.repo ?? fallbackSession?.repo ?? "orca",
        repoKey: (item.repo ?? fallbackSession?.repoKey ?? "orca").toLowerCase(),
        repoHost: fallbackSession?.repoHost ?? item.prRef?.host,
        branch: item.branch ?? fallbackSession?.branch ?? "main",
        pr: item.pr ?? fallbackSession?.pr,
        prRef: item.prRef ?? fallbackSession?.prRef,
        orcaItem: item,
        entries: [],
      };
      draftsById.set(reqId, draft);
    }
    return draft;
  };

  // First pass: assign confirmed non-subagent sessions (detaches + Orca Items);
  // defer manual merges until all natural request cards exist so merging into a standalone
  // request can NEVER be overwritten when the target standalone card is created!
  const subagents: RawSession[] = [];
  const unassignedStandalone: RawSession[] = [];
  const pendingManualMerges: Array<{ session: RawSession; targetReqId: string }> = [];

  for (const s of deduped) {
    if (isDetachedSession(s)) {
      const reqId = `req-${s.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      let draft = draftsById.get(reqId);
      if (!draft) {
        draft = {
          id: reqId,
          title: s.title,
          repo: s.repo ?? "local",
          repoKey: s.repoKey ?? "local",
          repoHost: s.repoHost,
          branch: s.branch ?? "main",
          pr: s.pr,
          prRef: s.prRef,
          rootSession: s,
          isDetachedCard: true,
          entries: [],
        };
        draftsById.set(reqId, draft);
      }
      draft.entries.push({ session: s, confidence: "manual", reason: "사용자 분리" });
      registerSessionRequest(s, reqId);
      continue;
    }

    const manualTarget = findManualMergeTarget(s);
    if (manualTarget) {
      pendingManualMerges.push({ session: s, targetReqId: manualTarget });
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
      if (!draft.repoHost && s.repoHost) draft.repoHost = s.repoHost;
      if ((!draft.branch || draft.branch === "main") && s.branch) draft.branch = s.branch;
      if (!draft.pr && s.pr) draft.pr = s.pr;
      if (!draft.prRef && s.prRef) draft.prRef = s.prRef;
      draft.entries.push({ session: s, confidence: "confirmed" });
      registerSessionRequest(s, draft.id);
    } else {
      unassignedStandalone.push(s);
    }
  }

  // P1-3: Always reflect Orca Item owner status (`needs_you`, `waiting`, `failed`, `canceled`, `working`)
  // even when linked workers already exist (e.g., all workers completed while Item still `needs_you`!).
  for (const item of orcaItems) {
    if (item.status === "planned") continue;
    const reqId = `req-item-${item.uid.slice(0, 12)}`;
    const existingDraft = draftsById.get(reqId);
    const itemLower = item.status.trim().toLowerCase();
    const itemNeedsAttention =
      itemLower === "needs_you" ||
      itemLower === "waiting" ||
      itemLower === "failed" ||
      itemLower === "canceled" ||
      itemLower === "cancelled" ||
      itemLower === "error";
    const itemWorkingWithoutActiveWorker =
      itemLower === "working" &&
      (!existingDraft || !existingDraft.entries.some((e) => e.confidence !== "suspected" && isActiveStatus(e.session.status)));

    if (itemNeedsAttention || itemWorkingWithoutActiveWorker) {
      const draft = ensureOrcaItemDraft(item);
      const ownerId = `orca-item:${item.uid}`;
      if (!draft.entries.some((e) => e.session.id === ownerId)) {
        const ownerSession = buildOrcaItemOwnerSession(item);
        draft.entries.push({
          confidence: "confirmed",
          session: ownerSession,
        });
        registerSessionRequest(ownerSession, draft.id);
      }
    }
  }

  // P2-7: Group unlinked Orca sessions connected via confirmed `worker_dock_delegations`
  // or `dispatch_contexts` creator/assignee relationships BEFORE falling back to suspected matching.
  const remainingStandalone: RawSession[] = [];
  if (unassignedStandalone.length > 0 && (delegations.length > 0 || dispatchMap.size > 0)) {
    // Build undirected adjacency map among Orca session IDs for connected component discovery
    const adj = new Map<string, Set<string>>();
    const addEdge = (a?: string, b?: string) => {
      if (!a || !b || a === b) return;
      if (!adj.has(a)) adj.set(a, new Set());
      if (!adj.has(b)) adj.set(b, new Set());
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    };
    for (const d of delegations) {
      addEdge(d.sourceSessionId, d.targetSessionId);
    }
    for (const disp of dispatchMap.values()) {
      addEdge(disp.creatorOrcaSessionId, disp.assigneeOrcaSessionId);
    }
    // Also map dispatch -> parentDispatch edges
    const sessionByOrcaId = new Map<string, RawSession>();
    for (const s of unassignedStandalone) {
      if (s.orcaSessionId) sessionByOrcaId.set(s.orcaSessionId, s);
    }
    for (const s of unassignedStandalone) {
      if (s.parentDispatchId) {
        const parentDisp = dispatchMap.get(s.parentDispatchId);
        if (parentDisp?.assigneeOrcaSessionId && s.orcaSessionId) {
          addEdge(parentDisp.assigneeOrcaSessionId, s.orcaSessionId);
        }
      }
    }

    const visitedOrca = new Set<string>();
    const consumedStandalone = new Set<RawSession>();

    for (const s of unassignedStandalone) {
      if (consumedStandalone.has(s) || !s.orcaSessionId || !adj.has(s.orcaSessionId)) continue;
      if (visitedOrca.has(s.orcaSessionId)) continue;

      // BFS to find full confirmed component
      const queue = [s.orcaSessionId];
      const componentOrcaIds = new Set<string>([s.orcaSessionId]);
      visitedOrca.add(s.orcaSessionId);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (!componentOrcaIds.has(nxt)) {
            componentOrcaIds.add(nxt);
            visitedOrca.add(nxt);
            queue.push(nxt);
          }
        }
      }

      // Check if any node in this confirmed component already belongs to an existing request draft
      let existingReqId: string | undefined;
      for (const oid of componentOrcaIds) {
        const mapped = requestIdByOrcaSessionId.get(oid);
        if (mapped && draftsById.has(mapped)) {
          existingReqId = mapped;
          break;
        }
      }

      const memberSessions = [...componentOrcaIds]
        .map((oid) => sessionByOrcaId.get(oid))
        .filter((x): x is RawSession => Boolean(x));

      if (existingReqId && memberSessions.length > 0) {
        const target = draftsById.get(existingReqId)!;
        for (const ms of memberSessions) {
          target.entries.push({ session: ms, confidence: "confirmed", reason: "Orca 위임 확인" });
          registerSessionRequest(ms, target.id);
          consumedStandalone.add(ms);
        }
      } else if (memberSessions.length >= 2) {
        // Choose root session (earliest created or delegation source)
        const targetSet = new Set(delegations.map((d) => d.targetSessionId));
        const root =
          memberSessions.find((m) => m.orcaSessionId && !targetSet.has(m.orcaSessionId)) ??
          memberSessions.slice().sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))[0];
        const reqId = `req-del-${root.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        const draft: RequestDraft = {
          id: reqId,
          title: root.title,
          repo: root.repo ?? "orca",
          repoKey: root.repoKey ?? "orca",
          repoHost: root.repoHost,
          branch: root.branch ?? "main",
          pr: root.pr,
          prRef: root.prRef,
          entries: memberSessions.map((ms) => ({
            session: ms,
            confidence: "confirmed" as const,
            reason: "Orca 위임 확인",
          })),
        };
        draftsById.set(reqId, draft);
        for (const ms of memberSessions) {
          registerSessionRequest(ms, reqId);
          consumedStandalone.add(ms);
        }
      }
    }

    for (const s of unassignedStandalone) {
      if (!consumedStandalone.has(s)) remainingStandalone.push(s);
    }
  } else {
    remainingStandalone.push(...unassignedStandalone);
  }

  // Second pass: match remaining standalone sessions to existing requests via indirect evidence ('관련 추정')
  // OR create their own standalone request card
  for (const s of remainingStandalone) {
    let suspectedHost: { draft: RequestDraft; reason: string } | undefined;
    const sTs = Date.parse(s.updatedAt);

    for (const draft of draftsById.values()) {
      // Never pull another session via indirect/suspected evidence onto an explicitly detached card!
      if (draft.isDetachedCard) continue;
      const latestDraftTs = draft.entries.reduce((max, e) => Math.max(max, Date.parse(e.session.updatedAt) || 0), 0);
      // P2-7: PR suspected matching requires normalized repo (+ host) + PR number, NEVER bare #42!
      if (prRefsMatch(s.prRef, draft.prRef)) {
        suspectedHost = { draft, reason: `같은 ${s.pr ?? `#${s.prRef!.number}`}` };
        break;
      }
      const sameRepo = sameConcreteRepo(s.repoKey, s.repo, s.repoHost, draft.repoKey, draft.repo, draft.repoHost);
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
      registerSessionRequest(s, suspectedHost.draft.id);
    } else {
      const reqId = `req-${s.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      let draft = draftsById.get(reqId);
      if (!draft) {
        draft = {
          id: reqId,
          title: s.title,
          repo: s.repo ?? "local",
          repoKey: s.repoKey ?? "local",
          repoHost: s.repoHost,
          branch: s.branch ?? "main",
          pr: s.pr,
          prRef: s.prRef,
          rootSession: s,
          isDetachedCard: false,
          entries: [],
        };
        draftsById.set(reqId, draft);
      }
      draft.entries.push({ session: s, confidence: "confirmed" });
      registerSessionRequest(s, reqId);
    }
  }

  // Apply deferred manual merges now that all natural request cards (Orca items, delegations, standalone/detached cards) exist.
  // Unified rule: resolve target cards strictly by exact ID or confirmed ROOT-SESSION identity (applying uniformly to
  // both standalone cards and user-chosen detached cards). Never guess a 3rd card from array order or unconfirmed legacy groups.
  const sessionKeyToReqId = (key: string): string => `req-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;

  const draftRootConfirmedKeys = (draft: RequestDraft): Set<string> => {
    if (!draft.rootSession) return new Set();
    return expandSessionAliasKeys(options.overrides, sessionLookupKeys(draft.rootSession));
  };

  const findTargetDraftByIdOrAlias = (targetReqId: string): RequestDraft | undefined => {
    // 1. Exact target card ID match always takes precedence.
    const exact = draftsById.get(targetReqId);
    if (exact) return exact;

    // 2. Confirmed root-session identity persisted in `mergeTargetSessions[targetReqId]`
    //    (works identically for both standalone cards and explicitly detached cards!).
    const persistedTargetRoots = options.overrides.mergeTargetSessions?.[targetReqId];
    if (persistedTargetRoots && persistedTargetRoots.length > 0) {
      const targetRootSet = expandSessionAliasKeys(options.overrides, persistedTargetRoots);
      for (const draft of draftsById.values()) {
        if (!draft.rootSession) continue;
        const rootKeys = draftRootConfirmedKeys(draft);
        for (const k of rootKeys) {
          if (targetRootSet.has(k)) return draft;
        }
      }
      // Authoritative root identity was recorded and no active card matches it — never guess another card!
      return undefined;
    }

    // 3. Legacy data without `mergeTargetSessions`:
    //    Only match a draft whose ROOT session has confirmed session identity (live aliases or `aliasGroups`)
    //    deriving to `targetReqId`. If legacy `requestAliasGroups` has no confirmed root-session evidence,
    //    refuse to guess by array order or detached status so polluted member IDs can never hijack merges!
    for (const draft of draftsById.values()) {
      if (!draft.rootSession) continue;
      const rootKeys = draftRootConfirmedKeys(draft);
      for (const k of rootKeys) {
        if (sessionKeyToReqId(k) === targetReqId) {
          return draft;
        }
      }
    }

    return undefined;
  };

  for (const { session: s, targetReqId } of pendingManualMerges) {
    let target = findTargetDraftByIdOrAlias(targetReqId);
    if (!target) {
      target = {
        id: targetReqId,
        title: s.title,
        repo: s.repo ?? "local",
        repoKey: s.repoKey ?? "local",
        repoHost: s.repoHost,
        branch: s.branch ?? "main",
        pr: s.pr,
        prRef: s.prRef,
        entries: [],
      };
      draftsById.set(targetReqId, target);
    }
    target.entries.push({ session: s, confidence: "manual", reason: "사용자 연결" });
    registerSessionRequest(s, target.id);
  }

  // Third pass (B-2): Order-independent fixed-point attachment of multi-level subagents
  // (grandchildren, great-grandchildren, etc.) so `[grandchild, child, root]` attaches cleanly to root!
  let pendingSubs = [...subagents];
  const resolveParentReqId = (sub: RawSession): string | undefined => {
    const byDispatch = sub.parentDispatchId ? requestIdByDispatchId.get(sub.parentDispatchId) : undefined;
    if (byDispatch && draftsById.has(byDispatch)) return byDispatch;
    const byNative = sub.parentNativeId ? requestIdByNativeId.get(sub.parentNativeId) : undefined;
    if (byNative && draftsById.has(byNative)) return byNative;
    const dispEdge = sub.parentDispatchId ? dispatchMap.get(sub.parentDispatchId) : undefined;
    const byCreator = dispEdge?.assigneeOrcaSessionId ? requestIdByOrcaSessionId.get(dispEdge.assigneeOrcaSessionId) : undefined;
    if (byCreator && draftsById.has(byCreator)) return byCreator;
    return undefined;
  };

  // Fixed-point loop with cycle guard (at most `subagents.length` iterations)
  for (let round = 0; round < subagents.length && pendingSubs.length > 0; round++) {
    const nextPending: RawSession[] = [];
    let progressed = false;
    for (const sub of pendingSubs) {
      const parentReqId = resolveParentReqId(sub);
      if (parentReqId) {
        draftsById.get(parentReqId)!.entries.push({ session: sub, confidence: "confirmed" });
        registerSessionRequest(sub, parentReqId);
        progressed = true;
      } else {
        nextPending.push(sub);
      }
    }
    pendingSubs = nextPending;
    if (!progressed) break;
  }

  // Remaining truly orphaned or cyclic subagents: seed the highest ancestors first, then attach their descendants
  if (pendingSubs.length > 0) {
    const pendingNativeIds = new Set(pendingSubs.map((s) => s.nativeId));
    const pendingDispatchIds = new Set(pendingSubs.map((s) => s.orcaDispatchId).filter(Boolean));
    // Promote orphan roots (whose parent is not in pendingSubs) first
    const orphanRoots = pendingSubs.filter(
      (s) =>
        !(s.parentNativeId && pendingNativeIds.has(s.parentNativeId)) &&
        !(s.parentDispatchId && pendingDispatchIds.has(s.parentDispatchId)),
    );
    const toSeed = orphanRoots.length > 0 ? orphanRoots : [pendingSubs[0]];
    const seededSet = new Set(toSeed);
    for (const rootSub of toSeed) {
      const reqId = `req-${rootSub.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      draftsById.set(reqId, {
        id: reqId,
        title: rootSub.title,
        repo: rootSub.repo ?? "local",
        repoKey: rootSub.repoKey ?? "local",
        repoHost: rootSub.repoHost,
        branch: rootSub.branch ?? "main",
        pr: rootSub.pr,
        prRef: rootSub.prRef,
        entries: [{ session: rootSub, confidence: "confirmed" }],
      });
      registerSessionRequest(rootSub, reqId);
    }
    let orphanRest = pendingSubs.filter((s) => !seededSet.has(s));
    for (let round = 0; round < orphanRest.length + 1 && orphanRest.length > 0; round++) {
      const next: RawSession[] = [];
      let progressed = false;
      for (const sub of orphanRest) {
        const parentReqId = resolveParentReqId(sub);
        if (parentReqId) {
          draftsById.get(parentReqId)!.entries.push({ session: sub, confidence: "confirmed" });
          registerSessionRequest(sub, parentReqId);
          progressed = true;
        } else {
          next.push(sub);
        }
      }
      orphanRest = next;
      if (!progressed) break;
    }
    for (const sub of orphanRest) {
      const reqId = `req-${sub.id.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
      draftsById.set(reqId, {
        id: reqId,
        title: sub.title,
        repo: sub.repo ?? "local",
        repoKey: sub.repoKey ?? "local",
        repoHost: sub.repoHost,
        branch: sub.branch ?? "main",
        pr: sub.pr,
        prRef: sub.prRef,
        entries: [{ session: sub, confidence: "confirmed" }],
      });
      registerSessionRequest(sub, reqId);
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

    const confirmedEntries = draft.entries.filter((e) => e.confidence !== "suspected");
    const bucketEntries = confirmedEntries.length > 0 ? confirmedEntries : draft.entries;

    const latestIso = bucketEntries.reduce((best, e) => {
      return Date.parse(e.session.updatedAt) > Date.parse(best) ? e.session.updatedAt : best;
    }, bucketEntries[0].session.updatedAt);

    // P1-3 + P2-7: Card bucket is determined strictly by CONFIRMED sessions and linked Orca Item status;
    // `suspected` sessions never keep an already-finished request active or delay completion.
    const itemIsActive = Boolean(
      draft.orcaItem &&
      isActiveStatus(mapOrcaItemStatusToSessionStatus(draft.orcaItem.status)),
    );
    const hasActiveConfirmed = bucketEntries.some((e) => isActiveStatus(e.session.status));
    const bucket: "active" | "finished" = itemIsActive || hasActiveConfirmed ? "active" : "finished";

    const confirmedCount = confirmedEntries.length;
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
        ...(s.aliases?.length ? { aliases: s.aliases } : {}),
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
        const itemStatus = mapOrcaItemStatusToSessionStatus(draft.orcaItem.status);
        const hasDirectChat = Boolean(draft.orcaItem.chatId);
        events.push({
          id: `ev-head-${draft.id}`,
          time: formatClockHHMM(draft.orcaItem.createdAt),
          timeIso: draft.orcaItem.createdAt,
          kind: "handoff",
          kindLbl: "인계",
          actor: `${draft.orcaItem.ownerBotName ?? "헤드봇"} · Orca`,
          app: "orca",
          appLabel: "Orca",
          status: itemStatus,
          statusLabel: statusLabelKo(itemStatus),
          linkConfidence: "confirmed",
          title: `요청 분배 · ${confirmedCount}개 세션`,
          body: draft.orcaItem.questionText ?? `${draft.title} 작업을 ${confirmedCount}개 세션으로 진행합니다.`,
          evidence: `Orca Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)} · dispatch ${draft.orcaItem.dispatchIds.length}건`,
          openTarget: {
            kind: "orca",
            chatId: draft.orcaItem.chatId,
            botName: draft.orcaItem.ownerBotName,
            openScope: hasDirectChat ? "direct" : "app_only",
            label: hasDirectChat ? "Orca 헤드봇 대화 열기 ↗" : "Orca 앱 열기 ↗",
          },
        });
      }

      for (const entry of draft.entries) {
        const s = entry.session;
        const isSuspected = entry.confidence === "suspected";
        events.push({
          id: s.id,
          sessionKey: s.id,
          ...(s.aliases?.length ? { aliases: s.aliases } : {}),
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
          ...(only.aliases?.length ? { aliases: only.aliases } : {}),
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
      const mapped = mapOrcaItemStatusToSessionStatus(draft.orcaItem.status);
      const subtaskStatus: CustomSubtask["status"] =
        mapped === "needs_decision" || mapped === "completed" || mapped === "failed"
          ? mapped
          : "running";
      subtasks.push({
        id: `item-${draft.orcaItem.uid.slice(0, 10)}`,
        title: draft.orcaItem.pr ? `${draft.orcaItem.pr} · ${draft.orcaItem.title}` : `Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)} · ${draft.orcaItem.title}`,
        status: subtaskStatus,
        source: "confirmed",
        evidence: `Orca Item #${draft.orcaItem.id ?? draft.orcaItem.uid.slice(0, 8)}`,
        createdAt: draft.orcaItem.createdAt,
      });
    }
    const userSubs = options.overrides.customSubtasks[draft.id] ?? [];
    subtasks.push(...userSubs);

    events.sort((a, b) => (Date.parse(a.timeIso) || 0) - (Date.parse(b.timeIso) || 0));

    const reqAliasSet = new Set<string>();
    let rootSessionKeys: string[] | undefined;
    if (draft.rootSession && !draft.id.startsWith("req-item-") && !draft.id.startsWith("req-del-")) {
      // Strictly derive standalone/detached request identity from the single root session only —
      // never include confirmed child/subagent or other member session IDs as aliases of the request!
      const ids = [...new Set([draft.rootSession.id, ...(draft.rootSession.aliases ?? [])])];
      rootSessionKeys = ids;
      for (const sid of ids) {
        const candidateReqId = `req-${sid.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
        if (candidateReqId !== draft.id) reqAliasSet.add(candidateReqId);
      }
    } else {
      // For Orca Item / delegation container requests (never stored in mergeTargetSessions/requestAliasGroups),
      // keep confirmed member session aliases for deep-link URL resolution (e.g. B-1).
      for (const entry of draft.entries) {
        if (entry.confidence !== "confirmed") continue;
        const ids = [entry.session.id, ...(entry.session.aliases ?? [])];
        for (const sid of ids) {
          const candidateReqId = `req-${sid.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
          if (candidateReqId !== draft.id) reqAliasSet.add(candidateReqId);
        }
      }
    }
    const reqAliases = [...reqAliasSet];

    requests.push({
      id: draft.id,
      ...(reqAliases.length > 0 ? { aliases: reqAliases } : {}),
      ...(rootSessionKeys && rootSessionKeys.length > 0 ? { rootSessionKeys } : {}),
      bucket,
      multiBot,
      title: draft.title,
      repo: draft.repo,
      branch: draft.branch,
      ...(draft.pr ? { pr: draft.pr } : {}),
      ...(draft.orcaItem ? { orcaItemStatus: draft.orcaItem.status } : {}),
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
 *
 * P1-3 + P2-7: Request-wide completion fires ONLY when every confirmed session is `completed`
 * AND (if linked to an Orca Item) the Item status is confirmed done; `suspected` sessions
 * are excluded from completion gating.
 *
 * P2-10: OS alert payloads strictly use generic non-sensitive status copy (never leaking
 * company work titles, repo names, or raw user questions to OS notification banners).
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
    for (const aliasReqId of req.aliases ?? []) {
      nextState.requestBuckets.set(aliasReqId, req.bucket);
    }

    const prevBucket =
      previous?.requestBuckets.get(req.id) ??
      (req.aliases ?? []).map((a) => previous?.requestBuckets.get(a)).find((b) => b !== undefined);

    const confirmedSessions = req.activeSessions.filter((s) => s.linkConfidence !== "suspected");
    const allConfirmedCompleted =
      confirmedSessions.length > 0 &&
      confirmedSessions.every((s) => s.status === "completed");
    const itemConfirmedDone =
      req.orcaItemStatus === undefined || isConfirmedOrcaItemDone(req.orcaItemStatus);

    // Request-wide completion alert (active -> finished, confirmed completion only)
    if (
      previous &&
      prevBucket === "active" &&
      req.bucket === "finished" &&
      allConfirmedCompleted &&
      itemConfirmedDone
    ) {
      alerts.push({
        id: `alert-done-${req.id}-${Date.parse(nowIso) || 0}`,
        category: "completed",
        requestId: req.id,
        sessionId: req.defaultSessionId,
        title: "Alibai",
        subtitle: "요청 전체 완료",
        body: "진행 중이던 에이전트 요청이 완료되었습니다. 앱에서 확인하세요.",
        createdAt: nowIso,
      });
    }

    for (const sess of req.activeSessions) {
      if (sess.linkConfidence === "suspected") continue;
      nextState.sessionStatuses.set(sess.sessionKey, sess.status);
      for (const alias of sess.aliases ?? []) {
        nextState.sessionStatuses.set(alias, sess.status);
      }
      if (!previous) continue;
      const prevStatus =
        previous.sessionStatuses.get(sess.sessionKey) ??
        (sess.aliases ?? []).map((a) => previous.sessionStatuses.get(a)).find((st) => st !== undefined);
      if (prevStatus === sess.status) continue;

      if (sess.status === "needs_decision") {
        alerts.push({
          id: `alert-dec-${sess.sessionKey}-${Date.parse(nowIso) || 0}`,
          category: "decision",
          requestId: req.id,
          sessionId: sess.id,
          title: "Alibai",
          subtitle: "결정 필요",
          body: "에이전트가 확인 또는 승인을 기다리고 있습니다. 앱에서 확인하세요.",
          createdAt: nowIso,
        });
      } else if (sess.status === "failed" || sess.status === "stalled") {
        const isStalled = sess.status === "stalled";
        alerts.push({
          id: `alert-fail-${sess.sessionKey}-${Date.parse(nowIso) || 0}`,
          category: "failure_or_stalled",
          requestId: req.id,
          sessionId: sess.id,
          title: "Alibai",
          subtitle: isStalled ? "세션 정체" : "세션 실패",
          body: isStalled
            ? "에이전트 세션이 일정 시간 동안 진행되지 않고 있습니다. 앱에서 확인하세요."
            : "에이전트 세션에서 오류가 발생했습니다. 앱에서 확인하세요.",
          isStalled,
          createdAt: nowIso,
        });
      }
    }
  }

  return { alerts, nextState };
}
