import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { resolveBundledSkillDir } from "./assets";

const { version: bundledSkillVersion } = require("../package.json") as { version: string };

export function resolveSkillPath(): string {
  return join(resolveBundledSkillDir(), "SKILL.md");
}
export const skillPath = resolveSkillPath();
export const skillAgents = ["claude", "codex", "cursor", "antigravity"] as const;
export type SkillAgent = typeof skillAgents[number];
type Agent = SkillAgent;

const agentDisplayNames: Record<Agent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

const userSegments: Record<Agent, readonly string[]> = {
  claude: [".claude"],
  codex: [".agents"],
  cursor: [".cursor"],
  antigravity: [".gemini", "config"],
};

const projectSegments: Record<Agent, readonly string[]> = {
  claude: [".claude"],
  codex: [".agents"],
  cursor: [".agents"],
  antigravity: [".agents"],
};

const detectionDirectories: Record<Agent, readonly (readonly string[])[]> = {
  claude: [[".claude"]],
  codex: [[".agents"], [".codex"]],
  cursor: [[".cursor"]],
  antigravity: [
    [".gemini", "config"],
    [".gemini", "antigravity"],
    [".gemini", "antigravity-cli"],
    [".gemini", "antigravity-ide"],
  ],
};

export type SkillStatus = "up_to_date" | "outdated" | "custom" | "not_installed";

export type AgentSkillState = {
  id: SkillAgent;
  name: string;
  path: string;
  displayPath: string;
  detected: boolean;
  status: SkillStatus;
  installedVersion: string | null;
  customModified: boolean;
  error: string | null;
};

export type SkillInspectionSnapshot = {
  bundledVersion: string;
  bundledHash: string;
  outdatedCount: number;
  agents: AgentSkillState[];
};

export function isSkillAgent(value: unknown): value is SkillAgent {
  return typeof value === "string" && (skillAgents as readonly string[]).includes(value);
}

export function detectAgents(): Agent[] {
  const home = homedir();
  const hasDirectory = (segments: readonly string[]) =>
    statSync(join(home, ...segments), { throwIfNoEntry: false })?.isDirectory() ?? false;
  return skillAgents.filter((agent) => detectionDirectories[agent].some(hasDirectory));
}

function hashDirectory(dir: string): string {
  const hash = createHash("sha256");
  const walk = (current: string, prefix: string) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        hash.update(`dir:${rel}\n`);
        walk(full, rel);
      } else if (stat.isFile()) {
        hash.update(`file:${rel}\n`);
        hash.update(readFileSync(full));
        hash.update("\n");
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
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

function readSkillFrontmatter(path: string): Record<string, unknown> | null {
  const file = join(path, "SKILL.md");
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(readFileSync(file, "utf8"));
  if (header?.index !== 0) return null;
  try {
    const data = parse(header[1], { logLevel: "error" });
    return data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function ownsSkill(path: string): boolean {
  const data = readSkillFrontmatter(path);
  return Boolean(data && Object.hasOwn(data, "name") && data.name === "alibai");
}

function readInstalledSkillVersion(path: string): string | null {
  const data = readSkillFrontmatter(path);
  if (!data) return null;
  if (typeof data.version === "string" && data.version.trim()) return data.version.trim();
  const metadata = data.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const ver = (metadata as Record<string, unknown>).version;
    if (typeof ver === "string" && ver.trim()) return ver.trim();
  }
  return null;
}

export function inspectSkills(): SkillInspectionSnapshot {
  const bundled = resolveBundledSkillDir();
  const bundledHash = hashDirectory(bundled);
  const home = resolve(homedir());
  const detectedSet = new Set(detectAgents());

  const agents: AgentSkillState[] = skillAgents.map((agent) => {
    const segments = [...userSegments[agent], "skills", "alibai"];
    const target = join(home, ...segments);
    const displayPath = `~/${segments.join("/")}`;
    const detected = detectedSet.has(agent);
    const existing = entry(target);

    if (!existing) {
      return {
        id: agent,
        name: agentDisplayNames[agent],
        path: target,
        displayPath,
        detected,
        status: "not_installed",
        installedVersion: null,
        customModified: false,
        error: null,
      };
    }

    try {
      if (existing.isDirectory() && identical(bundled, target)) {
        return {
          id: agent,
          name: agentDisplayNames[agent],
          path: target,
          displayPath,
          detected: true,
          status: "up_to_date",
          installedVersion: bundledSkillVersion,
          customModified: false,
          error: null,
        };
      }
      if (existing.isDirectory() && ownsSkill(target)) {
        return {
          id: agent,
          name: agentDisplayNames[agent],
          path: target,
          displayPath,
          detected: true,
          status: "outdated",
          installedVersion: readInstalledSkillVersion(target),
          customModified: false,
          error: null,
        };
      }
      return {
        id: agent,
        name: agentDisplayNames[agent],
        path: target,
        displayPath,
        detected: true,
        status: "custom",
        installedVersion: null,
        customModified: true,
        error: null,
      };
    } catch (error) {
      return {
        id: agent,
        name: agentDisplayNames[agent],
        path: target,
        displayPath,
        detected: true,
        status: "custom",
        installedVersion: null,
        customModified: true,
        error: (error as Error).message,
      };
    }
  });

  const outdatedCount = agents.filter((agent) => agent.status === "outdated").length;
  return {
    bundledVersion: bundledSkillVersion,
    bundledHash,
    outdatedCount,
    agents,
  };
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

function matchesBundle(bundled: string, target: string, force: boolean): boolean {
  try {
    return identical(bundled, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (force && (code === "EACCES" || code === "EPERM")) return false;
    throw error;
  }
}

type InstallStatus = "installed" | "up to date" | "replaced";

function install(bundled: string, directory: string, target: string, force: boolean, warnings: string[]): InstallStatus {
  for (const name of readdirSync(directory)) {
    if (/^\.alibai-(?:install|backup)(?:-|$)/.test(name)) {
      warnings.push(`Left staging or backup untouched at ${join(directory, name)}.`);
    }
  }
  const existing = entry(target);
  if (existing?.isDirectory() && matchesBundle(bundled, target, force)) return "up to date";
  if (existing && !force && !(existing.isDirectory() && ownsSkill(target))) {
    throw new Error(`Refusing to replace the unrecognized skill at ${target}. Use --force to replace it.`);
  }

  const staging = mkdtempSync(join(directory, ".alibai-install-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let keepBackup = false;
  try {
    cpSync(bundled, next, { recursive: true });
    const current = entry(target);
    if (current?.dev !== existing?.dev || current?.ino !== existing?.ino) {
      throw new Error(`The skill at ${target} changed during installation. Retry the command.`);
    }
    if (existing) renameSync(target, previous);
    try {
      renameSync(next, target);
    } catch (error) {
      try {
        if (existing) {
          if (entry(target)) throw new Error(`The skill path ${target} is occupied.`);
          renameSync(previous, target);
        }
      } catch {
        keepBackup = true;
        throw new Error(`Could not install the skill at ${target}. The previous contents are at ${previous}.`, { cause: error });
      }
      throw error;
    }
    return existing ? "replaced" : "installed";
  } finally {
    if (!keepBackup) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch (error) {
        warnings.push(`Could not clean up ${staging}: ${(error as Error).message}`);
      }
    }
  }
}

function ensureDirectoryChain(root: string, segments: readonly string[]): string {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    ensureDirectory(current);
  }
  return current;
}

export function installSkill(projectRoot: string | undefined, agents: Agent[], force: boolean) {
  const bundled = resolveBundledSkillDir();
  const root = projectRoot ?? resolve(homedir());
  const seen = new Set<string>();
  const installed = [];
  const failed = [];
  const warnings: string[] = [];
  for (const agent of agents) {
    const configSegments = projectRoot ? projectSegments[agent] : userSegments[agent];
    const directorySegments = [...configSegments, "skills"];
    const directory = join(root, ...directorySegments);
    const path = join(directory, "alibai");
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      ensureDirectoryChain(root, directorySegments);
      installed.push({ agent, path, status: install(bundled, directory, path, force, warnings) });
    } catch (error) {
      failed.push({ agent, path, error: (error as Error).message });
    }
  }
  return { installed, failed, warnings };
}

export function installSkillsForAgents(agents: SkillAgent[], force = false) {
  const result = installSkill(undefined, agents, force);
  return {
    ...result,
    snapshot: inspectSkills(),
  };
}
