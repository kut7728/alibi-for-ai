import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { discoverDevices } from "./devices";
import {
  applyPresetChange, compatibleAndroidTarget, defaultForScreen, deviceState, isConfig, isPresetChange,
  type Config, type Preset, type PresetChange, type Resolution,
} from "./device-state";
import { readOptionalFile, saveJson, withDirectoryLock } from "./files";
import { parseJson } from "./report";

const sharedFileName = "config.json";
const legacyFileName = "alibai.config.json";
const revisionHash = (contents: Buffer | string) => createHash("sha256").update(contents).digest("hex");

export class ConfigDirError extends Error {}

export type ConfigSnapshot = { config: Config; revision: string; stale?: true };
export type ImportPresetsResult = {
  source: string;
  target: string;
  imported: string[];
  unchanged: string[];
  conflicts: string[];
  defaultsImported: boolean;
};

export function sharedConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.ALIBAI_CONFIG_DIR;
  if (raw !== undefined && raw !== "") {
    const override = raw.trim();
    if (!override || !isAbsolute(override)) {
      throw new ConfigDirError(`ALIBAI_CONFIG_DIR must be an absolute path (got "${raw}"). Set it to an absolute directory path or unset it.`);
    }
    return resolve(override);
  }
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "alibai");
  }
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  return join(base, "alibai");
}

export function sharedConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(sharedConfigDir(env), sharedFileName);
}

export function legacyConfigPath(root: string): string {
  return join(root, legacyFileName);
}

async function readConfigFile(path: string): Promise<{ snapshot: ConfigSnapshot; exists: boolean }> {
  const contents = await readOptionalFile(path);
  if (contents === undefined) {
    return { snapshot: { config: { presets: {} }, revision: revisionHash("") }, exists: false };
  }
  const value = parseJson(contents.toString("utf8"), path);
  if (!isConfig(value)) throw new Error(`Invalid presets in ${path}.`);
  return { snapshot: { config: value, revision: revisionHash(contents) }, exists: true };
}

export async function readConfig(): Promise<ConfigSnapshot> {
  return (await readConfigFile(sharedConfigPath())).snapshot;
}

export async function readLegacyConfig(root: string): Promise<ConfigSnapshot | undefined> {
  const { snapshot, exists } = await readConfigFile(legacyConfigPath(root));
  return exists ? snapshot : undefined;
}

async function readOptionalLegacyConfig(root?: string): Promise<Config | undefined> {
  if (!root) return undefined;
  try {
    return (await readLegacyConfig(root))?.config;
  } catch {
    return undefined;
  }
}

function mergeConfigs(shared: Config, legacy: Config): { config: Config; shadowed: string[]; legacyOnly: string[] } {
  const presets: Record<string, Preset> = { ...legacy.presets, ...shared.presets };
  const shadowed: string[] = [];
  const legacyOnly: string[] = [];
  for (const [name, preset] of Object.entries(legacy.presets)) {
    if (!Object.hasOwn(shared.presets, name)) legacyOnly.push(name);
    else if (!isDeepStrictEqual(shared.presets[name], preset)) shadowed.push(name);
  }
  const config: Config = { presets };
  if (shared.defaultPreset !== undefined) {
    config.defaultPreset = shared.defaultPreset;
    if (shared.defaultPresets) config.defaultPresets = { ...shared.defaultPresets };
  } else if (shared.defaultPresets !== undefined) {
    const app = shared.defaultPresets.app ?? defaultForScreen(legacy, "app");
    const web = shared.defaultPresets.web ?? defaultForScreen(legacy, "web");
    if (app || web) config.defaultPresets = { ...(app ? { app } : {}), ...(web ? { web } : {}) };
  } else {
    if (legacy.defaultPreset !== undefined) config.defaultPreset = legacy.defaultPreset;
    if (legacy.defaultPresets !== undefined) config.defaultPresets = { ...legacy.defaultPresets };
  }
  return { config, shadowed, legacyOnly };
}

async function ensureConfigDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

export async function changeConfig(
  change: PresetChange, check?: string | ((preset: Preset) => Promise<boolean>), root?: string,
): Promise<ConfigSnapshot | null> {
  if (!isPresetChange(change)) throw new Error("Invalid preset change.");
  const directory = sharedConfigDir();
  await ensureConfigDirectory(directory);
  let confirmed: Preset | undefined;
  for (;;) {
    const result = await withDirectoryLock(join(directory, `.${sharedFileName}.lock`), sharedFileName, "these presets", async () => {
      const [current, legacy] = await Promise.all([readConfig(), readOptionalLegacyConfig(root)]);
      const effective = (shared: Config) => legacy ? mergeConfigs(shared, legacy).config : shared;
      if (typeof check === "string" && current.revision !== check) {
        return { snapshot: { config: effective(current.config), revision: current.revision, stale: true } } as const;
      }
      const inShared = (name: string) => Object.hasOwn(current.config.presets, name);
      const inLegacy = (name: string) => Boolean(legacy && Object.hasOwn(legacy.presets, name));
      const inEffective = (name: string) => inShared(name) || inLegacy(name);
      if (typeof check === "function" && change.action === "save" && inEffective(change.name)) {
        const existing = inShared(change.name) ? current.config.presets[change.name] : legacy!.presets[change.name];
        if (!isDeepStrictEqual(existing, confirmed)) return { existing, confirmReplace: check } as const;
      }
      // Enforce collision protection across effective (shared + legacy) names.
      if (change.action === "save" && change.createOnly && inEffective(change.name)) {
        return { snapshot: null } as const;
      }
      if (change.action === "rename" && inEffective(change.newName)) {
        return { snapshot: null } as const;
      }
      // Seed shared config from a legacy-only preset when updating, moving, clearing a screen, or setting default
      // so the shared config remains valid standalone and the legacy alibai.config.json is never mutated.
      const nextBase: Config = {
        ...current.config,
        presets: { ...current.config.presets },
        ...(current.config.defaultPresets ? { defaultPresets: { ...current.config.defaultPresets } } : {}),
      };
      if (change.name !== null && !inShared(change.name) && inLegacy(change.name)) {
        const canSeedFromLegacy =
          (change.action === "save" && !change.createOnly) ||
          (change.action === "set-default") ||
          ((change.action === "rename" || change.action === "delete") && change.screen !== undefined);
        if (canSeedFromLegacy) {
          nextBase.presets[change.name] = legacy!.presets[change.name];
        }
      }
      const config = applyPresetChange(nextBase, change);
      if (!config) return { snapshot: null } as const;
      const revision = revisionHash(await saveJson(directory, sharedFileName, config));
      return { snapshot: { config: effective(config), revision } } as const;
    });
    if (result.existing === undefined) return result.snapshot;
    if (!await result.confirmReplace(result.existing)) return null;
    confirmed = result.existing;
  }
}

export async function importPresets(sourcePath: string): Promise<ImportPresetsResult> {
  const directory = sharedConfigDir();
  const target = sharedConfigPath();
  const resolvedSource = resolve(sourcePath);
  const { snapshot: legacy, exists } = await readConfigFile(resolvedSource);
  if (!exists) throw new Error(`No legacy config found at ${resolvedSource}.`);
  if (Object.keys(legacy.config.presets).length === 0) {
    return { source: resolvedSource, target, imported: [], unchanged: [], conflicts: [], defaultsImported: false };
  }
  await ensureConfigDirectory(directory);
  return withDirectoryLock(join(directory, `.${sharedFileName}.lock`), sharedFileName, "these presets", async () => {
    const current = await readConfig();
    const imported: string[] = [];
    const unchanged: string[] = [];
    const conflicts: string[] = [];
    const nextPresets: Record<string, Preset> = { ...current.config.presets };
    for (const [name, preset] of Object.entries(legacy.config.presets)) {
      if (!Object.hasOwn(current.config.presets, name)) {
        imported.push(name);
        nextPresets[name] = preset;
      } else if (isDeepStrictEqual(current.config.presets[name], preset)) {
        unchanged.push(name);
      } else {
        conflicts.push(name);
      }
    }
    if (conflicts.length) {
      return { source: resolvedSource, target, imported: [], unchanged, conflicts, defaultsImported: false };
    }
    const next: Config = {
      ...current.config,
      presets: nextPresets,
      ...(current.config.defaultPresets ? { defaultPresets: { ...current.config.defaultPresets } } : {}),
    };
    const sharedApp = defaultForScreen(current.config, "app");
    const sharedWeb = defaultForScreen(current.config, "web");
    const legacyApp = defaultForScreen(legacy.config, "app");
    const legacyWeb = defaultForScreen(legacy.config, "web");
    let defaultsImported = false;
    if (sharedApp === undefined && sharedWeb === undefined) {
      if (legacy.config.defaultPreset !== undefined) {
        next.defaultPreset = legacy.config.defaultPreset;
        defaultsImported = true;
      }
      if (legacy.config.defaultPresets !== undefined) {
        next.defaultPresets = { ...legacy.config.defaultPresets };
        defaultsImported = true;
      }
    } else {
      const nextApp = sharedApp ?? legacyApp;
      const nextWeb = sharedWeb ?? legacyWeb;
      if ((sharedApp === undefined && nextApp !== undefined) || (sharedWeb === undefined && nextWeb !== undefined)) {
        next.defaultPresets = { ...(nextApp ? { app: nextApp } : {}), ...(nextWeb ? { web: nextWeb } : {}) };
        defaultsImported = true;
      }
    }
    if (imported.length === 0 && !defaultsImported) {
      return { source: resolvedSource, target, imported, unchanged, conflicts, defaultsImported };
    }
    if (!isConfig(next)) throw new Error(`Invalid presets after importing from ${resolvedSource}.`);
    await saveJson(directory, sharedFileName, next);
    return { source: resolvedSource, target, imported, unchanged, conflicts, defaultsImported };
  });
}

export async function loadDeviceState(root?: string) {
  const [shared, discovery] = await Promise.all([readConfig(), discoverDevices(root)]);
  const notes = [...discovery.notes];
  let config = shared.config;
  if (root) {
    try {
      const legacy = await readLegacyConfig(root);
      if (legacy) {
        const merged = mergeConfigs(shared.config, legacy.config);
        config = merged.config;
        for (const name of merged.shadowed) {
          notes.push(`Shared preset "${name}" takes precedence over legacy alibai.config.json in this worktree.`);
        }
        const unimportedDefaults =
          (defaultForScreen(shared.config, "app") === undefined && defaultForScreen(legacy.config, "app") !== undefined) ||
          (defaultForScreen(shared.config, "web") === undefined && defaultForScreen(legacy.config, "web") !== undefined);
        if (merged.legacyOnly.length || unimportedDefaults) {
          notes.push('Legacy presets in alibai.config.json are active as a fallback. Run "alibai devices import" to copy them into your shared presets.');
        }
      }
    } catch (error) {
      notes.push(`Ignored invalid legacy presets in ${legacyConfigPath(root)}: ${(error as Error).message}`);
    }
  }
  return { ...deviceState({ ...discovery, notes }, config, {
    platform: process.platform, abi: process.arch === "arm64" ? "arm64-v8a" : process.arch === "x64" ? "x86_64" : undefined,
  }), revision: shared.revision };
}

export function selectPreset(state: ReturnType<typeof deviceState>, name?: string) {
  if (name !== undefined) {
    if (!Object.hasOwn(state.resolvedPresets, name)) throw new Error(`Unknown preset "${name}".`);
    return { source: "named", preset: name, targets: state.resolvedPresets[name] };
  }
  const app = defaultForScreen(state, "app");
  const web = defaultForScreen(state, "web");
  if (app && app === web) return { source: "default", preset: app, targets: state.resolvedPresets[app] };
  const targets = state.targets.flatMap((target): Resolution[] => {
    if ((target.kind !== "simulator" && target.kind !== "android-emulator") || !target.booted) return [];
    if (!compatibleAndroidTarget(target, state.minimums.android)) return [];
    const { platform, formFactor, device, os } = target;
    return [{ status: "ok", requested: { platform, formFactor, device, os }, target }];
  });
  if (app || web) {
    return {
      source: "default", preset: app && web ? null : app ?? web,
      presets: { app, web },
      targets: [
        ...(app ? state.resolvedPresets[app].filter(({ requested }) => requested.platform !== "web") : targets),
        ...(web ? state.resolvedPresets[web].filter(({ requested }) => requested.platform === "web") : []),
      ],
    };
  }
  return { source: "booted", preset: null, targets };
}
