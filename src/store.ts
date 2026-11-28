import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assertRun, parseJson, runId, type Run } from "./report";

function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory at ${path}.`);
}

async function createDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    await requireDirectory(path);
  }
}

async function save(directory: string, run: Run): Promise<void> {
  assertRun(run, join(directory, "run.json"));
  await saveJson(directory, "run.json", run);
}

async function saveJson(directory: string, name: string, value: unknown): Promise<void> {
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, join(directory, name));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

type StoredRun = { path: string; run: Run };
export type InvalidRun = { id: string; path: string; error: string };
type ExhibitComment = { id: string; text: string; createdAt: string; updatedAt?: string };
type Comments = Record<string, ExhibitComment[]>;
export type CommentChange = { id: string } & ({ action: "add" | "edit"; text: string } | { action: "delete" });

function isComment(value: unknown): value is ExhibitComment {
  if (!value || typeof value !== "object") return false;
  const { id, text, createdAt, updatedAt } = value as Partial<ExhibitComment>;
  return typeof id === "string" && id.length === 36 && runId.test(id) &&
    typeof text === "string" && typeof createdAt === "string" && Number.isFinite(Date.parse(createdAt)) &&
    (updatedAt === undefined || (typeof updatedAt === "string" && Number.isFinite(Date.parse(updatedAt))));
}

async function readComments(directory: string): Promise<Comments> {
  const path = join(directory, "comments.json");
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`Expected a regular file at ${path}.`);
      const comments = parseJson(await file.readFile("utf8"), path);
      if (!comments || typeof comments !== "object" || Array.isArray(comments) ||
          !Object.entries(comments).every(([id, thread]) => id.length === 36 && runId.test(id) &&
            Array.isArray(thread) && thread.every(isComment))) {
        throw new Error(`Invalid comments in ${path}.`);
      }
      return comments as Comments;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return {};
    throw error;
  }
}

export class RunStore {
  private readonly home: string;
  private readonly runs: string;

  constructor(root: string) {
    this.home = join(root, ".alibai");
    this.runs = join(this.home, "runs");
  }

  async start(run: Run): Promise<StoredRun> {
    await createDirectory(this.home);
    await writeFile(join(this.home, ".gitignore"), "*\n", { flag: "wx" }).catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error;
    });
    await createDirectory(this.runs);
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
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const run = parseJson(await readFile(path, "utf8"), path);
    assertRun(run, path);
    if (run.id !== id) throw new Error(`Run id in ${path} does not match its directory.`);
    return { path, run };
  }

  async list(): Promise<{ runs: StoredRun[]; invalidRuns: InvalidRun[] }> {
    try {
      await requireDirectory(this.home);
      await requireDirectory(this.runs);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return { runs: [], invalidRuns: [] };
      throw error;
    }
    const entries = await readdir(this.runs, { withFileTypes: true });
    const discovered = await Promise.all(entries
      .filter((entry) => entry.isDirectory() && runId.test(entry.name))
      .map(async ({ name: id }) => {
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
    return { runs, invalidRuns };
  }

  async screenshot(id: string, name: string): Promise<Buffer | undefined> {
    if (!runId.test(id)) return;
    const directory = join(this.runs, id);
    const screenshots = join(directory, "screenshots");
    try {
      for (const path of [this.home, this.runs, directory, screenshots]) await requireDirectory(path);
      const { run } = await this.read(directory, id);
      const reference = `screenshots/${name}`;
      if (!run.steps.some(({ before, after }) => before === reference || after === reference)) return;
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
    if (!runId.test(id)) return;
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

  async comments(id: string): Promise<Comments | undefined> {
    const directory = await this.existingDirectory(id);
    if (!directory) return;
    await this.read(directory, id);
    return readComments(directory);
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

  private async withRunLock<T>(directory: string, id: string, action: () => Promise<T>): Promise<T> {
    const lock = join(directory, ".lock");
    const deadline = Date.now() + 5000;
    // shortcut: recover interrupted writers manually as lock age cannot prove that a writer has exited.
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
        if (Date.now() >= deadline) {
          const quotedLock = "'" + lock.replaceAll("'", "'\\''") + "'";
          throw new Error(
            `Run ${id} is locked. Wait for active or pending writers to finish. ` +
            `If all writers for this run have exited, remove the empty lock with rmdir -- ${quotedLock} and retry.`,
          );
        }
        await delay(25);
      }
    }

    try {
      return await action();
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }

  async mutate(
    id: string,
    edit: (run: Run, screenshot: (source: string, name: string) => Promise<string>) => Promise<void>,
  ): Promise<StoredRun> {
    if (!runId.test(id)) throw new Error("--run must be a run UUID.");
    const directory = await this.existingDirectory(id);
    if (!directory) throw new Error(`Run ${id} was not found.`);
    return this.withRunLock(directory, id, async () => {
      const copied: string[] = [];
      try {
        const stored = await this.read(directory, id);
        if (stored.run.verdict !== undefined) throw new Error(`Run ${id} is already completed.`);
        await edit(stored.run, async (source, name) => {
          const sourceStat = await stat(source).catch((error: unknown) => {
            if (!hasCode(error, "ENOENT")) throw error;
            throw new Error(`Screenshot was not found: ${source}`);
          });
          if (!sourceStat.isFile()) throw new Error(`Screenshot must be a regular file: ${source}`);
          await requireDirectory(join(directory, "screenshots"));
          const relative = `screenshots/${name}${extname(source).toLowerCase()}`;
          const destination = join(directory, relative);
          await copyFile(source, destination, constants.COPYFILE_EXCL);
          copied.push(destination);
          return relative;
        });
        await save(directory, stored.run);
        return stored;
      } catch (error) {
        await Promise.allSettled(copied.map((path) => rm(path, { force: true })));
        throw error;
      }
    });
  }
}
