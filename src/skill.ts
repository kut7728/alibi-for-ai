import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse } from "yaml";

const bundled = resolve(__dirname, "../skills/alibai");
export const skillPath = join(bundled, "SKILL.md");
export const skillAgents = ["claude", "codex", "cursor"] as const;
type Agent = typeof skillAgents[number];

const userDirectory = { claude: ".claude", codex: ".agents", cursor: ".cursor" };

export function detectAgents(): Agent[] {
  const home = homedir();
  const hasDirectory = (name: string) => statSync(join(home, name), { throwIfNoEntry: false })?.isDirectory();
  return skillAgents.filter((agent) => hasDirectory(userDirectory[agent]) ||
    (agent === "codex" && hasDirectory(".codex")));
}

function identical(source: string, target: string): boolean {
  const entries = readdirSync(source);
  if (entries.length !== readdirSync(target).length) return false;
  return entries.every((name) => {
    const from = join(source, name);
    const to = join(target, name);
    const bundledEntry = lstatSync(from);
    const installedEntry = lstatSync(to, { throwIfNoEntry: false });
    if (bundledEntry.isDirectory()) return installedEntry?.isDirectory() && identical(from, to);
    return installedEntry?.isFile() && bundledEntry.isFile() && bundledEntry.size === installedEntry.size &&
      readFileSync(from).equals(readFileSync(to));
  });
}

function ownsSkill(path: string): boolean {
  const file = join(path, "SKILL.md");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(readFileSync(file, "utf8"));
  if (header?.index !== 0) return false;
  try {
    const data = parse(header[1], { logLevel: "error" });
    return data !== null && typeof data === "object" && Object.hasOwn(data, "name") && data.name === "alibai";
  } catch {
    return false;
  }
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory at ${path}.`);
  }
}

const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const stagingName = /^\.alibai-install-([1-9]\d{0,9})-([a-zA-Z0-9]{6})$/;
const stagingMarker = ".alibai-install-token";

function ownsStaging(path: string, token: string): boolean {
  try {
    if (!entry(path)?.isDirectory()) return false;
    const marker = join(path, stagingMarker);
    const info = entry(marker);
    return !!info?.isFile() && info.size === token.length && readFileSync(marker, "utf8") === token && ownsSkill(path);
  } catch {
    return false;
  }
}

function installerRunning(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function cleanStaging(path: string, warnings: string[]): void {
  try {
    // Preserve the staging identity if removing the old backup fails.
    rmSync(join(path, "previous"), { recursive: true, force: true });
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    warnings.push(`Could not clean up ${path}: ${(error as Error).message}`);
  }
}

function recover(directory: string, staging: string, target: string, warnings: string[]): void {
  const abandoned: string[] = [];
  // Register before looking for other installers so only one attempt can start a swap.
  for (const name of readdirSync(directory)) {
    const match = stagingName.exec(name);
    if (!match) continue;
    const path = join(directory, name);
    if (path === staging) continue;
    const pid = Number(match[1]);
    if (pid > 0x7fffffff || !ownsStaging(path, match[2])) {
      warnings.push(`Ignoring unrecognized installation staging at ${path}.`);
      continue;
    }
    if (installerRunning(pid)) throw new Error(`Another install is in progress at ${path}. Retry when it finishes.`);
    abandoned.push(path);
  }
  for (const path of abandoned) {
    const previous = join(path, "previous");
    // Both entries remain only if promotion did not finish.
    if (entry(previous) && entry(join(path, "next"))) {
      if (entry(target)) {
        warnings.push(`A backup from an interrupted install is still at ${previous}.`);
        continue;
      }
      renameSync(previous, target);
    }
    cleanStaging(path, warnings);
  }
}

function matchesBundle(target: string, force: boolean): boolean {
  try {
    return identical(bundled, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (force && (code === "EACCES" || code === "EPERM")) return false;
    throw error;
  }
}

type InstallStatus = "installed" | "up to date" | "replaced";

function install(directory: string, target: string, force: boolean, warnings: string[]): InstallStatus {
  const staging = mkdtempSync(join(directory, `.alibai-install-${process.pid}-`));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let keepBackup = false;
  try {
    writeFileSync(join(staging, stagingMarker), basename(staging).slice(-6), { flag: "wx", mode: 0o600 });
    // The identity stays with the staging directory when next is promoted.
    copyFileSync(skillPath, join(staging, "SKILL.md"));
    recover(directory, staging, target, warnings);
    const existing = entry(target);
    if (existing?.isDirectory() && matchesBundle(target, force)) return "up to date";
    if (existing && !force && !(existing.isDirectory() && ownsSkill(target))) {
      throw new Error(`Refusing to replace the unrecognized skill at ${target}. Use --force to replace it.`);
    }

    cpSync(bundled, next, { recursive: true });
    if (existing) renameSync(target, previous);
    try {
      renameSync(next, target);
    } catch (error) {
      try {
        if (existing) renameSync(previous, target);
      } catch {
        keepBackup = true;
        throw new Error(`Could not install the skill at ${target}. The previous contents are at ${previous}.`, { cause: error });
      }
      throw error;
    }
    return existing ? "replaced" : "installed";
  } finally {
    if (!keepBackup) cleanStaging(staging, warnings);
  }
}

export function installSkill(projectRoot: string | undefined, agents: Agent[], force: boolean) {
  const root = projectRoot ?? resolve(homedir());
  const seen = new Set<string>();
  const installed = [];
  const failed = [];
  const warnings: string[] = [];
  for (const agent of agents) {
    const config = join(root, projectRoot && agent === "cursor" ? ".agents" : userDirectory[agent]);
    const directory = join(config, "skills");
    const path = join(directory, "alibai");
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      ensureDirectory(config);
      ensureDirectory(directory);
      installed.push({ agent, path, status: install(directory, path, force, warnings) });
    } catch (error) {
      failed.push({ agent, path, error: (error as Error).message });
    }
  }
  return { installed, failed, warnings };
}
