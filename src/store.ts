import { constants, type BigIntStats, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { hasCode, readOptionalFile, readOptionalJson, saveJson, withDirectoryLock } from "./files";
import { assertRun, parseJson, runId, stepScreenshots, type Run } from "./report";
import { imageDimensions, screenshotDimensions, type ImageDimensions, type ImageFile } from "./screenshot";

export class DataDirError extends Error {}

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
type RunList = { runs: StoredRun[]; invalidRuns: InvalidRun[] };
type Cached<T> = { stamp: string; value: T };
type ExhibitComment = { id: string; text: string; createdAt: string; updatedAt?: string };
type Comments = Record<string, ExhibitComment[]>;
export type CommentChange = { id: string } & ({ action: "add" | "edit"; text: string } | { action: "delete" });
export type StoredScreenshot = { path: string; viewport?: string; dimensions?: ImageDimensions; sha256?: string };
export type RunCleanupSkipReason = "in_progress" | "invalid_run" | "ownership_uncertain" | "symlink_boundary";
export type RunCleanupRemoved = { id: string; title: string; path: string; bytes: number };
export type RunCleanupSkipped = { id: string; title?: string; path: string; reason: RunCleanupSkipReason };
export type RunCleanupFailed = { id: string; title?: string; path: string; code: "permission_denied" | "locked" | "failed"; error: string };
export type RunCleanupResult = {
  removed: RunCleanupRemoved[];
  skipped: RunCleanupSkipped[];
  failed: RunCleanupFailed[];
  alreadyAbsent: boolean;
};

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

export class RunStore {
  private readonly home: string;
  private readonly runs: string;
  private readonly runCache = new Map<string, Cached<StoredRun>>();
  private readonly commentCache = new Map<string, Cached<Comments>>();
  private listed: RunList = { runs: [], invalidRuns: [] };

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

  async list(): Promise<RunList> {
    const ids = new Set(await this.recordIds());
    for (const id of this.runCache.keys()) if (!ids.has(id)) this.runCache.delete(id);
    for (const id of this.commentCache.keys()) if (!ids.has(id)) this.commentCache.delete(id);
    const discovered = await Promise.all([...ids].map(async (id) => {
      const directory = join(this.runs, id);
      try {
        return await this.read(directory, id);
      } catch (error) {
        return { id, path: join(directory, "run.json"), error: (error as Error).message };
      }
    }));
    const runs = discovered.filter((entry) => "run" in entry);
    const invalidRuns = discovered.filter((entry) => "error" in entry);
    runs.sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt) || b.run.id.localeCompare(a.run.id));
    invalidRuns.sort((a, b) => a.id.localeCompare(b.id));
    if (runs.length !== this.listed.runs.length || runs.some((run, i) => run !== this.listed.runs[i]) ||
        JSON.stringify(invalidRuns) !== JSON.stringify(this.listed.invalidRuns)) {
      this.listed = { runs, invalidRuns };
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
    if (!directory) throw new Error(`Run ${id} was not found.`);
    const stored = await this.read(directory, id);
    if (stored.run.verdict === undefined) throw new Error(`Run ${id} is still in progress.`);
    const comments = Object.values(await readComments(directory)).reduce((count, thread) => count + thread.length, 0);
    return { ...stored, comments, bytes: measure ? await directoryBytes(directory) : 0 };
  }

  async deleteRun(id: string, expected: { comments: number } | { run: Run }) {
    const directory = await this.existingDirectory(id);
    if (!directory) throw new Error(`Run ${id} was not found.`);
    return this.withRunLock(directory, id, async (markLockMoved) => {
      const { run, comments, bytes } = await this.deletionPreview(id, "run" in expected);
      if ("run" in expected ? expected.run !== run : expected.comments !== comments) {
        throw new Error(`Run ${id} changed since the preview. Review it and try again.`);
      }
      const staging = await mkdtemp(join(this.runs, ".delete-"));
      const stagedRecord = join(staging, id);
      // Move the record with its lock so pending writers cannot enter a partially removed record.
      try {
        await rename(directory, stagedRecord);
        markLockMoved();
      } catch (error) {
        await rmdir(staging).catch(() => {});
        throw error;
      }
      this.runCache.delete(id);
      this.commentCache.delete(id);
      try {
        await rm(stagedRecord, { recursive: true });
      } catch (error) {
        throw new Error(`Run ${id} was moved to ${stagedRecord}, but its files could not be fully removed: ${(error as Error).message}`);
      }
      await rmdir(staging).catch(() => {});
      return { id, bytes };
    }, false);
  }

  private async removeTreeEntries(directory: string, skipTopLevelRunJson: boolean): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (skipTopLevelRunJson && entry.name === "run.json") continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.removeTreeEntries(full, false);
        await rmdir(full);
      } else {
        await rm(full, { force: false });
      }
    }
  }

  /**
   * Removes all files inside a detached pending run directory while keeping `run.json`
   * until every other file and subdirectory has been deleted, so any mid-deletion error
   * preserves the run's identity for accurate retry reporting and complete removal later.
   */
  private async removePendingRunDirectory(pendingRecord: string): Promise<void> {
    await this.removeTreeEntries(pendingRecord, true);
    try {
      await rm(join(pendingRecord, "run.json"), { force: false });
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    await rmdir(pendingRecord);
  }

  /**
   * Deletes completed inspection runs (with screenshots & comments) while strictly
   * preserving in-progress runs, invalid/unverified records, symlink boundaries, and any
   * unrelated files under the data or runs directories.
   *
   * When `options.onlyRunIds` is supplied (scoped retry), touches ONLY those exact run IDs
   * and finishes any previously detached `.cleanup-pending/<id>` entries without sweeping
   * newly created runs.
   */
  async cleanupCompletedRuns(options: { onlyRunIds?: readonly string[] } = {}): Promise<RunCleanupResult> {
    const removed: RunCleanupRemoved[] = [];
    const skipped: RunCleanupSkipped[] = [];
    const failed: RunCleanupFailed[] = [];
    const allowedIds = options.onlyRunIds ? new Set(options.onlyRunIds) : null;
    const pendingRoot = join(this.runs, ".cleanup-pending");

    for (const dir of [this.home, this.runs]) {
      try {
        const st = await lstat(dir);
        if (st.isSymbolicLink()) {
          skipped.push({ id: "*", path: dir, reason: "symlink_boundary" });
          return { removed, skipped, failed, alreadyAbsent: false };
        }
        if (!st.isDirectory()) {
          skipped.push({ id: "*", path: dir, reason: "ownership_uncertain" });
          return { removed, skipped, failed, alreadyAbsent: false };
        }
      } catch (error) {
        if (hasCode(error, "ENOENT")) {
          return { removed, skipped, failed, alreadyAbsent: true };
        }
        const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
        failed.push({
          id: "*",
          path: dir,
          code: isPerm ? "permission_denied" : "failed",
          error: (error as Error).message,
        });
        return { removed, skipped, failed, alreadyAbsent: false };
      }
    }

    const handledIds = new Set<string>();

    // Phase 1: Finish any previously detached completed runs in `.cleanup-pending/<id>`.
    let pendingRootExists = false;
    try {
      const pendingStat = await lstat(pendingRoot);
      if (pendingStat.isSymbolicLink()) {
        skipped.push({ id: "*", path: pendingRoot, reason: "symlink_boundary" });
      } else if (pendingStat.isDirectory()) {
        pendingRootExists = true;
        const pendingEntries = (await readdir(pendingRoot, { withFileTypes: true }))
          .filter((item) => item.name.length === 36 && runId.test(item.name))
          .filter((item) => !allowedIds || allowedIds.has(item.name))
          .sort((a, b) => a.name.localeCompare(b.name));

        for (const item of pendingEntries) {
          const id = item.name;
          const pendingRecord = join(pendingRoot, id);
          handledIds.add(id);
          if (item.isSymbolicLink()) {
            skipped.push({ id, path: pendingRecord, reason: "symlink_boundary" });
            continue;
          }
          if (!item.isDirectory()) continue;

          let title: string | undefined;
          let bytes = 0;
          try {
            const staged = await this.read(pendingRecord, id);
            if (staged.run.verdict === undefined) {
              skipped.push({ id, title: staged.run.title, path: pendingRecord, reason: "in_progress" });
              continue;
            }
            title = staged.run.title;
            bytes = await directoryBytes(pendingRecord);
          } catch (error) {
            if (hasCode(error, "ENOENT")) continue;
            if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) {
              failed.push({ id, path: pendingRecord, code: "permission_denied", error: (error as Error).message });
            } else {
              skipped.push({ id, path: pendingRecord, reason: "invalid_run" });
            }
            continue;
          }

          try {
            await this.removePendingRunDirectory(pendingRecord);
            this.runCache.delete(id);
            this.commentCache.delete(id);
            removed.push({ id, title: title ?? id, path: pendingRecord, bytes });
          } catch (error) {
            if (hasCode(error, "ENOENT")) continue;
            const message = (error as Error).message;
            const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
            failed.push({
              id,
              title,
              path: pendingRecord,
              code: isPerm ? "permission_denied" : "failed",
              error: message,
            });
          }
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

    // Phase 2: Inspect live runs in `this.runs` (scoped to `onlyRunIds` when retrying).
    let entries: Dirent[];
    try {
      entries = await readdir(this.runs, { withFileTypes: true });
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        return {
          removed,
          skipped,
          failed,
          alreadyAbsent: removed.length === 0 && skipped.length === 0 && failed.length === 0,
        };
      }
      const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
      failed.push({
        id: "*",
        path: this.runs,
        code: isPerm ? "permission_denied" : "failed",
        error: (error as Error).message,
      });
      return { removed, skipped, failed, alreadyAbsent: false };
    }

    const candidates = entries
      .filter((item) => item.name.length === 36 && runId.test(item.name))
      .filter((item) => !allowedIds || allowedIds.has(item.name))
      .filter((item) => !handledIds.has(item.name))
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
      let detachedTitle = stored.run.title;
      try {
        const deleted = await this.withRunLock(directory, id, async (markLockMoved) => {
          const verifiedDir = await this.existingDirectory(id);
          if (!verifiedDir) return null;
          const latest = await this.read(verifiedDir, id);
          if (latest.run.verdict === undefined) {
            return { skippedInProgress: true as const, title: latest.run.title };
          }
          detachedTitle = latest.run.title;
          const bytes = await directoryBytes(verifiedDir);
          await ensureDirectory(pendingRoot);
          pendingRootExists = true;
          const pendingRecord = join(pendingRoot, id);
          await rename(verifiedDir, pendingRecord);
          markLockMoved();
          detachedPendingPath = pendingRecord;
          this.runCache.delete(id);
          this.commentCache.delete(id);
          // Delete non-run.json files first; if anything fails midway, keep `.cleanup-pending/<id>`
          // with its intact `run.json` so live runs have no ghost entry and retry finishes cleanly.
          await this.removePendingRunDirectory(pendingRecord);
          return { skippedInProgress: false as const, id, title: latest.run.title, bytes };
        }, false);

        if (!deleted) continue;
        if (deleted.skippedInProgress) {
          skipped.push({ id, title: deleted.title, path: directory, reason: "in_progress" });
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
      }
    }

    if (pendingRootExists) {
      await rmdir(pendingRoot).catch(() => {});
    }

    this.listed = { runs: [], invalidRuns: [] };
    return {
      removed,
      skipped,
      failed,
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
