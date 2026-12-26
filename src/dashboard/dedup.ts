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

function mergeStatus(orcaSession: RawSession, nativeSession: RawSession): SessionStatus {
  // Cursor never claims verified waiting even if wrapped, unless Orca itself has an explicit hook/decision gate.
  if (nativeSession.app === "cursor" && orcaSession.status !== "needs_decision" && orcaSession.status !== "failed") {
    return orcaSession.status === "running" ? "running" : nativeSession.status;
  }
  return STATUS_PRIORITY[orcaSession.status] >= STATUS_PRIORITY[nativeSession.status]
    ? orcaSession.status
    : nativeSession.status;
}

function dedupKey(provider: AppId, nativeId: string): string {
  return `${provider}:${nativeId}`;
}

/**
 * Check #7: 1:1 deduplication between Orca sessions (`providerHandleChain`) and
 * native app sessions (Claude `sessionId`, Codex `threadId`, Cursor ACP `nativeId`,
 * Antigravity `conversation_id`).
 *
 * Guarantees each underlying session appears once (preventing double cards and
 * duplicate OS notifications) while preserving Orca handoff/dispatch metadata AND
 * richer native details (question text, turns, files, subagent parent keys).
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

  // Index native sessions by `${app}:${nativeId}`
  const nativeByKey = new Map<string, RawSession>();
  for (const ns of nativeSessions) {
    // Cursor Desktop state.vscdb composerIds never overlap Orca ACP nativeIds; only merge same provider+id
    const key = dedupKey(ns.app, ns.nativeId);
    const existing = nativeByKey.get(key);
    if (!existing || Date.parse(ns.updatedAt) > Date.parse(existing.updatedAt)) {
      nativeByKey.set(key, ns);
    }
  }

  const consumedNativeKeys = new Set<string>();
  const merged: RawSession[] = [];

  for (const os of orcaSessions) {
    let matchedNative: RawSession | undefined;
    let matchedKey: string | undefined;

    for (const handle of os.providerHandles ?? []) {
      const k = dedupKey(handle.provider, handle.nativeId);
      const candidate = nativeByKey.get(k);
      if (candidate) {
        matchedNative = candidate;
        matchedKey = k;
        break;
      }
    }
    if (!matchedNative && os.nativeId && os.nativeId !== os.orcaSessionId) {
      const k = dedupKey(os.app, os.nativeId);
      const candidate = nativeByKey.get(k);
      if (candidate) {
        matchedNative = candidate;
        matchedKey = k;
      }
    }

    if (matchedNative && matchedKey) {
      consumedNativeKeys.add(matchedKey);
      const combinedStatus = mergeStatus(os, matchedNative);
      const questionText = os.questionText ?? matchedNative.questionText;
      const questionOptions = os.questionOptions ?? matchedNative.questionOptions;
      const updatedAt = Date.parse(matchedNative.updatedAt) > Date.parse(os.updatedAt)
        ? matchedNative.updatedAt
        : os.updatedAt;
      const createdAt = Date.parse(matchedNative.createdAt) < Date.parse(os.createdAt)
        ? matchedNative.createdAt
        : os.createdAt;

      merged.push({
        ...os,
        nativeId: matchedNative.nativeId,
        status: combinedStatus,
        questionText,
        questionOptions,
        nowWork: questionText ?? (matchedNative.nowWork || os.nowWork),
        detailSummary: questionText ?? (matchedNative.detailSummary || os.detailSummary),
        cwd: os.cwd ?? matchedNative.cwd,
        repo: os.repo && os.repo !== "orca" && os.repo !== "local" ? os.repo : (matchedNative.repo ?? os.repo),
        repoKey: os.repoKey && os.repoKey !== "orca" && os.repoKey !== "local" ? os.repoKey : (matchedNative.repoKey ?? os.repoKey),
        branch: os.branch ?? matchedNative.branch,
        pr: os.pr ?? matchedNative.pr,
        files: matchedNative.files ?? os.files,
        turns: matchedNative.turns ?? os.turns,
        result: matchedNative.result ?? os.result,
        createdAt,
        updatedAt,
        evidence: `${os.evidence} · 로컬 원본 ID ${matchedNative.app}:${matchedNative.nativeId.slice(0, 10)} 통합`,
        // Keep Orca direct openTarget since Orca supports direct session switching
        openTarget: os.openTarget ?? matchedNative.openTarget,
        limitationNote: os.limitationNote ?? matchedNative.limitationNote,
      });
    } else {
      merged.push(os);
    }
  }

  for (const [key, ns] of nativeByKey.entries()) {
    if (consumedNativeKeys.has(key)) continue;
    merged.push(ns);
  }

  return merged;
}
