import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { discoverDevices } from "./devices";
import {
  applyPresetChange, compatibleAndroidTarget, defaultForScreen, deviceState, isConfig, isPresetChange,
  type Config, type Preset, type PresetChange, type Resolution, type TargetScreen,
} from "./device-state";
import { hasCode, readOptionalFile, saveJson, withDirectoryLock } from "./files";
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

type LegacyFileState = {
  imported?: boolean;
  importedPresets?: Record<string, string>;
  hiddenPresets?: string[];
  clearedDefaults?: TargetScreen[];
};
type LegacyState = Record<string, LegacyFileState>;
type SharedSnapshot = { config: Config; legacyState: LegacyState; revision: string };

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

async function canonicalPath(path: string): Promise<string> {
  const resolved = resolve(path);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function presetHash(preset: Preset): string {
  const canonical = {
    targets: preset.targets.map(({ id, platform, formFactor, device, os }) =>
      ({ ...(id !== undefined ? { id } : {}), platform, formFactor, device, os })),
    ...(preset.web ? { web: { widths: [...preset.web.widths] } } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function isLegacyState(value: unknown): value is LegacyState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    if (!Object.keys(record).every((key) => ["imported", "importedPresets", "hiddenPresets", "clearedDefaults"].includes(key))) {
      return false;
    }
    if (record.imported !== undefined && typeof record.imported !== "boolean") return false;
    if (record.importedPresets !== undefined) {
      if (!record.importedPresets || typeof record.importedPresets !== "object" || Array.isArray(record.importedPresets)) return false;
      if (!Object.values(record.importedPresets as Record<string, unknown>).every((v) => typeof v === "string")) return false;
    }
    if (record.hiddenPresets !== undefined && (!Array.isArray(record.hiddenPresets) || !record.hiddenPresets.every((v) => typeof v === "string"))) {
      return false;
    }
    if (record.clearedDefaults !== undefined && (!Array.isArray(record.clearedDefaults) || !record.clearedDefaults.every((v) => v === "app" || v === "web"))) {
      return false;
    }
    return true;
  });
}

function stripPublicConfig(config: Config): Config {
  return {
    presets: config.presets,
    ...(config.defaultPreset !== undefined ? { defaultPreset: config.defaultPreset } : {}),
    ...(config.defaultPresets !== undefined ? { defaultPresets: config.defaultPresets } : {}),
  };
}

function filterLegacyConfig(legacy: Config, entry?: LegacyFileState): Config | undefined {
  if (!entry) return legacy;
  if (entry.imported) return undefined;
  const hidden = new Set(entry.hiddenPresets ?? []);
  const cleared = new Set(entry.clearedDefaults ?? []);
  const presets: Record<string, Preset> = {};
  for (const [name, preset] of Object.entries(legacy.presets)) {
    if (!hidden.has(name)) presets[name] = preset;
  }
  if (Object.keys(presets).length === 0) return undefined;
  const result: Config = { presets };
  const appDefault = !cleared.has("app") ? defaultForScreen(legacy, "app") : undefined;
  const webDefault = !cleared.has("web") ? defaultForScreen(legacy, "web") : undefined;
  const validApp = appDefault && Object.hasOwn(presets, appDefault) ? appDefault : undefined;
  const validWeb = webDefault && Object.hasOwn(presets, webDefault) ? webDefault : undefined;
  if (validApp && validApp === validWeb && legacy.defaultPreset === validApp && !legacy.defaultPresets) {
    result.defaultPreset = validApp;
  } else if (validApp || validWeb) {
    result.defaultPresets = { ...(validApp ? { app: validApp } : {}), ...(validWeb ? { web: validWeb } : {}) };
  }
  return result;
}

async function readSharedSnapshot(path = sharedConfigPath()): Promise<SharedSnapshot> {
  const contents = await readOptionalFile(path);
  if (contents === undefined) {
    return { config: { presets: {} }, legacyState: {}, revision: revisionHash("") };
  }
  const value = parseJson(contents.toString("utf8"), path);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid presets in ${path}.`);
  const record = value as Record<string, unknown>;
  let legacyState: LegacyState = {};
  let candidate: Record<string, unknown> = record;
  if (Object.hasOwn(record, "legacyState")) {
    if (!isLegacyState(record.legacyState)) throw new Error(`Invalid presets in ${path}.`);
    legacyState = record.legacyState;
    const rest = { ...record };
    delete rest.legacyState;
    candidate = rest;
  }
  if (!isConfig(candidate)) throw new Error(`Invalid presets in ${path}.`);
  return { config: stripPublicConfig(candidate), legacyState, revision: revisionHash(contents) };
}

async function saveSharedSnapshot(directory: string, config: Config, legacyState: LegacyState): Promise<string> {
  const cleanConfig = stripPublicConfig(config);
  const stored = Object.keys(legacyState).length ? { ...cleanConfig, legacyState } : cleanConfig;
  return revisionHash(await saveJson(directory, sharedFileName, stored));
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
  const { config, revision } = await readSharedSnapshot();
  return { config, revision };
}

export async function readLegacyConfig(root: string): Promise<ConfigSnapshot | undefined> {
  const { snapshot, exists } = await readConfigFile(legacyConfigPath(root));
  return exists ? snapshot : undefined;
}

async function readActiveLegacy(
  root: string | undefined, state: LegacyState,
): Promise<{ key: string; raw: Config; active: Config | undefined } | undefined> {
  if (!root) return undefined;
  try {
    const legacy = await readLegacyConfig(root);
    if (!legacy) return undefined;
    const key = await canonicalPath(legacyConfigPath(root));
    const entry = Object.hasOwn(state, key) ? state[key] : undefined;
    return { key, raw: legacy.config, active: filterLegacyConfig(legacy.config, entry) };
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
      const current = await readSharedSnapshot(join(directory, sharedFileName));
      const legacyInfo = await readActiveLegacy(root, current.legacyState);
      const legacy = legacyInfo?.active;
      const effective = (shared: Config, activeLegacy: Config | undefined) =>
        activeLegacy ? mergeConfigs(shared, activeLegacy).config : stripPublicConfig(shared);
      if (typeof check === "string" && current.revision !== check) {
        return { snapshot: { config: effective(current.config, legacy), revision: current.revision, stale: true } } as const;
      }
      const inShared = (name: string) => Object.hasOwn(current.config.presets, name);
      const inLegacy = (name: string) => Boolean(legacy && Object.hasOwn(legacy.presets, name));
      const inEffective = (name: string) => inShared(name) || inLegacy(name);
      if (typeof check === "function" && change.action === "save" && inEffective(change.name)) {
        const existing = inShared(change.name) ? current.config.presets[change.name] : legacy!.presets[change.name];
        if (!isDeepStrictEqual(existing, confirmed)) return { existing, confirmReplace: check } as const;
      }
      // Enforce collision protection across effective (shared + active legacy) names.
      if (change.action === "save" && change.createOnly && inEffective(change.name)) {
        return { snapshot: null } as const;
      }
      if (change.action === "rename" && inEffective(change.newName)) {
        return { snapshot: null } as const;
      }
      // Seed shared config from a legacy-only preset when editing, renaming, deleting, or setting default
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
          (change.action === "rename") ||
          (change.action === "delete");
        if (canSeedFromLegacy) {
          nextBase.presets[change.name] = legacy!.presets[change.name];
          if (change.action === "rename" && !change.screen) {
            const appFromLegacy = defaultForScreen(current.config, "app") === undefined &&
              defaultForScreen(legacy!, "app") === change.name;
            const webFromLegacy = defaultForScreen(current.config, "web") === undefined &&
              defaultForScreen(legacy!, "web") === change.name;
            if (appFromLegacy && webFromLegacy) {
              nextBase.defaultPreset = change.name;
            } else if (appFromLegacy || webFromLegacy) {
              nextBase.defaultPresets = {
                ...(nextBase.defaultPresets ?? {}),
                ...(appFromLegacy ? { app: change.name } : {}),
                ...(webFromLegacy ? { web: change.name } : {}),
              };
            }
          }
        }
      }
      const config = applyPresetChange(nextBase, change);
      if (!config) return { snapshot: null } as const;

      let nextLegacyState = current.legacyState;
      let nextActiveLegacy = legacy;
      if (legacyInfo) {
        const prevEntry: LegacyFileState = Object.hasOwn(current.legacyState, legacyInfo.key)
          ? current.legacyState[legacyInfo.key]
          : {};
        const hidden = new Set(prevEntry.hiddenPresets ?? []);
        const cleared = new Set<TargetScreen>(prevEntry.clearedDefaults ?? []);
        const importedPresets = prevEntry.importedPresets ? { ...prevEntry.importedPresets } : undefined;
        let stateChanged = false;
        if ((change.action === "rename" || change.action === "delete") && !change.screen && Object.hasOwn(legacyInfo.raw.presets, change.name)) {
          if (!hidden.has(change.name)) {
            hidden.add(change.name);
            stateChanged = true;
          }
        }
        if (change.action === "set-default" && change.name === null) {
          const screens: TargetScreen[] = change.screen ? [change.screen] : ["app", "web"];
          for (const screen of screens) {
            if (defaultForScreen(legacyInfo.raw, screen) !== undefined && !cleared.has(screen)) {
              cleared.add(screen);
              stateChanged = true;
            }
          }
        } else if (change.action === "delete" && !change.screen) {
          for (const screen of ["app", "web"] as const) {
            if (defaultForScreen(current.config, screen) === change.name &&
                defaultForScreen(legacyInfo.raw, screen) !== undefined && !cleared.has(screen)) {
              cleared.add(screen);
              stateChanged = true;
            }
          }
        }
        if (stateChanged) {
          const nextEntry: LegacyFileState = {
            ...(prevEntry.imported ? { imported: true } : {}),
            ...(importedPresets && Object.keys(importedPresets).length ? { importedPresets } : {}),
            ...(hidden.size ? { hiddenPresets: [...hidden] } : {}),
            ...(cleared.size ? { clearedDefaults: [...cleared] } : {}),
          };
          nextLegacyState = { ...current.legacyState, [legacyInfo.key]: nextEntry };
          nextActiveLegacy = filterLegacyConfig(legacyInfo.raw, nextEntry);
        }
      }

      const revision = await saveSharedSnapshot(directory, config, nextLegacyState);
      return { snapshot: { config: effective(config, nextActiveLegacy), revision } } as const;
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
  const sourceKey = await canonicalPath(resolvedSource);
  if (Object.keys(legacy.config.presets).length === 0) {
    return { source: resolvedSource, target, imported: [], unchanged: [], conflicts: [], defaultsImported: false };
  }
  await ensureConfigDirectory(directory);
  return withDirectoryLock(join(directory, `.${sharedFileName}.lock`), sharedFileName, "these presets", async () => {
    const current = await readSharedSnapshot(join(directory, sharedFileName));
    const prevEntry: LegacyFileState = Object.hasOwn(current.legacyState, sourceKey)
      ? current.legacyState[sourceKey]
      : {};
    const hidden = new Set(prevEntry.hiddenPresets ?? []);
    const cleared = new Set<TargetScreen>(prevEntry.clearedDefaults ?? []);
    const prevImported = prevEntry.importedPresets ?? {};
    const nextImportedPresets: Record<string, string> = { ...prevImported };

    const imported: string[] = [];
    const unchanged: string[] = [];
    const conflicts: string[] = [];
    const nextPresets: Record<string, Preset> = { ...current.config.presets };
    for (const [name, preset] of Object.entries(legacy.config.presets)) {
      const digest = presetHash(preset);
      // Presets explicitly renamed/deleted before or after import stay suppressed on re-import.
      if (hidden.has(name)) {
        nextImportedPresets[name] = digest;
        continue;
      }
      // Presets already imported from this exact legacy version stay idempotent (no resurrection, no bogus conflict).
      if (Object.hasOwn(prevImported, name) && prevImported[name] === digest) {
        if (Object.hasOwn(current.config.presets, name) && isDeepStrictEqual(current.config.presets[name], preset)) {
          unchanged.push(name);
        }
        continue;
      }
      if (!Object.hasOwn(current.config.presets, name)) {
        imported.push(name);
        nextPresets[name] = preset;
        nextImportedPresets[name] = digest;
      } else if (isDeepStrictEqual(current.config.presets[name], preset)) {
        unchanged.push(name);
        nextImportedPresets[name] = digest;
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
    const rawLegacyApp = !cleared.has("app") ? defaultForScreen(legacy.config, "app") : undefined;
    const rawLegacyWeb = !cleared.has("web") ? defaultForScreen(legacy.config, "web") : undefined;
    const legacyApp = rawLegacyApp && !hidden.has(rawLegacyApp) && Object.hasOwn(nextPresets, rawLegacyApp) ? rawLegacyApp : undefined;
    const legacyWeb = rawLegacyWeb && !hidden.has(rawLegacyWeb) && Object.hasOwn(nextPresets, rawLegacyWeb) ? rawLegacyWeb : undefined;
    let defaultsImported = false;
    if (sharedApp === undefined && sharedWeb === undefined) {
      if (legacyApp !== undefined && legacyApp === legacyWeb && legacy.config.defaultPreset === legacyApp && !legacy.config.defaultPresets) {
        next.defaultPreset = legacyApp;
        defaultsImported = true;
      } else if (legacyApp !== undefined || legacyWeb !== undefined) {
        next.defaultPresets = { ...(legacyApp ? { app: legacyApp } : {}), ...(legacyWeb ? { web: legacyWeb } : {}) };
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
    const nextCleared = new Set<TargetScreen>(cleared);
    if (defaultForScreen(legacy.config, "app") !== undefined) nextCleared.add("app");
    if (defaultForScreen(legacy.config, "web") !== undefined) nextCleared.add("web");
    const nextEntry: LegacyFileState = {
      imported: true,
      ...(Object.keys(nextImportedPresets).length ? { importedPresets: nextImportedPresets } : {}),
      ...(hidden.size ? { hiddenPresets: [...hidden] } : {}),
      ...(nextCleared.size ? { clearedDefaults: [...nextCleared] } : {}),
    };
    const stateChanged = !isDeepStrictEqual(prevEntry, nextEntry);
    if (imported.length > 0 || defaultsImported || stateChanged) {
      if (!isConfig(next)) throw new Error(`Invalid presets after importing from ${resolvedSource}.`);
      await saveSharedSnapshot(directory, next, { ...current.legacyState, [sourceKey]: nextEntry });
    }
    return { source: resolvedSource, target, imported, unchanged, conflicts, defaultsImported };
  });
}

export async function loadDeviceState(root?: string) {
  const [shared, discovery] = await Promise.all([readSharedSnapshot(), discoverDevices(root)]);
  const notes = [...discovery.notes];
  let config = shared.config;
  if (root) {
    try {
      const legacy = await readLegacyConfig(root);
      if (legacy) {
        const key = await canonicalPath(legacyConfigPath(root));
        const entry = Object.hasOwn(shared.legacyState, key) ? shared.legacyState[key] : undefined;
        const activeLegacy = filterLegacyConfig(legacy.config, entry);
        if (activeLegacy) {
          const merged = mergeConfigs(shared.config, activeLegacy);
          config = merged.config;
          for (const name of merged.shadowed) {
            notes.push(`Shared preset "${name}" takes precedence over legacy alibai.config.json in this worktree.`);
          }
          const unimportedDefaults =
            (defaultForScreen(shared.config, "app") === undefined && defaultForScreen(activeLegacy, "app") !== undefined) ||
            (defaultForScreen(shared.config, "web") === undefined && defaultForScreen(activeLegacy, "web") !== undefined);
          if (merged.legacyOnly.length || unimportedDefaults) {
            notes.push('Legacy presets in alibai.config.json are active as a fallback. Run "alibai devices import" to copy them into your shared presets.');
          }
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

export type PresetsCleanupSkipReason = "ownership_uncertain" | "symlink_boundary" | "modified_since_initial";

export type PresetsCleanupResult = {
  path: string;
  removedPresets: string[];
  defaultsCleared: boolean;
  alreadyAbsent: boolean;
  skipped: Array<{ path: string; reason: PresetsCleanupSkipReason }>;
  failed: Array<{ path: string; code: "permission_denied" | "failed"; error: string }>;
  revision?: string | null;
};

/**
 * Clears Alibai-managed test device presets and App/Web default assignments stored in
 * `<sharedConfigDir>/config.json`, while preserving `legacyState` (so migrated legacy
 * project presets in `alibai.config.json` never reappear) and any other non-preset fields.
 * Never touches `desktop.json`, unrelated sibling files, or project `alibai.config.json`.
 */
export async function clearSharedPresets(
  options: { expectedRevision?: string | null } = {},
): Promise<PresetsCleanupResult> {
  const directory = sharedConfigDir();
  const path = sharedConfigPath();
  let observedRevision: string | null = null;
  const empty = (alreadyAbsent: boolean): PresetsCleanupResult => ({
    path,
    removedPresets: [],
    defaultsCleared: false,
    alreadyAbsent,
    skipped: [],
    failed: [],
    revision: observedRevision,
  });

  try {
    const dirStat = await lstat(directory);
    if (dirStat.isSymbolicLink()) {
      return { ...empty(false), skipped: [{ path, reason: "symlink_boundary" }] };
    }
    if (!dirStat.isDirectory()) {
      return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }] };
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return empty(true);
    const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
    return {
      ...empty(false),
      failed: [{ path, code: isPerm ? "permission_denied" : "failed", error: (error as Error).message }],
    };
  }

  try {
    const fileStat = await lstat(path);
    if (fileStat.isSymbolicLink()) {
      return { ...empty(false), skipped: [{ path, reason: "symlink_boundary" }] };
    }
    if (!fileStat.isFile()) {
      return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }] };
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return empty(true);
    const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
    return {
      ...empty(false),
      failed: [{ path, code: isPerm ? "permission_denied" : "failed", error: (error as Error).message }],
    };
  }

  // Capture current revision before locking so retry sessions can detect concurrent preset edits
  // even when lock acquisition fails due to EACCES/EPERM.
  try {
    const preContents = await readOptionalFile(path);
    if (preContents === undefined) return empty(true);
    observedRevision = revisionHash(preContents);
  } catch {
    observedRevision = null;
  }

  try {
    return await withDirectoryLock(join(directory, `.${sharedFileName}.lock`), sharedFileName, "these presets", async () => {
      let currentStat;
      try {
        currentStat = await lstat(path);
      } catch (error) {
        if (hasCode(error, "ENOENT")) return empty(true);
        throw error;
      }
      if (currentStat.isSymbolicLink()) {
        return { ...empty(false), skipped: [{ path, reason: "symlink_boundary" }] };
      }
      if (!currentStat.isFile()) {
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }] };
      }

      const rawContents = await readOptionalFile(path);
      if (rawContents === undefined) return empty(true);
      const currentRevision = revisionHash(rawContents);
      observedRevision = currentRevision;

      if (options.expectedRevision !== undefined && options.expectedRevision !== null &&
          currentRevision !== options.expectedRevision) {
        return {
          ...empty(false),
          skipped: [{ path, reason: "modified_since_initial" }],
          revision: currentRevision,
        };
      }

      let rawValue: unknown;
      try {
        rawValue = parseJson(rawContents.toString("utf8"), path);
      } catch (error) {
        if (hasCode(error, "EACCES") || hasCode(error, "EPERM")) throw error;
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }], revision: currentRevision };
      }

      if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }], revision: currentRevision };
      }

      const record = rawValue as Record<string, unknown>;
      if (!Object.hasOwn(record, "presets") || !record.presets || typeof record.presets !== "object" || Array.isArray(record.presets)) {
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }], revision: currentRevision };
      }

      const presetSubset: Record<string, unknown> = { presets: record.presets };
      if (Object.hasOwn(record, "defaultPreset")) presetSubset.defaultPreset = record.defaultPreset;
      if (Object.hasOwn(record, "defaultPresets")) presetSubset.defaultPresets = record.defaultPresets;
      if (!isConfig(presetSubset)) {
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }], revision: currentRevision };
      }
      if (Object.hasOwn(record, "legacyState") && !isLegacyState(record.legacyState)) {
        return { ...empty(false), skipped: [{ path, reason: "ownership_uncertain" }], revision: currentRevision };
      }

      const removedPresets = Object.keys(presetSubset.presets);
      const defaultsCleared = Boolean(
        presetSubset.defaultPreset !== undefined ||
        presetSubset.defaultPresets?.app !== undefined ||
        presetSubset.defaultPresets?.web !== undefined ||
        Object.hasOwn(record, "defaultAppPreset") ||
        Object.hasOwn(record, "defaultWebPreset"),
      );
      if (removedPresets.length === 0 && !defaultsCleared) {
        return { ...empty(true), revision: currentRevision };
      }

      // Preserve legacyState and any other non-preset fields atomically.
      const preserved: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key === "presets" || key === "defaultPreset" || key === "defaultPresets" ||
            key === "defaultAppPreset" || key === "defaultWebPreset") {
          continue;
        }
        preserved[key] = value;
      }

      let nextRevision: string | null = null;
      if (Object.keys(preserved).length > 0) {
        nextRevision = revisionHash(await saveJson(directory, sharedFileName, { presets: {}, ...preserved }));
      } else {
        await rm(path);
        nextRevision = revisionHash("");
      }

      return {
        path,
        removedPresets,
        defaultsCleared,
        alreadyAbsent: false,
        skipped: [],
        failed: [],
        revision: nextRevision,
      };
    });
  } catch (error) {
    if (hasCode(error, "ENOENT")) return empty(true);
    const isPerm = hasCode(error, "EACCES") || hasCode(error, "EPERM");
    return {
      ...empty(false),
      failed: [{ path, code: isPerm ? "permission_denied" : "failed", error: (error as Error).message }],
    };
  }
}
