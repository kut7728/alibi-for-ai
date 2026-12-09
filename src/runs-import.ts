import { lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { hasCode, readOptionalFile } from "./files";
import { gitProject, gitWorktrees, optionalGitRoot } from "./git";
import { assertRun, parseJson, runId, type ProjectMetadata, type Run } from "./report";
import { sharedDataDir, sharedRunsDir, validateComments } from "./store";

const screenshotFileName = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9]+)?$/;

export type ImportedRun = { id: string; source: string; path: string; upgraded: boolean };
export type SkippedRun = { id: string; source: string; reason: "duplicate" };
export type InvalidImport = { id?: string; path: string; error: string };
export type ImportRunsResult = {
  target: string;
  sources: string[];
  imported: ImportedRun[];
  skipped: SkippedRun[];
  invalid: InvalidImport[];
};

async function requireRealDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) {
    throw new Error(`Expected a real directory without symlinks at ${path}.`);
  }
}

async function ensureDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  await requireRealDirectory(path);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function importSingleRun(
  runDir: string,
  dirId: string,
  dataDir: string,
  runsDir: string,
  enrichProject: ProjectMetadata | undefined,
): Promise<
  | { status: "imported"; entry: ImportedRun }
  | { status: "skipped"; entry: SkippedRun }
  | { status: "invalid"; entry: InvalidImport }
> {
  if (dirId.length !== 36 || !runId.test(dirId)) {
    return {
      status: "invalid",
      entry: { path: runDir, error: `Run directory name "${dirId}" must be a valid run UUID.` },
    };
  }
  let dirStat;
  try {
    dirStat = await lstat(runDir);
  } catch (error) {
    return { status: "invalid", entry: { id: dirId, path: runDir, error: (error as Error).message } };
  }
  if (!dirStat.isDirectory()) {
    return {
      status: "invalid",
      entry: { id: dirId, path: runDir, error: `Expected a real directory without symlinks at ${runDir}.` },
    };
  }

  const runJsonPath = join(runDir, "run.json");
  let runBytes: Buffer | undefined;
  let parsed: Run;
  try {
    runBytes = await readOptionalFile(runJsonPath);
    if (!runBytes) throw new Error(`Run file was not found at ${runJsonPath}.`);
    const raw = parseJson(runBytes.toString("utf8"), runJsonPath);
    assertRun(raw, runJsonPath);
    if (raw.id !== dirId) throw new Error(`Run id in ${runJsonPath} does not match its directory.`);
    parsed = raw;
  } catch (error) {
    return { status: "invalid", entry: { id: dirId, path: runJsonPath, error: (error as Error).message } };
  }

  const destination = join(runsDir, dirId);
  if (await pathExists(destination)) {
    return { status: "skipped", entry: { id: dirId, source: runDir, reason: "duplicate" } };
  }

  const screenshots: { name: string; bytes: Buffer }[] = [];
  const srcScreenshots = join(runDir, "screenshots");
  try {
    let screenshotsStat;
    try {
      screenshotsStat = await lstat(srcScreenshots);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    if (screenshotsStat) {
      if (!screenshotsStat.isDirectory()) {
        throw new Error(`Expected a real directory without symlinks at ${srcScreenshots}.`);
      }
      const entries = await readdir(srcScreenshots, { withFileTypes: true });
      for (const entry of entries) {
        if (!screenshotFileName.test(entry.name)) {
          throw new Error(`Unsupported screenshot filename "${entry.name}" in ${srcScreenshots}.`);
        }
        const filePath = join(srcScreenshots, entry.name);
        if (entry.isSymbolicLink() || !entry.isFile()) {
          throw new Error(`Expected a regular file without symlinks at ${filePath}.`);
        }
        const bytes = await readOptionalFile(filePath);
        if (!bytes) throw new Error(`Screenshot file disappeared: ${filePath}.`);
        screenshots.push({ name: entry.name, bytes });
      }
    }
  } catch (error) {
    return { status: "invalid", entry: { id: dirId, path: srcScreenshots, error: (error as Error).message } };
  }

  let commentsBytes: Buffer | undefined;
  const srcComments = join(runDir, "comments.json");
  try {
    commentsBytes = await readOptionalFile(srcComments);
    if (commentsBytes !== undefined) {
      const comments = parseJson(commentsBytes.toString("utf8"), srcComments);
      validateComments(comments, srcComments);
    }
  } catch (error) {
    return { status: "invalid", entry: { id: dirId, path: srcComments, error: (error as Error).message } };
  }

  let upgraded = false;
  let outputRunBytes: Buffer | string = runBytes;
  if (parsed.formatVersion === 1 && enrichProject) {
    const upgradedRun: Run = { ...parsed, formatVersion: 2, project: enrichProject };
    assertRun(upgradedRun, runJsonPath);
    outputRunBytes = JSON.stringify(upgradedRun, null, 2) + "\n";
    upgraded = true;
  }

  await ensureDirectory(dataDir);
  await ensureDirectory(runsDir);
  const staging = await mkdtemp(join(runsDir, ".import-"));
  try {
    await mkdir(join(staging, "screenshots"), { mode: 0o700 });
    for (const { name, bytes } of screenshots) {
      await writeFile(join(staging, "screenshots", name), bytes, { flag: "wx", mode: 0o600 });
    }
    if (commentsBytes !== undefined) {
      await writeFile(join(staging, "comments.json"), commentsBytes, { flag: "wx", mode: 0o600 });
    }
    await writeFile(join(staging, "run.json"), outputRunBytes, { flag: "wx", mode: 0o600 });
    await rename(staging, destination);
    return {
      status: "imported",
      entry: { id: dirId, source: runDir, path: join(destination, "run.json"), upgraded },
    };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if ((hasCode(error, "EEXIST") || hasCode(error, "ENOTEMPTY") || hasCode(error, "EPERM")) && await pathExists(destination)) {
      return { status: "skipped", entry: { id: dirId, source: runDir, reason: "duplicate" } };
    }
    throw error;
  }
}

async function importContainerDir(
  containerDir: string,
  dataDir: string,
  runsDir: string,
  enrichProject: ProjectMetadata | undefined,
  result: ImportRunsResult,
): Promise<void> {
  const entries = await readdir(containerDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const entryPath = join(containerDir, entry.name);
    if (entry.isSymbolicLink()) {
      result.invalid.push({
        ...(entry.name.length === 36 && runId.test(entry.name) ? { id: entry.name } : {}),
        path: entryPath,
        error: `Expected a real directory without symlinks at ${entryPath}.`,
      });
      continue;
    }
    if (!entry.isDirectory()) continue;
    const outcome = await importSingleRun(entryPath, entry.name, dataDir, runsDir, enrichProject);
    if (outcome.status === "imported") result.imported.push(outcome.entry);
    else if (outcome.status === "skipped") result.skipped.push(outcome.entry);
    else result.invalid.push(outcome.entry);
  }
}

export async function importRuns(options: { from?: string; cwd?: string } = {}): Promise<ImportRunsResult> {
  const dataDir = sharedDataDir();
  const runsDir = sharedRunsDir();
  const result: ImportRunsResult = { target: runsDir, sources: [], imported: [], skipped: [], invalid: [] };

  if (options.from !== undefined) {
    const sourcePath = resolve(options.from);
    let sourceStat;
    try {
      sourceStat = await lstat(sourcePath);
    } catch (error) {
      if (hasCode(error, "ENOENT")) throw new Error(`Import source was not found: ${sourcePath}`);
      throw error;
    }
    if (!sourceStat.isDirectory()) {
      throw new Error(`Import source must be a real directory without symlinks: ${sourcePath}`);
    }
    const gitRootPath = optionalGitRoot(sourcePath);
    const enrichProject = gitRootPath ? gitProject(gitRootPath) : undefined;
    result.sources.push(sourcePath);

    let hasDirectRunJson = false;
    try {
      await lstat(join(sourcePath, "run.json"));
      hasDirectRunJson = true;
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
    if (hasDirectRunJson) {
      const outcome = await importSingleRun(sourcePath, basename(sourcePath), dataDir, runsDir, enrichProject);
      if (outcome.status === "imported") result.imported.push(outcome.entry);
      else if (outcome.status === "skipped") result.skipped.push(outcome.entry);
      else result.invalid.push(outcome.entry);
    } else {
      await importContainerDir(sourcePath, dataDir, runsDir, enrichProject, result);
    }
    return result;
  }

  const repoRoot = optionalGitRoot(options.cwd);
  if (!repoRoot) {
    throw new Error("Run alibai runs import from a Git working tree or pass --from <path>.");
  }
  const worktrees = gitWorktrees(repoRoot);
  for (const worktree of worktrees) {
    const legacyRunsDir = join(worktree, ".alibai", "runs");
    let stat;
    try {
      stat = await lstat(legacyRunsDir);
    } catch (error) {
      if (hasCode(error, "ENOENT")) continue;
      throw error;
    }
    if (!stat.isDirectory()) {
      result.invalid.push({
        path: legacyRunsDir,
        error: `Expected a real directory without symlinks at ${legacyRunsDir}.`,
      });
      continue;
    }
    result.sources.push(legacyRunsDir);
    const project = gitProject(worktree);
    await importContainerDir(legacyRunsDir, dataDir, runsDir, project, result);
  }
  return result;
}
