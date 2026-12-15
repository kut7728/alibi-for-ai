import { constants, type BigIntStats, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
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
  | "unexpected_pending_entry";
export type RunCleanupRemoved = { id: string; title: string; path: string; bytes: number };
export type RunCleanupSkipped = { id: string; title?: string; path: string; reason: RunCleanupSkipReason };
export type RunCleanupFailed = {
  id: string;
  title?: string;
  path: string;
  code: "permission_denied" | "locked" | "failed";
  error: string;
};
export type PendingCleanupLeftover = {
  id: string;
  title: string;
  path: string;
};
export type RunCleanupResult = {
  removed: RunCleanupRemoved[];
  skipped: RunCleanupSkipped[];
  failed: RunCleanupFailed[];
  pendingLeftovers: PendingCleanupLeftover[];
  alreadyAbsent: boolean;
};

const PENDING_MANIFEST_FILE = "manifest.json";
const PENDING_MANIFEST_LOCK = ".manifest.lock";
const PENDING_MANIFEST_TMP_PATTERN = /^\.manifest\.json-[0-9a-f-]+\.tmp$/;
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

type PendingCleanupManifest = {
  version: 2;
  entries: Record<string, PendingCleanupManifestEntry>;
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
  return { status: "ok", manifest: { version: 2, entries }, exists: true };
}

async function updatePendingManifest(
  pendingRoot: string,
  mutate: (manifest: PendingCleanupManifest) => boolean,
): Promise<void> {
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
      if (Object.keys(current.manifest.entries).length === 0) {
        await rm(join(pendingRoot, PENDING_MANIFEST_FILE), { force: true });
      } else {
        await saveJson(pendingRoot, PENDING_MANIFEST_FILE, current.manifest);
      }
    },
    false,
  );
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
    const file = await lstat(path, { bigint: true });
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
            leftovers.push({ id, title: entry.title, path: pendingRecord });
          }
        } catch {
          // Already absent on disk; omit from active leftovers.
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
      // Persist comments.json FIRST so a comment save failure never mutates run.json or deletes screenshots.
      // If saving run.json subsequently fails, roll comments.json back to its exact previous state.
      let commentsWritten = false;
      const hadCommentsFile = plan.commentsChanged
        ? await lstat(join(verifiedDir, "comments.json")).then(() => true, () => false)
        : false;
      if (plan.commentsChanged) {
        await this.saveCommentsFile(verifiedDir, plan.nextComments);
        commentsWritten = true;
      }
      try {
        await this.saveRunFile(verifiedDir, nextRun);
      } catch (error) {
        if (commentsWritten) {
          try {
            if (hadCommentsFile) await this.saveCommentsFile(verifiedDir, comments);
            else await rm(join(verifiedDir, "comments.json"), { force: true });
          } catch {
            // Preserve the original run.json write error after best-effort rollback.
          }
        }
        this.runCache.delete(id);
        this.commentCache.delete(id);
        this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
        throw error;
      }
      this.runCache.delete(id);
      this.commentCache.delete(id);
      this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };

      let removedScreenshots = 0;
      const failedScreenshots: string[] = [];
      const failedScreenshotDetails: FailedScreenshotCleanup[] = [];
      for (const rel of plan.exclusivePaths) {
        const match = SAFE_SCREENSHOT_REL_PATTERN.exec(rel);
        if (!match) continue;
        const full = join(verifiedDir, "screenshots", match[1]);
        try {
          const st = await lstat(full);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          await this.unlinkFile(full);
          removedScreenshots++;
        } catch (error) {
          if (!hasCode(error, "ENOENT")) {
            failedScreenshots.push(rel);
            failedScreenshotDetails.push({ path: rel, error: (error as Error).message });
          }
        }
      }

      const partialCleanupFailure = failedScreenshots.length > 0;
      const warning = partialCleanupFailure
        ? `Removed ${itemIds.length} timeline item(s), but ${failedScreenshots.length} exclusive screenshot file(s) could not be deleted: ${failedScreenshots.join(", ")}.`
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
        ...(warning ? { warning } : {}),
      };
    }, false);
  }

  /**
   * Tests moving every non-metadata entry (screenshots, subdirs' files, symlinks) out of `directory`
   * into a temporary sibling directory and back WITHOUT deleting any file.
   * If any exclusive file cannot be moved (e.g. unwritable screenshots/ directory or immutable file),
   * every already-moved entry is restored to its exact original path so the run remains 100% intact.
   */
  private async verifyNonMetadataMovable(directory: string): Promise<string[]> {
    const symlinks: string[] = [];
    const nonMetaRelPaths: string[] = [];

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
          nonMetaRelPaths.push(rel);
        } else if (st.isDirectory()) {
          await collect(full, rel);
        } else {
          nonMetaRelPaths.push(rel);
        }
      }
    };

    await collect(directory, "");
    if (!nonMetaRelPaths.length) return symlinks;

    const stageDir = await mkdtemp(join(this.runs, ".delete-check-"));
    const moved: Array<{ from: string; to: string }> = [];
    const restoreMoved = async () => {
      for (let i = moved.length - 1; i >= 0; i--) {
        const { from, to } = moved[i];
        await rename(to, from).catch(() => {});
      }
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    };

    try {
      for (const rel of nonMetaRelPaths) {
        const from = join(directory, rel);
        const to = join(stageDir, rel);
        await mkdir(dirname(to), { recursive: true });
        await rename(from, to);
        moved.push({ from, to });
      }
    } catch (error) {
      await restoreMoved();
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
          { id, title: run.title, path: pendingRecord },
        );
      }

      // Phase 1: Reversible check while run.json & comments.json remain live and untouched.
      // If any screenshot or non-metadata asset cannot be moved/deleted, everything is restored intact.
      let symlinks: string[];
      try {
        symlinks = await this.verifyNonMetadataMovable(directory);
      } catch (error) {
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
        await rmdir(pendingRoot).catch(() => {});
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
            await rename(pendingRecord, directory).catch(() => {});
            await rmdir(pendingRoot).catch(() => {});
            throw new RunMutationError(
              "failed",
              500,
              `Could not remove link inside run ${id}; the case record was preserved intact: ${(error as Error).message}`,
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
        await rename(pendingRecord, directory).catch(() => {});
        await rmdir(pendingRoot).catch(() => {});
        throw error;
      }

      if (inventory.status === "unsafe") {
        await rename(pendingRecord, directory).catch(() => {});
        await rmdir(pendingRoot).catch(() => {});
        throw new RunMutationError(
          "failed",
          500,
          `Could not safely verify files for run ${id} (${inventory.reason}); the case record was preserved intact.`,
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
        await updatePendingManifest(pendingRoot, (current) => {
          current.entries[id] = manifestEntry;
          return true;
        });
      } catch (error) {
        await rename(pendingRecord, directory).catch(() => {});
        await rmdir(pendingRoot).catch(() => {});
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
        await updatePendingManifest(pendingRoot, (current) => {
          if (!Object.hasOwn(current.entries, id)) return false;
          delete current.entries[id];
          return true;
        });
      } catch (error) {
        this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
        throw new RunMutationError(
          "pending_leftover",
          500,
          `Run ${id} could not be fully removed and was saved in pending cleanup for retry: ${(error as Error).message}`,
          { id, title: run.title, path: pendingRecord },
        );
      }

      await rmdir(pendingRoot).catch(() => {});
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

  private async sweepPendingRuns(
    pendingRoot: string,
    removed: RunCleanupRemoved[],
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
      const pendingEntries = (await readdir(pendingRoot, { withFileTypes: true }))
        .filter((item) =>
          item.name !== PENDING_MANIFEST_FILE &&
          item.name !== PENDING_MANIFEST_LOCK &&
          !PENDING_MANIFEST_TMP_PATTERN.test(item.name),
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
            await updatePendingManifest(pendingRoot, (current) => {
              if (!Object.hasOwn(current.entries, name)) return false;
              delete current.entries[name];
              return true;
            }).catch(() => {});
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
          pendingLeftovers.push({ id: name, title: manifestEntry.title, path: pendingRecord });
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
          await updatePendingManifest(pendingRoot, (current) => {
            if (!Object.hasOwn(current.entries, name)) return false;
            delete current.entries[name];
            return true;
          });
          removed.push({ id: name, title: manifestEntry.title, path: pendingRecord, bytes: verification.bytes });
        } catch (error) {
          if (hasCode(error, "ENOENT")) {
            await updatePendingManifest(pendingRoot, (current) => {
              if (!Object.hasOwn(current.entries, name)) return false;
              delete current.entries[name];
              return true;
            }).catch(() => {});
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
          pendingLeftovers.push({ id: name, title: manifestEntry.title, path: pendingRecord });
          blockedPendingIds.add(name);
        }
      }

      // Prune stale manifest entries whose staged directory is already absent.
      if (manifestRead.exists) {
        const staleIds = Object.keys(manifest.entries).filter((id) => !presentPendingNames.has(id));
        if (staleIds.length > 0) {
          await updatePendingManifest(pendingRoot, (current) => {
            let changed = false;
            for (const id of staleIds) {
              if (Object.hasOwn(current.entries, id)) {
                delete current.entries[id];
                changed = true;
              }
            }
            return changed;
          }).catch(() => {});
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
   * Deletes ONLY app-verified `.cleanup-pending/<id>` leftovers from an earlier failed cleanup.
   * Never inspects or modifies live runs, skills, CLI links, or shared presets.
   */
  async cleanupPendingRuns(): Promise<RunCleanupResult> {
    const removed: RunCleanupRemoved[] = [];
    const skipped: RunCleanupSkipped[] = [];
    const failed: RunCleanupFailed[] = [];
    const pendingLeftovers: PendingCleanupLeftover[] = [];
    const pendingRoot = join(this.runs, ".cleanup-pending");

    for (const dir of [this.home, this.runs]) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) {
          skipped.push({ id: "*", path: dir, reason: "symlink_boundary" });
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
        if (!st.isDirectory()) {
          skipped.push({ id: "*", path: dir, reason: "ownership_uncertain" });
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: true };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: dir,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
        return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
      }
    }

    const blockedPendingIds = new Set<string>();
    const pendingRootExists = await this.sweepPendingRuns(
      pendingRoot,
      removed,
      skipped,
      failed,
      pendingLeftovers,
      blockedPendingIds,
    );
    if (pendingRootExists) {
      await rmdir(pendingRoot).catch(() => {});
    }

    this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
    return {
      removed,
      skipped,
      failed,
      pendingLeftovers,
      alreadyAbsent: removed.length === 0 && skipped.length === 0 && failed.length === 0,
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
    const skipped: RunCleanupSkipped[] = [];
    const failed: RunCleanupFailed[] = [];
    const pendingLeftovers: PendingCleanupLeftover[] = [];
    const pendingRoot = join(this.runs, ".cleanup-pending");

    for (const dir of [this.home, this.runs]) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) {
          skipped.push({ id: "*", path: dir, reason: "symlink_boundary" });
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
        if (!st.isDirectory()) {
          skipped.push({ id: "*", path: dir, reason: "ownership_uncertain" });
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: true };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: dir,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
        return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
      }
    }

    let entries: Dirent[];
    try {
      entries = await readdir(this.runs, { withFileTypes: true });
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: true };
      }
      const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
      failed.push({
        id: "*",
        path: this.runs,
        code: isPerm ? "permission_denied" : "failed",
        error: (error as Error).message,
      });
      return { removed, skipped, failed, pendingLeftovers, alreadyAbsent: false };
    }

    const blockedPendingIds = new Set<string>();

    // Phase 1: Finish previously staged completed runs recorded in `.cleanup-pending/manifest.json`.
    let pendingRootExists = await this.sweepPendingRuns(
      pendingRoot,
      removed,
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
            // Restore the untouched run directory back to `runs/<id>` if inventory capture fails.
            await rename(pendingRecord, directory).catch(() => {});
            throw inventoryError;
          }

          if (inventory.status === "unsafe") {
            await rename(pendingRecord, directory).catch(() => {});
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
            await updatePendingManifest(pendingRoot, (current) => {
              current.entries[id] = manifestEntry;
              return true;
            });
          } catch (manifestError) {
            await rename(pendingRecord, directory).catch(() => {});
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
          await updatePendingManifest(pendingRoot, (current) => {
            if (!Object.hasOwn(current.entries, id)) return false;
            delete current.entries[id];
            return true;
          });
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
          pendingLeftovers.push({ id, title: detachedTitle, path: detachedPendingPath });
        }
      }
    }

    if (pendingRootExists) {
      await rmdir(pendingRoot).catch(() => {});
    }

    this.listed = { runs: [], invalidRuns: [], pendingLeftovers: [] };
    return {
      removed,
      skipped,
      failed,
      pendingLeftovers,
      alreadyAbsent: removed.length === 0 && skipped.length === 0 && failed.length === 0,
    };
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
    const value = file ? await readComments(directory) : {};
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
      if (thread.length) comments[exhibitId] = thread;
      else delete comments[exhibitId];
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
