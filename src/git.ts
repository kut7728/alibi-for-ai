import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import type { GitChanges, GitMetadata, ProjectMetadata } from "./report";

const readLimit = 32 * 1024 * 1024;

function gitCommand(cwd: string, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" };
  // Git gives this environment variable precedence over --unified.
  delete env.GIT_DIFF_OPTS;
  return spawnSync("git", args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // shortcut: cap each Git read at 32 MiB, stream patches if larger snapshots are needed.
    maxBuffer: readLimit,
  });
}

function gitBytes(result: ReturnType<typeof gitCommand>): Buffer | null {
  return !result.error && result.status === 0 ? result.stdout : null;
}

function gitText(result: ReturnType<typeof gitCommand>): string | null {
  return gitBytes(result)?.toString("utf8").replace(/\r?\n$/, "") ?? null;
}

export function optionalGitRoot(cwd = process.cwd()): string | undefined {
  return gitText(gitCommand(cwd, "rev-parse", "--show-toplevel")) ?? undefined;
}

export function gitRoot(cwd = process.cwd()): string {
  const result = gitCommand(cwd, "rev-parse", "--show-toplevel");
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new Error("Git must be installed to use alibai.");
  }
  if (result.error) throw result.error;
  const root = gitText(result);
  if (!root) throw new Error("Run alibai from a Git working tree.");
  return root;
}

export function gitCommonDir(root: string): string {
  const directory = gitText(gitCommand(root, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (!directory) throw new Error("Could not identify the worktree repository.");
  return realpathSync(resolve(root, directory));
}

function projectNameFromCommonDir(commonDir: string, worktree: string): string {
  const base = basename(commonDir);
  if (base === ".git") {
    const parentName = basename(dirname(commonDir));
    if (parentName) return parentName;
  } else if (base) {
    const stripped = base.replace(/\.git$/i, "");
    if (stripped) return stripped;
  }
  return basename(worktree) || commonDir;
}

export function sanitizeRemoteUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("://")) {
    const parsed = URL.parse(trimmed);
    if (parsed) {
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
      }
      return parsed.href;
    }
  }
  const scp = /^([^/\s@:]+)(?::([^/\s@]*))?@([^/\s:]+:.+)$/.exec(trimmed);
  if (scp) {
    const [, user, password, rest] = scp;
    if (password !== undefined || user !== "git") return rest;
    return `${user}@${rest}`;
  }
  return trimmed;
}

export function gitProject(root: string): ProjectMetadata {
  const worktree = realpathSync(resolve(root));
  const commonDir = gitCommonDir(worktree);
  const name = projectNameFromCommonDir(commonDir, worktree);
  const rawRemote = gitText(gitCommand(worktree, "remote", "get-url", "origin"));
  const remote = rawRemote ? sanitizeRemoteUrl(rawRemote) : undefined;
  return { name, commonDir, worktree, ...(remote ? { remote } : {}) };
}

export function gitWorktrees(root: string): string[] {
  const nulOutput = gitBytes(gitCommand(root, "worktree", "list", "--porcelain", "-z"));
  let lines: string[];
  if (nulOutput !== null) {
    lines = nulOutput.toString("utf8").split("\0");
  } else {
    const plain = gitBytes(gitCommand(root, "worktree", "list", "--porcelain"));
    if (plain === null) return [realpathSync(resolve(root))];
    lines = plain.toString("utf8").split(/\r?\n/);
  }
  const worktrees: string[] = [];
  const seen = new Set<string>();
  let currentPath: string | undefined;
  let isBare = false;
  const flush = () => {
    if (currentPath && !isBare) {
      try {
        const canonical = realpathSync(resolve(currentPath));
        if (lstatSync(canonical).isDirectory() && !seen.has(canonical)) {
          seen.add(canonical);
          worktrees.push(canonical);
        }
      } catch {
        // Skip prunable or inaccessible worktrees.
      }
    }
    currentPath = undefined;
    isBare = false;
  };
  for (const line of lines) {
    if (line === "") {
      flush();
    } else if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line === "bare") {
      isBare = true;
    }
  }
  flush();
  return worktrees;
}

export function isSourceFile(root: string, path: string): boolean {
  const files = gitBytes(gitCommand(root, "--literal-pathspecs", "ls-files", "--cached", "-v", "-z", "--", path));
  // A hidden worktree change may be absent from Git status and the dirty fingerprint.
  return files?.toString("utf8") === `H ${path}\0`;
}

export function committedSourceFile(root: string, sha: string, path: string): Buffer | null {
  return gitBytes(gitCommand(root, "cat-file", "blob", `${sha}:${path}`));
}

function normalizeWindowsPathPrefix(value: string): string {
  return value.replace(/^\\\\\?\\/, "").replaceAll("/", "\\").toLowerCase();
}

function isWithinRootPrefix(resolved: Buffer, rootPrefix: Buffer): boolean {
  if (process.platform === "win32") {
    const resolvedNorm = normalizeWindowsPathPrefix(resolved.toString("utf8"));
    const rootNorm = normalizeWindowsPathPrefix(rootPrefix.toString("utf8"));
    return resolvedNorm.startsWith(rootNorm);
  }
  return resolved.subarray(0, rootPrefix.length).equals(rootPrefix);
}

function untrackedDigest(file: Buffer, rootPrefix: Buffer) {
  const entry = lstatSync(file);
  if (entry.isSymbolicLink()) {
    return { kind: "l", digest: createHash("sha256").update(readlinkSync(file, { encoding: "buffer" })).digest() };
  }
  // Git lists paths below the root. Check that parent links haven't redirected a file outside it.
  if (!entry.isFile()) return null;
  const resolved = realpathSync.native(file, { encoding: "buffer" });
  if (!isWithinRootPrefix(resolved, rootPrefix)) return null;
  const fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > readLimit) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const size = readSync(fd, buffer, 0, Math.min(buffer.length, readLimit - total + 1), null);
      if (size === 0) return { kind: "f", digest: hash.digest() };
      total += size;
      if (total > readLimit) return null;
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
}

function snapshotDigest(root: string, headSha: string, untracked: Buffer[]): string | null {
  const nullOrderFile = process.platform === "win32" ? "-ONUL" : "-O/dev/null";
  const diff = (...revisions: string[]) => gitBytes(gitCommand(root, "--no-optional-locks",
    "-c", "core.quotePath=true", "-c", "core.bigFileThreshold=512m", "-c", "diff.suppressBlankEmpty=false",
    "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false",
    "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--no-relative",
    "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", nullOrderFile,
    "--diff-algorithm=myers", "--unified=3", "--inter-hunk-context=0", "--indent-heuristic", ...revisions,
    "--", ":(top,exclude,literal).alibai"));
  const staged = diff("--cached", headSha);
  const unstaged = diff();
  if (!staged || !unstaged || !(staged.length || unstaged.length || untracked.length)) return null;

  // Lengths distinguish the two patches and each path. File digests are always 32 bytes.
  const hash = createHash("sha256").update(`${staged.length}\n${unstaged.length}\n`).update(staged).update(unstaged);
  try {
    if (untracked.length) {
      const realRoot = realpathSync(root);
      const rootPrefix = Buffer.from(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
      for (const path of untracked.sort(Buffer.compare)) {
        const candidatePath = process.platform === "win32"
          ? Buffer.from(resolve(realRoot, path.toString("utf8")))
          : Buffer.concat([rootPrefix, path]);
        const file = untrackedDigest(candidatePath, rootPrefix);
        if (!file) return null;
        hash.update(`${file.kind}${path.length}\n`).update(path).update(file.digest);
      }
    }
    return hash.digest("hex");
  } catch {
    return null;
  }
}

export function gitChanges(root: string, headSha = gitText(gitCommand(root, "rev-parse", "--verify", "HEAD^{commit}"))):
  { dirty?: boolean; changes?: GitChanges | null } {
  const status = gitBytes(gitCommand(root, "--no-optional-locks", "status",
    "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"));
  if (!status) return { changes: null };
  const dirty = status.length > 0;
  const paths = new Set<string>();
  const untracked: Buffer[] = [];
  for (let offset = 0; offset < status.length;) {
    const end = status.indexOf(0, offset);
    if (end < offset + 4) return { changes: null };
    const path = status.subarray(offset + 3, end);
    const name = path.toString("utf8");
    if (name !== ".alibai" && !name.startsWith(".alibai/")) {
      paths.add(name);
      if (status.toString("ascii", offset, offset + 2) === "??") untracked.push(path);
    }
    offset = end + 1;
  }
  if (paths.size === 0) return { dirty };
  const diffSha256 = headSha ? snapshotDigest(root, headSha, untracked) : null;
  return { dirty, changes: { paths: [...paths].sort(), diffSha256 } };
}

export function gitMetadata(root: string, base?: string): GitMetadata {
  const git = (...args: string[]) => gitText(gitCommand(root, ...args));
  const branch = git("symbolic-ref", "--quiet", "HEAD")?.replace(/^refs\/heads\//, "") ?? null;
  const headSha = git("rev-parse", "--verify", "HEAD^{commit}");
  const { dirty, changes: startChanges } = gitChanges(root, headSha);
  const metadata = { branch, headSha, dirty, startChanges };
  if (base !== undefined) {
    const baseSha = git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
    if (!baseSha) throw new Error(`--base does not resolve to a local commit: ${base}`);
    return { ...metadata, baseSha };
  }

  if (headSha) {
    for (const ref of [
      "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/heads/main",
      "refs/remotes/origin/master", "refs/heads/master",
    ]) {
      const baseSha = git("merge-base", headSha, ref);
      if (baseSha && baseSha !== headSha) return { ...metadata, baseSha };
    }
    return { ...metadata, baseSha: git("rev-parse", "--verify", `${headSha}^1`) };
  }

  return { ...metadata, baseSha: null };
}
