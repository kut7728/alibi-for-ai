import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { querySqliteReadOnlyDetailed } from "../sqlite-ro";
import type { CollectorBundle, HookEventRecord, RawSession, SessionStatus, SessionTurn } from "../types";
import {
  extractPrFromText,
  extractPrRef,
  looksLikePlainTextQuestion,
  normalizeTimestamp,
  resolveRepoInfo,
  truncateText,
} from "../util";

export type CodexCollectorOptions = {
  homeDir?: string;
  hookEvents?: HookEventRecord[];
  limit?: number;
};

type ParsedQuestions = {
  text: string;
  options?: string[];
};

function extractQuestionsFromItemJson(rawJson: unknown): ParsedQuestions | null {
  if (typeof rawJson !== "string" || !rawJson) return null;
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const questions = Array.isArray(parsed.questions) ? (parsed.questions as Array<Record<string, unknown>>) : [];
    if (questions.length === 0) return null;
    const first = questions[0];
    const title = String(first?.title ?? first?.question ?? first?.prompt ?? "").trim();
    const options = Array.isArray(first?.options)
      ? first.options
          .map((o) => (typeof o === "string" ? o : typeof (o as Record<string, unknown>)?.label === "string" ? String((o as Record<string, unknown>).label) : ""))
          .filter(Boolean)
      : undefined;
    return {
      text: title ? truncateText(title, 240) : "Codex가 구조화된 질문 응답을 기다리고 있습니다.",
      options: options && options.length > 0 ? options : undefined,
    };
  } catch {
    return null;
  }
}

function extractAgentTextFromItemJson(rawJson: unknown): string {
  if (typeof rawJson !== "string" || !rawJson) return "";
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text.trim();
    if (Array.isArray(parsed.content)) {
      return (parsed.content as Array<Record<string, unknown>>)
        .map((c) => (typeof c?.text === "string" ? c.text : ""))
        .filter(Boolean)
        .join(" ")
        .trim();
    }
    return "";
  } catch {
    return "";
  }
}

function parseCodexSource(rawSource: unknown): {
  surface: RawSession["surface"];
  parentThreadId?: string;
  agentNickname?: string;
  isSubagent: boolean;
} {
  const str = String(rawSource ?? "").trim();
  if (!str) return { surface: "cli", isSubagent: false };
  if (str.startsWith("{")) {
    try {
      const parsed = JSON.parse(str) as Record<string, unknown>;
      const spawn = (parsed.subagent as Record<string, unknown> | undefined)?.thread_spawn as
        | Record<string, unknown>
        | undefined;
      if (spawn) {
        return {
          surface: "cli",
          parentThreadId: typeof spawn.parent_thread_id === "string" ? spawn.parent_thread_id : undefined,
          agentNickname: typeof spawn.agent_nickname === "string" ? spawn.agent_nickname : undefined,
          isSubagent: true,
        };
      }
    } catch {
      // Fall through to string checks.
    }
  }
  const lower = str.toLowerCase();
  if (lower.includes("vscode") || lower.includes("cursor")) return { surface: "ide", isSubagent: false };
  if (lower.includes("desktop") || lower.includes("app")) return { surface: "desktop", isSubagent: false };
  return { surface: "cli", isSubagent: false };
}

export async function collectCodex(options: CodexCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const codexDir = join(home, ".codex");
  const stateDb = join(codexDir, "state_5.sqlite");
  const historyDb = join(codexDir, "thread_history_1.sqlite");
  const detected = existsSync(stateDb) || existsSync(codexDir);

  if (!detected || !existsSync(stateDb)) {
    return {
      app: "codex",
      detected,
      readMode: "ro",
      limitationNote: "실시간 권한 승인 대기(waitingOnApproval)는 설정의 옵트인 훅(~/.codex/hooks.json) 연결 시 감지됩니다.",
      sessions: [],
      durationMs: Date.now() - started,
    };
  }

  const latestHookBySession = new Map<string, HookEventRecord>();
  for (const ev of options.hookEvents ?? []) {
    if (ev.app !== "codex" || !ev.sessionId) continue;
    const prev = latestHookBySession.get(ev.sessionId);
    if (!prev || (Date.parse(ev.receivedAt) || 0) >= (Date.parse(prev.receivedAt) || 0)) {
      latestHookBySession.set(ev.sessionId, ev);
    }
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const limit = options.limit ?? 50;
  const threadsRes = querySqliteReadOnlyDetailed(
    stateDb,
    `SELECT id, cwd, git_branch, git_origin_url, title, source, created_at, updated_at, rollout_path
     FROM threads
     WHERE archived = 0
     ORDER BY updated_at DESC
     LIMIT ?`,
    [limit],
  );
  if (!threadsRes.ok) errors.push(`state_5.sqlite 조회 실패(${threadsRes.code}): ${threadsRes.error}`);
  else if (threadsRes.warning) warnings.push(threadsRes.warning);
  const threadRows = threadsRes.rows;

  // Subagent spawn edges from state_5.sqlite
  const parentByChild = new Map<string, string>();
  const edgeRes = querySqliteReadOnlyDetailed(
    stateDb,
    `SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges ORDER BY rowid DESC LIMIT 200`,
  );
  for (const row of edgeRes.rows) {
    const parent = String(row.parent_thread_id ?? "");
    const child = String(row.child_thread_id ?? "");
    if (parent && child) parentByChild.set(child, parent);
  }

  // Targeted indexed query into large thread_history_1.sqlite (NEVER full-scan or copy!)
  const threadIds = threadRows.map((r) => String(r.id ?? "")).filter(Boolean);
  const latestTurnByThread = new Map<string, { turnId: string; status: string; errorJson?: string; createdAt?: string; completedAt?: string }>();
  const turnsByThread = new Map<string, SessionTurn[]>();
  const unansweredQuestionByThread = new Map<string, ParsedQuestions>();
  const lastAgentTextByThread = new Map<string, string>();

  if (existsSync(historyDb) && threadIds.length > 0) {
    const placeholders = threadIds.map(() => "?").join(",");
    const turnRes = querySqliteReadOnlyDetailed(
      historyDb,
      `SELECT thread_id, turn_id, status, error_json, started_at, completed_at
       FROM thread_turns
       WHERE thread_id IN (${placeholders})
       ORDER BY started_at DESC
       LIMIT 300`,
      threadIds,
    );
    if (!turnRes.ok) errors.push(`thread_history_1.sqlite 조회 실패(${turnRes.code})`);
    else if (turnRes.warning) warnings.push(turnRes.warning);

    const latestTurnIds: string[] = [];
    for (const row of turnRes.rows) {
      const tid = String(row.thread_id ?? "");
      const turnId = String(row.turn_id ?? "");
      if (!tid || !turnId) continue;
      const st = String(row.status ?? "completed");
      if (!latestTurnByThread.has(tid)) {
        latestTurnByThread.set(tid, {
          turnId,
          status: st,
          errorJson: typeof row.error_json === "string" && row.error_json ? row.error_json : undefined,
          createdAt: row.started_at ? normalizeTimestamp(row.started_at) : undefined,
          completedAt: row.completed_at ? normalizeTimestamp(row.completed_at) : undefined,
        });
        latestTurnIds.push(turnId);
      }
      const arr = turnsByThread.get(tid) ?? [];
      if (arr.length < 5) {
        arr.push({
          id: `turn_${turnId.slice(0, 10)}`,
          timeIso: normalizeTimestamp(row.completed_at ?? row.started_at),
          kind: st === "inProgress" ? "running" : st === "failed" || st === "interrupted" ? "failed" : "done",
          kindLabel: st === "inProgress" ? "진행 중" : st === "failed" ? "실패" : st === "interrupted" ? "중단" : "완료",
          title: `턴 ${arr.length + 1}`,
          summary: st === "failed" && typeof row.error_json === "string" ? truncateText(row.error_json, 180) : `상태: ${st}`,
        });
        turnsByThread.set(tid, arr);
      }
    }

    if (latestTurnIds.length > 0) {
      const tPlaceholders = latestTurnIds.map(() => "?").join(",");
      const msgRes = querySqliteReadOnlyDetailed(
        historyDb,
        `SELECT thread_id, turn_id, item_json
         FROM thread_items
         WHERE turn_id IN (${tPlaceholders})
           AND item_type = 'agentMessage'`,
        latestTurnIds,
      );
      for (const row of msgRes.rows) {
        const tid = String(row.thread_id ?? "");
        const turnId = String(row.turn_id ?? "");
        const latest = latestTurnByThread.get(tid);
        if (!latest || latest.turnId !== turnId) continue;
        const parsedQ = extractQuestionsFromItemJson(row.item_json);
        if (parsedQ) unansweredQuestionByThread.set(tid, parsedQ);
        const text = extractAgentTextFromItemJson(row.item_json);
        if (text) lastAgentTextByThread.set(tid, text);
      }
    }
  }

  const sessions: RawSession[] = [];
  for (const row of threadRows) {
    const threadId = String(row.id ?? "");
    if (!threadId) continue;

    const cwd = typeof row.cwd === "string" ? row.cwd : undefined;
    const remote = typeof row.git_origin_url === "string" ? row.git_origin_url : undefined;
    const repoInfo = await resolveRepoInfo(cwd, remote);
    const srcInfo = parseCodexSource(row.source);
    const parentThreadId = parentByChild.get(threadId) ?? srcInfo.parentThreadId;
    const isSubagent = Boolean(parentThreadId || srcInfo.isSubagent);

    const latestTurn = latestTurnByThread.get(threadId);
    const question = unansweredQuestionByThread.get(threadId);
    const lastText = lastAgentTextByThread.get(threadId);
    const hook = latestHookBySession.get(threadId);

    const createdAt = normalizeTimestamp(row.created_at);
    let updatedAt = normalizeTimestamp(row.updated_at);
    const hookTs = hook ? Date.parse(hook.receivedAt) || 0 : 0;
    const turnFinished =
      latestTurn?.status === "completed" ||
      latestTurn?.status === "failed" ||
      latestTurn?.status === "interrupted";
    const latestFinishedTs = Math.max(
      Date.parse(updatedAt) || 0,
      latestTurn?.completedAt ? Date.parse(latestTurn.completedAt) || 0 : 0,
    );
    const turnActivityTs = Math.max(
      latestFinishedTs,
      latestTurn?.createdAt ? Date.parse(latestTurn.createdAt) || 0 : 0,
    );
    // Blocker 3: Keep a PermissionRequest hook active if it arrived STRICTLY AFTER the
    // latest completed/failed/interrupted turn (and no later Stop/Interrupt/PostToolUse hook
    // replaced it in `latestHookBySession`), while still expiring stale hooks older than
    // a completed turn.
    const hookFresh =
      Boolean(hook && hook.event === "PermissionRequest") &&
      (turnFinished ? hookTs > latestFinishedTs : hookTs >= turnActivityTs - 2000);
    if (hookFresh && hook && hookTs > (Date.parse(updatedAt) || 0)) {
      updatedAt = hook.receivedAt;
    }

    let status: SessionStatus = "completed";
    let questionText: string | undefined;
    let questionOptions: string[] | undefined;
    let waitEvidence: RawSession["waitEvidence"] = "none";
    let limitationNote: string | undefined;

    if (hookFresh && hook) {
      status = "needs_decision";
      waitEvidence = "hook";
      questionText = hook.message ? truncateText(hook.message, 240) : "Codex 권한 승인을 기다리고 있습니다.";
    } else if (latestTurn?.status === "completed" && question) {
      status = "needs_decision";
      waitEvidence = "db";
      questionText = question.text;
      questionOptions = question.options;
    } else if (latestTurn?.status === "inProgress") {
      status = "running";
      limitationNote = "Codex 순수 읽기 전용 모드에서는 실행 중 명령과 권한 승인 대기를 구분할 수 없습니다(옵트인 훅으로 보강 가능).";
    } else if (latestTurn?.status === "failed" || latestTurn?.status === "interrupted") {
      status = "failed";
    } else if (looksLikePlainTextQuestion(lastText)) {
      status = "needs_reply_check";
      waitEvidence = "prompt-text";
      questionText = truncateText(lastText ?? "", 240);
    }

    const title = truncateText(String(row.title ?? `Codex 세션 ${threadId.slice(0, 8)}`), 140);
    const branch = typeof row.git_branch === "string" && row.git_branch ? row.git_branch : repoInfo.branch;
    const resumeCmd = `codex resume ${threadId}`;
    const pr = extractPrFromText(title) ?? extractPrFromText(branch);
    const prRef =
      extractPrRef(title, repoInfo.repoKey, repoInfo.repoHost) ??
      extractPrRef(branch, repoInfo.repoKey, repoInfo.repoHost);

    const openTarget: RawSession["openTarget"] =
      srcInfo.surface === "desktop"
        ? {
            kind: "desktop",
            app: "ChatGPT",
            cwd,
            title,
            label: "Codex 열고 대화 제목 복사",
          }
        : srcInfo.surface === "ide"
          ? {
              kind: "desktop",
              app: "Cursor",
              cwd,
              title,
              label: "IDE 열고 대화 제목 복사",
            }
          : {
              kind: "terminal",
              cli: "codex",
              sessionId: threadId,
              cwd,
              resumeCmd,
              label: `새 터미널에서 이어 열기 (${resumeCmd})`,
            };

    const turns = (turnsByThread.get(threadId) ?? []).slice().reverse();
    sessions.push({
      id: `codex:${threadId}`,
      app: "codex",
      surface: srcInfo.surface,
      nativeId: threadId,
      parentNativeId: parentThreadId,
      isSubagent,
      subagentType: srcInfo.agentNickname ?? (isSubagent ? "subagent" : undefined),
      title,
      role: isSubagent ? (srcInfo.agentNickname ?? "하위 에이전트") : "단독 세션",
      nowWork: questionText ?? truncateText(lastText || title, 140),
      detailSummary: questionText ?? truncateText(lastText || title, 320),
      questionText,
      questionOptions,
      status,
      waitEvidence,
      cwd,
      repo: repoInfo.repo,
      repoKey: repoInfo.repoKey,
      repoHost: repoInfo.repoHost,
      branch,
      pr,
      ...(prRef ? { prRef } : {}),
      createdAt,
      updatedAt,
      evidence: `원본 세션 ID codex:${threadId.slice(0, 12)} (${srcInfo.surface})${waitEvidence !== "none" ? ` · 근거:${waitEvidence}` : ""}`,
      turns,
      openTarget,
      limitationNote,
    });
  }

  return {
    app: "codex",
    detected: true,
    readMode: latestHookBySession.size > 0 ? "ro+hooks" : "ro",
    ...(errors.length > 0 ? { error: errors.join(" / ") } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" / ") } : {}),
    limitationNote: "실시간 권한 승인 대기(waitingOnApproval)는 설정의 옵트인 훅(~/.codex/hooks.json) 연결 시 감지됩니다.",
    sessions,
    durationMs: Date.now() - started,
  };
}
