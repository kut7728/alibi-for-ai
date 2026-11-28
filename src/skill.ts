import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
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

function install(directory: string, target: string, force: boolean): "installed" | "up to date" | "replaced" {
  // Keep the staged copy and previous version on the target filesystem for renames.
  const staging = join(directory, ".alibai-install");
  try {
    mkdirSync(staging, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // shortcut: interrupted installs keep a recoverable backup, automate recovery if interruptions become common.
    throw new Error(`An install is in progress or was interrupted at ${staging}.`);
  }

  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let keepBackup = false;
  try {
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing?.isDirectory() && identical(bundled, target)) return "up to date";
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
    if (!keepBackup) rmSync(staging, { recursive: true, force: true });
  }
}

export function installSkill(projectRoot: string | undefined, agents: Agent[], force: boolean) {
  const root = projectRoot ?? resolve(homedir());
  const seen = new Set<string>();
  const installed = [];
  for (const agent of agents) {
    const config = join(root, projectRoot && agent === "cursor" ? ".agents" : userDirectory[agent]);
    const directory = join(config, "skills");
    const path = join(directory, "alibai");
    if (seen.has(path)) continue;
    seen.add(path);
    ensureDirectory(config);
    ensureDirectory(directory);
    installed.push({ agent, path, status: install(directory, path, force) });
  }
  return installed;
}
