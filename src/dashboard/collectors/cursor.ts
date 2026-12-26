import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { querySqliteReadOnlyDetailed } from "../sqlite-ro";
import type { CollectorBundle, HookEventRecord, RawSession, SessionStatus } from "../types";
import { extractPrFromText, extractPrRef, normalizeTimestamp, resolveRepoInfo, truncateText } from "../util";

export type CursorCollectorOptions = {
  homeDir?: string;
  hookEvents?: HookEventRecord[];
  limit?: number;
  activeKvLimit?: number;
};

const CURSOR_LIMITATION_NOTE = "Cursor는 결정 대기를 확인할 수 없음 (세션·서브에이전트·중단/완료 상태만 표시)";

export async function collectCursor(options: CursorCollectorOptions = {}): Promise<CollectorBundle> {
  const started = Date.now();
  const home = options.homeDir ?? homedir();
  const cursorUserDb = join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb");
  const acpDir = join(home, ".cursor", "acp-sessions");
  const detected = existsSync(cursorUserDb) || existsSync(acpDir) || existsSync(join(home, ".cursor"));

  if (!detected) {
    return {
      app: "cursor",
      detected: false,
      readMode: "ro",
      limitationNote: CURSOR_LIMITATION_NOTE,
      sessions: [],
      durationMs: Date.now() - started,
    };
  }

  const hookBySession = new Map<string, HookEventRecord>();
  for (const ev of options.hookEvents ?? []) {
    if (ev.app === "cursor" && ev.sessionId) hookBySession.set(ev.sessionId, ev);
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const sessions: RawSession[] = [];
  const seenIds = new Set<string>();

  // 1. Cursor Desktop state.vscdb — STRICTLY indexed query (NEVER full-scan or copy 6.95GB DB!)
  if (existsSync(cursorUserDb)) {
    const limit = options.limit ?? 50;
    const headersRes = querySqliteReadOnlyDetailed(
      cursorUserDb,
      `SELECT composerId, workspaceId, createdAt, lastUpdatedAt, recency, isArchived, isSubagent, subagentTypeName, value
       FROM composerHeaders
       ORDER BY recency DESC
       LIMIT ?`,
      [limit],
    );
    if (!headersRes.ok) errors.push(`Cursor state.vscdb 조회 실패(${headersRes.code})`);
    else if (headersRes.warning) warnings.push(headersRes.warning);
    const headers = headersRes.rows;

    const activeKvLimit = options.activeKvLimit ?? 12;
    const kvTargets = headers
      .filter((r) => !r.isArchived)
      .slice(0, activeKvLimit)
      .map((r) => `composerData:${String(r.composerId ?? "")}`)
      .filter((k) => k.length > "composerData:".length);

    const composerDataById = new Map<string, Record<string, unknown>>();
    if (kvTargets.length > 0) {
      const placeholders = kvTargets.map(() => "?").join(",");
      const kvRes = querySqliteReadOnlyDetailed(
        cursorUserDb,
        `SELECT key, value FROM cursorDiskKV WHERE key IN (${placeholders})`,
        kvTargets,
      );
      for (const row of kvRes.rows) {
        const key = String(row.key ?? "");
        const id = key.startsWith("composerData:") ? key.slice("composerData:".length) : "";
        if (!id || typeof row.value !== "string") continue;
        try {
          const parsed = JSON.parse(row.value);
          if (parsed && typeof parsed === "object") {
            composerDataById.set(id, parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore invalid JSON.
        }
      }
    }

    for (const row of headers) {
      const composerId = String(row.composerId ?? "");
      if (!composerId || seenIds.has(composerId)) continue;
      seenIds.add(composerId);

      let headerVal: Record<string, unknown> = {};
      if (typeof row.value === "string" && row.value) {
        try {
          headerVal = JSON.parse(row.value) as Record<string, unknown>;
        } catch {
          headerVal = {};
        }
      }
      const data = composerDataById.get(composerId) ?? {};
      const subInfo = (data.subagentInfo ?? {}) as Record<string, unknown>;
      const parentId =
        (typeof subInfo.parentComposerId === "string" && subInfo.parentComposerId) ||
        (typeof subInfo.rootParentConversationId === "string" && subInfo.rootParentConversationId) ||
        undefined;
      const isSubagent = Boolean(row.isSubagent) || Boolean(parentId);

      const rawStatus = String(data.status ?? headerVal.status ?? "").toLowerCase();
      const updatedAt = normalizeTimestamp(row.lastUpdatedAt ?? row.recency ?? row.createdAt);
      const createdAt = normalizeTimestamp(row.createdAt ?? row.lastUpdatedAt);
      const isArchived = Boolean(row.isArchived);

      // P1-4: NEVER fabricate 'completed' merely from elapsed time when no completion evidence exists!
      let status: SessionStatus;
      if (rawStatus === "aborted" || rawStatus === "error") {
        status = "failed";
      } else if (rawStatus === "completed" || isArchived) {
        status = "completed";
      } else {
        status = "wait_unverifiable";
      }

      const branch =
        (typeof data.activeBranch === "string" && data.activeBranch) ||
        (typeof data.createdOnBranch === "string" && data.createdOnBranch) ||
        undefined;
      const cwd = typeof data.gitWorktree === "string" ? data.gitWorktree : undefined;
      const repoInfo = await resolveRepoInfo(cwd);
      const title = truncateText(
        String(headerVal.name ?? data.name ?? data.subtitle ?? `Cursor 세션 ${composerId.slice(0, 8)}`),
        140,
      );
      const pr = extractPrFromText(title) ?? extractPrFromText(branch);
      const prRef =
        extractPrRef(title, repoInfo.repoKey, repoInfo.repoHost) ??
        extractPrRef(branch, repoInfo.repoKey, repoInfo.repoHost);

      sessions.push({
        id: `cursor:${composerId}`,
        app: "cursor",
        surface: "desktop",
        nativeId: composerId,
        parentNativeId: parentId,
        isSubagent,
        subagentType: typeof row.subagentTypeName === "string" ? row.subagentTypeName : undefined,
        title,
        role: isSubagent ? `하위 에이전트${row.subagentTypeName ? ` (${row.subagentTypeName})` : ""}` : "Cursor (단독 세션)",
        nowWork: title,
        detailSummary: `${title} · ${CURSOR_LIMITATION_NOTE}`,
        status,
        waitEvidence: "none",
        cwd,
        repo: repoInfo.repo,
        repoKey: repoInfo.repoKey,
        repoHost: repoInfo.repoHost,
        branch: branch ?? repoInfo.branch,
        pr,
        ...(prRef ? { prRef } : {}),
        createdAt,
        updatedAt,
        evidence: `Cursor state.vscdb composer:${composerId.slice(0, 10)}${branch ? ` · 브랜치 ${branch}` : ""}`,
        limitationNote: CURSOR_LIMITATION_NOTE,
        openTarget: {
          kind: "desktop",
          app: "Cursor",
          cwd,
          title,
          openScope: "app_only",
          label: "Cursor 열고 대화 제목 복사",
        },
      });
    }
  }

  // 2. Orca ACP sessions (`~/.cursor/acp-sessions/<id>/meta.json` only — never read encrypted store.db!)
  if (existsSync(acpDir)) {
    try {
      const dirs = await readdir(acpDir, { withFileTypes: true });
      const metas: Array<{ id: string; metaPath: string; mtimeMs: number }> = [];
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const metaPath = join(acpDir, d.name, "meta.json");
        if (!existsSync(metaPath)) continue;
        try {
          const info = await stat(metaPath);
          metas.push({ id: d.name, metaPath, mtimeMs: info.mtimeMs });
        } catch {
          // Ignore.
        }
      }
      metas.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const entry of metas.slice(0, 25)) {
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        try {
          const meta = JSON.parse(await readFile(entry.metaPath, "utf8")) as Record<string, unknown>;
          const cwd = typeof meta.cwd === "string" ? meta.cwd : undefined;
          const repoInfo = await resolveRepoInfo(cwd);
          const title = truncateText(String(meta.title ?? meta.name ?? `Cursor ACP ${entry.id.slice(0, 8)}`), 140);
          const updatedAt = normalizeTimestamp(meta.updatedAt ?? entry.mtimeMs);
          const metaStatus = String(meta.status ?? "").toLowerCase();
          const acpStatus: SessionStatus =
            metaStatus === "aborted" || metaStatus === "error" || metaStatus === "failed"
              ? "failed"
              : metaStatus === "completed" || metaStatus === "done"
                ? "completed"
                : "wait_unverifiable";
          sessions.push({
            id: `cursor-acp:${entry.id}`,
            app: "cursor",
            surface: "acp",
            nativeId: entry.id,
            title,
            role: "Cursor ACP",
            nowWork: title,
            detailSummary: `${title} · ${CURSOR_LIMITATION_NOTE}`,
            status: acpStatus,
            waitEvidence: "none",
            cwd,
            repo: repoInfo.repo,
            repoKey: repoInfo.repoKey,
            repoHost: repoInfo.repoHost,
            branch: repoInfo.branch,
            createdAt: normalizeTimestamp(meta.createdAt ?? entry.mtimeMs),
            updatedAt,
            evidence: `Cursor ACP meta:${entry.id.slice(0, 10)}`,
            limitationNote: CURSOR_LIMITATION_NOTE,
            openTarget: {
              kind: "desktop",
              app: "Cursor",
              cwd,
              title,
              openScope: "app_only",
              label: "Cursor 열고 대화 제목 복사",
            },
          });
        } catch {
          // Ignore malformed meta.json.
        }
      }
    } catch {
      // Ignore unreadable acp-sessions.
    }
  }

  return {
    app: "cursor",
    detected: true,
    readMode: hookBySession.size > 0 ? "ro+hooks" : "ro",
    ...(errors.length > 0 ? { error: errors.join(" / ") } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join(" / ") } : {}),
    limitationNote: CURSOR_LIMITATION_NOTE,
    sessions,
    durationMs: Date.now() - started,
  };
}
