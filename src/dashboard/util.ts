import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { PrReference } from "./types";

const execFileAsync = promisify(execFile);

const repoKeyCache = new Map<string, { repo: string; repoKey: string; repoHost?: string; branch?: string; ts: number }>();
const REPO_CACHE_TTL_MS = 60_000;

export function normalizeTimestamp(raw: unknown, fallbackMs = Date.now()): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return new Date(fallbackMs).toISOString();
    if (/^\d+$/.test(trimmed)) return normalizeNumericEpoch(Number(trimmed), fallbackMs);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return normalizeNumericEpoch(raw, fallbackMs);
  }
  return new Date(fallbackMs).toISOString();
}

function normalizeNumericEpoch(value: number, fallbackMs: number): string {
  if (value <= 0) return new Date(fallbackMs).toISOString();
  // Microseconds (>= 1e14), milliseconds (>= 1e11), seconds (< 1e11)
  let ms = value;
  if (value >= 1e14) ms = Math.floor(value / 1000);
  else if (value < 1e11) ms = Math.floor(value * 1000);
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(fallbackMs).toISOString();
}

export function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export async function readFileTail(filePath: string, maxBytes = 65_536): Promise<string> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return "";
    const length = Math.min(info.size, maxBytes);
    const start = info.size - length;
    const handle = await open(filePath, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const firstNewline = text.indexOf("\n");
        return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
      }
      return text;
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

export function parseJsonLines(raw: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore partial/malformed lines.
    }
  }
  return out;
}

export function looksLikePlainTextQuestion(text: string | undefined): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const tail = trimmed.slice(-260);
  if (/[?？]\s*$/.test(tail)) return true;
  return /(?:할까요|하시겠습니까|진행할까요|알려주세요|선택해\s*주세요|확인\s*부탁|would you like|should i|do you want|please confirm|which option)/i.test(
    tail,
  );
}

export function truncateText(text: string, maxLen = 140): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function extractPrFromText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /(?:PR\s*#|pull\/|#)(\d{1,6})\b/i.exec(text);
  return match ? `PR #${match[1]}` : undefined;
}

export function extractPrRef(
  text: string | undefined,
  fallbackRepoKey?: string,
  fallbackHost?: string,
): PrReference | undefined {
  if (!text) return undefined;
  // 1. Full URL: https://github.com/owner/repo/pull/123
  const urlMatch = /https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+?)\/(?:pull|pulls|merge_requests)\/(\d{1,6})\b/i.exec(text);
  if (urlMatch) {
    return {
      host: urlMatch[1].toLowerCase(),
      repo: urlMatch[2].replace(/\.git$/i, "").toLowerCase(),
      number: urlMatch[3],
    };
  }
  // 2. Qualified repo#num: owner/repo#123 or repo#123
  const qualMatch = /\b([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)#(\d{1,6})\b/.exec(text);
  if (qualMatch) {
    return {
      ...(fallbackHost ? { host: fallbackHost.toLowerCase() } : {}),
      repo: qualMatch[1].toLowerCase(),
      number: qualMatch[2],
    };
  }
  // 3. Bare PR #123 — strictly scoped to fallbackRepoKey if known
  const bareMatch = /(?:PR\s*#|pull\/|#)(\d{1,6})\b/i.exec(text);
  if (bareMatch) {
    const cleanRepo =
      fallbackRepoKey && fallbackRepoKey !== "local" && fallbackRepoKey !== "orca"
        ? fallbackRepoKey.toLowerCase()
        : undefined;
    return {
      ...(fallbackHost ? { host: fallbackHost.toLowerCase() } : {}),
      ...(cleanRepo ? { repo: cleanRepo } : {}),
      number: bareMatch[1],
    };
  }
  return undefined;
}

export function normalizeRemoteToRepoName(
  remote: string | undefined,
): { repo: string; repoKey: string; repoHost?: string } | undefined {
  if (!remote) return undefined;
  const cleaned = remote.trim().replace(/\.git$/i, "");
  const httpsMatch = /^https?:\/\/([^/@\s]+@)?([^/:\s]+)(?::\d+)?\/([^/\s]+\/[^/\s]+)$/i.exec(cleaned);
  if (httpsMatch) {
    const host = httpsMatch[2].toLowerCase();
    const full = httpsMatch[3].toLowerCase();
    const parts = full.split("/");
    return { repo: parts[parts.length - 1], repoKey: `${host}/${full}`, repoHost: host };
  }
  const sshMatch = /^(?:[^@\s]+@)?([^/:\s]+):([^/\s]+\/[^/\s]+)$/.exec(cleaned);
  if (sshMatch) {
    const host = sshMatch[1].toLowerCase();
    const full = sshMatch[2].toLowerCase();
    const parts = full.split("/");
    return { repo: parts[parts.length - 1], repoKey: `${host}/${full}`, repoHost: host };
  }
  const fallback = /[:/]([^/:]+)\/([^/]+)$/.exec(cleaned);
  if (fallback) {
    const owner = fallback[1];
    const name = fallback[2];
    return { repo: name, repoKey: `${owner}/${name}`.toLowerCase() };
  }
  return undefined;
}

export async function resolveRepoInfo(
  cwd: string | undefined,
  remoteHint?: string,
): Promise<{ repo: string; repoKey: string; repoHost?: string; branch?: string }> {
  const fromRemote = normalizeRemoteToRepoName(remoteHint);
  if (!cwd || !cwd.trim()) {
    return fromRemote ?? { repo: "local", repoKey: "local" };
  }
  const normalizedCwd = cwd.trim();
  const cached = repoKeyCache.get(normalizedCwd);
  if (cached && Date.now() - cached.ts < REPO_CACHE_TTL_MS) {
    return { repo: cached.repo, repoKey: cached.repoKey, repoHost: cached.repoHost, branch: cached.branch };
  }

  let repo = fromRemote?.repo ?? (basename(normalizedCwd) || "local");
  let repoKey = fromRemote?.repoKey ?? normalizedCwd.toLowerCase();
  let repoHost = fromRemote?.repoHost;
  let branch: string | undefined;

  if (existsSync(normalizedCwd)) {
    try {
      const { stdout: commonDirRaw } = await execFileAsync(
        "git",
        ["-C", normalizedCwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { timeout: 600 },
      );
      const commonDir = commonDirRaw.trim();
      if (commonDir) {
        repoKey = commonDir.toLowerCase();
        const repoFolder = commonDir.endsWith("/.git")
          ? basename(commonDir.slice(0, -5))
          : basename(commonDir).replace(/\.git$/i, "");
        if (repoFolder && !fromRemote) repo = repoFolder;
      }
      if (!fromRemote) {
        try {
          const { stdout: remoteRaw } = await execFileAsync(
            "git",
            ["-C", normalizedCwd, "remote", "get-url", "origin"],
            { timeout: 500 },
          );
          const remoteInfo = normalizeRemoteToRepoName(remoteRaw);
          if (remoteInfo) {
            repo = remoteInfo.repo;
            repoKey = remoteInfo.repoKey;
            repoHost = remoteInfo.repoHost;
          }
        } catch {
          // Repo without origin remote.
        }
      }
      try {
        const { stdout: branchRaw } = await execFileAsync(
          "git",
          ["-C", normalizedCwd, "rev-parse", "--abbrev-ref", "HEAD"],
          { timeout: 500 },
        );
        const b = branchRaw.trim();
        if (b && b !== "HEAD") branch = b;
      } catch {
        // Detached or empty repo.
      }
    } catch {
      // Not a git directory.
    }
  }

  repoKeyCache.set(normalizedCwd, { repo, repoKey, repoHost, branch, ts: Date.now() });
  return { repo, repoKey, repoHost, branch };
}

export type CliJsonResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string; errorCode?: string };

export async function runCliJsonDetailed(
  command: string,
  args: string[],
  timeoutMs = 2500,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliJsonResult> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false, error: `${basename(command)} ${args[0] ?? ""}: empty output`.trim() };
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: `${basename(command)} ${args[0] ?? ""}: non-JSON output`.trim() };
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (rec.ok === false) {
        const errObj = rec.error && typeof rec.error === "object" ? (rec.error as Record<string, unknown>) : undefined;
        const msg =
          typeof rec.error === "string"
            ? rec.error
            : typeof errObj?.message === "string"
              ? errObj.message
              : "CLI returned ok:false";
        const errorCode = typeof errObj?.code === "string" ? errObj.code : undefined;
        return { ok: false, error: msg, ...(errorCode ? { errorCode } : {}) };
      }
    }
    return { ok: true, data: parsed };
  } catch (err) {
    const e = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
    // Orca CLI often exits non-zero while emitting a structured JSON `{ ok: false, error: { code, message } }` on stdout
    if (typeof e.stdout === "string" && e.stdout.trim().startsWith("{")) {
      try {
        const parsed = JSON.parse(e.stdout.trim()) as Record<string, unknown>;
        const errObj = parsed.error && typeof parsed.error === "object" ? (parsed.error as Record<string, unknown>) : undefined;
        const msg = typeof parsed.error === "string" ? parsed.error : typeof errObj?.message === "string" ? errObj.message : undefined;
        const errorCode = typeof errObj?.code === "string" ? errObj.code : undefined;
        if (msg) {
          return { ok: false, error: msg.slice(0, 160), ...(errorCode ? { errorCode } : {}) };
        }
      } catch {
        // Ignore non-JSON stdout on error exit.
      }
    }
    const stderr = typeof e.stderr === "string" && e.stderr.trim() ? e.stderr.trim().slice(0, 120) : "";
    return {
      ok: false,
      error: stderr || (typeof e.message === "string" ? e.message.slice(0, 120) : "CLI execution failed"),
    };
  }
}

export async function runCliJson(
  command: string,
  args: string[],
  timeoutMs = 2500,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown | null> {
  const res = await runCliJsonDetailed(command, args, timeoutMs, env);
  return res.ok ? res.data : null;
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isOrcaGuiBinary(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return normalized.endsWith(".app/contents/macos/orca");
}

/**
 * Resolves the Orca CLI wrapper binary (NEVER the macOS `.app/Contents/MacOS/Orca` GUI binary).
 * Precedence: ALIBAI_ORCA_BIN -> ORCA_CLI_COMMAND -> bundled Resources/bin/orca -> PATH -> standard bin dirs.
 */
export function resolveOrcaBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const explicit of [env.ALIBAI_ORCA_BIN, env.ORCA_CLI_COMMAND]) {
    const trimmed = explicit?.trim();
    if (trimmed && !isOrcaGuiBinary(trimmed) && existsSync(trimmed) && isExecutableFile(trimmed)) {
      return trimmed;
    }
  }

  const home = env.HOME ?? "";
  const appWrapperCandidates = [
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    ...(home ? [join(home, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca")] : []),
  ];
  for (const candidate of appWrapperCandidates) {
    if (existsSync(candidate) && isExecutableFile(candidate)) return candidate;
  }

  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "orca");
    if (!isOrcaGuiBinary(candidate) && existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const fallbackCandidates = [
    "/opt/homebrew/bin/orca",
    "/usr/local/bin/orca",
    ...(home ? [join(home, ".local", "bin", "orca")] : []),
  ];
  for (const candidate of fallbackCandidates) {
    if (!isOrcaGuiBinary(candidate) && existsSync(candidate) && isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function formatRelativeKo(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "방금 전";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  return `${Math.floor(diffHr / 24)}일 전`;
}

export function formatElapsedKo(createdIso: string, updatedIso: string, active: boolean, nowMs = Date.now()): string {
  if (!active) return formatRelativeKo(updatedIso, nowMs);
  const start = Date.parse(createdIso);
  if (!Number.isFinite(start)) return formatRelativeKo(updatedIso, nowMs);
  const mins = Math.max(1, Math.floor((nowMs - start) / 60_000));
  if (mins < 60) return `${mins}분째`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}시간 ${rem}분째` : `${hrs}시간째`;
}

export function formatClockHHMM(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "--:--";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}
