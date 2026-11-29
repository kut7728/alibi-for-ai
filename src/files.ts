import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseJson } from "./report";

export function hasCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

export async function readOptionalJson(path: string): Promise<unknown> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file at ${path}.`);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`Expected a regular file at ${path}.`);
      return parseJson(await file.readFile("utf8"), path);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    throw error;
  }
}

export async function saveJson(directory: string, name: string, value: unknown): Promise<void> {
  const temporary = join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temporary, join(directory, name));
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export async function withDirectoryLock<T>(lock: string, label: string, owner: string, action: () => Promise<T>): Promise<T> {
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
          `${label} is locked. Wait for active or pending writers to finish. ` +
          `If all writers for ${owner} have exited, remove the empty lock with rmdir -- ${quotedLock} and retry.`,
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
