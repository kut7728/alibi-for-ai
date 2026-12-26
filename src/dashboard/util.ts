import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const repoKeyCache = new Map<string, { repo: string; repoKey: string; branch?: string; ts: number }>();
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

export function normalizeRemoteToRepoName(remote: string | undefined): { repo: string; repoKey: string } | undefined {
  if (!remote) return undefined;
  const cleaned = remote.trim().replace(/\.git$/i, "");
  const sshOrHttps = /[:/]([^/:]+)\/([^/]+)$/.exec(cleaned);
  if (sshOrHttps) {
    const owner = sshOrHttps[1];
    const name = sshOrHttps[2];
    return { repo: name, repoKey: `${owner}/${name}`.toLowerCase() };
  }
  return undefined;
}

export async function resolveRepoInfo(
  cwd: string | undefined,
  remoteHint?: string,
): Promise<{ repo: string; repoKey: string; branch?: string }> {
  const fromRemote = normalizeRemoteToRepoName(remoteHint);
  if (!cwd || !cwd.trim()) {
    return fromRemote ?? { repo: "local", repoKey: "local" };
  }
  const normalizedCwd = cwd.trim();
  const cached = repoKeyCache.get(normalizedCwd);
  if (cached && Date.now() - cached.ts < REPO_CACHE_TTL_MS) {
    return { repo: cached.repo, repoKey: cached.repoKey, branch: cached.branch };
  }

  let repo = fromRemote?.repo ?? (basename(normalizedCwd) || "local");
  let repoKey = fromRemote?.repoKey ?? normalizedCwd.toLowerCase();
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

  repoKeyCache.set(normalizedCwd, { repo, repoKey, branch, ts: Date.now() });
  return { repo, repoKey, branch };
}

export async function runCliJson(
  command: string,
  args: string[],
  timeoutMs = 2500,
  env: NodeJS.ProcessEnv = process.env,
): Promise<unknown | null> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      env,
    });
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function resolveOrcaBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.ALIBAI_ORCA_BIN && existsSync(env.ALIBAI_ORCA_BIN)) return env.ALIBAI_ORCA_BIN;
  const candidates = [
    "/Applications/Orca.app/Contents/MacOS/orca",
    "/Applications/Orca.app/Contents/Resources/bin/orca",
    "/opt/homebrew/bin/orca",
    "/usr/local/bin/orca",
    join(env.HOME ?? "", ".local", "bin", "orca"),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return "orca";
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
