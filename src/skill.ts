import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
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
export const SHARED_SKILL_TARGET_ID = "shared" as const;
export const skillAgents = [
  "claude",
  "codex",
  "cursor",
  "antigravity",
  "opencode",
  "copilot",
  "gemini",
  "cline",
  "kiro",
  "pi",
  "grok",
  "kimi",
  "hermes",
  "qwen",
  "dsh",
  "muse",
] as const;
export type SkillAgent = typeof skillAgents[number];
export type SkillInstallTarget = typeof SHARED_SKILL_TARGET_ID | SkillAgent;
type Agent = SkillAgent;

const agentDisplayNames: Record<Agent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  copilot: "GitHub Copilot CLI",
  gemini: "Gemini CLI",
  cline: "Cline",
  kiro: "Kiro",
  pi: "Pi",
  grok: "Grok",
  kimi: "Kimi Code",
  hermes: "Hermes Agent",
  qwen: "Qwen Code",
  dsh: "DeepSeek Harness",
  muse: "Muse Code",
};

const userSegments: Record<Agent, readonly string[]> = {
  claude: [".claude"],
  codex: [".agents"],
  cursor: [".cursor"],
  antigravity: [".gemini", "config"],
  opencode: [".config", "opencode"],
  copilot: [".copilot"],
  gemini: [".gemini"],
  cline: [".cline"],
  kiro: [".kiro"],
  pi: [".pi", "agent"],
  grok: [".grok"],
  kimi: [".kimi-code"],
  hermes: [".hermes"],
  qwen: [".qwen"],
  dsh: [".dsh"],
  muse: [".config", "muse"],
};

const projectSegments: Record<Agent, readonly string[]> = {
  claude: [".claude"],
  codex: [".agents"],
  cursor: [".agents"],
  antigravity: [".agents"],
  opencode: [".agents"],
  copilot: [".agents"],
  gemini: [".agents"],
  cline: [".cline"],
  kiro: [".agents"],
  pi: [".agents"],
  grok: [".agents"],
  kimi: [".agents"],
  hermes: [".hermes"],
  qwen: [".agents"],
  dsh: [".agents"],
  muse: [".agents"],
};

const sharedSkillSupport: Record<Agent, { supportsSharedSkills: boolean; usesSharedPathOnly: boolean }> = {
  claude: { supportsSharedSkills: false, usesSharedPathOnly: false },
  codex: { supportsSharedSkills: true, usesSharedPathOnly: true },
  cursor: { supportsSharedSkills: true, usesSharedPathOnly: false },
  antigravity: { supportsSharedSkills: false, usesSharedPathOnly: false },
  opencode: { supportsSharedSkills: true, usesSharedPathOnly: false },
  copilot: { supportsSharedSkills: true, usesSharedPathOnly: false },
  gemini: { supportsSharedSkills: true, usesSharedPathOnly: false },
  cline: { supportsSharedSkills: false, usesSharedPathOnly: false },
  kiro: { supportsSharedSkills: true, usesSharedPathOnly: false },
  pi: { supportsSharedSkills: true, usesSharedPathOnly: false },
  grok: { supportsSharedSkills: true, usesSharedPathOnly: false },
  kimi: { supportsSharedSkills: true, usesSharedPathOnly: false },
  hermes: { supportsSharedSkills: false, usesSharedPathOnly: false },
  qwen: { supportsSharedSkills: true, usesSharedPathOnly: false },
  dsh: { supportsSharedSkills: true, usesSharedPathOnly: false },
  muse: { supportsSharedSkills: true, usesSharedPathOnly: false },
};

const detectionDirectories: Record<Agent, readonly (readonly string[])[]> = {
  claude: [[".claude"]],
  codex: [[".codex"]],
  cursor: [[".cursor"]],
  antigravity: [
    [".gemini", "config"],
    [".gemini", "antigravity"],
    [".gemini", "antigravity-cli"],
    [".gemini", "antigravity-ide"],
  ],
  opencode: [[".config", "opencode"], [".local", "share", "opencode"]],
  copilot: [[".copilot"]],
  gemini: [[".gemini", "skills"], [".gemini", "commands"], [".gemini", "policies"]],
  cline: [[".cline"]],
  kiro: [[".kiro"]],
  pi: [[".pi", "agent"], [".pi"]],
  grok: [[".grok"]],
  kimi: [[".kimi-code"], [".kimi"]],
  hermes: [[".hermes"]],
  qwen: [[".qwen"]],
  dsh: [[".dsh"]],
  muse: [[".config", "muse"]],
};

const detectionFiles: Partial<Record<Agent, readonly (readonly string[])[]>> = {
  gemini: [
    [".gemini", "settings.json"],
    [".gemini", "GEMINI.md"],
    [".gemini", "oauth_creds.json"],
    [".gemini", "google_accounts.json"],
    [".gemini", "installation_id"],
  ],
  muse: [[".local", "bin", "muse"]],
};

const detectionExecutables: Record<Agent, readonly string[]> = {
  claude: ["claude"],
  codex: ["codex"],
  cursor: ["cursor"],
  antigravity: ["antigravity", "agy"],
  opencode: ["opencode"],
  copilot: ["copilot"],
  gemini: ["gemini"],
  cline: ["cline"],
  kiro: ["kiro-cli", "kiro"],
  pi: ["pi"],
  grok: ["grok"],
  kimi: ["kimi"],
  hermes: ["hermes"],
  qwen: ["qwen"],
  dsh: ["dsh"],
  muse: ["muse"],
};

export type SkillStatus = "up_to_date" | "outdated" | "custom" | "not_installed" | "error";

export type SharedSkillState = {
  id: typeof SHARED_SKILL_TARGET_ID;
  path: string;
  displayPath: string;
  fileDisplayPath: string;
  status: SkillStatus;
  installedVersion: string | null;
  customModified: boolean;
  error: string | null;
};

export type AgentSkillState = {
  id: SkillAgent;
  name: string;
  path: string;
  displayPath: string;
  detected: boolean;
  status: SkillStatus;
  installedVersion: string | null;
  customModified: boolean;
  supportsSharedSkills: boolean;
  usesSharedPathOnly: boolean;
  error: string | null;
};

export type SkillInspectionSnapshot = {
  bundledVersion: string;
  bundledHash: string;
  outdatedCount: number;
  shared: SharedSkillState;
  agents: AgentSkillState[];
};

export function isSkillAgent(value: unknown): value is SkillAgent {
  return typeof value === "string" && (skillAgents as readonly string[]).includes(value);
}

export function isSkillInstallTarget(value: unknown): value is SkillInstallTarget {
  return value === SHARED_SKILL_TARGET_ID || isSkillAgent(value);
}

function isExecutableFile(fullPath: string): boolean {
  try {
    const st = statSync(fullPath, { throwIfNoEntry: false });
    if (!st?.isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(fullPath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function executableSearchDirs(home: string): string[] {
  const dirs = [join(home, ".local", "bin"), join(home, ".opencode", "bin")];
  const explicitPath = process.env.ALIBAI_AGENT_PATH;
  if (typeof explicitPath === "string") {
    dirs.push(...explicitPath.split(delimiter).filter(Boolean));
    return [...new Set(dirs)];
  }
  let osHome = "";
  try {
    osHome = resolve(userInfo().homedir);
  } catch {
    osHome = "";
  }
  const resolvedHome = resolve(home);
  const isolatedHome = Boolean(osHome) && resolvedHome !== osHome;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const resolvedDir = resolve(dir);
    // When running under an isolated temp HOME (tests / preview bundles), skip host system
    // and real-user PATH entries outside the isolated HOME so host installations never leak in.
    if (isolatedHome && resolvedDir !== resolvedHome && !resolvedDir.startsWith(`${resolvedHome}/`) && !resolvedDir.startsWith(`${resolvedHome}\\`)) {
      continue;
    }
    dirs.push(resolvedDir);
  }
  return [...new Set(dirs)];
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
  const hasFile = (segments: readonly string[]) => {
    try {
      return statSync(join(home, ...segments), { throwIfNoEntry: false })?.isFile() ?? false;
    } catch {
      return false;
    }
  };
  const binDirs = executableSearchDirs(home);
  const hasExecutable = (names: readonly string[]) => names.some((name) => {
    const candidates = process.platform === "win32" ? [name, `${name}.exe`, `${name}.cmd`] : [name];
    return binDirs.some((dir) => candidates.some((candidate) => isExecutableFile(join(dir, candidate))));
  });
  return skillAgents.filter((agent) =>
    detectionDirectories[agent].some(hasDirectory) ||
    (detectionFiles[agent]?.some(hasFile) ?? false) ||
    hasExecutable(detectionExecutables[agent]),
  );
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
): void {
  if (!updates.length) return;
  const path = skillManifestPath();
  if (!path) return;
  try {
    const dir = sharedConfigDir();
    if (!existsSync(dir)) {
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

function removeSkillManifestEntries(removedPaths: readonly string[]): void {
  if (!removedPaths.length) return;
  const path = skillManifestPath();
  if (!path || !existsSync(path)) return;
  try {
    const dir = sharedConfigDir();
    const manifest = readSkillManifest();
    let changed = false;
    for (const removed of removedPaths) {
      if (Object.hasOwn(manifest.entries, removed)) {
        delete manifest.entries[removed];
        changed = true;
      }
    }
    if (!changed) return;
    const tmp = join(dir, `.${SKILL_MANIFEST_FILE}.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Best-effort manifest pruning; never fail a completed skill removal.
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

function isVerifiedOfficialSkill(
  target: string,
  manifest: SkillManifest,
  manifestKey: string = target,
): { verified: boolean; manifestVersion: string | null } {
  try {
    const installedHash = hashSkillDirectory(target);
    const manifestEntry = manifest.entries[manifestKey];
    if (KNOWN_OFFICIAL_SKILL_HASHES.has(installedHash)) {
      return { verified: true, manifestVersion: manifestEntry?.version ?? null };
    }
    if (manifestEntry && manifestEntry.hash === installedHash) {
      return { verified: true, manifestVersion: manifestEntry.version };
    }
    return { verified: false, manifestVersion: null };
  } catch {
    return { verified: false, manifestVersion: null };
  }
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

function inspectTargetAt(
  bundled: string,
  target: string,
  manifest: SkillManifest,
): {
  status: SkillStatus;
  installedVersion: string | null;
  customModified: boolean;
  error: string | null;
  existsOnDisk: boolean;
} {
  try {
    const existing = entry(target);
    if (!existing) {
      return {
        status: "not_installed",
        installedVersion: null,
        customModified: false,
        error: null,
        existsOnDisk: false,
      };
    }

    if (existing.isDirectory() && identical(bundled, target)) {
      return {
        status: "up_to_date",
        installedVersion: bundledSkillVersion,
        customModified: false,
        error: null,
        existsOnDisk: true,
      };
    }

    if (existing.isDirectory()) {
      const provenance = isVerifiedOfficialSkill(target, manifest);
      if (provenance.verified) {
        return {
          status: "outdated",
          installedVersion: provenance.manifestVersion ?? readInstalledSkillVersion(target),
          customModified: false,
          error: null,
          existsOnDisk: true,
        };
      }
    }

    // Any non-matching copy (including user-modified copies that retain `name: alibai`)
    // is classified as `custom` and preserved untouched unless the user explicitly confirms overwrite.
    return {
      status: "custom",
      installedVersion: null,
      customModified: true,
      error: null,
      existsOnDisk: true,
    };
  } catch (error) {
    return {
      status: "error",
      installedVersion: null,
      customModified: false,
      error: (error as Error).message,
      existsOnDisk: true,
    };
  }
}

export function inspectSkills(): SkillInspectionSnapshot {
  const bundled = resolveBundledSkillDir();
  const bundledHash = hashSkillDirectory(bundled);
  const home = resolve(homedir());
  const detectedSet = new Set(detectAgents());
  const manifest = readSkillManifest();

  const sharedPath = join(home, ".agents", "skills", "alibai");
  const sharedInspected = inspectTargetAt(bundled, sharedPath, manifest);
  const shared: SharedSkillState = {
    id: SHARED_SKILL_TARGET_ID,
    path: sharedPath,
    displayPath: "~/.agents/skills",
    fileDisplayPath: "~/.agents/skills/alibai/SKILL.md",
    status: sharedInspected.status,
    installedVersion: sharedInspected.installedVersion,
    customModified: sharedInspected.customModified,
    error: sharedInspected.error,
  };

  const agents: AgentSkillState[] = skillAgents.map((agent) => {
    const segments = [...userSegments[agent], "skills", "alibai"];
    const target = join(home, ...segments);
    const displayPath = `~/${segments.join("/")}`;
    const detected = detectedSet.has(agent);
    const inspected = target === sharedPath ? sharedInspected : inspectTargetAt(bundled, target, manifest);
    const { supportsSharedSkills, usesSharedPathOnly } = sharedSkillSupport[agent];
    return {
      id: agent,
      name: agentDisplayNames[agent],
      path: target,
      displayPath,
      detected: target === sharedPath ? detected : (detected || inspected.existsOnDisk),
      status: inspected.status,
      installedVersion: inspected.installedVersion,
      customModified: inspected.customModified,
      supportsSharedSkills,
      usesSharedPathOnly,
      error: inspected.error,
    };
  });

  const outdatedPaths = new Set<string>();
  if (shared.status === "outdated") outdatedPaths.add(shared.path);
  for (const agent of agents) {
    if (agent.status === "outdated") outdatedPaths.add(agent.path);
  }
  return {
    bundledVersion: bundledSkillVersion,
    bundledHash,
    outdatedCount: outdatedPaths.size,
    shared,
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

function formatBackupTimestamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
}

function hashFileBytes(path: string): string {
  const hash = createHash("sha256");
  const buf = readFileSync(path);
  hash.update(`rootfile:${buf.length}\n`);
  hash.update(buf);
  return hash.digest("hex");
}

function hashSkillTargetTree(dir: string): string {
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
        const buf = readFileSync(full);
        hash.update(`file:${rel}:${buf.length}\n`);
        hash.update(buf);
        hash.update("\n");
      } else if (stat.isSymbolicLink()) {
        hash.update(`symlink:${rel}:${readlinkSync(full)}\n`);
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
}

function snapshotTargetDigest(target: string): string | null {
  const stat = entry(target);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    return `symlink:${readlinkSync(target)}\n`;
  }
  if (stat.isDirectory()) {
    return `dir:${hashSkillTargetTree(target)}`;
  }
  return `file:${hashFileBytes(target)}`;
}

function snapshotBackupDigest(existing: ReturnType<typeof entry>, backupPath: string): string | null {
  if (!existing) return null;
  if (existing.isSymbolicLink()) {
    return `symlink:${readFileSync(join(backupPath, "SYMLINK_TARGET.txt"), "utf8")}`;
  }
  if (existing.isDirectory()) {
    return `dir:${hashSkillTargetTree(backupPath)}`;
  }
  return `file:${hashFileBytes(join(backupPath, "SKILL.md"))}`;
}

/**
 * Safely backs up a user-modified or unrecognized existing skill before explicit overwrite.
 * Stored under Alibai's config directory (`<configDir>/skill-backups/<target>-<timestamp>[-N].bak`)
 * so AI agents scanning `~/.agents/skills/` or per-agent skill folders never auto-discover `.bak` files.
 * Preserves `SKILL.md` plus all companion files/subdirectories, never clobbers earlier backups,
 * and cleans up any partial backup directory if copying fails (aborting the overwrite cleanly).
 */
export function backupCustomSkillTarget(agent: SkillInstallTarget, target: string): string {
  const existing = entry(target);
  if (!existing) {
    throw new Error(`No existing skill found to back up at ${target}.`);
  }
  const backupsRoot = join(sharedConfigDir(), "skill-backups");
  mkdirSync(backupsRoot, { recursive: true });
  const baseName = `${agent}-${formatBackupTimestamp()}`;

  let backupPath = "";
  for (let suffix = 1; suffix <= 9999; suffix++) {
    const candidate = join(backupsRoot, suffix === 1 ? `${baseName}.bak` : `${baseName}-${suffix}.bak`);
    try {
      mkdirSync(candidate);
      backupPath = candidate;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new Error(`Could not create skill backup at ${candidate}: ${(error as Error).message}`, { cause: error });
    }
  }
  if (!backupPath) {
    throw new Error(`Could not allocate a unique .bak backup directory under ${backupsRoot}.`);
  }

  try {
    if (existing.isSymbolicLink()) {
      writeFileSync(join(backupPath, "SYMLINK_TARGET.txt"), `${readlinkSync(target)}\n`, "utf8");
    } else if (existing.isDirectory()) {
      for (const name of readdirSync(target)) {
        cpSync(join(target, name), join(backupPath, name), { recursive: true, verbatimSymlinks: true });
      }
    } else {
      copyFileSync(target, join(backupPath, "SKILL.md"));
    }
    return backupPath;
  } catch (error) {
    try {
      rmSync(backupPath, { recursive: true, force: true });
    } catch {
      // Preserve earlier backups and abort overwrite cleanly.
    }
    throw new Error(`Failed to back up existing skill before overwrite: ${(error as Error).message}`, { cause: error });
  }
}

function install(
  bundled: string,
  directory: string,
  target: string,
  force: boolean,
  warnings: string[],
  manifest: SkillManifest,
  backupAgent?: SkillInstallTarget,
  onBeforeSwap?: (target: string) => void,
): { status: InstallStatus; backupPath?: string } {
  for (const name of readdirSync(directory)) {
    if (/^\.alibai-(?:install|backup)(?:-|$)/.test(name)) {
      warnings.push(`Left staging or backup untouched at ${join(directory, name)}.`);
    }
  }
  const existing = entry(target);
  if (existing?.isDirectory() && matchesBundle(bundled, target, force)) return { status: "up to date" };
  const isVerifiedExisting = Boolean(existing?.isDirectory() && isVerifiedOfficialSkill(target, manifest).verified);
  if (existing && !force && !isVerifiedExisting) {
    throw new Error(`Refusing to replace the user-modified or unrecognized skill at ${target}. Use --force to replace it.`);
  }
  const verifiedExistingDigest = isVerifiedExisting ? snapshotTargetDigest(target) : null;

  // When explicitly overwriting a user-modified/unrecognized target with backup enabled,
  // back up the complete original target BEFORE staging or mutating `target`.
  let backupPath: string | undefined;
  let backupDigest: string | null = null;
  if (existing && force && !isVerifiedExisting && backupAgent) {
    backupPath = backupCustomSkillTarget(backupAgent, target);
    backupDigest = snapshotBackupDigest(existing, backupPath);
  }

  const staging = mkdtempSync(join(directory, ".alibai-install-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  let keepBackup = false;
  try {
    cpSync(bundled, next, { recursive: true });
    if (onBeforeSwap) {
      onBeforeSwap(target);
    }
    const current = entry(target);
    if (current?.dev !== existing?.dev || current?.ino !== existing?.ino) {
      if (backupPath) {
        try { rmSync(backupPath, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw new Error(`The skill at ${target} changed during installation. Retry the command.`);
    }
    if (existing) renameSync(target, previous);
    const restorePrevious = (reason: Error): never => {
      try {
        if (existing) {
          if (entry(target)) throw new Error(`The skill path ${target} is occupied.`);
          renameSync(previous, target);
        }
      } catch {
        keepBackup = true;
        throw new Error(`Could not install the skill at ${target}. The previous contents are at ${previous}.`, { cause: reason });
      }
      throw reason;
    };

    // Post-detach atomic integrity check on frozen `previous` (before promoting `next` to `target`):
    // Protects concurrent user saves to SKILL.md or companion files during both official updates and explicit .bak replacements.
    if (existing && isVerifiedExisting) {
      let frozenDigest: string | null = null;
      let stillVerified = false;
      try {
        frozenDigest = snapshotTargetDigest(previous);
        stillVerified = isVerifiedOfficialSkill(previous, manifest, target).verified;
      } catch {
        stillVerified = false;
      }
      if (!stillVerified || !verifiedExistingDigest || frozenDigest !== verifiedExistingDigest) {
        restorePrevious(new Error(`The skill at ${target} changed during installation. Retry the command.`));
      }
    } else if (existing && force && backupPath) {
      let frozenDigest: string | null = null;
      try {
        frozenDigest = snapshotTargetDigest(previous);
      } catch {
        frozenDigest = null;
      }
      if (!backupDigest || !frozenDigest || frozenDigest !== backupDigest) {
        try { rmSync(backupPath, { recursive: true, force: true }); } catch { /* preserve earlier backups */ }
        restorePrevious(new Error(`The skill at ${target} changed during installation. Retry the command.`));
      }
    }

    try {
      renameSync(next, target);
    } catch (error) {
      restorePrevious(error as Error);
    }
    return { status: existing ? "replaced" : "installed", ...(backupPath ? { backupPath } : {}) };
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

export function installSkill(
  projectRoot: string | undefined,
  targets: SkillInstallTarget[],
  force: boolean,
  options: { backupCustom?: boolean; onBeforeSwap?: (target: string) => void } = {},
) {
  const bundled = resolveBundledSkillDir();
  const bundledHash = hashSkillDirectory(bundled);
  const manifest = readSkillManifest();
  const root = projectRoot ?? resolve(homedir());
  const seen = new Set<string>();
  const installed: Array<{ agent: SkillInstallTarget; path: string; status: InstallStatus; backupPath?: string }> = [];
  const failed = [];
  const warnings: string[] = [];
  const manifestUpdates: Array<{ path: string; hash: string; version: string }> = [];
  const backupCustom = Boolean(options.backupCustom && !projectRoot);
  for (const agent of targets) {
    const configSegments = agent === SHARED_SKILL_TARGET_ID
      ? [".agents"]
      : (projectRoot ? projectSegments[agent] : userSegments[agent]);
    const directorySegments = [...configSegments, "skills"];
    const directory = join(root, ...directorySegments);
    const path = join(directory, "alibai");
    if (seen.has(path)) continue;
    seen.add(path);
    try {
      ensureDirectoryChain(root, directorySegments);
      const outcome = install(
        bundled,
        directory,
        path,
        force,
        warnings,
        manifest,
        backupCustom ? agent : undefined,
        options.onBeforeSwap,
      );
      installed.push({
        agent,
        path,
        status: outcome.status,
        ...(outcome.backupPath ? { backupPath: outcome.backupPath } : {}),
      });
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

export function installSkillsForAgents(targets: SkillInstallTarget[], force = false) {
  const result = installSkill(undefined, targets, force, { backupCustom: true });
  return {
    installed: result.installed,
    failed: result.failed,
    warnings: result.warnings,
    snapshot: inspectSkills(),
  };
}

export type SkillCleanupSkipReason =
  | "custom_modified"
  | "ownership_uncertain"
  | "symlink_boundary"
  | "modified_since_initial";

export type SkillCleanupRemoved = {
  target: SkillInstallTarget;
  name: string;
  path: string;
  displayPath: string;
};

export type SkillCleanupSkipped = {
  target: SkillInstallTarget;
  name: string;
  path: string;
  displayPath: string;
  reason: SkillCleanupSkipReason;
};

export type SkillCleanupFailed = {
  target: SkillInstallTarget;
  name: string;
  path: string;
  displayPath: string;
  code: "permission_denied" | "failed";
  error: string;
  digest: string | null;
};

export type SkillCleanupResult = {
  removed: SkillCleanupRemoved[];
  skipped: SkillCleanupSkipped[];
  failed: SkillCleanupFailed[];
  alreadyAbsent: boolean;
};

function isPermissionErrno(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}

function directoryContainsSymlink(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return true;
    if (stat.isDirectory() && directoryContainsSymlink(full)) return true;
  }
  return false;
}

function inspectAncestorSegments(
  root: string,
  segments: readonly string[],
): { state: "ok"; parentDir: string } | { state: "absent" } | { state: "symlink_boundary" } {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return { state: "absent" };
      throw error;
    }
    if (stat.isSymbolicLink()) return { state: "symlink_boundary" };
    if (!stat.isDirectory()) return { state: "absent" };
  }
  return { state: "ok", parentDir: current };
}

/**
 * Removes ONLY verified official Alibai skills from the canonical global shared path
 * (`~/.agents/skills/alibai`) and the 16 supported agents' known global skill paths.
 * Never scans arbitrary folders, never deletes sibling skills, and preserves user-modified
 * (`custom`), symlinked, or ownership-uncertain targets with explicit skipped reporting.
 */
export function uninstallVerifiedOfficialSkills(
  options: { expectedTargetDigests?: ReadonlyMap<SkillInstallTarget, string> } = {},
): SkillCleanupResult {
  const bundled = resolveBundledSkillDir();
  const home = resolve(homedir());
  const manifest = readSkillManifest();
  const expectedTargetDigests = options.expectedTargetDigests ?? null;

  const targets: Array<{
    target: SkillInstallTarget;
    name: string;
    configSegments: readonly string[];
    path: string;
    displayPath: string;
  }> = [];
  const seen = new Set<string>();

  const addCandidate = (
    target: SkillInstallTarget,
    name: string,
    configSegments: readonly string[],
  ) => {
    if (expectedTargetDigests && !expectedTargetDigests.has(target)) return;
    const segments = [...configSegments, "skills", "alibai"];
    const fullPath = join(home, ...segments);
    if (seen.has(fullPath)) return;
    seen.add(fullPath);
    targets.push({
      target,
      name,
      configSegments,
      path: fullPath,
      displayPath: `~/${segments.join("/")}`,
    });
  };

  addCandidate(SHARED_SKILL_TARGET_ID, "Shared (~/.agents/skills)", [".agents"]);
  for (const agent of skillAgents) {
    addCandidate(agent, agentDisplayNames[agent], userSegments[agent]);
  }

  const removed: SkillCleanupRemoved[] = [];
  const skipped: SkillCleanupSkipped[] = [];
  const failed: SkillCleanupFailed[] = [];
  const removedPaths: string[] = [];

  for (const item of targets) {
    let verifiedDigest: string | null = null;
    try {
      const ancestor = inspectAncestorSegments(home, [...item.configSegments, "skills"]);
      if (ancestor.state === "absent") continue;
      if (ancestor.state === "symlink_boundary") {
        skipped.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
          reason: "symlink_boundary",
        });
        continue;
      }

      const parentDir = ancestor.parentDir;
      let existing;
      try {
        existing = lstatSync(item.path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") continue;
        throw error;
      }

      if (existing.isSymbolicLink()) {
        skipped.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
          reason: "symlink_boundary",
        });
        continue;
      }

      if (!existing.isDirectory() || directoryContainsSymlink(item.path)) {
        skipped.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
          reason: "ownership_uncertain",
        });
        continue;
      }

      const currentDigest = snapshotTargetDigest(item.path);
      const requiredDigest = expectedTargetDigests?.get(item.target);
      if (requiredDigest !== undefined && currentDigest !== requiredDigest) {
        skipped.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
          reason: "modified_since_initial",
        });
        continue;
      }

      const matchesBundled = identical(bundled, item.path);
      const isOfficial = matchesBundled || isVerifiedOfficialSkill(item.path, manifest, item.path).verified;
      if (!isOfficial) {
        const frontmatter = readSkillFrontmatter(item.path);
        const reason: SkillCleanupSkipReason = frontmatter?.name === "alibai"
          ? "custom_modified"
          : "ownership_uncertain";
        skipped.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
          reason,
        });
        continue;
      }

      // Concurrency-safe atomic detach + frozen re-verification before permanent removal.
      const expectedDigest = currentDigest;
      verifiedDigest = expectedDigest;
      const staging = mkdtempSync(join(parentDir, ".alibai-uninstall-"));
      const staged = join(staging, "target");
      let detached = false;
      try {
        const current = entry(item.path);
        if (!current) {
          continue;
        }
        if (current.dev !== existing.dev || current.ino !== existing.ino || !current.isDirectory()) {
          skipped.push({
            target: item.target,
            name: item.name,
            path: item.path,
            displayPath: item.displayPath,
            reason: expectedTargetDigests ? "modified_since_initial" : "ownership_uncertain",
          });
          continue;
        }
        renameSync(item.path, staged);
        detached = true;

        const frozenDigest = snapshotTargetDigest(staged);
        const stillSafe = !directoryContainsSymlink(staged) &&
          Boolean(expectedDigest) &&
          frozenDigest === expectedDigest &&
          (requiredDigest === undefined || frozenDigest === requiredDigest) &&
          (identical(bundled, staged) || isVerifiedOfficialSkill(staged, manifest, item.path).verified);

        if (!stillSafe) {
          renameSync(staged, item.path);
          detached = false;
          skipped.push({
            target: item.target,
            name: item.name,
            path: item.path,
            displayPath: item.displayPath,
            reason: expectedTargetDigests ? "modified_since_initial" : "custom_modified",
          });
          continue;
        }

        rmSync(staged, { recursive: true, force: false });
        detached = false;
        removed.push({
          target: item.target,
          name: item.name,
          path: item.path,
          displayPath: item.displayPath,
        });
        removedPaths.push(item.path);
      } catch (error) {
        if (detached && entry(staged) && !entry(item.path)) {
          try {
            renameSync(staged, item.path);
          } catch {
            // Keep error reporting accurate if restore also failed.
          }
        }
        throw error;
      } finally {
        try {
          if (!entry(staged)) {
            rmSync(staging, { recursive: true, force: true });
          }
        } catch {
          // Best-effort staging cleanup.
        }
      }
    } catch (error) {
      failed.push({
        target: item.target,
        name: item.name,
        path: item.path,
        displayPath: item.displayPath,
        code: isPermissionErrno(error) ? "permission_denied" : "failed",
        error: (error as Error).message,
        digest: verifiedDigest,
      });
    }
  }

  removeSkillManifestEntries(removedPaths);

  return {
    removed,
    skipped,
    failed,
    alreadyAbsent: removed.length === 0 && skipped.length === 0 && failed.length === 0,
  };
}
