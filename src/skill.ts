import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { resolveBundledSkillDir } from "./assets";
import { sharedConfigDir } from "./presets";

const { version: bundledSkillVersion } = require("../package.json") as { version: string };

const SKILL_MANIFEST_FILE = "skill-manifest.json";

/**
 * Exact directory hashes (format: `file:<rel>\n<bytes>\n` sorted) of historical official
 * bundled `skills/alibai` releases so upgrading from an unmodified older Alibai release is
 * classified as `outdated`, while any user-modified copy (even keeping `name: alibai`) is
 * classified as `custom` and never overwritten without explicit confirmation (`force: true`).
 */
export const KNOWN_OFFICIAL_SKILL_HASHES: ReadonlySet<string> = new Set([
  "89aa37602edd0c55d9e66380f15076b72d3d9aa6954de4162682318ec4e667bd", // ce2875f desktop 0.1.0
  "a10c8ed224d2571ea5cc236506edece1349643fd2106465cd920e527d75b4e40", // 5634307 release 0.10.0
  "d5bd894058a394f67d6f623685e3d877e2b5521cc50c89e6234fd8ecbd266269", // 3887296 #66
  "9f7b77ed9e90463fac3929825b4e7e9a7e0fe240adac586fd90c82444d2decfe", // 9e986a2 #64
  "ba0dd29a85d0f77dcee74bd5a72a2ba892a9f53648fc7f3c05e06c884f995ed1", // a760cc8 #63
  "3ef12d30776eb8cebe2b2df705b0582a003118bd1607f3624558fa1025de3e42", // fc85b4e #57
  "b9c4763946dc6eb08f10675c2928f22fc5cbff5bbd46cbfe89ae4cc751337099", // b095ff9 #56
  "03a9f662e66314abcf596dedacc4345e11e828f58198d72fda28f67e84a8f00e", // 5616c04 #54
  "0929b54b42ce1ee4ae260633649d2b381d8f61f4d9dfc68fa451f58a72d7623a", // d13f628
  "fb932af1ccd813a2523f2fb73f34f97573ed74326827e00972d49a8ac6d9fa53", // d4f82ae #44
  "023a9a08f618f3bb0473d98af13b118e8b534cbd013344c703f821818e86827c", // 81a3aca #40
  "b95019f5b42c6b02fe43d5f007a95c83b0d18161ceb6d3e30eddd1ad5afa0d81", // 59d9458 #39
  "89b1033acabd2f6966419600d041c445efb26f9e82f66faee175e52c515201a6", // 4b31d75 #5
]);

type SkillManifestEntry = {
  hash: string;
  version: string;
  updatedAt: string;
};

type SkillManifest = {
  entries: Record<string, SkillManifestEntry>;
};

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

export type SkillStatus = "up_to_date" | "outdated" | "custom" | "not_installed" | "error";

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
  const hasDirectory = (segments: readonly string[]) => {
    try {
      return statSync(join(home, ...segments), { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch {
      return false;
    }
  };
  return skillAgents.filter((agent) => detectionDirectories[agent].some(hasDirectory));
}

export function hashSkillDirectory(dir: string): string {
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
      } else if (stat.isSymbolicLink()) {
        hash.update(`symlink:${rel}\n`);
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
}

function skillManifestPath(): string | null {
  try {
    return join(sharedConfigDir(), SKILL_MANIFEST_FILE);
  } catch {
    return null;
  }
}

function readSkillManifest(): SkillManifest {
  const path = skillManifestPath();
  if (!path) return { entries: {} };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { entries: {} };
    const entriesRaw = (raw as { entries?: unknown }).entries;
    if (!entriesRaw || typeof entriesRaw !== "object" || Array.isArray(entriesRaw)) return { entries: {} };
    const entries: Record<string, SkillManifestEntry> = {};
    for (const [k, v] of Object.entries(entriesRaw as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>;
        if (typeof rec.hash === "string" && typeof rec.version === "string") {
          entries[k] = {
            hash: rec.hash,
            version: rec.version,
            updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
          };
        }
      }
    }
    return { entries };
  } catch {
    return { entries: {} };
  }
}

function recordSkillManifestEntries(
  updates: Array<{ path: string; hash: string; version: string }>,
  createConfigDir = false,
): void {
  if (!updates.length) return;
  const path = skillManifestPath();
  if (!path) return;
  try {
    const dir = sharedConfigDir();
    if (!existsSync(dir)) {
      if (!createConfigDir) return;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const manifest = readSkillManifest();
    const now = new Date().toISOString();
    for (const item of updates) {
      manifest.entries[item.path] = {
        hash: item.hash,
        version: item.version,
        updatedAt: now,
      };
    }
    const tmp = join(dir, `.${SKILL_MANIFEST_FILE}.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Best-effort provenance recording; never fail a completed skill install.
  }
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
  const bundledHash = hashSkillDirectory(bundled);
  const home = resolve(homedir());
  const detectedSet = new Set(detectAgents());
  const manifest = readSkillManifest();

  const agents: AgentSkillState[] = skillAgents.map((agent) => {
    const segments = [...userSegments[agent], "skills", "alibai"];
    const target = join(home, ...segments);
    const displayPath = `~/${segments.join("/")}`;
    const detected = detectedSet.has(agent);

    try {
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

      if (existing.isDirectory()) {
        const installedHash = hashSkillDirectory(target);
        const manifestEntry = manifest.entries[target];
        const matchesOfficialHistory = KNOWN_OFFICIAL_SKILL_HASHES.has(installedHash);
        const matchesRecordedManifest = Boolean(manifestEntry && manifestEntry.hash === installedHash);

        if (matchesOfficialHistory || matchesRecordedManifest) {
          return {
            id: agent,
            name: agentDisplayNames[agent],
            path: target,
            displayPath,
            detected: true,
            status: "outdated",
            installedVersion: manifestEntry?.version ?? readInstalledSkillVersion(target),
            customModified: false,
            error: null,
          };
        }
      }

      // Any non-matching copy (including user-modified copies that retain `name: alibai`)
      // is classified as `custom` and preserved untouched unless the user explicitly confirms overwrite.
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
        status: "error",
        installedVersion: null,
        customModified: false,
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
  const bundledHash = hashSkillDirectory(bundled);
  const root = projectRoot ?? resolve(homedir());
  const seen = new Set<string>();
  const installed = [];
  const failed = [];
  const warnings: string[] = [];
  const manifestUpdates: Array<{ path: string; hash: string; version: string }> = [];
  for (const agent of agents) {
    const configSegments = projectRoot ? projectSegments[agent] : userSegments[agent];
    const directorySegments = [...configSegments, "skills"];
    const directory = join(root, ...directorySegments);
    const path = join(directory, "alibai");
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      ensureDirectoryChain(root, directorySegments);
      const status = install(bundled, directory, path, force, warnings);
      installed.push({ agent, path, status });
      if (!projectRoot) {
        manifestUpdates.push({ path, hash: bundledHash, version: bundledSkillVersion });
      }
    } catch (error) {
      failed.push({ agent, path, error: (error as Error).message });
    }
  }
  if (!projectRoot) {
    recordSkillManifestEntries(manifestUpdates);
  }
  return { installed, failed, warnings };
}

export function installSkillsForAgents(agents: SkillAgent[], force = false) {
  const preSnapshot = inspectSkills();
  const preById = new Map(preSnapshot.agents.map((a) => [a.id, a]));
  const eligible: SkillAgent[] = [];
  const blockedFailed: Array<{ agent: SkillAgent; path: string; error: string }> = [];

  for (const agent of agents) {
    const current = preById.get(agent);
    // Strict provenance guard: never overwrite user-modified or unknown-origin skills unless force=true.
    if (!force && current?.status === "custom") {
      blockedFailed.push({
        agent,
        path: current.path,
        error: `Refusing to overwrite user-modified or unrecognized skill at ${current.path}. Confirm overwrite to replace it.`,
      });
      continue;
    }
    eligible.push(agent);
  }

  const result = eligible.length
    ? installSkill(undefined, eligible, force)
    : { installed: [], failed: [], warnings: [] };

  if (result.installed.length > 0) {
    const bundledHash = hashSkillDirectory(resolveBundledSkillDir());
    recordSkillManifestEntries(
      result.installed.map((item) => ({ path: item.path, hash: bundledHash, version: bundledSkillVersion })),
      true,
    );
  }

  return {
    installed: result.installed,
    failed: [...blockedFailed, ...result.failed],
    warnings: result.warnings,
    snapshot: inspectSkills(),
  };
}
