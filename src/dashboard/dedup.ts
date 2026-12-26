import type { AppId, RawSession, SessionStatus } from "./types";

const STATUS_PRIORITY: Record<SessionStatus, number> = {
  needs_decision: 7,
  failed: 6,
  stalled: 5,
  running: 4,
  needs_reply_check: 3,
  wait_unverifiable: 2,
  completed: 1,
};

// Clock/polling jitter window within which higher-priority evidence wins over small timestamp skew.
const FRESH_TOLERANCE_MS = 15_000;

function parseTs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function isWaitingStatus(status: SessionStatus): boolean {
  return status === "needs_decision" || status === "needs_reply_check";
}

function isTerminalStatus(status: SessionStatus): boolean {
  return status === "completed" || status === "failed";
}

/**
 * Resolves status between two observations of the same underlying session using
 * the latest valid evidence so stale `running` / `needs_decision` never overwrites
 * a newer `completed` or `failed` record.
 */
function resolveStatusByEvidence(a: RawSession, b: RawSession): {
  status: SessionStatus;
  winner: RawSession;
} {
  const tsA = parseTs(a.updatedAt);
  const tsB = parseTs(b.updatedAt);

  // Cursor native sessions cannot verify waiting on disk; keep explicit Orca decision/failure
  // unless Cursor has a newer explicit terminal status (completed/failed).
  const cursorSide = a.app === "cursor" && a.surface !== "orca" ? a : b.app === "cursor" && b.surface !== "orca" ? b : null;
  const orcaSide = cursorSide === a ? b : cursorSide === b ? a : null;
  if (cursorSide && orcaSide) {
    if (isTerminalStatus(cursorSide.status) && parseTs(cursorSide.updatedAt) > parseTs(orcaSide.updatedAt) + FRESH_TOLERANCE_MS) {
      return { status: cursorSide.status, winner: cursorSide };
    }
    if (orcaSide.status === "needs_decision" || orcaSide.status === "failed") {
      return { status: orcaSide.status, winner: orcaSide };
    }
    if (orcaSide.status === "running" && parseTs(orcaSide.updatedAt) >= parseTs(cursorSide.updatedAt) - FRESH_TOLERANCE_MS) {
      return { status: "running", winner: orcaSide };
    }
    if (orcaSide.status === "completed" && parseTs(orcaSide.updatedAt) > parseTs(cursorSide.updatedAt) + FRESH_TOLERANCE_MS) {
      return { status: "completed", winner: orcaSide };
    }
    return { status: cursorSide.status, winner: cursorSide };
  }

  // Clearly newer evidence wins (prevents stale running/waiting from overriding newer completed/failed)
  if (Math.abs(tsA - tsB) > FRESH_TOLERANCE_MS) {
    const newer = tsA >= tsB ? a : b;
    const older = newer === a ? b : a;
    if (newer.status !== "wait_unverifiable") {
      return { status: newer.status, winner: newer };
    }
    if (older.status === "needs_decision" || isTerminalStatus(older.status)) {
      return { status: older.status, winner: older };
    }
    return { status: newer.status, winner: newer };
  }

  if (STATUS_PRIORITY[a.status] >= STATUS_PRIORITY[b.status]) {
    return { status: a.status, winner: a };
  }
  return { status: b.status, winner: b };
}

function dedupKey(provider: AppId, nativeId: string): string {
  return `${provider}:${nativeId}`;
}

function collectAliases(base: RawSession, incoming: RawSession): string[] {
  const set = new Set<string>();
  const add = (id?: string) => {
    if (id && id !== base.id) set.add(id);
  };
  for (const a of base.aliases ?? []) add(a);
  for (const a of incoming.aliases ?? []) add(a);
  add(incoming.id);
  if (incoming.orcaSessionId) add(`orca:${incoming.orcaSessionId}`);
  if (base.orcaSessionId) add(`orca:${base.orcaSessionId}`);
  if (incoming.nativeId) add(`${incoming.app}:${incoming.nativeId}`);
  if (base.nativeId) add(`${base.app}:${base.nativeId}`);
  for (const h of [...(base.providerHandles ?? []), ...(incoming.providerHandles ?? [])]) {
    add(`${h.provider}:${h.nativeId}`);
  }
  return [...set];
}

function mergeTwoSessions(base: RawSession, incoming: RawSession, reasonTag: string): RawSession {
  const { status: combinedStatus, winner } = resolveStatusByEvidence(base, incoming);
  const other = winner === base ? incoming : base;

  const waiting = isWaitingStatus(combinedStatus);
  const questionText = waiting
    ? (isWaitingStatus(winner.status) ? winner.questionText : undefined) ??
      (isWaitingStatus(other.status) ? other.questionText : undefined)
    : undefined;
  const questionOptions = waiting
    ? (isWaitingStatus(winner.status) ? winner.questionOptions : undefined) ??
      (isWaitingStatus(other.status) ? other.questionOptions : undefined)
    : undefined;

  const updatedAt = parseTs(incoming.updatedAt) > parseTs(base.updatedAt)
    ? incoming.updatedAt
    : base.updatedAt;
  const createdAt = parseTs(incoming.createdAt) < parseTs(base.createdAt) && parseTs(incoming.createdAt) > 0
    ? incoming.createdAt
    : base.createdAt;

  const preferBaseRepo = Boolean(base.repo && base.repo !== "orca" && base.repo !== "local");
  const preferBaseRepoKey = Boolean(base.repoKey && base.repoKey !== "orca" && base.repoKey !== "local");

  const mergedHandles = [...(base.providerHandles ?? [])];
  for (const h of incoming.providerHandles ?? []) {
    if (!mergedHandles.some((e) => e.provider === h.provider && e.nativeId === h.nativeId)) {
      mergedHandles.push(h);
    }
  }

  // Prefer the richer openTarget: direct > app_only, keeping Orca direct handle when present
  const pickOpenTarget = () => {
    const a = base.openTarget;
    const b = incoming.openTarget;
    if (!a) return b;
    if (!b) return a;
    if (a.openScope !== "app_only" && b.openScope === "app_only") return a;
    if (b.openScope !== "app_only" && a.openScope === "app_only") return b;
    return a;
  };

  const nowWork = waiting && questionText
    ? questionText
    : (winner.nowWork || other.nowWork || base.nowWork);
  const detailSummary = waiting && questionText
    ? questionText
    : (winner.detailSummary || other.detailSummary || base.detailSummary);

  const evidence = base.evidence.includes(reasonTag)
    ? base.evidence
    : `${base.evidence} · ${reasonTag}`;

  const aliases = collectAliases(base, incoming);

  // When merging a newer native session in a providerHandleChain, adopt the latest nativeId as active handle
  const activeNativeId =
    base.surface === "orca" && incoming.surface !== "orca"
      ? (parseTs(incoming.updatedAt) >= parseTs(base.updatedAt) ? incoming.nativeId : base.nativeId || incoming.nativeId)
      : base.nativeId;

  return {
    ...base,
    // Keep canonical base.id stable; preserve all absorbed IDs in `aliases` so prior
    // overrides and open detail URLs (`?sel=<alias>`) continue to resolve seamlessly.
    ...(aliases.length > 0 ? { aliases } : {}),
    nativeId: activeNativeId,
    orcaSessionId: base.orcaSessionId ?? incoming.orcaSessionId,
    orcaItemUid: base.orcaItemUid ?? incoming.orcaItemUid,
    orcaItemId: base.orcaItemId ?? incoming.orcaItemId,
    orcaDispatchId: base.orcaDispatchId ?? incoming.orcaDispatchId,
    orcaBotId: base.orcaBotId ?? incoming.orcaBotId,
    orcaBotName: base.orcaBotName ?? incoming.orcaBotName,
    orcaChatId: base.orcaChatId ?? incoming.orcaChatId,
    orcaTerminalHandle: base.orcaTerminalHandle ?? incoming.orcaTerminalHandle,
    parentNativeId: base.parentNativeId ?? incoming.parentNativeId,
    parentDispatchId: base.parentDispatchId ?? incoming.parentDispatchId,
    isSubagent: base.isSubagent || incoming.isSubagent,
    providerHandles: mergedHandles.length > 0 ? mergedHandles : undefined,
    status: combinedStatus,
    statusReason: winner.statusReason ?? other.statusReason,
    waitEvidence: waiting ? (winner.waitEvidence ?? other.waitEvidence) : "none",
    questionText,
    questionOptions,
    nowWork,
    detailSummary,
    cwd: base.cwd ?? incoming.cwd,
    repo: preferBaseRepo ? base.repo : (incoming.repo ?? base.repo),
    repoKey: preferBaseRepoKey ? base.repoKey : (incoming.repoKey ?? base.repoKey),
    repoHost: base.repoHost ?? incoming.repoHost,
    branch: (base.branch && base.branch !== "main" ? base.branch : incoming.branch) ?? base.branch,
    pr: base.pr ?? incoming.pr,
    prRef: base.prRef ?? incoming.prRef,
    files: (incoming.files?.length ? incoming.files : base.files),
    turns: (incoming.turns?.length ? incoming.turns : base.turns),
    result: winner.result ?? other.result,
    createdAt,
    updatedAt,
    evidence,
    openTarget: pickOpenTarget(),
    limitationNote: base.limitationNote ?? incoming.limitationNote,
  };
}

function candidateNativeKeys(os: RawSession): string[] {
  const keys: string[] = [];
  for (const handle of os.providerHandles ?? []) {
    const k = dedupKey(handle.provider, handle.nativeId);
    if (!keys.includes(k)) keys.push(k);
  }
  if (os.nativeId && os.nativeId !== os.orcaSessionId) {
    const k = dedupKey(os.app, os.nativeId);
    if (!keys.includes(k)) keys.push(k);
  }
  return keys;
}

/**
 * Check #7 + P2-6 + B-1: Canonical deduplication across Orca records (`providerHandleChain`)
 * and native app sessions (Claude `sessionId`, Codex `threadId`, Cursor ACP `nativeId`,
 * Antigravity `conversation_id`).
 *
 * Guarantees:
 * 1. Multiple Orca records pointing to the same native ID collapse into ONE canonical session.
 * 2. When a single `providerHandleChain` references multiple native handles (e.g. rotated/resumed
 *    handles) and multiple native records exist on disk, ALL of them are consumed and merged into
 *    the single canonical session (ordered chronologically so the latest handle is active).
 * 3. Every absorbed ID (standalone native ID, duplicate Orca ID, handle key) is recorded in
 *    `aliases[]` so manual overrides, alerts, and open `?sel=<id>` URLs survive wrapper arrival.
 */
export function deduplicateSessions(allSessions: RawSession[]): RawSession[] {
  const orcaSessions: RawSession[] = [];
  const nativeSessions: RawSession[] = [];

  for (const s of allSessions) {
    if (s.surface === "orca" || s.orcaSessionId) {
      orcaSessions.push(s);
    } else {
      nativeSessions.push(s);
    }
  }

  // Deterministic ordering for Orca records so canonical ID stays stable across polls:
  // prefer records with Item/Dispatch linkage, then earliest creation, then lexicographical id.
  orcaSessions.sort((a, b) => {
    const linkA = a.orcaItemUid || a.orcaDispatchId ? 0 : 1;
    const linkB = b.orcaItemUid || b.orcaDispatchId ? 0 : 1;
    if (linkA !== linkB) return linkA - linkB;
    const cDiff = parseTs(a.createdAt) - parseTs(b.createdAt);
    if (cDiff !== 0) return cDiff;
    return a.id.localeCompare(b.id);
  });

  // Index native sessions by `${app}:${nativeId}`
  const nativeByKey = new Map<string, RawSession>();
  for (const ns of nativeSessions) {
    const key = dedupKey(ns.app, ns.nativeId);
    const existing = nativeByKey.get(key);
    if (!existing) {
      nativeByKey.set(key, ns);
    } else {
      nativeByKey.set(key, mergeTwoSessions(existing, ns, "중복 로컬 레코드 통합"));
    }
  }

  const consumedNativeKeys = new Set<string>();
  const canonicalByNativeKey = new Map<string, number>();
  const canonicalByOrcaId = new Map<string, number>();
  const merged: RawSession[] = [];

  const absorbMatchingNatives = (targetIdx: number, keys: string[]) => {
    const matched: Array<{ key: string; session: RawSession }> = [];
    for (const k of keys) {
      if (consumedNativeKeys.has(k)) continue;
      const candidate = nativeByKey.get(k);
      if (candidate) {
        consumedNativeKeys.add(k);
        matched.push({ key: k, session: candidate });
      }
    }
    // Merge older historical handles first, then the newest active handle last so
    // active status/summary/nativeId reflect the latest valid handle in the chain.
    matched.sort((a, b) => parseTs(a.session.updatedAt) - parseTs(b.session.updatedAt));
    for (const { key, session: ns } of matched) {
      merged[targetIdx] = mergeTwoSessions(
        merged[targetIdx],
        ns,
        `로컬 원본 ID ${ns.app}:${ns.nativeId.slice(0, 10)} 통합`,
      );
      canonicalByNativeKey.set(key, targetIdx);
    }
  };

  for (const os of orcaSessions) {
    const keys = candidateNativeKeys(os);

    // Check if an earlier Orca record already created a canonical session for this native key or orcaSessionId
    let existingIdx: number | undefined;
    if (os.orcaSessionId && canonicalByOrcaId.has(os.orcaSessionId)) {
      existingIdx = canonicalByOrcaId.get(os.orcaSessionId);
    }
    if (existingIdx === undefined) {
      for (const k of keys) {
        if (canonicalByNativeKey.has(k)) {
          existingIdx = canonicalByNativeKey.get(k);
          break;
        }
      }
    }

    if (existingIdx !== undefined) {
      merged[existingIdx] = mergeTwoSessions(merged[existingIdx], os, "Orca 중복 레코드 통합");
      absorbMatchingNatives(existingIdx, keys);
      if (os.orcaSessionId) canonicalByOrcaId.set(os.orcaSessionId, existingIdx);
      for (const k of keys) canonicalByNativeKey.set(k, existingIdx);
      continue;
    }

    const idx = merged.length;
    const baseAliases = new Set<string>(os.aliases ?? []);
    for (const k of keys) {
      if (k !== os.id) baseAliases.add(k);
    }
    merged.push(baseAliases.size > 0 ? { ...os, aliases: [...baseAliases] } : os);
    absorbMatchingNatives(idx, keys);
    if (os.orcaSessionId) canonicalByOrcaId.set(os.orcaSessionId, idx);
    for (const k of keys) canonicalByNativeKey.set(k, idx);
  }

  for (const [key, ns] of nativeByKey.entries()) {
    if (consumedNativeKeys.has(key)) continue;
    merged.push(ns);
  }

  return merged;
}
