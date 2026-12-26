import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { CollectorBundle, HookEventRecord, RawSession, SessionStatus, SessionTurn } from "../types";
import {
  extractPrFromText,
  extractPrRef,
  isProcessAlive,
  looksLikePlainTextQuestion,
  normalizeTimestamp,
  parseJsonLines,
  readFileTail,
  resolveRepoInfo,
  truncateText,
} from "../util";

export type ClaudeCollectorOptions = {
  homeDir?: string;
  hookEvents?: HookEventRecord[];
  maxRecentFiles?: number;
};

type LiveClaudeSession = {
  pid: number;
  sessionId: string;
  cwd?: string;
  status?: string;
  name?: string;
  entrypoint?: string;
  startedAt?: string;
  updatedAt?: string;
};

async function readLiveClaudeSessions(claudeDir: string): Promise<Map<string, LiveClaudeSession>> {
  const result = new Map<string, LiveClaudeSession>();
  const sessionsDir = join(claudeDir, "sessions");
  if (!existsSync(sessionsDir)) return result;
  try {
    const entries = await readdir(sessionsDir);
    for (const file of entries) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(sessionsDir, file), "utf8");
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const pid = typeof parsed.pid === "number" ? parsed.pid : Number(file.replace(/\.json$/, ""));
        const sessionId = typeof parsed.sessionId === "string" ? parsed.sessionId : "";
        if (!sessionId || !isProcessAlive(pid)) continue;
        result.set(sessionId, {
          pid,
          sessionId,
          cwd: typeof parsed.cwd === "string" ? parsed.cwd : undefined,
          status: typeof parsed.status === "string" ? parsed.status : undefined,
          name: typeof parsed.name === "string" ? parsed.name : undefined,
          entrypoint: typeof parsed.entrypoint === "string" ? parsed.entrypoint : undefined,
          startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : undefined,
          updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined,
        });
      } catch {
        // Ignore malformed session file.
      }
    }
  } catch {
    // Ignore unreadable sessions dir.
  }
  return result;
}

type ParsedJsonlTail = {
  cwd?: string;
  gitBranch?: string;
  title?: string;
  lastUserPrompt?: string;
  lastAssistantText?: string;
  lastStopReason?: string;
  pendingToolUse?: { name: string; input?: Record<string, unknown> };
  hasError: boolean;
  interrupted: boolean;
  createdAt?: string;
  updatedAt?: string;
  turns: SessionTurn[];
};

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n").trim();
}

function analyzeClaudeTail(records: Array<Record<string, unknown>>): ParsedJsonlTail {
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let title: string | undefined;
  let lastUserPrompt: string | undefined;
  let lastAssistantText: string | undefined;
  let lastStopReason: string | undefined;
  let hasError = false;
  let interrupted = false;
  let createdAt: string | undefined;
  let updatedAt: string | undefined;
  const unresolvedToolUses = new Map<string, { name: string; input?: Record<string, unknown> }>();
  const turns: SessionTurn[] = [];

  for (const rec of records) {
    if (typeof rec.cwd === "string" && rec.cwd) cwd = rec.cwd;
    if (typeof rec.gitBranch === "string" && rec.gitBranch) gitBranch = rec.gitBranch;
    const ts = typeof rec.timestamp === "string" ? rec.timestamp : undefined;
    if (ts) {
      if (!createdAt) createdAt = ts;
      updatedAt = ts;
    }

    const type = String(rec.type ?? "");
    if (type === "custom-title" || type === "ai-title") {
      const candidate = rec.customTitle ?? rec.aiTitle ?? rec.title ?? rec.summary;
      if (typeof candidate === "string" && candidate.trim()) title = candidate.trim();
      continue;
    }
    if (type === "last-prompt" && typeof rec.lastPrompt === "string" && rec.lastPrompt.trim()) {
      lastUserPrompt = rec.lastPrompt.trim();
      continue;
    }

    const msg = rec.message as Record<string, unknown> | undefined;
    if (type === "user" || msg?.role === "user") {
      if (rec.interruptedByCancel === true) interrupted = true;
      const content = msg?.content ?? rec.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== "object") continue;
          const b = item as Record<string, unknown>;
          if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
            unresolvedToolUses.delete(b.tool_use_id);
          }
        }
      }
      const text = extractTextFromContent(content);
      if (text) {
        lastUserPrompt = text;
        turns.push({
          id: `u_${turns.length + 1}`,
          timeIso: normalizeTimestamp(ts),
          kind: "user",
          kindLabel: "요청",
          title: truncateText(text, 72),
          summary: truncateText(text, 220),
        });
      }
    } else if (type === "assistant" || msg?.role === "assistant") {
      if (rec.isApiErrorMessage === true) hasError = true;
      if (typeof msg?.stop_reason === "string") lastStopReason = msg.stop_reason;
      const content = msg?.content ?? rec.content;
      const text = extractTextFromContent(content);
      if (text) lastAssistantText = text;
      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== "object") continue;
          const b = item as Record<string, unknown>;
          if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
            unresolvedToolUses.set(b.id, {
              name: b.name,
              input: b.input && typeof b.input === "object" ? (b.input as Record<string, unknown>) : undefined,
            });
          }
        }
      }
      if (text) {
        turns.push({
          id: `a_${turns.length + 1}`,
          timeIso: normalizeTimestamp(ts),
          kind: hasError ? "failed" : "done",
          kindLabel: hasError ? "실패" : "응답",
          title: truncateText(text, 72),
          summary: truncateText(text, 220),
        });
      }
    }
  }

  let pendingToolUse: { name: string; input?: Record<string, unknown> } | undefined;
  for (const val of unresolvedToolUses.values()) {
    pendingToolUse = val;
  }

  return {
    cwd,
    gitBranch,
    title,
    lastUserPrompt,
    lastAssistantText,
    lastStopReason,
    pendingToolUse,
    hasError,
    interrupted,
    createdAt,
    updatedAt,
    turns: turns.slice(-6),
  };
}

function formatAskUserQuestion(input: Record<string, unknown> | undefined): { text: string; options?: string[] } {
  const questions = Array.isArray(input?.questions) ? (input!.questions as Array<Record<string, unknown>>) : [];
  const first = questions[0];
  if (first && typeof first.question === "string") {
    const opts = Array.isArray(first.options)
      ? (first.options as Array<Record<string, unknown>>)
          .map((o) => (typeof o?.label === "string" ? o.label : ""))
          .filter(Boolean)
      : undefined;
    return { text: truncateText(first.question, 240), options: opts };
  }
  return { text: "구조화 질문 응답을 기다리고 있습니다." };
}

function formatToolApprovalPrompt(name: string, input: Record<string, unknown> | undefined): string {
  const cmd = typeof input?.command === "string" ? input.command : typeof input?.file_path === "string" ? input.file_path : "";
  if (cmd) return `${name} 실행 권한 승인 대기: ${truncateText(cmd, 180)}`;
  return `${name} 도구 권한 승인을 기다리고 있습니다.`;
}

async function listRecentJsonlFiles(projectsDir: string, limit: number): Promise<Array<{ path: string; mtimeMs: number; sessionId: string; projectDir: string }>> {
  const candidates: Array<{ path: string; mtimeMs: number; sessionId: string; projectDir: string }> = [];
  if (!existsSync(projectsDir)) return candidates;
  try {
    const projectDirs = await readdir(projectsDir, { withFileTypes: true });
    for (const dirent of projectDirs) {
      if (!dirent.isDirectory()) continue;
      const pDir = join(projectsDir, dirent.name);
      let entries;
      try {
        entries = await readdir(pDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const full = join(pDir, entry.name);
        try {
          const info = await stat(full);
          candidates.push({
            path: full,
            mtimeMs: info.mtimeMs,
            sessionId: basename(entry.name, ".jsonl"),
            projectDir: pDir,
          });
        } catch {
          // Ignore disappeared file.
        }
      }
    }
  } catch {
    // Ignore unreadable dir.
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, limit);
}

export async function collectClaude(options: ClaudeCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const claudeDir = join(home, ".claude");
  const projectsDir = join(claudeDir, "projects");
  const desktopDir = join(home, "Library", "Application Support", "Claude");
  const detected = existsSync(claudeDir) || existsSync(desktopDir);

  if (!detected) {
    return { app: "claude", detected: false, readMode: "ro", sessions: [], durationMs: Date.now() - started };
  }

  const latestHookBySession = new Map<string, HookEventRecord>();
  for (const ev of options.hookEvents ?? []) {
    if (ev.app !== "claude" || !ev.sessionId) continue;
    const prev = latestHookBySession.get(ev.sessionId);
    if (!prev || (Date.parse(ev.receivedAt) || 0) >= (Date.parse(prev.receivedAt) || 0)) {
      latestHookBySession.set(ev.sessionId, ev);
    }
  }

  const isStructuredClaudeWaitHook = (ev: HookEventRecord | undefined): boolean => {
    if (!ev) return false;
    if (ev.event === "PermissionRequest") return true;
    if (ev.event === "Notification") {
      // Only structured permission/elicitation notifications qualify; never generic Notification/idle_prompt
      return ev.notificationType === "permission_prompt" || ev.notificationType === "elicitation_dialog";
    }
    return false;
  };

  const liveMap = await readLiveClaudeSessions(claudeDir);
  const recentFiles = await listRecentJsonlFiles(projectsDir, options.maxRecentFiles ?? 25);
  const sessions: RawSession[] = [];
  const seenIds = new Set<string>();

  for (const file of recentFiles) {
    seenIds.add(file.sessionId);
    const live = liveMap.get(file.sessionId);
    const hook = latestHookBySession.get(file.sessionId);
    const tailText = await readFileTail(file.path, 65_536);
    const records = parseJsonLines(tailText);
    const parsed = analyzeClaudeTail(records);

    const cwd = live?.cwd ?? parsed.cwd;
    const repoInfo = await resolveRepoInfo(cwd);
    const title = truncateText(live?.name ?? parsed.title ?? parsed.lastUserPrompt ?? `Claude 세션 ${file.sessionId.slice(0, 8)}`, 140);

    let status: SessionStatus = "completed";
    let questionText: string | undefined;
    let questionOptions: string[] | undefined;
    let waitEvidence: RawSession["waitEvidence"] = "none";

    // Check whether a structured wait hook is still fresh against live session & JSONL timestamps
    const hookTs = hook ? Date.parse(hook.receivedAt) || 0 : 0;
    const liveTs = live?.updatedAt ? Date.parse(live.updatedAt) || 0 : 0;
    const jsonlTs = parsed.updatedAt ? Date.parse(parsed.updatedAt) || 0 : 0;
    const latestActivityTs = Math.max(liveTs, jsonlTs);
    const hookFresh =
      isStructuredClaudeWaitHook(hook) &&
      (!live || live.status === "waiting") &&
      hookTs >= latestActivityTs - 2000 &&
      !(parsed.lastStopReason === "end_turn" && jsonlTs > hookTs + 2000);

    // Pure RO waiting rules (wait-probe-report.md Section 1 & 2-2) + fresh structured hooks
    if (live?.status === "waiting" && parsed.pendingToolUse) {
      status = "needs_decision";
      waitEvidence = "file";
      if (parsed.pendingToolUse.name === "AskUserQuestion") {
        const formatted = formatAskUserQuestion(parsed.pendingToolUse.input);
        questionText = formatted.text;
        questionOptions = formatted.options;
      } else {
        questionText = formatToolApprovalPrompt(parsed.pendingToolUse.name, parsed.pendingToolUse.input);
      }
    } else if (hookFresh && hook) {
      status = "needs_decision";
      waitEvidence = "hook";
      questionText = hook.message ? truncateText(hook.message, 240) : formatToolApprovalPrompt(hook.toolName ?? "Tool", undefined);
    } else if (live?.status === "busy") {
      status = "running";
    } else if (live?.status === "waiting") {
      status = "needs_decision";
      waitEvidence = "file";
      questionText = "Claude Code가 사용자 응답을 기다리고 있습니다.";
    } else if (parsed.hasError || parsed.interrupted) {
      status = "failed";
    } else if (parsed.lastStopReason === "end_turn" && looksLikePlainTextQuestion(parsed.lastAssistantText)) {
      status = "needs_reply_check";
      waitEvidence = "prompt-text";
      questionText = truncateText(parsed.lastAssistantText ?? "", 240);
    }

    const updatedAt = normalizeTimestamp(live?.updatedAt ?? parsed.updatedAt ?? file.mtimeMs);
    const createdAt = normalizeTimestamp(live?.startedAt ?? parsed.createdAt ?? file.mtimeMs);
    const isOrca = live?.entrypoint === "orca";
    const resumeCmd = `claude --resume ${file.sessionId}`;
    const pr = extractPrFromText(title) ?? extractPrFromText(parsed.gitBranch);
    const prRef =
      extractPrRef(title, repoInfo.repoKey, repoInfo.repoHost) ??
      extractPrRef(parsed.gitBranch, repoInfo.repoKey, repoInfo.repoHost);

    sessions.push({
      id: `claude:${file.sessionId}`,
      app: "claude",
      surface: "cli",
      nativeId: file.sessionId,
      isFromOrcaEntrypoint: isOrca,
      title,
      role: "단독 세션",
      nowWork: questionText ?? truncateText(parsed.lastAssistantText ?? parsed.lastUserPrompt ?? title, 140),
      detailSummary: questionText ?? truncateText(parsed.lastAssistantText ?? parsed.lastUserPrompt ?? title, 320),
      questionText,
      questionOptions,
      status,
      waitEvidence,
      cwd,
      repo: repoInfo.repo,
      repoKey: repoInfo.repoKey,
      repoHost: repoInfo.repoHost,
      branch: parsed.gitBranch ?? repoInfo.branch,
      pr,
      ...(prRef ? { prRef } : {}),
      createdAt,
      updatedAt,
      evidence: `원본 세션 ID claude:${file.sessionId.slice(0, 12)}${live ? ` · PID ${live.pid}(${live.status ?? "live"})` : ""}${waitEvidence !== "none" ? ` · 근거:${waitEvidence}` : ""}`,
      turns: parsed.turns,
      openTarget: {
        kind: "terminal",
        cli: "claude",
        sessionId: file.sessionId,
        cwd,
        resumeCmd,
        openScope: "direct",
        label: `새 터미널에서 이어 열기 (${resumeCmd})`,
      },
    });

    // Subagents under `<projectDir>/<sessionId>/subagents/*.jsonl`
    const subDir = join(file.projectDir, file.sessionId, "subagents");
    if (existsSync(subDir)) {
      try {
        const subEntries = (await readdir(subDir)).filter((n) => n.endsWith(".jsonl")).slice(0, 8);
        for (const subName of subEntries) {
          const subPath = join(subDir, subName);
          const subId = basename(subName, ".jsonl");
          const subStat = await stat(subPath);
          const subTail = analyzeClaudeTail(parseJsonLines(await readFileTail(subPath, 32_768)));
          const subStatus: SessionStatus = subTail.hasError || subTail.interrupted
            ? "failed"
            : Date.now() - subStat.mtimeMs < 45_000 && live?.status === "busy"
              ? "running"
              : "completed";
          sessions.push({
            id: `claude-sub:${file.sessionId}:${subId}`,
            app: "claude",
            surface: "cli",
            nativeId: `${file.sessionId}:${subId}`,
            parentNativeId: file.sessionId,
            isSubagent: true,
            subagentType: "subagent",
            title: truncateText(subTail.title ?? subTail.lastUserPrompt ?? `하위 에이전트 ${subId.slice(0, 8)}`, 120),
            role: "하위 에이전트",
            nowWork: truncateText(subTail.lastAssistantText ?? subTail.lastUserPrompt ?? `서브에이전트 ${subId.slice(0, 8)}`, 140),
            detailSummary: truncateText(subTail.lastAssistantText ?? subTail.lastUserPrompt ?? title, 280),
            status: subStatus,
            cwd,
            repo: repoInfo.repo,
            repoKey: repoInfo.repoKey,
            branch: parsed.gitBranch ?? repoInfo.branch,
            createdAt: normalizeTimestamp(subTail.createdAt ?? subStat.birthtimeMs),
            updatedAt: normalizeTimestamp(subTail.updatedAt ?? subStat.mtimeMs),
            evidence: `부모 세션 claude:${file.sessionId.slice(0, 12)} · subagent:${subId.slice(0, 10)}`,
            openTarget: {
              kind: "terminal",
              cli: "claude",
              sessionId: file.sessionId,
              cwd,
              resumeCmd,
              label: `부모 세션 이어 열기 (${resumeCmd})`,
            },
          });
        }
      } catch {
        // Ignore unreadable subagents dir.
      }
    }
  }

  // Live sessions that may not have flushed a project JSONL yet
  for (const live of liveMap.values()) {
    if (seenIds.has(live.sessionId)) continue;
    const repoInfo = await resolveRepoInfo(live.cwd);
    const title = truncateText(live.name ?? `Claude 세션 ${live.sessionId.slice(0, 8)}`, 140);
    const status: SessionStatus = live.status === "waiting" ? "needs_decision" : live.status === "busy" ? "running" : "completed";
    const resumeCmd = `claude --resume ${live.sessionId}`;
    sessions.push({
      id: `claude:${live.sessionId}`,
      app: "claude",
      surface: "cli",
      nativeId: live.sessionId,
      isFromOrcaEntrypoint: live.entrypoint === "orca",
      title,
      role: "단독 세션",
      nowWork: status === "needs_decision" ? "Claude Code가 승인 또는 응답을 기다리고 있습니다." : title,
      detailSummary: title,
      status,
      waitEvidence: status === "needs_decision" ? "file" : "none",
      cwd: live.cwd,
      repo: repoInfo.repo,
      repoKey: repoInfo.repoKey,
      branch: repoInfo.branch,
      createdAt: normalizeTimestamp(live.startedAt),
      updatedAt: normalizeTimestamp(live.updatedAt),
      evidence: `원본 세션 ID claude:${live.sessionId.slice(0, 12)} · PID ${live.pid}(${live.status ?? "live"})`,
      openTarget: {
        kind: "terminal",
        cli: "claude",
        sessionId: live.sessionId,
        cwd: live.cwd,
        resumeCmd,
        label: `새 터미널에서 이어 열기 (${resumeCmd})`,
      },
    });
  }

  // Claude Desktop Cowork/Code metadata (read-only auxiliary; Cowork VM marked with metadata-only limitation)
  for (const [subFolder, surface, note] of [
    ["claude-code-sessions", "desktop", undefined],
    [
      "local-agent-mode-sessions",
      "cowork-vm",
      "Claude Desktop Cowork VM 세션은 호스트 훅·세션과 격리되어 메타(제목·시각)만 표시됩니다.",
    ],
  ] as const) {
    const dir = join(desktopDir, subFolder);
    if (!existsSync(dir)) continue;
    try {
      const lvl1 = await readdir(dir, { withFileTypes: true });
      let added = 0;
      for (const d1 of lvl1) {
        if (!d1.isDirectory() || added >= 8) continue;
        const p1 = join(dir, d1.name);
        const lvl2 = await readdir(p1, { withFileTypes: true }).catch(() => []);
        for (const d2 of lvl2) {
          if (!d2.isDirectory() || added >= 8) continue;
          const p2 = join(p1, d2.name);
          const files = (await readdir(p2).catch(() => [])).filter((f) => f.startsWith("local_") && f.endsWith(".json"));
          for (const f of files.slice(0, 4)) {
            if (added >= 8) break;
            try {
              const meta = JSON.parse(await readFile(join(p2, f), "utf8")) as Record<string, unknown>;
              if (meta.isArchived === true) continue;
              const cliId = typeof meta.cliSessionId === "string" ? meta.cliSessionId : undefined;
              const sid = cliId ?? (typeof meta.sessionId === "string" ? meta.sessionId : basename(f, ".json"));
              if (seenIds.has(sid)) continue;
              seenIds.add(sid);
              added++;
              const cwd = typeof meta.cwd === "string" ? meta.cwd : undefined;
              const repoInfo = await resolveRepoInfo(cwd);
              const title = truncateText(String(meta.title ?? "Claude Desktop 세션"), 140);
              sessions.push({
                id: `claude-desktop:${sid}`,
                app: "claude",
                surface,
                nativeId: sid,
                title,
                role: surface === "cowork-vm" ? "Cowork VM" : "Claude Desktop",
                nowWork: title,
                detailSummary: note ? `${title} (${note})` : title,
                status: "completed",
                cwd,
                repo: repoInfo.repo,
                repoKey: repoInfo.repoKey,
                branch: typeof meta.branch === "string" ? meta.branch : repoInfo.branch,
                createdAt: normalizeTimestamp(meta.createdAt),
                updatedAt: normalizeTimestamp(meta.lastActivityAt ?? meta.createdAt),
                evidence: `Claude Desktop 메타 (${subFolder})`,
                limitationNote: note,
                openTarget: {
                  kind: "desktop",
                  app: "Claude",
                  cwd,
                  title,
                  label: "Claude 열고 대화 제목 복사",
                },
              });
            } catch {
              // Ignore invalid meta json.
            }
          }
        }
      }
    } catch {
      // Ignore unreadable desktop dir.
    }
  }

  return {
    app: "claude",
    detected: true,
    readMode: latestHookBySession.size > 0 ? "ro+hooks" : "ro",
    sessions,
    durationMs: Date.now() - started,
  };
}
