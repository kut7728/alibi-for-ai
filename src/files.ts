import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseJson } from "./report";

export function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

export async function readOptionalFile(path: string): Promise<Buffer | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`Expected a regular file at ${path}.`);
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
}

export async function readOptionalJson(path: string): Promise<unknown> {
  const contents = await readOptionalFile(path);
  return contents === undefined ? undefined : parseJson(contents.toString("utf8"), path);
}

async function renameWithWindowsRetry(source: string, destination: string): Promise<void> {
  if (process.platform !== "win32") {
    await rename(source, destination);
    return;
  }
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const retryable = hasCode(error, "EPERM") || hasCode(error, "EBUSY") || hasCode(error, "EACCES");
      if (!retryable || attempt === maxAttempts) throw error;
      await delay(20 * attempt);
    }
  }
}

export async function saveJson(directory: string, name: string, value: unknown): Promise<string> {
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  const contents = JSON.stringify(value, null, 2) + "\n";
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o600 });
    await renameWithWindowsRetry(temporary, join(directory, name));
    return contents;
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function withDirectoryLock<T>(
  lock: string, label: string, owner: string, action: (markLockMoved: () => void) => Promise<T>, wait = true,
): Promise<T> {
  const deadline = Date.now() + 5000;
  let backoffMs = 10;
  // shortcut: recover interrupted writers manually as lock age cannot prove that a writer has exited.
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (!wait || Date.now() >= deadline) {
        const removeHint = process.platform === "win32"
          ? `rmdir "${lock.replaceAll('"', '""')}"`
          : `rmdir -- '${lock.replaceAll("'", "'\\''")}'`;
        throw new Error(
          `${label} is locked. Wait for active or pending writers to finish. ` +
          `If all writers for ${owner} have exited, remove the empty lock with ${removeHint} and retry.`,
        );
      }
      const jitterMs = Math.floor(Math.random() * 10);
      await delay(Math.min(backoffMs + jitterMs, Math.max(1, deadline - Date.now())));
      backoffMs = Math.min(50, backoffMs * 2);
    }
  }
  let moved = false;
  try {
    return await action(() => { moved = true; });
  } finally {
    if (!moved) await rmdir(lock).catch(() => {});
  }
}
