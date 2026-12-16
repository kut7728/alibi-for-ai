import { constants, type BigIntStats, type Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readdir, readlink, rename, rm, rmdir, stat, symlink, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { hasCode, readOptionalFile, readOptionalJson, saveJson, withDirectoryLock } from "./files";
import { assertRun, parseJson, runId, stepScreenshots, type Run } from "./report";
import { imageDimensions, screenshotDimensions, type ImageDimensions, type ImageFile } from "./screenshot";

export class DataDirError extends Error {}

export type RunMutationErrorCode =
  | "not_found"
  | "in_progress"
  | "conflict"
  | "invalid"
  | "pending_leftover"
  | "failed";

export class RunMutationError extends Error {
  readonly code: RunMutationErrorCode;
  readonly status: 400 | 404 | 409 | 500;
  readonly pendingLeftover?: PendingCleanupLeftover;

  constructor(
    code: RunMutationErrorCode,
    status: 400 | 404 | 409 | 500,
    message: string,
    pendingLeftover?: PendingCleanupLeftover,
  ) {
    super(message);
    this.code = code;
    this.status = status;
    this.pendingLeftover = pendingLeftover;
  }
}

export type RunItemsDeletePreview = {
  id: string;
  revision: string;
  items: number;
  screenshots: number;
  sharedScreenshots: number;
  comments: number;
};

export type FailedScreenshotCleanup = {
  path: string;
  error: string;
};

export type RunItemsDeleteResult = {
  id: string;
  run: Run;
  deletedIds: string[];
  removedScreenshots: number;
  preservedSharedScreenshots: number;
  removedComments: number;
  failedScreenshots: string[];
  failedScreenshotDetails: FailedScreenshotCleanup[];
  partialCleanupFailure: boolean;
  pendingLeftovers: PendingCleanupLeftover[];
  warning?: string;
};

export function sharedDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.ALIBAI_DATA_DIR;
  if (raw !== undefined) {
    const override = raw.trim();
    if (!override || !isAbsolute(override)) {
      throw new DataDirError(`ALIBAI_DATA_DIR must be an absolute path (got "${raw}"). Set it to an absolute directory path or unset it.`);
    }
    return resolve(override);
  }
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(localAppData, "alibai");
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "share");
  return join(base, "alibai");
}

export function sharedRunsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(sharedDataDir(env), "runs");
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory at ${path}.`);
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  await requireDirectory(path);
}

async function save(directory: string, run: Run): Promise<void> {
  assertRun(run, join(directory, "run.json"));
  await saveJson(directory, "run.json", run);
}

type StoredRun = { path: string; run: Run };
export type InvalidRun = { id: string; path: string; error: string };
type RunList = { runs: StoredRun[]; invalidRuns: InvalidRun[]; pendingLeftovers: PendingCleanupLeftover[] };
type Cached<T> = { stamp: string; value: T };
type ExhibitComment = { id: string; text: string; createdAt: string; updatedAt?: string };
type Comments = Record<string, ExhibitComment[]>;
export type CommentChange = { id: string } & ({ action: "add" | "edit"; text: string } | { action: "delete" });
export type StoredScreenshot = { path: string; viewport?: string; dimensions?: ImageDimensions; sha256?: string };
export type RunCleanupSkipReason =
  | "in_progress"
  | "invalid_run"
  | "ownership_uncertain"
  | "symlink_boundary"
  | "pending_dir_replaced"
  | "modified_pending_artifact"
  | "unexpected_pending_entry"
  | "still_referenced";
export type RunCleanupRemoved = { id: string; title: string; path: string; bytes: number };
export type RunCleanupRestored = {
  id: string;
  runId: string;
  title: string;
  stagedPath: string;
  originalPath: string;
  relPath: string;
};
export type RunCleanupSkipped = { id: string; title?: string; path: string; reason: RunCleanupSkipReason };
export type RunCleanupFailed = {
  id: string;
  title?: string;
  path: string;
  code: "permission_denied" | "locked" | "conflict" | "failed";
  error: string;
};
export type PendingDisplacedFileInfo = {
  relPath: string;
  stagedPath: string;
  originalPath: string;
  restoreError: string;
};
export type PendingCleanupLeftover = {
  id: string;
  title: string;
  path: string;
  kind?: "run" | "screenshot" | "displaced_recovery" | "comments_recovery";
  runId?: string;
  relPath?: string;
  stagedPath?: string;
  originalPath?: string;
  files?: PendingDisplacedFileInfo[];
};
export type RunCleanupResult = {
  removed: RunCleanupRemoved[];
  restored: RunCleanupRestored[];
  skipped: RunCleanupSkipped[];
  failed: RunCleanupFailed[];
  pendingLeftovers: PendingCleanupLeftover[];
  alreadyAbsent: boolean;
};

const PENDING_MANIFEST_FILE = "manifest.json";
const PENDING_MANIFEST_LOCK = ".manifest.lock";
const PENDING_MANIFEST_TMP_PATTERN = /^\.manifest\.json-[0-9a-f-]+\.tmp$/;
const DELETE_CHECK_DIR_PATTERN = /^\.delete-check-[A-Za-z0-9._-]+$/;
const COMMENTS_RECOVERY_FILE_PATTERN = /^\.comments-recovery-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UINT_STRING_PATTERN = /^\d+$/;

type PendingManifestFileEntry = {
  kind: "file";
  sha256: string;
  size: number;
};

type PendingCleanupManifestEntry = {
  id: string;
  title: string;
  dirDev: string;
  dirIno: string;
  stagedAt: string;
  bytes: number;
  dirs: string[];
  files: Record<string, PendingManifestFileEntry>;
};

type PendingScreenshotManifestEntry = {
  runId: string;
  title: string;
  relPath: string;
  recordedAt: string;
};

type PendingDisplacedFileEntry = {
  relPath: string;
  stagedRelPath: string;
  originalRelPath: string;
  kind: "file" | "symlink";
  sha256?: string;
  size?: number;
  restoreError: string;
};

type PendingDisplacedRecoveryEntry = {
  id: string;
  runId: string;
  title: string;
  stageDirRel: string;
  recordedAt: string;
  triggerError: string;
  files: PendingDisplacedFileEntry[];
};

type PendingCommentsRecoveryEntry = {
  id: string;
  runId: string;
  title: string;
  backupFile: string;
  deletedIds: string[];
  sha256: string;
  size: number;
  recordedAt: string;
  triggerError: string;
  restoreError: string;
  restored?: boolean;
};

type PendingCleanupManifest = {
  version: 2;
  entries: Record<string, PendingCleanupManifestEntry>;
  screenshots?: Record<string, PendingScreenshotManifestEntry>;
  displaced?: Record<string, PendingDisplacedRecoveryEntry>;
  commentRecoveries?: Record<string, PendingCommentsRecoveryEntry>;
};

function isSafeRelativeInventoryPath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || rel.endsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  return parts.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isPendingManifestFileEntry(value: unknown): value is PendingManifestFileEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingManifestFileEntry>;
  return (
    entry.kind === "file" &&
    typeof entry.sha256 === "string" &&
    SHA256_HEX_PATTERN.test(entry.sha256) &&
    typeof entry.size === "number" &&
    Number.isInteger(entry.size) &&
    entry.size >= 0
  );
}

function isPendingManifestEntry(id: string, value: unknown): value is PendingCleanupManifestEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingCleanupManifestEntry>;
  if (
    entry.id !== id ||
    typeof entry.title !== "string" ||
    typeof entry.dirDev !== "string" ||
    !UINT_STRING_PATTERN.test(entry.dirDev) ||
    typeof entry.dirIno !== "string" ||
    !UINT_STRING_PATTERN.test(entry.dirIno) ||
    typeof entry.stagedAt !== "string" ||
    typeof entry.bytes !== "number" ||
    !Number.isFinite(entry.bytes) ||
    entry.bytes < 0 ||
    !Array.isArray(entry.dirs) ||
    !entry.files ||
    typeof entry.files !== "object" ||
    Array.isArray(entry.files)
  ) {
    return false;
  }
  if (!entry.dirs.every((dir) => typeof dir === "string" && isSafeRelativeInventoryPath(dir))) {
    return false;
  }
  for (const [rel, fileEntry] of Object.entries(entry.files as Record<string, unknown>)) {
    if (!isSafeRelativeInventoryPath(rel) || !isPendingManifestFileEntry(fileEntry)) {
      return false;
    }
  }
  return true;
}

function isPendingScreenshotEntry(key: string, value: unknown): value is PendingScreenshotManifestEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingScreenshotManifestEntry>;
  return (
    typeof entry.runId === "string" &&
    entry.runId.length === 36 &&
    runId.test(entry.runId) &&
    typeof entry.title === "string" &&
    typeof entry.relPath === "string" &&
    SAFE_SCREENSHOT_REL_PATTERN.test(entry.relPath) &&
    key === `${entry.runId}/${entry.relPath}` &&
    typeof entry.recordedAt === "string"
  );
}

function isPendingDisplacedFileEntry(
  stageDirRel: string,
  targetRunId: string,
  value: unknown,
): value is PendingDisplacedFileEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingDisplacedFileEntry>;
  if (
    typeof entry.relPath !== "string" ||
    !isSafeRelativeInventoryPath(entry.relPath) ||
    entry.stagedRelPath !== `${stageDirRel}/${entry.relPath}` ||
    entry.originalRelPath !== `${targetRunId}/${entry.relPath}` ||
    (entry.kind !== "file" && entry.kind !== "symlink") ||
    typeof entry.restoreError !== "string"
  ) {
    return false;
  }
  if (entry.sha256 !== undefined && (typeof entry.sha256 !== "string" || !SHA256_HEX_PATTERN.test(entry.sha256))) {
    return false;
  }
  if (entry.size !== undefined && (typeof entry.size !== "number" || !Number.isInteger(entry.size) || entry.size < 0)) {
    return false;
  }
  return true;
}

function isPendingDisplacedRecoveryEntry(id: string, value: unknown): value is PendingDisplacedRecoveryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingDisplacedRecoveryEntry>;
  if (
    entry.id !== id ||
    typeof entry.runId !== "string" ||
    entry.runId.length !== 36 ||
    !runId.test(entry.runId) ||
    typeof entry.title !== "string" ||
    typeof entry.stageDirRel !== "string" ||
    !DELETE_CHECK_DIR_PATTERN.test(entry.stageDirRel) ||
    typeof entry.recordedAt !== "string" ||
    typeof entry.triggerError !== "string" ||
    !Array.isArray(entry.files) ||
    entry.files.length === 0
  ) {
    return false;
  }
  return entry.files.every((file) => isPendingDisplacedFileEntry(entry.stageDirRel!, entry.runId!, file));
}

function isPendingCommentsRecoveryEntry(id: string, value: unknown): value is PendingCommentsRecoveryEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<PendingCommentsRecoveryEntry>;
  return (
    entry.id === id &&
    typeof entry.runId === "string" &&
    entry.runId.length === 36 &&
    runId.test(entry.runId) &&
    typeof entry.title === "string" &&
    entry.backupFile === `.comments-recovery-${id}.json` &&
    Array.isArray(entry.deletedIds) &&
    entry.deletedIds.length > 0 &&
    entry.deletedIds.every((itemId) => typeof itemId === "string" && itemId.length === 36 && runId.test(itemId)) &&
    typeof entry.sha256 === "string" &&
    SHA256_HEX_PATTERN.test(entry.sha256) &&
    typeof entry.size === "number" &&
    Number.isInteger(entry.size) &&
    entry.size >= 0 &&
    typeof entry.recordedAt === "string" &&
    typeof entry.triggerError === "string" &&
    typeof entry.restoreError === "string" &&
    (entry.restored === undefined || typeof entry.restored === "boolean")
  );
}

async function readPendingManifest(
  pendingRoot: string,
): Promise<
  | { status: "ok"; manifest: PendingCleanupManifest; exists: boolean }
  | { status: "symlink"; path: string }
  | { status: "invalid"; path: string }
> {
  const manifestPath = join(pendingRoot, PENDING_MANIFEST_FILE);
  let st;
  try {
    st = await lstat(manifestPath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) {
      return { status: "ok", manifest: { version: 2, entries: {} }, exists: false };
    }
    throw error;
  }
  if (st.isSymbolicLink()) return { status: "symlink", path: manifestPath };
  if (!st.isFile()) return { status: "invalid", path: manifestPath };

  const contents = await readOptionalFile(manifestPath);
  if (contents === undefined) {
    return { status: "ok", manifest: { version: 2, entries: {} }, exists: false };
  }
  let parsed: unknown;
  try {
    parsed = parseJson(contents.toString("utf8"), manifestPath);
  } catch {
    return { status: "invalid", path: manifestPath };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "invalid", path: manifestPath };
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 2 || !record.entries || typeof record.entries !== "object" || Array.isArray(record.entries)) {
    return { status: "invalid", path: manifestPath };
  }
  const entries: Record<string, PendingCleanupManifestEntry> = {};
  for (const [id, entry] of Object.entries(record.entries as Record<string, unknown>)) {
    if (id.length !== 36 || !runId.test(id) || !isPendingManifestEntry(id, entry)) {
      return { status: "invalid", path: manifestPath };
    }
    entries[id] = entry;
  }
  let screenshots: Record<string, PendingScreenshotManifestEntry> | undefined;
  if (record.screenshots !== undefined) {
    if (!record.screenshots || typeof record.screenshots !== "object" || Array.isArray(record.screenshots)) {
      return { status: "invalid", path: manifestPath };
    }
    screenshots = {};
    for (const [key, entry] of Object.entries(record.screenshots as Record<string, unknown>)) {
      if (!isPendingScreenshotEntry(key, entry)) {
        return { status: "invalid", path: manifestPath };
      }
      screenshots[key] = entry;
    }
  }
  let displaced: Record<string, PendingDisplacedRecoveryEntry> | undefined;
  if (record.displaced !== undefined) {
    if (!record.displaced || typeof record.displaced !== "object" || Array.isArray(record.displaced)) {
      return { status: "invalid", path: manifestPath };
    }
    displaced = {};
    for (const [id, entry] of Object.entries(record.displaced as Record<string, unknown>)) {
      if (id.length !== 36 || !runId.test(id) || !isPendingDisplacedRecoveryEntry(id, entry)) {
        return { status: "invalid", path: manifestPath };
      }
      displaced[id] = entry;
    }
  }
  let commentRecoveries: Record<string, PendingCommentsRecoveryEntry> | undefined;
  if (record.commentRecoveries !== undefined) {
    if (!record.commentRecoveries || typeof record.commentRecoveries !== "object" || Array.isArray(record.commentRecoveries)) {
      return { status: "invalid", path: manifestPath };
    }
    commentRecoveries = {};
    for (const [id, entry] of Object.entries(record.commentRecoveries as Record<string, unknown>)) {
      if (id.length !== 36 || !runId.test(id) || !isPendingCommentsRecoveryEntry(id, entry)) {
        return { status: "invalid", path: manifestPath };
      }
      commentRecoveries[id] = entry;
    }
  }
  return {
    status: "ok",
    manifest: {
      version: 2,
      entries,
      ...(screenshots && Object.keys(screenshots).length > 0 ? { screenshots } : {}),
      ...(displaced && Object.keys(displaced).length > 0 ? { displaced } : {}),
      ...(commentRecoveries && Object.keys(commentRecoveries).length > 0 ? { commentRecoveries } : {}),
    },
    exists: true,
  };
}

const pendingManifestQueues = new Map<string, Promise<void>>();

async function serializePendingManifest<T>(pendingRoot: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(pendingRoot);
  const previous = pendingManifestQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const tail = previous.catch(() => {}).then(() => current);
  pendingManifestQueues.set(key, tail);
  await previous.catch(() => {});
  try {
    return await task();
  } finally {
    release();
    if (pendingManifestQueues.get(key) === tail) {
      pendingManifestQueues.delete(key);
    }
  }
}

async function pruneEmptyPendingRoot(pendingRoot: string): Promise<void> {
  await serializePendingManifest(pendingRoot, async () => {
    await rmdir(pendingRoot).catch(() => {});
  });
}

async function updatePendingManifest(
  pendingRoot: string,
  mutate: (manifest: PendingCleanupManifest) => boolean,
  createIfMissing = true,
): Promise<void> {
  await serializePendingManifest(pendingRoot, async () => {
    const maxDirRetries = createIfMissing ? 5 : 1;
    for (let attempt = 0; attempt < maxDirRetries; attempt++) {
      if (createIfMissing) {
        await ensureDirectory(pendingRoot);
      }
      try {
        await withDirectoryLock(
          join(pendingRoot, PENDING_MANIFEST_LOCK),
          PENDING_MANIFEST_FILE,
          "pending cleanup manifest",
          async () => {
            const current = await readPendingManifest(pendingRoot);
            if (current.status !== "ok") {
              throw new Error(`Pending cleanup manifest at ${current.path} is invalid or unsafe.`);
            }
            const changed = mutate(current.manifest);
            if (!changed) return;
            if (current.manifest.screenshots && Object.keys(current.manifest.screenshots).length === 0) {
              delete current.manifest.screenshots;
            }
            if (current.manifest.displaced && Object.keys(current.manifest.displaced).length === 0) {
              delete current.manifest.displaced;
            }
            if (current.manifest.commentRecoveries && Object.keys(current.manifest.commentRecoveries).length === 0) {
              delete current.manifest.commentRecoveries;
            }
            const hasEntries = Object.keys(current.manifest.entries).length > 0;
            const hasScreenshots = Boolean(current.manifest.screenshots && Object.keys(current.manifest.screenshots).length > 0);
            const hasDisplaced = Boolean(current.manifest.displaced && Object.keys(current.manifest.displaced).length > 0);
            const hasCommentRecoveries = Boolean(
              current.manifest.commentRecoveries && Object.keys(current.manifest.commentRecoveries).length > 0,
            );
            if (!hasEntries && !hasScreenshots && !hasDisplaced && !hasCommentRecoveries) {
              await rm(join(pendingRoot, PENDING_MANIFEST_FILE), { force: true });
            } else {
              await saveJson(pendingRoot, PENDING_MANIFEST_FILE, current.manifest);
            }
          },
          true,
        );
        return;
      } catch (error) {
        if (createIfMissing && hasCode(error, "ENOENT") && attempt + 1 < maxDirRetries) {
          // Concurrent process pruned an empty `.cleanup-pending` right before lock creation; recreate and retry.
          continue;
        }
        throw error;
      }
    }
  });
}

/**
 * Walks a newly staged run directory strictly (never following symlinks) to capture the
 * complete relative directory & regular-file SHA-256 inventory before deleting any file.
 */
async function inventoryStagedRunDirectory(
  rootDir: string,
): Promise<
  | { status: "ok"; dirs: string[]; files: Record<string, PendingManifestFileEntry>; bytes: number }
  | { status: "unsafe"; reason: "symlink_boundary" | "ownership_uncertain"; path: string }
> {
  const dirs: string[] = [];
  const files: Record<string, PendingManifestFileEntry> = {};
  let bytes = 0;

  const walk = async (
    dir: string,
    relPrefix: string,
  ): Promise<{ reason: "symlink_boundary" | "ownership_uncertain"; path: string } | null> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        return { reason: "symlink_boundary", path: full };
      }
      if (st.isDirectory()) {
        dirs.push(rel);
        const nested = await walk(full, rel);
        if (nested) return nested;
      } else if (st.isFile()) {
        const content = await readOptionalFile(full);
        if (content === undefined) {
          return { reason: "ownership_uncertain", path: full };
        }
        const sha256 = createHash("sha256").update(content).digest("hex");
        files[rel] = { kind: "file", sha256, size: content.length };
        bytes += content.length;
      } else {
        return { reason: "ownership_uncertain", path: full };
      }
    }
    return null;
  };

  const violation = await walk(rootDir, "");
  if (violation) return { status: "unsafe", ...violation };
  return { status: "ok", dirs, files, bytes };
}

type PendingEntryVerification =
  | {
      status: "ok";
      presentFiles: string[];
      presentDirs: string[];
      bytes: number;
    }
  | {
      status: "violations";
      violations: Array<{
        path: string;
        reason: "pending_dir_replaced" | "symlink_boundary" | "modified_pending_artifact" | "unexpected_pending_entry";
      }>;
    };

/**
 * Strictly verifies a staged `.cleanup-pending/<id>` directory against its lock-protected
 * manifest entry BEFORE deleting any file or subdirectory:
 * - Directory object `(dev, ino)` MUST match `(manifest.dirDev, manifest.dirIno)`.
 * - Missing inventoried files/subdirs (already deleted in an earlier partial attempt) are allowed.
 * - ANY unexpected entry, symlink, changed file kind, or SHA-256 mismatch aborts deletion
 *   and reports every offending path and reason so modified/swapped artifacts are preserved.
 */
async function verifyPendingRunDirectory(
  pendingRecord: string,
  manifestEntry: PendingCleanupManifestEntry,
): Promise<PendingEntryVerification> {
  const rootStat = await lstat(pendingRecord, { bigint: true });
  if (rootStat.isSymbolicLink()) {
    return { status: "violations", violations: [{ path: pendingRecord, reason: "symlink_boundary" }] };
  }
  if (!rootStat.isDirectory() ||
      rootStat.dev.toString() !== manifestEntry.dirDev ||
      rootStat.ino.toString() !== manifestEntry.dirIno) {
    return { status: "violations", violations: [{ path: pendingRecord, reason: "pending_dir_replaced" }] };
  }

  const allowedDirs = new Set(manifestEntry.dirs);
  const allowedFiles = manifestEntry.files;
  const presentFiles: string[] = [];
  const presentDirs: string[] = [];
  const violations: Array<{
    path: string;
    reason: "pending_dir_replaced" | "symlink_boundary" | "modified_pending_artifact" | "unexpected_pending_entry";
  }> = [];
  let bytes = 0;

  const inspectDir = async (dir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      let st;
      try {
        st = await lstat(full);
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        throw error;
      }
      if (st.isSymbolicLink()) {
        violations.push({
          path: full,
          reason: Object.hasOwn(allowedFiles, rel) ? "modified_pending_artifact" : "symlink_boundary",
        });
        continue;
      }
      if (st.isDirectory()) {
        if (Object.hasOwn(allowedFiles, rel)) {
          violations.push({ path: full, reason: "modified_pending_artifact" });
          continue;
        }
        if (!allowedDirs.has(rel)) {
          violations.push({ path: full, reason: "unexpected_pending_entry" });
          continue;
        }
        presentDirs.push(rel);
        await inspectDir(full, rel);
      } else if (st.isFile()) {
        if (!Object.hasOwn(allowedFiles, rel)) {
          violations.push({ path: full, reason: "unexpected_pending_entry" });
          continue;
        }
        const expected = allowedFiles[rel];
        const content = await readOptionalFile(full);
        if (content === undefined) continue;
        if (content.length !== expected.size ||
            createHash("sha256").update(content).digest("hex") !== expected.sha256) {
          violations.push({ path: full, reason: "modified_pending_artifact" });
          continue;
        }
        presentFiles.push(rel);
        bytes += content.length;
      } else {
        violations.push({
          path: full,
          reason: Object.hasOwn(allowedFiles, rel) ? "modified_pending_artifact" : "unexpected_pending_entry",
        });
      }
    }
  };

  await inspectDir(pendingRecord, "");
  if (violations.length > 0) {
    return { status: "violations", violations };
  }
  return { status: "ok", presentFiles, presentDirs, bytes };
}

function fileStamp(file: BigIntStats): string {
  return `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

async function directoryBytes(directory: string): Promise<number> {
  const entries = await readdir(directory);
  let bytes = 0;
  for (const name of entries) {
    const path = join(directory, name);
    try {
      const file = await lstat(path);
      if (file.isFile()) bytes += file.size;
      else if (file.isDirectory()) bytes += await directoryBytes(path);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
  }
  return bytes;
}

function isComment(value: unknown): value is ExhibitComment {
  if (!value || typeof value !== "object") return false;
  const { id, text, createdAt, updatedAt } = value as Partial<ExhibitComment>;
  return typeof id === "string" && id.length === 36 && runId.test(id) &&
    typeof text === "string" && typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt)) &&
    (updatedAt === undefined || (typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt))));
}

export function validateComments(comments: unknown, path: string): Comments {
  if (!comments || typeof comments !== "object" || Array.isArray(comments) ||
      !Object.entries(comments).every(([id, thread]) => id.length === 36 && runId.test(id) &&
        Array.isArray(thread) && thread.every(isComment))) {
    throw new Error(`Invalid comments in ${path}.`);
  }
  return comments as Comments;
}

function stripEmptyCommentThreads(comments: Comments): Comments {
  const result: Comments = {};
  for (const [id, thread] of Object.entries(comments)) {
    if (thread.length > 0) result[id] = thread;
  }
  return result;
}

async function readComments(directory: string): Promise<Comments> {
  const path = join(directory, "comments.json");
  const comments = await readOptionalJson(path);
  if (comments === undefined) return {};
  return validateComments(comments, path);
}

const SAFE_SCREENSHOT_REL_PATTERN = /^screenshots\/([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?)$/;

function computeRunRevision(run: Run, comments: Comments): string {
  return createHash("sha256")
    .update(JSON.stringify({ run, comments }))
    .digest("hex");
}

export class RunStore {
  private readonly home: string;
  private readonly runs: string;
  private readonly runCache = new Map<string, Cached<StoredRun>>();
  private readonly commentCache = new Map<string, Cached<Comments>>();
  private listed: RunList = { runs: [], invalidRuns: [], pendingLeftovers: [] };

  protected async saveRunFile(directory: string, run: Run): Promise<void> {
    await save(directory, run);
  }

  protected async saveCommentsFile(directory: string, comments: Comments): Promise<void> {
    await saveJson(directory, "comments.json", comments);
  }

  protected async unlinkFile(path: string): Promise<void> {
    await rm(path, { force: false });
  }

  protected async renamePath(from: string, to: string): Promise<void> {
    await rename(from, to);
  }

  protected async lstatPath(path: string): Promise<BigIntStats> {
    return lstat(path, { bigint: true });
  }

  protected async updatePendingCleanupManifest(
    pendingRoot: string,
    mutate: (manifest: PendingCleanupManifest) => boolean,
    createIfMissing = true,
  ): Promise<void> {
    await updatePendingManifest(pendingRoot, mutate, createIfMissing);
  }

  constructor(dataDir: string = sharedDataDir()) {
    this.home = resolve(dataDir);
    this.runs = join(this.home, "runs");
  }

  get dataDir(): string {
    return this.home;
  }

  get runsDir(): string {
    return this.runs;
  }

  async start(run: Run): Promise<StoredRun> {
    await ensureDirectory(this.home);
    await ensureDirectory(this.runs);
    const staging = await mkdtemp(join(this.runs, ".start-"));
    const directory = join(this.runs, run.id);
    try {
      await mkdir(join(staging, "screenshots"));
      await save(staging, run);
      await rename(staging, directory);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return { path: join(directory, "run.json"), run };
  }

  private async read(directory: string, id: string): Promise<StoredRun> {
    const path = join(directory, "run.json");
    const file = await this.lstatPath(path);
    if (!file.isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const stamp = fileStamp(file);
    const cached = this.runCache.get(id);
    if (cached?.stamp === stamp) return cached.value;
    const contents = await readOptionalFile(path);
    if (!contents) throw new Error(`Run file ${path} disappeared.`);
    const run = parseJson(contents.toString("utf8"), path);
    assertRun(run, path);
    if (run.id !== id) throw new Error(`Run id in ${path} does not match its directory.`);
    const value = { path, run };
    this.runCache.set(id, { stamp, value });
    return value;
  }

  private async recordIds(): Promise<string[]> {
    let entries: Dirent[];
    try {
      await requireDirectory(this.home);
      await requireDirectory(this.runs);
      entries = await readdir(this.runs, { withFileTypes: true });
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
      entries = [];
    }
    return entries.filter((entry) => entry.isDirectory() && entry.name.length === 36 && runId.test(entry.name))
      .map(({ name }) => name);
  }

  async listPendingLeftovers(): Promise<PendingCleanupLeftover[]> {
    const pendingRoot = join(this.runs, ".cleanup-pending");
    try {
      const pendingStat = await lstat(pendingRoot);
      if (pendingStat.isSymbolicLink() || !pendingStat.isDirectory()) return [];
      const manifestRead = await readPendingManifest(pendingRoot);
      if (manifestRead.status !== "ok") return [];
      const leftovers: PendingCleanupLeftover[] = [];
      for (const [id, entry] of Object.entries(manifestRead.manifest.entries)) {
        const pendingRecord = join(pendingRoot, id);
        try {
          const st = await lstat(pendingRecord);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            leftovers.push({ id, title: entry.title, path: pendingRecord, kind: "run", runId: id });
          }
        } catch {
          // Already absent on disk; omit from active leftovers.
        }
      }
      for (const [key, entry] of Object.entries(manifestRead.manifest.screenshots ?? {})) {
        const match = SAFE_SCREENSHOT_REL_PATTERN.exec(entry.relPath);
        if (!match) continue;
        const fullPath = join(this.runs, entry.runId, "screenshots", match[1]);
        try {
          const st = await lstat(fullPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            leftovers.push({
              id: key,
              title: `${entry.title} (${basename(entry.relPath)})`,
              path: fullPath,
              kind: "screenshot",
              runId: entry.runId,
              relPath: entry.relPath,
            });
          }
        } catch {
          // Already absent on disk; omit from active leftovers.
        }
      }
      for (const [id, entry] of Object.entries(manifestRead.manifest.displaced ?? {})) {
        const presentFiles: PendingDisplacedFileInfo[] = [];
        for (const file of entry.files) {
          const stagedPath = join(this.runs, file.stagedRelPath);
          const originalPath = join(this.runs, file.originalRelPath);
          try {
            await lstat(stagedPath);
            presentFiles.push({
              relPath: file.relPath,
              stagedPath,
              originalPath,
              restoreError: file.restoreError,
            });
          } catch {
            // Already moved/restored on disk.
          }
        }
        if (presentFiles.length > 0) {
          const stageDir = join(this.runs, entry.stageDirRel);
          leftovers.push({
            id,
            title: entry.title,
            path: stageDir,
            kind: "displaced_recovery",
            runId: entry.runId,
            stagedPath: presentFiles[0].stagedPath,
            originalPath: presentFiles[0].originalPath,
            files: presentFiles,
          });
        }
      }
      for (const [id, entry] of Object.entries(manifestRead.manifest.commentRecoveries ?? {})) {
        const backupPath = join(pendingRoot, entry.backupFile);
        const originalPath = join(this.runs, entry.runId, "comments.json");
        try {
          const st = await this.lstatPath(backupPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            leftovers.push({
              id,
              title: entry.title,
              path: backupPath,
              kind: "comments_recovery",
              runId: entry.runId,
              relPath: "comments.json",
              stagedPath: backupPath,
              originalPath,
            });
          }
        } catch (error) {
          if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTDIR")) {
            leftovers.push({
              id,
              title: entry.title,
              path: backupPath,
              kind: "comments_recovery",
              runId: entry.runId,
              relPath: "comments.json",
              stagedPath: backupPath,
              originalPath,
            });
          }
        }
      }
      leftovers.sort((a, b) => a.id.localeCompare(b.id));
      return leftovers;
    } catch {
      return [];
    }
  }

  async list(): Promise<RunList> {
    const ids = new Set(await this.recordIds());
    for (const id of this.runCache.keys()) if (!ids.has(id)) this.runCache.delete(id);
    for (const id of this.commentCache.keys()) if (!ids.has(id)) this.commentCache.delete(id);
    const [discovered, pendingLeftovers] = await Promise.all([
      Promise.all([...ids].map(async (id) => {
        const directory = join(this.runs, id);
        try {
          return await this.read(directory, id);
        } catch (error) {
          return { id, path: join(directory, "run.json"), error: (error as Error).message };
        }
      })),
      this.listPendingLeftovers(),
    ]);
    const runs = discovered.filter((entry) => "run" in entry);
    const invalidRuns = discovered.filter((entry) => "error" in entry);
    runs.sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt) || b.run.id.localeCompare(a.run.id));
    invalidRuns.sort((a, b) => a.id.localeCompare(b.id));
    if (runs.length !== this.listed.runs.length || runs.some((run, i) => run !== this.listed.runs[i]) ||
        JSON.stringify(invalidRuns) !== JSON.stringify(this.listed.invalidRuns) ||
        JSON.stringify(pendingLeftovers) !== JSON.stringify(this.listed.pendingLeftovers)) {
      this.listed = { runs, invalidRuns, pendingLeftovers };
    }
    return this.listed;
  }

  async screenshot(id: string, name: string): Promise<Buffer | undefined> {
    if (!runId.test(id)) return;
    const directory = join(this.runs, id);
    const screenshots = join(directory, "screenshots");
    try {
      for (const path of [this.home, this.runs, directory, screenshots]) await requireDirectory(path);
      const { run } = await this.read(directory, id);
      const reference = `screenshots/${name}`;
      if (!run.steps.some((step) => stepScreenshots(step).includes(reference))) return;
      const path = join(screenshots, name);
      if (!(await lstat(path)).isFile()) return;
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if ((await file.stat()).isFile()) return await file.readFile();
      } finally {
        await file.close();
      }
    } catch {
      // Unreadable reports or images are unavailable to the viewer.
      return;
    }
  }

  private async probeRunDirectoryForRecovery(
    id: string,
  ): Promise<
    | { status: "present"; path: string }
    | { status: "absent" }
    | { status: "error"; path: string; code: RunCleanupFailed["code"]; error: string }
  > {
    if (id.length !== 36 || !runId.test(id)) {
      return { status: "error", path: join(this.runs, id), code: "failed", error: `Invalid run id ${id}.` };
    }
    const directory = join(this.runs, id);
    for (const path of [this.home, this.runs, directory]) {
      let st: BigIntStats;
      try {
        st = await this.lstatPath(path);
      } catch (error) {
        if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) {
          return { status: "absent" };
        }
        const message = (error as Error).message;
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
        return {
          status: "error",
          path,
          code: isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
          error: message,
        };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return {
          status: "error",
          path,
          code: "failed",
          error: `Expected a directory at ${path}.`,
        };
      }
    }
    return { status: "present", path: directory };
  }

  private async existingDirectory(id: string): Promise<string | undefined> {
    if (id.length !== 36 || !runId.test(id)) return;
    const directory = join(this.runs, id);
    try {
      await requireDirectory(this.home);
      await requireDirectory(this.runs);
      await requireDirectory(directory);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    return directory;
  }

  async usage(): Promise<{ records: number; bytes: number }> {
    let records = 0;
    let bytes = 0;
    for (const id of await this.recordIds()) {
      const directory = await this.existingDirectory(id);
      if (!directory) continue;
      try {
        bytes += await directoryBytes(directory);
        records++;
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
    return { records, bytes };
  }

  async deletionPreview(id: string, measure = false) {
    const directory = await this.existingDirectory(id);
    if (!directory) throw new RunMutationError("not_found", 404, `Run ${id} was not found.`);
    const stored = await this.read(directory, id);
    if (stored.run.verdict === undefined) {
      throw new RunMutationError("in_progress", 409, `Run ${id} is still in progress.`);
    }
    const commentsMap = await readComments(directory);
    const comments = Object.values(commentsMap).reduce((count, thread) => count + thread.length, 0);
    const exhibits = stored.run.steps.length + stored.run.checks.length;
    const screenshots = new Set(stored.run.steps.flatMap(stepScreenshots)).size;
    const revision = computeRunRevision(stored.run, commentsMap);
    return { ...stored, comments, exhibits, screenshots, revision, bytes: measure ? await directoryBytes(directory) : 0 };
  }

  private planItemDeletion(run: Run, comments: Comments, itemIds: readonly string[]) {
    if (!itemIds.length || !itemIds.every((itemId) => itemId.length === 36 && runId.test(itemId))) {
      throw new RunMutationError("invalid", 400, "Invalid timeline item selection.");
    }
    const deleteSet = new Set(itemIds);
    if (deleteSet.size !== itemIds.length) {
      throw new RunMutationError("invalid", 400, "Duplicate timeline item IDs.");
    }
    if (run.verdict === undefined) {
      throw new RunMutationError("in_progress", 409, `Run ${run.id} is still in progress.`);
    }
    const existingIds = new Set([...run.steps.map((step) => step.id), ...run.checks.map((check) => check.id)]);
    for (const itemId of deleteSet) {
      if (!existingIds.has(itemId)) {
        throw new RunMutationError("conflict", 409, `Timeline item ${itemId} was already removed or changed.`);
      }
    }
    const deletedSteps = run.steps.filter((step) => deleteSet.has(step.id));
    const remainingSteps = run.steps.filter((step) => !deleteSet.has(step.id));
    const remainingChecks = run.checks.filter((check) => !deleteSet.has(check.id));
    const removedPaths = new Set(deletedSteps.flatMap(stepScreenshots));
    const keptPaths = new Set(remainingSteps.flatMap(stepScreenshots));
    const exclusivePaths = [...removedPaths].filter((path) => !keptPaths.has(path));
    const sharedPreservedPaths = [...removedPaths].filter((path) => keptPaths.has(path));
    let removedComments = 0;
    let commentsChanged = false;
    const nextComments: Comments = {};
    for (const [exhibitId, thread] of Object.entries(comments)) {
      if (deleteSet.has(exhibitId)) {
        removedComments += thread.length;
        commentsChanged = true;
      } else {
        nextComments[exhibitId] = thread;
      }
    }
    const revision = computeRunRevision(run, comments);
    return {
      deleteSet,
      remainingSteps,
      remainingChecks,
      exclusivePaths,
      sharedPreservedPaths,
      removedComments,
      commentsChanged,
      nextComments,
      revision,
    };
  }

  async previewDeleteItems(id: string, itemIds: readonly string[]): Promise<RunItemsDeletePreview> {
    if (id.length !== 36 || !runId.test(id)) {
      throw new RunMutationError("invalid", 400, "Invalid run id.");
    }
    const directory = await this.existingDirectory(id);
    if (!directory) throw new RunMutationError("not_found", 404, `Run ${id} was not found.`);
    const { run } = await this.read(directory, id);
    const comments = await readComments(directory);
    const plan = this.planItemDeletion(run, comments, itemIds);
    return {
      id,
      revision: plan.revision,
      items: itemIds.length,
      screenshots: plan.exclusivePaths.length,
      sharedScreenshots: plan.sharedPreservedPaths.length,
      comments: plan.removedComments,
    };
  }

  async deleteItems(id: string, itemIds: readonly string[], expectedRevision: string): Promise<RunItemsDeleteResult> {
    if (id.length !== 36 || !runId.test(id)) {
      throw new RunMutationError("invalid", 400, "Invalid run id.");
    }
    if (!SHA256_HEX_PATTERN.test(expectedRevision)) {
      throw new RunMutationError("invalid", 400, "Invalid run revision.");
    }
    const directory = await this.existingDirectory(id);
    if (!directory) throw new RunMutationError("not_found", 404, `Run ${id} was not found.`);
    return this.withRunLock(directory, id, async () => {
      const verifiedDir = await this.existingDirectory(id);
      if (!verifiedDir) throw new RunMutationError("not_found", 404, `Run ${id} was not found.`);
      const { run } = await this.read(verifiedDir, id);
      const comments = await readComments(verifiedDir);
      const plan = this.planItemDeletion(run, comments, itemIds);
      if (plan.revision !== expectedRevision) {
        throw new RunMutationError("conflict", 409, `Run ${id} changed since the preview. Review it and try again.`);
      }
      const nextRun: Run = {
        ...structuredClone(run),
        steps: structuredClone(plan.remainingSteps),
        checks: structuredClone(plan.remainingChecks),
      };
      // Validate nextRun BEFORE writing any file.
      assertRun(nextRun, join(verifiedDir, "run.json"));

      // Identify all candidate exclusive screenshots BEFORE mutating run.json/comments.json so we can
      // pre-register them in `.cleanup-pending/manifest.json`. If registration fails, nothing is mutated
      // and no exclusive screenshot can ever be silently orphaned into an untrackable state.
      const candidateExclusivePaths: Array<{ rel: string; full: string }> = [];
      for (const rel of plan.exclusivePaths) {
        const match = SAFE_SCREENSHOT_REL_PATTERN.exec(rel);
        if (!match) continue;
        const full = join(verifiedDir, "screenshots", match[1]);
        try {
          const st = await lstat(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          candidateExclusivePaths.push({ rel, full });
        } catch (error) {
          if (!hasCode(error, "ENOENT")) {
            // Uninspectable path (e.g. locked parent dir): still track as a candidate leftover.
            candidateExclusivePaths.push({ rel, full });
          }
        }
      }

      const pendingRoot = join(this.runs, ".cleanup-pending");
      const existingLeftovers = await this.listPendingLeftovers();
      const existingRecovery = existingLeftovers.find(
        (item) => (item.kind === "displaced_recovery" || item.kind === "comments_recovery") && item.runId === id,
      );
      if (existingRecovery) {
        throw new RunMutationError(
          "pending_leftover",
          500,
          `Run ${id} has pending recovery files at ${existingRecovery.path}. Retry pending cleanup to restore them before deleting timeline items.`,
          existingRecovery,
        );
      }

      const addedManifestKeys = new Set<string>();
      const hadCommentsFile = plan.commentsChanged
        ? await lstat(join(verifiedDir, "comments.json")).then(() => true, () => false)
        : false;
      const originalCommentsBytes = plan.commentsChanged && hadCommentsFile
        ? await readOptionalFile(join(verifiedDir, "comments.json"))
        : undefined;

      let commentsRecoveryId: string | null = null;
      let commentsBackupFile: string | null = null;
      let commentsBackupPath: string | null = null;
      let commentsBackupEntry: PendingCommentsRecoveryEntry | null = null;

      if (originalCommentsBytes !== undefined) {
        commentsRecoveryId = randomUUID();
        commentsBackupFile = `.comments-recovery-${commentsRecoveryId}.json`;
        commentsBackupPath = join(pendingRoot, commentsBackupFile);
        const recordedAt = new Date().toISOString();
        commentsBackupEntry = {
          id: commentsRecoveryId,
          runId: id,
          title: run.title,
          backupFile: commentsBackupFile,
          deletedIds: [...itemIds],
          sha256: createHash("sha256").update(originalCommentsBytes).digest("hex"),
          size: originalCommentsBytes.length,
          recordedAt,
          triggerError: "",
          restoreError: "",
        };
        try {
          await ensureDirectory(pendingRoot);
          const backupHandle = await open(commentsBackupPath, "wx", 0o600);
          try {
            await backupHandle.writeFile(originalCommentsBytes);
          } finally {
            await backupHandle.close();
          }
        } catch (error) {
          await rm(commentsBackupPath, { force: true }).catch(() => {});
          await pruneEmptyPendingRoot(pendingRoot);
          throw new RunMutationError(
            "failed",
            500,
            `Could not stage comments backup for run ${id}; no timeline items were deleted: ${(error as Error).message}`,
          );
        }
      }

      if (candidateExclusivePaths.length > 0 || commentsBackupEntry !== null) {
        const recordedAt = new Date().toISOString();
        try {
          await this.updatePendingCleanupManifest(pendingRoot, (current) => {
            if (candidateExclusivePaths.length > 0) {
              if (!current.screenshots) current.screenshots = {};
              for (const { rel } of candidateExclusivePaths) {
                const key = `${id}/${rel}`;
                if (!Object.hasOwn(current.screenshots, key)) {
                  addedManifestKeys.add(key);
                }
                current.screenshots[key] = {
                  runId: id,
                  title: run.title,
                  relPath: rel,
                  recordedAt,
                };
              }
            }
            if (commentsBackupEntry && commentsRecoveryId) {
              if (!current.commentRecoveries) current.commentRecoveries = {};
              current.commentRecoveries[commentsRecoveryId] = commentsBackupEntry;
            }
            return true;
          }, true);
        } catch (error) {
          if (commentsBackupPath) {
            await rm(commentsBackupPath, { force: true }).catch(() => {});
            await pruneEmptyPendingRoot(pendingRoot);
          }
          throw new RunMutationError(
            "failed",
            500,
            `Could not prepare pending cleanup tracking for run ${id}; no timeline items were deleted: ${(error as Error).message}`,
          );
        }
      }

      const clearCommentsRecoveryBackup = async (): Promise<void> => {
        if (!commentsRecoveryId || !commentsBackupPath) return;
        const recoveryId = commentsRecoveryId;
        const backupPath = commentsBackupPath;
        await rm(backupPath, { force: true }).catch(() => {});
        await this.updatePendingCleanupManifest(
          pendingRoot,
          (current) => {
            if (!current.commentRecoveries || !Object.hasOwn(current.commentRecoveries, recoveryId)) {
              return false;
            }
            delete current.commentRecoveries[recoveryId];
            return true;
          },
          false,
        ).catch(() => {});
      };

      const rollbackPreRegisteredManifest = async (keepCommentsRecovery: boolean): Promise<void> => {
        const shouldRemoveScreenshots = addedManifestKeys.size > 0;
        const shouldRemoveComments = !keepCommentsRecovery && commentsRecoveryId !== null;
        if (shouldRemoveComments && commentsBackupPath) {
          await rm(commentsBackupPath, { force: true }).catch(() => {});
        }
        if (shouldRemoveScreenshots || shouldRemoveComments) {
          await this.updatePendingCleanupManifest(
            pendingRoot,
            (current) => {
              let changed = false;
              if (shouldRemoveScreenshots && current.screenshots) {
                for (const key of addedManifestKeys) {
                  if (Object.hasOwn(current.screenshots, key)) {
                    delete current.screenshots[key];
                    changed = true;
                  }
                }
              }
              if (shouldRemoveComments && commentsRecoveryId && current.commentRecoveries) {
                if (Object.hasOwn(current.commentRecoveries, commentsRecoveryId)) {
                  delete current.commentRecoveries[commentsRecoveryId];
                  changed = true;
                }
              }
              return changed;
            },
            false,
          ).catch(() => {});
        }
        if (!keepCommentsRecovery) {
          await pruneEmptyPendingRoot(pendingRoot);
        }
      };

      // Persist comments.json FIRST after staging a durable backup in `.cleanup-pending/`.
      // If saving run.json fails, roll back comments.json immediately. If immediate rollback
      // ALSO fails (e.g. persistent Windows file lock), preserve the durable backup and manifest
      // entry so recovery restores the exact original comments even after a RunStore/process restart.
      let commentsWritten = false;
      try {
        if (plan.commentsChanged) {
          await this.saveCommentsFile(verifiedDir, plan.nextComments);
          commentsWritten = true;
        }
        await this.saveRunFile(verifiedDir, nextRun);
      } catch (error) {
        let rollbackFailure: unknown = null;
        if (commentsWritten) {
          try {
            if (hadCommentsFile) await this.saveCommentsFile(verifiedDir, comments);
            else await rm(join(verifiedDir, "comments.json"), { force: true });
          } catch (rollbackError) {
            rollbackFailure = rollbackError;
          }
        }
        if (rollbackFailure && commentsRecoveryId && commentsBackupPath && commentsBackupEntry) {
          const triggerMsg = (error as Error).message;
          const restoreMsg = (rollbackFailure as Error).message;
          const recoveryId = commentsRecoveryId;
          const updatedEntry: PendingCommentsRecoveryEntry = {
            ...commentsBackupEntry,
            triggerError: triggerMsg,
            restoreError: restoreMsg,
          };
          await this.updatePendingCleanupManifest(
            pendingRoot,
            (current) => {
              if (!current.commentRecoveries) current.commentRecoveries = {};
              current.commentRecoveries[recoveryId] = updatedEntry;
              return true;
            },
            true,
          ).catch(() => {});
          await rollbackPreRegisteredManifest(true);
          this.runCache.delete(id);
          this.commentCache.delete(id);
          this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
          const originalCommentsPath = join(verifiedDir, "comments.json");
          const pendingLeftover: PendingCleanupLeftover = {
            id: recoveryId,
            title: run.title,
            path: commentsBackupPath,
            kind: "comments_recovery",
            runId: id,
            relPath: "comments.json",
            stagedPath: commentsBackupPath,
            originalPath: originalCommentsPath,
          };
          throw new RunMutationError(
            "pending_leftover",
            500,
            `Failed to update run ${id} (${triggerMsg}) and immediate comments.json rollback also failed (${restoreMsg}). Original comments were durably preserved at ${commentsBackupPath}; run pending cleanup recovery after the file lock clears to restore comments.json.`,
            pendingLeftover,
          );
        }
        await rollbackPreRegisteredManifest(false);
        this.runCache.delete(id);
        this.commentCache.delete(id);
        this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
        throw error;
      }
      // Both comments.json and run.json committed cleanly; drop the staged rollback backup.
      if (commentsRecoveryId) {
        await clearCommentsRecoveryBackup();
        if (candidateExclusivePaths.length === 0) {
          await pruneEmptyPendingRoot(pendingRoot);
        }
      }
      this.runCache.delete(id);
      this.commentCache.delete(id);
      this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };

      let removedScreenshots = 0;
      const prunedScreenshotKeys: string[] = [];
      const failedScreenshots: string[] = [];
      const failedScreenshotDetails: FailedScreenshotCleanup[] = [];
      for (const { rel, full } of candidateExclusivePaths) {
        try {
          const st = await lstat(full);
          if (st.isSymbolicLink() || !st.isFile()) {
            prunedScreenshotKeys.push(`${id}/${rel}`);
            continue;
          }
          await this.unlinkFile(full);
          removedScreenshots++;
          prunedScreenshotKeys.push(`${id}/${rel}`);
        } catch (error) {
          if (hasCode(error, "ENOENT")) {
            prunedScreenshotKeys.push(`${id}/${rel}`);
          } else {
            failedScreenshots.push(rel);
            failedScreenshotDetails.push({ path: rel, error: (error as Error).message });
          }
        }
      }

      if (prunedScreenshotKeys.length > 0) {
        await this.updatePendingCleanupManifest(
          pendingRoot,
          (current) => {
            if (!current.screenshots) return false;
            let changed = false;
            for (const key of prunedScreenshotKeys) {
              if (Object.hasOwn(current.screenshots, key)) {
                delete current.screenshots[key];
                changed = true;
              }
            }
            return changed;
          },
          false,
        ).catch(() => {});
      }

      const partialCleanupFailure = failedScreenshots.length > 0;
      const pendingLeftovers: PendingCleanupLeftover[] = [];
      if (partialCleanupFailure) {
        for (const rel of failedScreenshots) {
          const match = SAFE_SCREENSHOT_REL_PATTERN.exec(rel);
          if (!match) continue;
          const full = join(verifiedDir, "screenshots", match[1]);
          pendingLeftovers.push({
            id: `${id}/${rel}`,
            title: `${run.title} (${basename(rel)})`,
            path: full,
            kind: "screenshot",
            runId: id,
            relPath: rel,
          });
        }
        this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
      } else if (candidateExclusivePaths.length > 0) {
        await pruneEmptyPendingRoot(pendingRoot);
      }

      const warning = partialCleanupFailure
        ? `Removed ${itemIds.length} timeline item(s), but ${failedScreenshots.length} exclusive screenshot file(s) could not be deleted: ${failedScreenshots.join(", ")}. Retry pending cleanup after unlocking permissions.`
        : undefined;

      return {
        id,
        run: nextRun,
        deletedIds: [...itemIds],
        removedScreenshots,
        preservedSharedScreenshots: plan.sharedPreservedPaths.length,
        removedComments: plan.removedComments,
        failedScreenshots,
        failedScreenshotDetails,
        partialCleanupFailure,
        pendingLeftovers,
        ...(warning ? { warning } : {}),
      };
    }, false);
  }

  /**
   * Re-scans ALL current runs and their timeline items on disk to verify whether
   * a pending leftover screenshot file is still referenced by ANY item or run
   * (same-run relative path match OR cross-run resolved path / device+inode match).
   */
  private async inspectScreenshotReferences(
    targetRunId: string,
    targetRelPath: string,
    targetFullPath: string,
    targetStat: BigIntStats,
  ): Promise<"referenced" | "unreferenced" | "unverifiable"> {
    const resolvedTarget = resolve(targetFullPath);
    const ids = await this.recordIds();

    // If the owning run directory still exists on disk, its run.json MUST be readable and valid
    // before we ever unlink a screenshot inside it.
    if (ids.includes(targetRunId)) {
      const targetDir = join(this.runs, targetRunId);
      try {
        const { run } = await this.read(targetDir, targetRunId);
        if (run.steps.some((step) => stepScreenshots(step).includes(targetRelPath))) {
          return "referenced";
        }
      } catch (error) {
        if (!hasCode(error, "ENOENT")) return "unverifiable";
      }
    }

    for (const otherId of ids) {
      const otherDir = join(this.runs, otherId);
      let otherRun: Run;
      try {
        ({ run: otherRun } = await this.read(otherDir, otherId));
      } catch {
        continue;
      }
      for (const step of otherRun.steps) {
        for (const ref of stepScreenshots(step)) {
          if (otherId === targetRunId && ref === targetRelPath) {
            return "referenced";
          }
          const refFull = resolve(otherDir, ref);
          if (refFull === resolvedTarget) {
            return "referenced";
          }
          try {
            const refStat = await stat(refFull, { bigint: true });
            if (refStat.dev === targetStat.dev && refStat.ino === targetStat.ino) {
              return "referenced";
            }
          } catch {
            // Missing or unreadable reference in another run cannot alias this file.
          }
        }
      }
    }
    return "unreferenced";
  }

  /**
   * Non-destructively restores a single staged file or symlink back to `originalFull` inside `runDir`.
   * Shared identically by BOTH initial pre-check rollback (`verifyNonMetadataMovable`) and retry recovery
   * (`sweepPendingRuns` / `processDisplaced`), guaranteeing zero raw-rename overwrites anywhere.
   */
  private async restoreDisplacedFile(
    runDir: string,
    relPath: string,
    stagedFull: string,
    originalFull: string,
    existingStagedStat?: BigIntStats,
  ): Promise<
    | { status: "restored" }
    | { status: "missing_staged" }
    | { status: "failed"; code: "conflict" | "permission_denied" | "failed"; path: string; error: string }
  > {
    let stagedStat = existingStagedStat;
    if (!stagedStat) {
      try {
        stagedStat = await lstat(stagedFull, { bigint: true });
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { status: "missing_staged" };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        return {
          status: "failed",
          code: isPerm ? "permission_denied" : "failed",
          path: stagedFull,
          error: (error as Error).message,
        };
      }
    }

    // Non-destructively verify every ancestor component inside `runDir` before inspecting or writing.
    const relParts = relPath.split("/");
    let currAncestor = runDir;
    let firstMissingAncestorIdx = -1;
    for (let idx = 0; idx < relParts.length - 1; idx++) {
      currAncestor = join(currAncestor, relParts[idx]);
      try {
        const ancStat = await lstat(currAncestor);
        if (ancStat.isSymbolicLink() || !ancStat.isDirectory()) {
          const ancKind = ancStat.isSymbolicLink() ? "symlink" : ancStat.isFile() ? "file" : "non-directory";
          return {
            status: "failed",
            code: "conflict",
            path: currAncestor,
            error: `Path conflict restoring ${relPath}: ancestor path ${currAncestor} is occupied by an existing ${ancKind}. Clear the occupying ${ancKind} and retry pending cleanup.`,
          };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          firstMissingAncestorIdx = idx;
          break;
        }
        const isConflict = hasCode(error, "ENOTDIR");
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        return {
          status: "failed",
          code: isConflict ? "conflict" : isPerm ? "permission_denied" : "failed",
          path: currAncestor,
          error: (error as Error).message,
        };
      }
    }

    // Non-destructively check whether the original target path is currently occupied (file, symlink, directory, or entry).
    let occupiedKind: string | null = null;
    try {
      const origStat = await lstat(originalFull);
      occupiedKind = origStat.isDirectory()
        ? "directory"
        : origStat.isSymbolicLink()
          ? "symlink"
          : origStat.isFile()
            ? "file"
            : "entry";
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        const isConflict = hasCode(error, "ENOTDIR");
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        return {
          status: "failed",
          code: isConflict ? "conflict" : isPerm ? "permission_denied" : "failed",
          path: originalFull,
          error: (error as Error).message,
        };
      }
    }

    if (occupiedKind !== null) {
      // NEVER overwrite the occupying path, NEVER delete the staged original, and NEVER drop its tracking entry!
      return {
        status: "failed",
        code: "conflict",
        path: originalFull,
        error: `Path conflict restoring ${relPath}: original path ${originalFull} is occupied by an existing ${occupiedKind}. Clear or move the occupying ${occupiedKind} and retry pending cleanup.`,
      };
    }

    try {
      // Create any missing ancestor directories step-by-step and verify none is a symlink or non-directory.
      if (firstMissingAncestorIdx !== -1) {
        let buildDir = runDir;
        for (let idx = 0; idx < relParts.length - 1; idx++) {
          buildDir = join(buildDir, relParts[idx]);
          if (idx >= firstMissingAncestorIdx) {
            try {
              await mkdir(buildDir);
            } catch (mkdirErr) {
              if (!hasCode(mkdirErr, "EEXIST")) throw mkdirErr;
            }
          }
          const dirStat = await lstat(buildDir);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            const ancKind = dirStat.isSymbolicLink() ? "symlink" : dirStat.isFile() ? "file" : "non-directory";
            return {
              status: "failed",
              code: "conflict",
              path: buildDir,
              error: `Path conflict restoring ${relPath}: ancestor path ${buildDir} is occupied by an existing ${ancKind}. Clear the occupying ${ancKind} and retry pending cleanup.`,
            };
          }
        }
      }

      const usesDefaultRename = this.renamePath === RunStore.prototype.renamePath;
      if (usesDefaultRename && !stagedStat.isSymbolicLink() && stagedStat.isFile()) {
        // Atomic non-overwriting move via hard link (or COPYFILE_EXCL fallback) + unlink so a concurrent occupant is never clobbered.
        let materialized = false;
        try {
          await link(stagedFull, originalFull);
          materialized = true;
        } catch (linkError) {
          if (hasCode(linkError, "EXDEV") || hasCode(linkError, "ENOTSUP") || hasCode(linkError, "ENOSYS")) {
            await copyFile(stagedFull, originalFull, constants.COPYFILE_EXCL);
            materialized = true;
          } else {
            throw linkError;
          }
        }
        if (materialized) {
          try {
            await unlink(stagedFull);
          } catch (unlinkError) {
            await rm(originalFull, { force: true }).catch(() => {});
            throw unlinkError;
          }
        }
      } else if (usesDefaultRename && stagedStat.isSymbolicLink()) {
        // Atomic non-overwriting symlink restoration: symlink() fails with EEXIST if anything appeared at originalFull.
        const linkTarget = await readlink(stagedFull);
        await symlink(linkTarget, originalFull);
        try {
          await unlink(stagedFull);
        } catch (unlinkError) {
          await rm(originalFull, { force: true }).catch(() => {});
          throw unlinkError;
        }
      } else {
        await this.renamePath(stagedFull, originalFull);
      }
      return { status: "restored" };
    } catch (error) {
      // NEVER delete `stagedFull` if restoring fails!
      const isConflict =
        hasCode(error, "EEXIST") ||
        hasCode(error, "EISDIR") ||
        hasCode(error, "ENOTDIR") ||
        hasCode(error, "ENOTEMPTY");
      const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
      const errMsg = isConflict
        ? `Path conflict restoring ${relPath}: original path ${originalFull} is occupied (${(error as Error).message}). Clear or move the occupying entry and retry pending cleanup.`
        : (error as Error).message;
      return {
        status: "failed",
        code: isConflict ? "conflict" : isPerm ? "permission_denied" : "failed",
        path: isConflict ? originalFull : stagedFull,
        error: errMsg,
      };
    }
  }

  private async restoreStagedDirectoryIfAbsent(from: string, to: string): Promise<boolean> {
    try {
      await lstat(to);
      // Target directory path is already occupied (file, symlink, or directory); never overwrite it.
      return false;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) return false;
    }
    try {
      await this.renamePath(from, to);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Tests moving every non-metadata entry (screenshots, subdirs' files, symlinks) out of `directory`
   * into a temporary sibling directory and back WITHOUT deleting or overwriting any file.
   * If any exclusive file cannot be moved, every already-moved entry is restored through the same
   * non-overwriting conflict-checked helper used by pending cleanup retry.
   * If restoring ANY moved file back to its original path fails or conflicts with an occupying entry,
   * BOTH the occupying entry and the staged copy are preserved untouched and recorded in
   * `.cleanup-pending/manifest.json` for tracked recovery.
   */
  private async verifyNonMetadataMovable(directory: string, id: string, title: string): Promise<string[]> {
    const symlinks: string[] = [];
    const nonMetaRelPaths: Array<{ rel: string; isSymlink: boolean }> = [];

    const collect = async (dir: string, relPrefix: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!relPrefix && (entry.name === ".lock" || entry.name === "run.json" || entry.name === "comments.json")) {
          continue;
        }
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        const st = await lstat(full);
        if (st.isSymbolicLink()) {
          symlinks.push(rel);
          nonMetaRelPaths.push({ rel, isSymlink: true });
        } else if (st.isDirectory()) {
          await collect(full, rel);
        } else {
          nonMetaRelPaths.push({ rel, isSymlink: false });
        }
      }
    };

    await collect(directory, "");
    if (!nonMetaRelPaths.length) return symlinks;

    const stageDir = await mkdtemp(join(this.runs, ".delete-check-"));
    const stageDirRel = basename(stageDir);
    const moved: Array<{ rel: string; from: string; to: string; isSymlink: boolean }> = [];

    const restoreMoved = async (triggerError?: unknown): Promise<void> => {
      const unrestored: PendingDisplacedFileEntry[] = [];
      let hasConflict = false;
      for (let i = moved.length - 1; i >= 0; i--) {
        const { rel, from, to, isSymlink } = moved[i];
        const outcome = await this.restoreDisplacedFile(directory, rel, to, from);
        if (outcome.status === "restored" || outcome.status === "missing_staged") {
          continue;
        }
        if (outcome.code === "conflict") {
          hasConflict = true;
        }
        // NEVER delete `to` or `stageDir` when rollback restore fails or hits a path conflict!
        let sha256: string | undefined;
        let size: number | undefined;
        if (!isSymlink) {
          const content = await readOptionalFile(to).catch(() => undefined);
          if (content !== undefined) {
            sha256 = createHash("sha256").update(content).digest("hex");
            size = content.length;
          }
        }
        unrestored.push({
          relPath: rel,
          stagedRelPath: `${stageDirRel}/${rel}`,
          originalRelPath: `${id}/${rel}`,
          kind: isSymlink ? "symlink" : "file",
          ...(sha256 !== undefined ? { sha256 } : {}),
          ...(size !== undefined ? { size } : {}),
          restoreError: outcome.error,
        });
      }

      if (unrestored.length === 0) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        return;
      }

      // Preserve every unrestored file on disk and record a tracked recovery entry in `.cleanup-pending/manifest.json`.
      const recoveryId = randomUUID();
      const recordedAt = new Date().toISOString();
      const triggerMessage = triggerError instanceof Error
        ? triggerError.message
        : String(triggerError ?? (hasConflict ? "Path conflict during pre-check restore" : "Rollback restore failed"));
      const recoveryEntry: PendingDisplacedRecoveryEntry = {
        id: recoveryId,
        runId: id,
        title,
        stageDirRel,
        recordedAt,
        triggerError: triggerMessage,
        files: unrestored,
      };
      const pendingRoot = join(this.runs, ".cleanup-pending");
      let manifestPersisted = false;
      try {
        await this.updatePendingCleanupManifest(pendingRoot, (current) => {
          if (!current.displaced) current.displaced = {};
          current.displaced[recoveryId] = recoveryEntry;
          return true;
        }, true);
        manifestPersisted = true;
      } catch {
        // Even if persisting the manifest fails, NEVER delete the staged copies; report their exact location!
      }

      this.runCache.delete(id);
      this.commentCache.delete(id);
      this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };

      const displacedFiles: PendingDisplacedFileInfo[] = unrestored.map((file) => ({
        relPath: file.relPath,
        stagedPath: join(this.runs, file.stagedRelPath),
        originalPath: join(this.runs, file.originalRelPath),
        restoreError: file.restoreError,
      }));
      const pendingLeftover: PendingCleanupLeftover = {
        id: recoveryId,
        title,
        path: stageDir,
        kind: "displaced_recovery",
        runId: id,
        stagedPath: displacedFiles[0].stagedPath,
        originalPath: displacedFiles[0].originalPath,
        files: displacedFiles,
      };
      const fileSummary = displacedFiles
        .map((file) => `${file.relPath} (preserved at ${file.stagedPath}, target ${file.originalPath}: ${file.restoreError})`)
        .join(", ");
      const recoveryNote = manifestPersisted
        ? hasConflict
          ? "Clear or move any occupying path and run pending cleanup recovery to restore the displaced file(s) back to their original path."
          : "Run pending cleanup recovery after restoring permissions to move the file(s) back to their original path."
        : `Manual recovery needed from ${stageDir} (pending manifest could not be written).`;
      throw new RunMutationError(
        "pending_leftover",
        500,
        `Deletion of run ${id} failed and rollback could not restore ${unrestored.length} moved file(s): ${fileSummary}. The case is NOT intact while files remain displaced. ${recoveryNote}`,
        pendingLeftover,
      );
    };

    try {
      for (const { rel, isSymlink } of nonMetaRelPaths) {
        const from = join(directory, rel);
        const to = join(stageDir, rel);
        await mkdir(dirname(to), { recursive: true });
        await this.renamePath(from, to);
        moved.push({ rel, from, to, isSymlink });
      }
    } catch (error) {
      await restoreMoved(error);
      throw error;
    }

    await restoreMoved();
    return symlinks;
  }

  async deleteRun(id: string, expected: { revision: string; comments?: number } | { run: Run; revision?: string }) {
    const directory = await this.existingDirectory(id);
    if (!directory) throw new RunMutationError("not_found", 404, `Run ${id} was not found.`);
    return this.withRunLock(directory, id, async (markLockMoved) => {
      const preview = await this.deletionPreview(id, "run" in expected);
      const { run, comments, revision, bytes } = preview;
      const changed = "run" in expected
        ? expected.run !== run || (expected.revision !== undefined && expected.revision !== revision)
        : expected.revision !== revision || (expected.comments !== undefined && expected.comments !== comments);
      if (changed) {
        throw new RunMutationError("conflict", 409, `Run ${id} changed since the preview. Review it and try again.`);
      }

      const pendingRoot = join(this.runs, ".cleanup-pending");
      const pendingRecord = join(pendingRoot, id);
      const pendingExists = await lstat(pendingRecord).then(() => true, (err) => {
        if (hasCode(err, "ENOENT")) return false;
        throw err;
      });
      if (pendingExists) {
        throw new RunMutationError(
          "pending_leftover",
          500,
          `A previous deletion attempt for run ${id} left pending files that must be retried first.`,
          { id, title: run.title, path: pendingRecord, kind: "run", runId: id },
        );
      }
      const existingLeftovers = await this.listPendingLeftovers();
      const existingDisplaced = existingLeftovers.find(
        (item) => (item.kind === "displaced_recovery" || item.kind === "comments_recovery") && item.runId === id,
      );
      if (existingDisplaced) {
        throw new RunMutationError(
          "pending_leftover",
          500,
          `Run ${id} has pending recovery files tracked at ${existingDisplaced.path}. Retry pending cleanup to restore them before deleting again.`,
          existingDisplaced,
        );
      }

      // Phase 1: Reversible check while run.json & comments.json remain live and untouched.
      // If any file cannot be moved and all moved files restore cleanly, the case remains intact.
      // If rollback restore fails for any moved file, verifyNonMetadataMovable preserves the staged file
      // and throws an honest RunMutationError("pending_leftover") with tracked recovery metadata.
      let symlinks: string[];
      try {
        symlinks = await this.verifyNonMetadataMovable(directory, id, run.title);
      } catch (error) {
        if (error instanceof RunMutationError) throw error;
        throw new RunMutationError(
          "failed",
          500,
          `Could not remove files for run ${id}; the case record was preserved intact: ${(error as Error).message}`,
        );
      }

      // Phase 2: Atomically move into tracked `.cleanup-pending/<id>` with SHA-256 manifest before unlinking.
      await ensureDirectory(pendingRoot);
      try {
        await rename(directory, pendingRecord);
        markLockMoved();
      } catch (error) {
        await pruneEmptyPendingRoot(pendingRoot);
        throw error;
      }
      await rmdir(join(pendingRecord, ".lock")).catch(() => {});

      // Unlink any symlinks inside the staged run WITHOUT following them (preserving external targets).
      for (const rel of symlinks) {
        const linkPath = join(pendingRecord, rel);
        try {
          const st = await lstat(linkPath);
          if (st.isSymbolicLink()) await this.unlinkFile(linkPath);
        } catch (error) {
          if (!hasCode(error, "ENOENT")) {
            const restored = await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
            await pruneEmptyPendingRoot(pendingRoot);
            throw new RunMutationError(
              restored ? "failed" : "pending_leftover",
              500,
              restored
                ? `Could not remove link inside run ${id}; the case record was preserved intact: ${(error as Error).message}`
                : `Could not remove link inside run ${id} and could not restore the staged directory from ${pendingRecord}: ${(error as Error).message}`,
              restored ? undefined : { id, title: run.title, path: pendingRecord, kind: "run", runId: id },
            );
          }
        }
      }

      let stagedStat: BigIntStats;
      let inventory: Awaited<ReturnType<typeof inventoryStagedRunDirectory>>;
      try {
        stagedStat = await lstat(pendingRecord, { bigint: true });
        if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
          throw new Error(`Expected staged directory at ${pendingRecord}.`);
        }
        inventory = await inventoryStagedRunDirectory(pendingRecord);
      } catch (error) {
        const restored = await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
        await pruneEmptyPendingRoot(pendingRoot);
        if (!restored) {
          throw new RunMutationError(
            "pending_leftover",
            500,
            `Deletion of run ${id} failed and could not restore the staged directory from ${pendingRecord}: ${(error as Error).message}`,
            { id, title: run.title, path: pendingRecord, kind: "run", runId: id },
          );
        }
        throw error;
      }

      if (inventory.status === "unsafe") {
        const restored = await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
        await pruneEmptyPendingRoot(pendingRoot);
        throw new RunMutationError(
          restored ? "failed" : "pending_leftover",
          500,
          restored
            ? `Could not safely verify files for run ${id} (${inventory.reason}); the case record was preserved intact.`
            : `Could not safely verify files for run ${id} (${inventory.reason}) and could not restore the staged directory from ${pendingRecord}.`,
          restored ? undefined : { id, title: run.title, path: pendingRecord, kind: "run", runId: id },
        );
      }

      const manifestEntry: PendingCleanupManifestEntry = {
        id,
        title: run.title,
        dirDev: stagedStat.dev.toString(),
        dirIno: stagedStat.ino.toString(),
        stagedAt: new Date().toISOString(),
        bytes: inventory.bytes,
        dirs: inventory.dirs,
        files: inventory.files,
      };

      try {
        await this.updatePendingCleanupManifest(pendingRoot, (current) => {
          current.entries[id] = manifestEntry;
          return true;
        }, true);
      } catch (error) {
        const restored = await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
        await pruneEmptyPendingRoot(pendingRoot);
        if (!restored) {
          throw new RunMutationError(
            "pending_leftover",
            500,
            `Deletion of run ${id} failed and could not restore the staged directory from ${pendingRecord}: ${(error as Error).message}`,
            { id, title: run.title, path: pendingRecord, kind: "run", runId: id },
          );
        }
        throw error;
      }

      this.runCache.delete(id);
      this.commentCache.delete(id);
      this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };

      try {
        // Deletes non-run.json files first, run.json LAST, then empty subdirs & pendingRecord.
        await this.removeVerifiedPendingRunDirectory(
          pendingRecord,
          manifestEntry,
          Object.keys(inventory.files),
          inventory.dirs,
        );
        await this.updatePendingCleanupManifest(pendingRoot, (current) => {
          if (!Object.hasOwn(current.entries, id)) return false;
          delete current.entries[id];
          return true;
        }, false);
      } catch (error) {
        this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
        throw new RunMutationError(
          "pending_leftover",
          500,
          `Run ${id} could not be fully removed and was saved in pending cleanup for retry: ${(error as Error).message}`,
          { id, title: run.title, path: pendingRecord },
        );
      }

      await pruneEmptyPendingRoot(pendingRoot);
      return { id, bytes };
    }, false);
  }

  /**
   * Deletes ONLY verified unmodified inventoried files (keeping `run.json` last among files),
   * removes empty verified subdirectories deepest-first, re-checks the staged directory's
   * `(dev, ino)` identity, and removes the empty staged directory.
   */
  private async removeVerifiedPendingRunDirectory(
    pendingRecord: string,
    manifestEntry: PendingCleanupManifestEntry,
    presentFiles: readonly string[],
    presentDirs: readonly string[],
  ): Promise<void> {
    const orderedFiles = [
      ...presentFiles.filter((rel) => rel !== "run.json"),
      ...presentFiles.filter((rel) => rel === "run.json"),
    ];
    for (const rel of orderedFiles) {
      const full = join(pendingRecord, rel);
      try {
        await this.unlinkFile(full);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
    const orderedDirs = [...presentDirs].sort(
      (a, b) => b.split("/").length - a.split("/").length || b.localeCompare(a),
    );
    for (const rel of orderedDirs) {
      const full = join(pendingRecord, rel);
      try {
        await rmdir(full);
      } catch (error) {
        if (!hasCode(error, "ENOENT")) throw error;
      }
    }
    const finalStat = await lstat(pendingRecord, { bigint: true });
    if (finalStat.isSymbolicLink() || !finalStat.isDirectory() ||
        finalStat.dev.toString() !== manifestEntry.dirDev ||
        finalStat.ino.toString() !== manifestEntry.dirIno) {
      throw new Error(`Pending run directory ${pendingRecord} changed identity before removal.`);
    }
    await rmdir(pendingRecord);
  }

  private async removeEmptyDirsBottomUp(rootDir: string): Promise<void> {
    const pruneDir = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          await pruneDir(join(dir, entry.name));
        }
      }
      await rmdir(dir).catch(() => {});
    };
    await pruneDir(rootDir);
  }

  private async sweepPendingRuns(
    pendingRoot: string,
    removed: RunCleanupRemoved[],
    restored: RunCleanupRestored[],
    skipped: RunCleanupSkipped[],
    failed: RunCleanupFailed[],
    pendingLeftovers: PendingCleanupLeftover[],
    blockedPendingIds: Set<string>,
  ): Promise<boolean> {
    let pendingRootExists = false;
    try {
      const pendingStat = await lstat(pendingRoot);
      if (pendingStat.isSymbolicLink()) {
        skipped.push({ id: "*", path: pendingRoot, reason: "symlink_boundary" });
        return false;
      }
      if (!pendingStat.isDirectory()) {
        skipped.push({ id: "*", path: pendingRoot, reason: "ownership_uncertain" });
        return false;
      }
      pendingRootExists = true;
      const manifestRead = await readPendingManifest(pendingRoot);
      if (manifestRead.status === "symlink") {
        skipped.push({ id: "*", path: manifestRead.path, reason: "symlink_boundary" });
        return true;
      }
      if (manifestRead.status === "invalid") {
        skipped.push({ id: "*", path: manifestRead.path, reason: "ownership_uncertain" });
        return true;
      }

      const manifest = manifestRead.manifest;
      const trackedCommentsBackupFiles = new Set(
        Object.values(manifest.commentRecoveries ?? {}).map((entry) => entry.backupFile),
      );
      const pendingEntries = (await readdir(pendingRoot, { withFileTypes: true }))
        .filter((item) =>
          item.name !== PENDING_MANIFEST_FILE &&
          item.name !== PENDING_MANIFEST_LOCK &&
          !PENDING_MANIFEST_TMP_PATTERN.test(item.name) &&
          !(COMMENTS_RECOVERY_FILE_PATTERN.test(item.name) && trackedCommentsBackupFiles.has(item.name)),
        )
        .sort((a, b) => a.name.localeCompare(b.name));

      const presentPendingNames = new Set(pendingEntries.map((item) => item.name));

      for (const item of pendingEntries) {
        const name = item.name;
        const pendingRecord = join(pendingRoot, name);

        if (item.isSymbolicLink()) {
          skipped.push({ id: name, path: pendingRecord, reason: "symlink_boundary" });
          blockedPendingIds.add(name);
          continue;
        }

        const manifestEntry = Object.hasOwn(manifest.entries, name) ? manifest.entries[name] : undefined;
        if (!manifestEntry || name.length !== 36 || !runId.test(name)) {
          // Unrecorded or foreign entry inside `.cleanup-pending/`: NEVER auto-delete.
          skipped.push({ id: name, path: pendingRecord, reason: "ownership_uncertain" });
          blockedPendingIds.add(name);
          continue;
        }

        let verification: PendingEntryVerification;
        try {
          verification = await verifyPendingRunDirectory(pendingRecord, manifestEntry);
        } catch (error) {
          if (hasCode(error, "ENOENT")) {
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!Object.hasOwn(current.entries, name)) return false;
              delete current.entries[name];
              return true;
            }, false).catch(() => {});
            continue;
          }
          const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
          failed.push({
            id: name,
            title: manifestEntry.title,
            path: pendingRecord,
            code: isPerm ? "permission_denied" : "failed",
            error: (error as Error).message,
          });
          pendingLeftovers.push({ id: name, title: manifestEntry.title, path: pendingRecord, kind: "run", runId: name });
          blockedPendingIds.add(name);
          continue;
        }

        if (verification.status === "violations") {
          for (const violation of verification.violations) {
            skipped.push({
              id: name,
              title: manifestEntry.title,
              path: violation.path,
              reason: violation.reason,
            });
          }
          blockedPendingIds.add(name);
          continue;
        }

        try {
          await this.removeVerifiedPendingRunDirectory(
            pendingRecord,
            manifestEntry,
            verification.presentFiles,
            verification.presentDirs,
          );
          this.runCache.delete(name);
          this.commentCache.delete(name);
          // Prune manifest entry ONLY AFTER the staged directory itself is completely removed.
          await this.updatePendingCleanupManifest(pendingRoot, (current) => {
            if (!Object.hasOwn(current.entries, name)) return false;
            delete current.entries[name];
            return true;
          }, false);
          removed.push({ id: name, title: manifestEntry.title, path: pendingRecord, bytes: verification.bytes });
        } catch (error) {
          if (hasCode(error, "ENOENT")) {
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!Object.hasOwn(current.entries, name)) return false;
              delete current.entries[name];
              return true;
            }, false).catch(() => {});
            continue;
          }
          const message = (error as Error).message;
          const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
          failed.push({
            id: name,
            title: manifestEntry.title,
            path: pendingRecord,
            code: isPerm ? "permission_denied" : "failed",
            error: message,
          });
          pendingLeftovers.push({ id: name, title: manifestEntry.title, path: pendingRecord, kind: "run", runId: name });
          blockedPendingIds.add(name);
        }
      }

      // Prune stale manifest entries whose staged directory is already absent.
      if (manifestRead.exists) {
        const staleIds = Object.keys(manifest.entries).filter((id) => !presentPendingNames.has(id));
        if (staleIds.length > 0) {
          await this.updatePendingCleanupManifest(pendingRoot, (current) => {
            let changed = false;
            for (const id of staleIds) {
              if (Object.hasOwn(current.entries, id)) {
                delete current.entries[id];
                changed = true;
              }
            }
            return changed;
          }, false).catch(() => {});
        }
      }

      // Sweep pending leftover exclusive screenshots from partial timeline deletion.
      // Re-scans ALL current runs and timeline items BEFORE deleting each file so any
      // newly-referenced screenshot is preserved untouched and cleared from pending.
      const pendingScreenshots = Object.entries(manifest.screenshots ?? {}).sort(([a], [b]) => a.localeCompare(b));
      for (const [key, entry] of pendingScreenshots) {
        const match = SAFE_SCREENSHOT_REL_PATTERN.exec(entry.relPath);
        if (!match) {
          await this.updatePendingCleanupManifest(pendingRoot, (current) => {
            if (!current.screenshots || !Object.hasOwn(current.screenshots, key)) return false;
            delete current.screenshots[key];
            return true;
          }, false).catch(() => {});
          continue;
        }
        const fullPath = join(this.runs, entry.runId, "screenshots", match[1]);
        const titleLabel = `${entry.title} (${basename(entry.relPath)})`;
        const runDir = await this.existingDirectory(entry.runId).catch(() => undefined);

        const processScreenshot = async (): Promise<void> => {
          let targetStat: BigIntStats;
          try {
            targetStat = await lstat(fullPath, { bigint: true });
          } catch (error) {
            if (hasCode(error, "ENOENT")) {
              await this.updatePendingCleanupManifest(pendingRoot, (current) => {
                if (!current.screenshots || !Object.hasOwn(current.screenshots, key)) return false;
                delete current.screenshots[key];
                return true;
              }, false).catch(() => {});
              return;
            }
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            failed.push({
              id: key,
              title: titleLabel,
              path: fullPath,
              code: isPerm ? "permission_denied" : "failed",
              error: (error as Error).message,
            });
            pendingLeftovers.push({
              id: key,
              title: titleLabel,
              path: fullPath,
              kind: "screenshot",
              runId: entry.runId,
              relPath: entry.relPath,
            });
            return;
          }

          if (targetStat.isSymbolicLink()) {
            skipped.push({ id: key, title: titleLabel, path: fullPath, reason: "symlink_boundary" });
            return;
          }
          if (!targetStat.isFile()) {
            skipped.push({ id: key, title: titleLabel, path: fullPath, reason: "ownership_uncertain" });
            return;
          }

          const refStatus = await this.inspectScreenshotReferences(entry.runId, entry.relPath, fullPath, targetStat);
          if (refStatus === "unverifiable") {
            skipped.push({ id: key, title: titleLabel, path: fullPath, reason: "invalid_run" });
            return;
          }
          if (refStatus === "referenced") {
            // Preserve the now-referenced file untouched and clear it from the pending list.
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!current.screenshots || !Object.hasOwn(current.screenshots, key)) return false;
              delete current.screenshots[key];
              return true;
            }, false);
            skipped.push({ id: key, title: titleLabel, path: fullPath, reason: "still_referenced" });
            return;
          }

          try {
            await this.unlinkFile(fullPath);
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!current.screenshots || !Object.hasOwn(current.screenshots, key)) return false;
              delete current.screenshots[key];
              return true;
            }, false);
            removed.push({ id: key, title: titleLabel, path: fullPath, bytes: Number(targetStat.size) });
          } catch (error) {
            if (hasCode(error, "ENOENT")) {
              await this.updatePendingCleanupManifest(pendingRoot, (current) => {
                if (!current.screenshots || !Object.hasOwn(current.screenshots, key)) return false;
                delete current.screenshots[key];
                return true;
              }, false).catch(() => {});
              return;
            }
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            failed.push({
              id: key,
              title: titleLabel,
              path: fullPath,
              code: isPerm ? "permission_denied" : "failed",
              error: (error as Error).message,
            });
            pendingLeftovers.push({
              id: key,
              title: titleLabel,
              path: fullPath,
              kind: "screenshot",
              runId: entry.runId,
              relPath: entry.relPath,
            });
          }
        };

        try {
          if (runDir) {
            await this.withRunLock(runDir, entry.runId, async () => {
              await processScreenshot();
            }, false);
          } else {
            await processScreenshot();
          }
        } catch (error) {
          const message = (error as Error).message;
          const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
          const isLocked = /locked|another process|busy/i.test(message);
          failed.push({
            id: key,
            title: titleLabel,
            path: fullPath,
            code: isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
            error: message,
          });
          pendingLeftovers.push({
            id: key,
            title: titleLabel,
            path: fullPath,
            kind: "screenshot",
            runId: entry.runId,
            relPath: entry.relPath,
          });
        }
      }

      // Sweep displaced files tracked after a full-case deletion pre-check rollback failure.
      // Restores displaced files back to their original paths while the run still exists
      // (or safely cleans them up if the run is already gone). NEVER deletes an unrestored file!
      const pendingDisplaced = Object.entries(manifest.displaced ?? {}).sort(([a], [b]) => a.localeCompare(b));
      for (const [recoveryId, entry] of pendingDisplaced) {
        const stageDir = join(this.runs, entry.stageDirRel);
        const runDir = await this.existingDirectory(entry.runId).catch(() => undefined);

        const processDisplaced = async (): Promise<void> => {
          const remainingFiles: PendingDisplacedFileEntry[] = [];
          const skippedModifiedFiles: PendingDisplacedFileEntry[] = [];
          const runStillLive = Boolean(
            runDir &&
            await lstat(join(runDir, "run.json")).then((st) => !st.isSymbolicLink() && st.isFile(), () => false),
          );

          for (const file of entry.files) {
            const stagedFull = join(this.runs, file.stagedRelPath);
            const originalFull = join(this.runs, file.originalRelPath);

            let stagedStat: BigIntStats;
            try {
              stagedStat = await lstat(stagedFull, { bigint: true });
            } catch (error) {
              if (hasCode(error, "ENOENT")) {
                // Already restored or removed earlier.
                continue;
              }
              const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
              failed.push({
                id: recoveryId,
                title: entry.title,
                path: stagedFull,
                code: isPerm ? "permission_denied" : "failed",
                error: (error as Error).message,
              });
              remainingFiles.push(file);
              continue;
            }

            if (runStillLive && runDir) {
              const outcome = await this.restoreDisplacedFile(runDir, file.relPath, stagedFull, originalFull, stagedStat);
              if (outcome.status === "missing_staged") {
                continue;
              }
              if (outcome.status === "restored") {
                restored.push({
                  id: recoveryId,
                  runId: entry.runId,
                  title: entry.title,
                  stagedPath: stagedFull,
                  originalPath: originalFull,
                  relPath: file.relPath,
                });
              } else {
                failed.push({
                  id: recoveryId,
                  title: entry.title,
                  path: outcome.path,
                  code: outcome.code,
                  error: outcome.error,
                });
                remainingFiles.push({ ...file, restoreError: outcome.error });
              }
            } else {
              // The owning run no longer exists on disk: verify staged file before unlinking.
              if (file.kind === "symlink") {
                if (!stagedStat.isSymbolicLink()) {
                  skipped.push({ id: recoveryId, title: entry.title, path: stagedFull, reason: "modified_pending_artifact" });
                  skippedModifiedFiles.push(file);
                  continue;
                }
              } else {
                if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
                  skipped.push({ id: recoveryId, title: entry.title, path: stagedFull, reason: "modified_pending_artifact" });
                  skippedModifiedFiles.push(file);
                  continue;
                }
                if (file.sha256 !== undefined) {
                  const content = await readOptionalFile(stagedFull).catch(() => undefined);
                  if (!content || createHash("sha256").update(content).digest("hex") !== file.sha256) {
                    skipped.push({ id: recoveryId, title: entry.title, path: stagedFull, reason: "modified_pending_artifact" });
                    skippedModifiedFiles.push(file);
                    continue;
                  }
                }
              }
              try {
                await this.unlinkFile(stagedFull);
                removed.push({ id: recoveryId, title: entry.title, path: stagedFull, bytes: Number(stagedStat.size) });
              } catch (error) {
                if (!hasCode(error, "ENOENT")) {
                  const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
                  failed.push({
                    id: recoveryId,
                    title: entry.title,
                    path: stagedFull,
                    code: isPerm ? "permission_denied" : "failed",
                    error: (error as Error).message,
                  });
                  remainingFiles.push(file);
                }
              }
            }
          }

          const persistedFiles = [...remainingFiles, ...skippedModifiedFiles];
          if (persistedFiles.length === 0) {
            await this.removeEmptyDirsBottomUp(stageDir);
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!current.displaced || !Object.hasOwn(current.displaced, recoveryId)) return false;
              delete current.displaced[recoveryId];
              return true;
            }, false);
            this.runCache.delete(entry.runId);
            this.commentCache.delete(entry.runId);
          } else {
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!current.displaced || !Object.hasOwn(current.displaced, recoveryId)) return false;
              current.displaced[recoveryId] = { ...entry, files: persistedFiles };
              return true;
            }, false).catch(() => {});
            if (remainingFiles.length > 0) {
              const displacedInfos: PendingDisplacedFileInfo[] = remainingFiles.map((file) => ({
                relPath: file.relPath,
                stagedPath: join(this.runs, file.stagedRelPath),
                originalPath: join(this.runs, file.originalRelPath),
                restoreError: file.restoreError,
              }));
              pendingLeftovers.push({
                id: recoveryId,
                title: entry.title,
                path: stageDir,
                kind: "displaced_recovery",
                runId: entry.runId,
                stagedPath: displacedInfos[0].stagedPath,
                originalPath: displacedInfos[0].originalPath,
                files: displacedInfos,
              });
            }
            blockedPendingIds.add(entry.runId);
          }
        };

        try {
          if (runDir) {
            await this.withRunLock(runDir, entry.runId, async () => {
              await processDisplaced();
            }, false);
          } else {
            await processDisplaced();
          }
        } catch (error) {
          const message = (error as Error).message;
          const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
          const isLocked = /locked|another process|busy/i.test(message);
          failed.push({
            id: recoveryId,
            title: entry.title,
            path: stageDir,
            code: isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
            error: message,
          });
          const displacedInfos: PendingDisplacedFileInfo[] = entry.files.map((file) => ({
            relPath: file.relPath,
            stagedPath: join(this.runs, file.stagedRelPath),
            originalPath: join(this.runs, file.originalRelPath),
            restoreError: file.restoreError,
          }));
          pendingLeftovers.push({
            id: recoveryId,
            title: entry.title,
            path: stageDir,
            kind: "displaced_recovery",
            runId: entry.runId,
            stagedPath: displacedInfos[0]?.stagedPath,
            originalPath: displacedInfos[0]?.originalPath,
            files: displacedInfos,
          });
          blockedPendingIds.add(entry.runId);
        }
      }

      // Sweep durable comments.json backups staged during timeline partial deletion when
      // run.json replacement and immediate comments.json rollback both failed (or crashed).
      // Merges only missing target deletedIds back into comments.json when run.json still
      // retains them, durably marks restored=true before unlinking the backup, and only treats
      // confirmed ENOENT/ENOTDIR as run absence (preserving backup & manifest on EACCES/EPERM/EBUSY).
      const pendingCommentRecoveries = Object.entries(manifest.commentRecoveries ?? {}).sort(([a], [b]) =>
        a.localeCompare(b),
      );
      for (const [recoveryId, entry] of pendingCommentRecoveries) {
        const backupPath = join(pendingRoot, entry.backupFile);
        const originalPath = join(this.runs, entry.runId, "comments.json");

        const pushCommentsLeftover = (
          code: RunCleanupFailed["code"],
          message: string,
          failedPath = originalPath,
        ): void => {
          failed.push({
            id: recoveryId,
            title: entry.title,
            path: failedPath,
            code,
            error: message,
          });
          pendingLeftovers.push({
            id: recoveryId,
            title: entry.title,
            path: backupPath,
            kind: "comments_recovery",
            runId: entry.runId,
            relPath: "comments.json",
            stagedPath: backupPath,
            originalPath,
          });
          blockedPendingIds.add(entry.runId);
        };

        const cleanupVerifiedBackup = async (backupBytesSize: number, recordRemoved: boolean): Promise<boolean> => {
          try {
            await this.unlinkFile(backupPath);
          } catch (error) {
            if (!hasCode(error, "ENOENT")) {
              const message = (error as Error).message;
              const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
              const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
              pushCommentsLeftover(
                isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
                message,
                backupPath,
              );
              return false;
            }
          }
          try {
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              if (!current.commentRecoveries || !Object.hasOwn(current.commentRecoveries, recoveryId)) {
                return false;
              }
              delete current.commentRecoveries[recoveryId];
              return true;
            }, false);
          } catch (error) {
            const message = (error as Error).message;
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
            pushCommentsLeftover(
              isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
              message,
              backupPath,
            );
            return false;
          }
          if (recordRemoved) {
            removed.push({
              id: recoveryId,
              title: entry.title,
              path: backupPath,
              bytes: backupBytesSize,
            });
          }
          return true;
        };

        let runDir: string | undefined;
        if (entry.restored !== true) {
          const runDirProbe = await this.probeRunDirectoryForRecovery(entry.runId);
          if (runDirProbe.status === "error") {
            pushCommentsLeftover(runDirProbe.code, runDirProbe.error, runDirProbe.path);
            continue;
          }
          if (runDirProbe.status === "present") {
            runDir = runDirProbe.path;
          }
        }

        const processCommentsRecovery = async (): Promise<void> => {
          let backupStat: BigIntStats;
          try {
            backupStat = await this.lstatPath(backupPath);
          } catch (error) {
            if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) {
              await this.updatePendingCleanupManifest(pendingRoot, (current) => {
                if (!current.commentRecoveries || !Object.hasOwn(current.commentRecoveries, recoveryId)) {
                  return false;
                }
                delete current.commentRecoveries[recoveryId];
                return true;
              }, false).catch(() => {});
              return;
            }
            const message = (error as Error).message;
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
            pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message, backupPath);
            return;
          }

          if (backupStat.isSymbolicLink()) {
            skipped.push({ id: recoveryId, title: entry.title, path: backupPath, reason: "symlink_boundary" });
            blockedPendingIds.add(entry.runId);
            return;
          }
          if (!backupStat.isFile()) {
            skipped.push({ id: recoveryId, title: entry.title, path: backupPath, reason: "modified_pending_artifact" });
            blockedPendingIds.add(entry.runId);
            return;
          }

          let backupBytes: Buffer | undefined;
          try {
            backupBytes = await readOptionalFile(backupPath);
          } catch (error) {
            const message = (error as Error).message;
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
            pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message, backupPath);
            return;
          }
          if (
            backupBytes === undefined ||
            backupBytes.length !== entry.size ||
            createHash("sha256").update(backupBytes).digest("hex") !== entry.sha256
          ) {
            skipped.push({ id: recoveryId, title: entry.title, path: backupPath, reason: "modified_pending_artifact" });
            blockedPendingIds.add(entry.runId);
            return;
          }

          let parsedComments: Comments;
          try {
            parsedComments = validateComments(parseJson(backupBytes.toString("utf8"), backupPath), backupPath);
          } catch {
            skipped.push({ id: recoveryId, title: entry.title, path: backupPath, reason: "modified_pending_artifact" });
            blockedPendingIds.add(entry.runId);
            return;
          }

          // Cleanup-only phase: comments.json was already durably restored on a prior attempt,
          // so only clean up the backup and manifest entry without touching comments.json again.
          if (entry.restored === true) {
            await cleanupVerifiedBackup(Number(backupStat.size), true);
            return;
          }

          let targetRestoreIds: string[] = [];
          if (runDir) {
            try {
              const { run: liveRun } = await this.read(runDir, entry.runId);
              const liveIds = new Set([
                ...liveRun.steps.map((step) => step.id),
                ...liveRun.checks.map((check) => check.id),
              ]);
              targetRestoreIds = entry.deletedIds.filter((itemId) => liveIds.has(itemId));
            } catch (error) {
              if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTDIR")) {
                const message = (error as Error).message;
                const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
                const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
                pushCommentsLeftover(
                  isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
                  message,
                  join(runDir, "run.json"),
                );
                return;
              }
            }
          }

          if (targetRestoreIds.length > 0 && runDir) {
            let currentComments: Comments;
            try {
              currentComments = await readComments(runDir);
            } catch (error) {
              const message = (error as Error).message;
              const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
              const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
              pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message);
              return;
            }

            // Merge only missing/pruned target deletedIds from the backup, leaving all current
            // comments on surviving items (and any already-present/modified target items) intact.
            // An explicit empty array (`[]`) on a target exhibitId is a user-deletion tombstone
            // written by `changeComment` while recovery was pending, so `Object.hasOwn` unambiguously
            // distinguishes "pruned by failed deleteItems (key absent)" from "restored then emptied
            // by user (`[]`)" even if persisting `restored: true` into manifest.json failed.
            const mergedComments: Comments = { ...currentComments };
            let didChangeComments = false;
            const tombstoneIds: string[] = [];
            for (const itemId of targetRestoreIds) {
              const backupThread = parsedComments[itemId];
              if (!backupThread || backupThread.length === 0) continue;
              if (!Object.hasOwn(mergedComments, itemId)) {
                mergedComments[itemId] = structuredClone(backupThread);
                didChangeComments = true;
              } else if (mergedComments[itemId].length === 0) {
                tombstoneIds.push(itemId);
              }
            }

            if (didChangeComments) {
              try {
                await this.saveCommentsFile(runDir, mergedComments);
              } catch (error) {
                const message = (error as Error).message;
                const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
                const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
                pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message);
                return;
              }
              this.runCache.delete(entry.runId);
              this.commentCache.delete(entry.runId);
            }

            // Durably persist restored=true BEFORE unlinking backup so retries after backup
            // cleanup failure (including across RunStore restarts) never overwrite comments.json.
            try {
              await this.updatePendingCleanupManifest(pendingRoot, (current) => {
                if (!current.commentRecoveries || !Object.hasOwn(current.commentRecoveries, recoveryId)) {
                  return false;
                }
                if (current.commentRecoveries[recoveryId].restored === true) {
                  return false;
                }
                current.commentRecoveries[recoveryId] = {
                  ...current.commentRecoveries[recoveryId],
                  restored: true,
                };
                return true;
              }, false);
            } catch (error) {
              const message = (error as Error).message;
              const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
              const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
              pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message, backupPath);
              return;
            }

            if (didChangeComments) {
              restored.push({
                id: recoveryId,
                runId: entry.runId,
                title: entry.title,
                stagedPath: backupPath,
                originalPath,
                relPath: "comments.json",
              });
            }
            await cleanupVerifiedBackup(Number(backupStat.size), !didChangeComments);

            // Now that restored=true (or removal) is durably persisted in manifest.json,
            // prune any obsolete empty-thread tombstones from comments.json.
            if (tombstoneIds.length > 0) {
              try {
                const latestComments = await readComments(runDir);
                let prunedTombstone = false;
                for (const itemId of tombstoneIds) {
                  if (
                    Object.hasOwn(latestComments, itemId) &&
                    latestComments[itemId].length === 0 &&
                    !(await this.shouldPreserveEmptyCommentTombstone(entry.runId, itemId))
                  ) {
                    delete latestComments[itemId];
                    prunedTombstone = true;
                  }
                }
                if (prunedTombstone) {
                  await this.saveCommentsFile(runDir, latestComments);
                  this.runCache.delete(entry.runId);
                  this.commentCache.delete(entry.runId);
                }
              } catch {
                // Best-effort cleanup: `comments()` omits empty arrays and the next comment mutation prunes them.
              }
            }
          } else {
            // The run already committed the deletion or was confirmed absent (ENOENT/ENOTDIR);
            // remove the obsolete verified backup.
            await cleanupVerifiedBackup(Number(backupStat.size), true);
          }
        };

        try {
          if (runDir) {
            await this.withRunLock(runDir, entry.runId, async () => {
              await processCommentsRecovery();
            }, false);
          } else {
            await processCommentsRecovery();
          }
        } catch (error) {
          const message = (error as Error).message;
          const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
          const isLocked = hasCode(error, "EBUSY") || /locked|another process|busy/i.test(message);
          pushCommentsLeftover(isPerm ? "permission_denied" : isLocked ? "locked" : "failed", message);
        }
      }
    } catch (error) {
      if (!hasCode(error, "ENOENT")) {
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: pendingRoot,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
      }
    }
    return pendingRootExists;
  }

  /**
   * Finishes ONLY app-verified `.cleanup-pending` leftovers (staged runs, leftover exclusive
   * screenshots, and displaced rollback recovery files) from earlier failed operations.
   * Never modifies unrelated live runs, skills, CLI links, or shared presets.
   */
  async cleanupPendingRuns(): Promise<RunCleanupResult> {
    const removed: RunCleanupRemoved[] = [];
    const restored: RunCleanupRestored[] = [];
    const skipped: RunCleanupSkipped[] = [];
    const failed: RunCleanupFailed[] = [];
    const pendingLeftovers: PendingCleanupLeftover[] = [];
    const pendingRoot = join(this.runs, ".cleanup-pending");

    for (const dir of [this.home, this.runs]) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) {
          skipped.push({ id: "*", path: dir, reason: "symlink_boundary" });
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
        if (!st.isDirectory()) {
          skipped.push({ id: "*", path: dir, reason: "ownership_uncertain" });
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: true };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: dir,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
        return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
      }
    }

    const blockedPendingIds = new Set<string>();
    const pendingRootExists = await this.sweepPendingRuns(
      pendingRoot,
      removed,
      restored,
      skipped,
      failed,
      pendingLeftovers,
      blockedPendingIds,
    );
    if (pendingRootExists) {
      await pruneEmptyPendingRoot(pendingRoot);
    }

    this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
    return {
      removed,
      restored,
      skipped,
      failed,
      pendingLeftovers,
      alreadyAbsent: removed.length === 0 && restored.length === 0 && skipped.length === 0 && failed.length === 0,
    };
  }

  /**
   * Deletes completed inspection runs (with screenshots & comments) and app-verified
   * `.cleanup-pending/<id>` leftovers from prior failed cleanups, while strictly preserving
   * in-progress runs, invalid/unverified records, symlink boundaries, foreign files/folders,
   * and any unrelated files under the data or runs directories.
   */
  async cleanupCompletedRuns(): Promise<RunCleanupResult> {
    const removed: RunCleanupRemoved[] = [];
    const restored: RunCleanupRestored[] = [];
    const skipped: RunCleanupSkipped[] = [];
    const failed: RunCleanupFailed[] = [];
    const pendingLeftovers: PendingCleanupLeftover[] = [];
    const pendingRoot = join(this.runs, ".cleanup-pending");

    for (const dir of [this.home, this.runs]) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) {
          skipped.push({ id: "*", path: dir, reason: "symlink_boundary" });
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
        if (!st.isDirectory()) {
          skipped.push({ id: "*", path: dir, reason: "ownership_uncertain" });
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: true };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: dir,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
        return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
      }
    }

    let entries: Dirent[];
    try {
      entries = await readdir(this.runs, { withFileTypes: true });
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: true };
      }
      const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
      failed.push({
        id: "*",
        path: this.runs,
        code: isPerm ? "permission_denied" : "failed",
        error: (error as Error).message,
      });
      return { removed, restored, skipped, failed, pendingLeftovers, alreadyAbsent: false };
    }

    const blockedPendingIds = new Set<string>();

    // Phase 1: Finish previously staged completed runs recorded in `.cleanup-pending/manifest.json`.
    let pendingRootExists = await this.sweepPendingRuns(
      pendingRoot,
      removed,
      restored,
      skipped,
      failed,
      pendingLeftovers,
      blockedPendingIds,
    );

    // Phase 2: Inspect live runs in `this.runs`.
    const candidates = entries
      .filter((item) => item.name.length === 36 && runId.test(item.name))
      .filter((item) => !blockedPendingIds.has(item.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const item of candidates) {
      const id = item.name;
      const directory = join(this.runs, id);
      if (item.isSymbolicLink()) {
        skipped.push({ id, path: directory, reason: "symlink_boundary" });
        continue;
      }
      if (!item.isDirectory()) continue;

      let stored: StoredRun;
      try {
        stored = await this.read(directory, id);
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) {
          failed.push({ id, path: directory, code: "permission_denied", error: (error as Error).message });
        } else {
          skipped.push({ id, path: directory, reason: "invalid_run" });
        }
        continue;
      }

      if (stored.run.verdict === undefined) {
        skipped.push({ id, title: stored.run.title, path: directory, reason: "in_progress" });
        continue;
      }

      let detachedPendingPath: string | null = null;
      let manifestRecorded = false;
      let detachedTitle = stored.run.title;
      try {
        const deleted = await this.withRunLock(directory, id, async (markLockMoved) => {
          const verifiedDir = await this.existingDirectory(id);
          if (!verifiedDir) return null;
          const latest = await this.read(verifiedDir, id);
          if (latest.run.verdict === undefined) {
            return { status: "in_progress" as const, title: latest.run.title };
          }

          detachedTitle = latest.run.title;
          await ensureDirectory(pendingRoot);
          pendingRootExists = true;
          const pendingRecord = join(pendingRoot, id);

          // Atomically detach the locked run into `.cleanup-pending/<id>` first,
          // then capture its exact `(dev, ino)` directory identity and full file inventory.
          await rename(verifiedDir, pendingRecord);
          markLockMoved();
          await rmdir(join(pendingRecord, ".lock")).catch(() => {});

          let stagedStat: BigIntStats;
          let inventory: Awaited<ReturnType<typeof inventoryStagedRunDirectory>>;
          try {
            stagedStat = await lstat(pendingRecord, { bigint: true });
            if (stagedStat.isSymbolicLink() || !stagedStat.isDirectory()) {
              throw new Error(`Expected staged directory at ${pendingRecord}.`);
            }
            inventory = await inventoryStagedRunDirectory(pendingRecord);
          } catch (inventoryError) {
            // Restore the untouched run directory back to `runs/<id>` only if `directory` is still absent.
            await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
            throw inventoryError;
          }

          if (inventory.status === "unsafe") {
            await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
            return {
              status: "unsafe" as const,
              title: latest.run.title,
              reason: inventory.reason,
              path: inventory.path.replace(pendingRecord, directory),
            };
          }

          const manifestEntry: PendingCleanupManifestEntry = {
            id,
            title: latest.run.title,
            dirDev: stagedStat.dev.toString(),
            dirIno: stagedStat.ino.toString(),
            stagedAt: new Date().toISOString(),
            bytes: inventory.bytes,
            dirs: inventory.dirs,
            files: inventory.files,
          };

          // Persist `(dirDev, dirIno)` + full file inventory in lock-protected manifest BEFORE unlinking any file.
          try {
            await this.updatePendingCleanupManifest(pendingRoot, (current) => {
              current.entries[id] = manifestEntry;
              return true;
            }, true);
          } catch (manifestError) {
            await this.restoreStagedDirectoryIfAbsent(pendingRecord, directory);
            throw manifestError;
          }

          detachedPendingPath = pendingRecord;
          manifestRecorded = true;
          this.runCache.delete(id);
          this.commentCache.delete(id);

          // Delete ONLY verified inventoried files (keeping run.json last), then empty subdirs & pendingRecord.
          // Prune the manifest entry ONLY AFTER the staged directory itself is completely removed.
          await this.removeVerifiedPendingRunDirectory(
            pendingRecord,
            manifestEntry,
            Object.keys(inventory.files),
            inventory.dirs,
          );
          await this.updatePendingCleanupManifest(pendingRoot, (current) => {
            if (!Object.hasOwn(current.entries, id)) return false;
            delete current.entries[id];
            return true;
          }, false);
          manifestRecorded = false;
          return { status: "removed" as const, id, title: latest.run.title, bytes: inventory.bytes };
        }, false);

        if (!deleted) continue;
        if (deleted.status === "in_progress") {
          skipped.push({ id, title: deleted.title, path: directory, reason: "in_progress" });
        } else if (deleted.status === "unsafe") {
          skipped.push({ id, title: deleted.title, path: deleted.path, reason: deleted.reason });
        } else {
          removed.push({ id: deleted.id, title: deleted.title, path: directory, bytes: deleted.bytes });
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        const message = (error as Error).message;
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        const isLocked = /locked|another process|busy/i.test(message);
        failed.push({
          id,
          title: detachedTitle,
          path: detachedPendingPath ?? directory,
          code: isPerm ? "permission_denied" : isLocked ? "locked" : "failed",
          error: message,
        });
        if (manifestRecorded && detachedPendingPath) {
          pendingLeftovers.push({ id, title: detachedTitle, path: detachedPendingPath, kind: "run", runId: id });
        }
      }
    }

    if (pendingRootExists) {
      await pruneEmptyPendingRoot(pendingRoot);
    }

    this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
    return {
      removed,
      restored,
      skipped,
      failed,
      pendingLeftovers,
      alreadyAbsent: removed.length === 0 && restored.length === 0 && skipped.length === 0 && failed.length === 0,
    };
  }

  private async shouldPreserveEmptyCommentTombstone(targetRunId: string, exhibitId: string): Promise<boolean> {
    const pendingRoot = join(this.runs, ".cleanup-pending");
    let manifestRead: Awaited<ReturnType<typeof readPendingManifest>>;
    try {
      manifestRead = await readPendingManifest(pendingRoot);
    } catch {
      // Pending manifest could not be read (e.g., locked/inaccessible): fail safe by keeping
      // an explicit empty-thread tombstone so recovery retry never resurrects a deleted comment.
      return true;
    }
    if (manifestRead.status !== "ok") {
      return true;
    }
    if (!manifestRead.exists) {
      return false;
    }
    const recoveries = manifestRead.manifest.commentRecoveries;
    if (!recoveries) {
      return false;
    }
    return Object.values(recoveries).some(
      (entry) =>
        entry.runId === targetRunId &&
        entry.restored !== true &&
        entry.deletedIds.includes(exhibitId),
    );
  }

  async comments(id: string): Promise<Comments | undefined> {
    const directory = await this.existingDirectory(id);
    if (!directory) return;
    await this.read(directory, id);
    const file = await lstat(join(directory, "comments.json"), { bigint: true }).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    });
    const stamp = file ? fileStamp(file) : "";
    const cached = this.commentCache.get(id);
    if (cached?.stamp === stamp) return cached.value;
    const value = file ? stripEmptyCommentThreads(await readComments(directory)) : {};
    this.commentCache.set(id, { stamp, value });
    return value;
  }

  async changeComment(id: string, exhibitId: string, change: CommentChange) {
    if (!runId.test(exhibitId) || !runId.test(change.id)) return;
    const directory = await this.existingDirectory(id);
    if (!directory) return;
    return this.withRunLock(directory, id, async () => {
      const { run } = await this.read(directory, id);
      if (![...run.steps, ...run.checks].some((item) => item.id === exhibitId)) return;
      const comments = await readComments(directory);
      const thread = comments[exhibitId] ?? [];
      const index = thread.findIndex((comment) => comment.id === change.id);
      if (change.action === "delete") {
        if (index === -1) return thread;
        thread.splice(index, 1);
      } else if (change.action === "add") {
        if (index >= 0) return thread[index].text === change.text ? thread : null;
        thread.push({ id: change.id, text: change.text, createdAt: new Date().toISOString() });
      } else {
        if (index === -1) return null;
        if (thread[index].text === change.text) return thread;
        thread[index] = { ...thread[index], text: change.text, updatedAt: new Date().toISOString() };
      }
      if (thread.length) {
        comments[exhibitId] = thread;
      } else if (await this.shouldPreserveEmptyCommentTombstone(id, exhibitId)) {
        comments[exhibitId] = [];
      } else {
        delete comments[exhibitId];
      }
      for (const [key, value] of Object.entries(comments)) {
        if (key !== exhibitId && value.length === 0 && !(await this.shouldPreserveEmptyCommentTombstone(id, key))) {
          delete comments[key];
        }
      }
      await saveJson(directory, "comments.json", comments);
      return thread;
    });
  }

  private withRunLock<T>(directory: string, id: string, action: (markLockMoved: () => void) => Promise<T>, wait = true): Promise<T> {
    return withDirectoryLock(join(directory, ".lock"), `Run ${id}`, "this run", action, wait);
  }

  async openRecord(id: string): Promise<StoredRun> {
    const directory = await this.existingDirectory(id);
    if (!directory) throw new Error(`Open run ${id} was not found.`);
    const record = await this.read(directory, id);
    if (record.run.verdict !== undefined) throw new Error(`Open run ${id} was not found.`);
    return record;
  }

  async saveCaptureSession(id: string, sessionId: string, value: unknown): Promise<void> {
    if (!runId.test(sessionId)) throw new Error("Invalid capture session ID.");
    const directory = await this.existingDirectory(id);
    if (!directory) throw new Error(`Open run ${id} was not found.`);
    await this.withRunLock(directory, id, async () => {
      await this.openRecord(id);
      await saveJson(directory, `capture-${sessionId}.json`, value);
    });
  }

  async captureSession(id: string, sessionId: string): Promise<unknown> {
    if (!runId.test(sessionId)) throw new Error("--session must be a capture session UUID.");
    const { path } = await this.openRecord(id);
    return readOptionalJson(join(dirname(path), `capture-${sessionId}.json`));
  }

  async mutate(
    id: string,
    edit: (
      run: Run,
      screenshot: (source: string | ImageFile, name: string, inferViewport: boolean) => Promise<StoredScreenshot>,
      screenshotDigest: (relativePath: string) => Promise<string | undefined>,
    ) => Promise<void>,
  ): Promise<StoredRun> {
    if (!runId.test(id)) throw new Error("--run must be a run UUID.");
    const directory = await this.existingDirectory(id);
    if (!directory) throw new Error(`Run ${id} was not found.`);
    return this.withRunLock(directory, id, async () => {
      const copied: string[] = [];
      const digestCache = new Map<string, string | undefined>();
      const screenshotDigest = async (relativePath: string): Promise<string | undefined> => {
        if (!relativePath.startsWith("screenshots/") || relativePath.includes("..")) return undefined;
        if (digestCache.has(relativePath)) return digestCache.get(relativePath);
        const bytes = await readOptionalFile(join(directory, relativePath)).catch(() => undefined);
        const value = bytes ? createHash("sha256").update(bytes).digest("hex") : undefined;
        digestCache.set(relativePath, value);
        return value;
      };
      try {
        const { path, run } = await this.read(directory, id);
        const stored = { path, run: structuredClone(run) };
        if (stored.run.verdict !== undefined) throw new Error(`Run ${id} is already completed.`);
        await edit(stored.run, async (source, name, inferViewport) => {
          await requireDirectory(join(directory, "screenshots"));
          if (typeof source !== "string") {
            const relative = `screenshots/${name}${source.extension}`;
            const destination = join(directory, relative);
            const file = await open(destination, "wx", 0o600);
            copied.push(destination);
            try { await file.writeFile(source.bytes); } finally { await file.close(); }
            const sha256 = createHash("sha256").update(source.bytes).digest("hex");
            digestCache.set(relative, sha256);
            const dimensions = inferViewport ? imageDimensions(source.bytes) : undefined;
            return { path: relative, viewport: dimensions ? `${dimensions.width}x${dimensions.height}` : undefined, dimensions, sha256 };
          }
          const sourceStat = await stat(source).catch((error: unknown) => {
            if (!hasCode(error, "ENOENT")) throw error;
            throw new Error(`Screenshot was not found: ${source}`);
          });
          if (!sourceStat.isFile()) throw new Error(`Screenshot must be a regular file: ${source}`);
          const relative = `screenshots/${name}${extname(source).toLowerCase()}`;
          const destination = join(directory, relative);
          await copyFile(source, destination, constants.COPYFILE_EXCL);
          copied.push(destination);
          const dimensions = inferViewport ? await screenshotDimensions(destination) : undefined;
          const sha256 = await screenshotDigest(relative);
          return { path: relative, viewport: dimensions ? `${dimensions.width}x${dimensions.height}` : undefined, dimensions, sha256 };
        }, screenshotDigest);
        await save(directory, stored.run);
        return stored;
      } catch (error) {
        await Promise.allSettled(copied.map((path) => rm(path, { force: true })));
        throw error;
      }
    });
  }
}
