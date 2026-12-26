import { existsSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { querySqliteReadOnlyDetailed } from "../sqlite-ro";
import type { CollectorBundle, HookEventRecord, RawSession, SessionStatus, SessionSurface } from "../types";
import {
  extractPrFromText,
  extractPrRef,
  looksLikePlainTextQuestion,
  normalizeTimestamp,
  parseJsonLines,
  readFileTail,
  resolveRepoInfo,
  truncateText,
} from "../util";

export type AntigravityCollectorOptions = {
  homeDir?: string;
  hookEvents?: HookEventRecord[];
  maxOrcaAgyFolders?: number;
};

type AgyStore = {
  rootDir: string;
  dbPath: string;
  surface: SessionSurface;
};

function parseFirstWorkspaceCwd(rawUris: unknown): string | undefined {
  if (typeof rawUris !== "string" || !rawUris.trim()) return undefined;
  const trimmed = rawUris.trim();
  const candidates: string[] = [];
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        for (const item of arr) if (typeof item === "string") candidates.push(item);
      }
    } catch {
      // Fall back to plain string.
    }
  } else {
    candidates.push(...trimmed.split(/[\s,]+/));
  }
  for (const uri of candidates) {
    if (uri.startsWith("file://")) {
      try {
        return decodeURIComponent(new URL(uri).pathname);
      } catch {
        return uri.slice(7);
      }
    }
    if (uri.startsWith("/")) return uri;
  }
  return undefined;
}

function inspectAgyTranscriptTail(records: Array<Record<string, unknown>>): {
  pendingAskQuestion?: { text: string; options?: string[] };
  failed: boolean;
  lastText?: string;
} {
  let pendingAskQuestion: { text: string; options?: string[] } | undefined;
  let failed = false;
  let lastText: string | undefined;

  const last = records[records.length - 1];
  if (!last) return { failed: false };

  const status = String(last.status ?? "").toUpperCase();
  if (status === "ERROR" || status === "CANCELED" || status === "CANCELLED") {
    failed = true;
  }
  if (typeof last.text === "string" && last.text.trim()) lastText = last.text.trim();
  if (typeof last.response === "string" && last.response.trim()) lastText = last.response.trim();

  if (String(last.type ?? "") === "PLANNER_RESPONSE" && Array.isArray(last.tool_calls)) {
    for (const tc of last.tool_calls as Array<Record<string, unknown>>) {
      if (tc?.name === "ask_question") {
        const args = (tc.args ?? {}) as Record<string, unknown>;
        const qs = Array.isArray(args.questions) ? (args.questions as Array<Record<string, unknown>>) : [];
        const first = qs[0];
        const qText = typeof first?.question === "string"
          ? truncateText(first.question, 240)
          : "Antigravity가 구조화된 질문 응답을 기다리고 있습니다.";
        const opts = Array.isArray(first?.options)
          ? first.options.map((o) => String(o ?? "")).filter(Boolean)
          : undefined;
        pendingAskQuestion = { text: qText, options: opts };
      }
    }
  }

  return { pendingAskQuestion, failed, lastText };
}

async function discoverAntigravityStores(home: string, maxOrcaFolders: number): Promise<AgyStore[]> {
  const stores: AgyStore[] = [];
  const desktopRoot = join(home, ".gemini", "antigravity");
  const desktopDb = join(desktopRoot, "conversation_summaries.db");
  if (existsSync(desktopDb)) stores.push({ rootDir: desktopRoot, dbPath: desktopDb, surface: "desktop" });

  const cliRoot = join(home, ".gemini", "antigravity-cli");
  const cliDb = join(cliRoot, "conversation_summaries.db");
  if (existsSync(cliDb)) stores.push({ rootDir: cliRoot, dbPath: cliDb, surface: "cli" });

  // Orca-embedded agy-sessions: stat folders and take only most recently modified top N
  const orcaAgyRoot = join(home, "Library", "Application Support", "orca", "agy-sessions");
  if (existsSync(orcaAgyRoot)) {
    try {
      const dirs = await readdir(orcaAgyRoot, { withFileTypes: true });
      const withMtime: Array<{ dir: string; db: string; mtimeMs: number }> = [];
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const folder = join(orcaAgyRoot, d.name);
        const db = join(folder, "conversation_summaries.db");
        if (!existsSync(db)) continue;
        try {
          const info = await stat(db);
          withMtime.push({ dir: folder, db, mtimeMs: info.mtimeMs });
        } catch {
          // Ignore disappeared db.
        }
      }
      withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of withMtime.slice(0, maxOrcaFolders)) {
        stores.push({ rootDir: item.dir, dbPath: item.db, surface: "orca-embedded" });
      }
    } catch {
      // Ignore unreadable orca agy-sessions dir.
    }
  }
  return stores;
}

export async function resolveBoundedTranscriptPath(
  rootDir: string,
  convId: string,
): Promise<string | null> {
  if (!convId || /[\/\\]/.test(convId) || convId === "." || convId === ".." || convId.includes("..")) {
    return null;
  }
  const brainDir = join(rootDir, "brain");
  if (!existsSync(brainDir)) return null;
  const candidate = resolve(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
  if (!existsSync(candidate)) return null;
  try {
    const [realBrain, realTarget] = await Promise.all([realpath(brainDir), realpath(candidate)]);
    const prefix = realBrain.endsWith(sep) ? realBrain : `${realBrain}${sep}`;
    if (!realTarget.startsWith(prefix)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

export async function collectAntigravity(options: AntigravityCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const stores = await discoverAntigravityStores(home, options.maxOrcaAgyFolders ?? 18);

  if (stores.length === 0) {
    return {
      app: "antigravity",
      detected: false,
      readMode: "ro",
      limitationNote: "단독 Antigravity의 일반 명령(run_command) 승인 대기는 디스크상 실행 중과 구분할 수 없습니다(ask_question 질문 대기만 RO 판별).",
      sessions: [],
      durationMs: Date.now() - started,
    };
  }

  const latestHookByConv = new Map<string, HookEventRecord>();
  for (const ev of options.hookEvents ?? []) {
    if (ev.app !== "antigravity") continue;
    const id = ev.conversationId ?? ev.sessionId;
    if (!id) continue;
    const prev = latestHookByConv.get(id);
    if (!prev || (Date.parse(ev.receivedAt) || 0) >= (Date.parse(prev.receivedAt) || 0)) {
      latestHookByConv.set(id, ev);
    }
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const sessions: RawSession[] = [];
  const seenIds = new Set<string>();

  for (const store of stores) {
    const res = querySqliteReadOnlyDetailed(
      store.dbPath,
      `SELECT conversation_id, title, status, not_fully_idle, killed,
              workspace_uris, parent_conversation_id, nesting_depth, last_modified_time
       FROM conversation_summaries
       ORDER BY last_modified_time DESC
       LIMIT 30`,
    );
    if (!res.ok) {
      errors.push(`conversation_summaries.db 조회 실패(${res.code})`);
      continue;
    }
    if (res.warning) warnings.push(res.warning);

    for (const row of res.rows) {
      const convId = String(row.conversation_id ?? "");
      if (!convId || seenIds.has(convId)) continue;
      seenIds.add(convId);

      const rawStatus = String(row.status ?? "");
      const isRunningDb = rawStatus === "CASCADE_RUN_STATUS_RUNNING" || Number(row.not_fully_idle ?? 0) === 1;
      const killed = Number(row.killed ?? 0) === 1;
      const parentId = typeof row.parent_conversation_id === "string" && row.parent_conversation_id
        ? row.parent_conversation_id
        : undefined;
      const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : parentId ? 1 : 0;
      const updatedAt = normalizeTimestamp(row.last_modified_time);
      const dbUpdatedTs = Date.parse(updatedAt) || 0;

      let status: SessionStatus = killed ? "failed" : isRunningDb ? "running" : "completed";
      let questionText: string | undefined;
      let questionOptions: string[] | undefined;
      let waitEvidence: RawSession["waitEvidence"] = "none";
      let lastText: string | undefined;
      let transcriptMtimeTs = 0;

      // Bounded realpath transcript lookup (blocks `..` and symlink escape outside `<root>/brain`)
      if (isRunningDb && !killed) {
        const transcriptPath = await resolveBoundedTranscriptPath(store.rootDir, convId);
        if (transcriptPath) {
          try {
            transcriptMtimeTs = (await stat(transcriptPath)).mtimeMs;
          } catch {
            // Ignore stat race.
          }
          const tail = inspectAgyTranscriptTail(parseJsonLines(await readFileTail(transcriptPath, 49_152)));
          lastText = tail.lastText;
          if (tail.pendingAskQuestion) {
            status = "needs_decision";
            waitEvidence = "file";
            questionText = tail.pendingAskQuestion.text;
            questionOptions = tail.pendingAskQuestion.options;
          } else if (tail.failed) {
            status = "failed";
          }
        }
      }

      // Only apply ask_question hook when conversation is still running AND hook is fresh vs DB/transcript activity
      const hook = latestHookByConv.get(convId);
      const hookTs = hook ? Date.parse(hook.receivedAt) || 0 : 0;
      const latestActivityTs = Math.max(dbUpdatedTs, transcriptMtimeTs);
      const hookFresh =
        Boolean(hook && hook.event === "PreToolUse" && hook.toolName === "ask_question") &&
        isRunningDb &&
        !killed &&
        status !== "failed" &&
        hookTs >= latestActivityTs - 2000;

      if (hookFresh && hook) {
        status = "needs_decision";
        waitEvidence = "hook";
        questionText = hook.message ? truncateText(hook.message, 240) : "Antigravity 질문 응답 대기 중";
      } else if (status === "completed" && looksLikePlainTextQuestion(lastText)) {
        status = "needs_reply_check";
        waitEvidence = "prompt-text";
        questionText = truncateText(lastText ?? "", 240);
      }

      const cwd = parseFirstWorkspaceCwd(row.workspace_uris);
      const repoInfo = await resolveRepoInfo(cwd);
      const title = truncateText(String(row.title ?? `Antigravity 대화 ${convId.slice(0, 8)}`), 140);
      const resumeCmd = `agy -r ${convId}`;
      const pr = extractPrFromText(title);
      const prRef = extractPrRef(title, repoInfo.repoKey, repoInfo.repoHost);
      const limitationNote =
        store.surface !== "orca-embedded" && status === "running"
          ? "단독 Antigravity에서는 일반 명령 승인 대기와 실행 중 상태를 디스크에서 구분할 수 없습니다."
          : undefined;

      const openTarget: RawSession["openTarget"] =
        store.surface === "cli"
          ? {
              kind: "terminal",
              cli: "agy",
              sessionId: convId,
              cwd,
              resumeCmd,
              openScope: "direct",
              label: `새 터미널에서 이어 열기 (${resumeCmd})`,
            }
          : store.surface === "orca-embedded"
            ? {
                kind: "orca",
                worktreePath: cwd,
                openScope: "app_only",
                label: "Orca 앱 열기 (워커는 앱에서 직접 선택)",
              }
            : {
                kind: "desktop",
                app: "Antigravity",
                cwd,
                title,
                openScope: "app_only",
                label: "Antigravity 열고 대화 제목 복사",
              };

      sessions.push({
        id: `antigravity:${convId}`,
        app: "antigravity",
        surface: store.surface,
        nativeId: convId,
        parentNativeId: parentId,
        isSubagent: Boolean(parentId || depth > 0),
        title,
        role: parentId || depth > 0 ? "하위 에이전트" : store.surface === "orca-embedded" ? "Orca 내장 워커" : "단독 세션",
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
        branch: repoInfo.branch,
        pr,
        ...(prRef ? { prRef } : {}),
        createdAt: updatedAt,
        updatedAt,
        evidence: `원본 ID antigravity:${convId.slice(0, 12)} (${store.surface})${waitEvidence !== "none" ? ` · 근거:${waitEvidence}` : ""}`,
        openTarget,
        limitationNote,
      });
    }
  }

  return {
    app: "antigravity",
    detected: true,
    readMode: latestHookByConv.size > 0 ? "ro+hooks" : "ro",
    ...(errors.length > 0 ? { error: errors.join(" / ") } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" / ") } : {}),
    limitationNote: "단독 Antigravity의 일반 명령(run_command) 승인 대기는 디스크상 실행 중과 구분할 수 없습니다(ask_question 질문 대기만 RO 판별).",
    sessions,
    durationMs: Date.now() - started,
  };
}
