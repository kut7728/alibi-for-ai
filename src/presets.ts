import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { discoverDevices } from "./devices";
import {
  applyPresetChange, compatibleAndroidTarget, defaultForScreen, deviceState, isConfig, isPresetChange,
  type Config, type Preset, type PresetChange, type Resolution,
} from "./device-state";
import { readOptionalFile, saveJson, withDirectoryLock } from "./files";
import { parseJson } from "./report";

const fileName = "alibai.config.json";
const revisionHash = (contents: Buffer | string) => createHash("sha256").update(contents).digest("hex");
type ConfigSnapshot = { config: Config; revision: string; stale?: true };

export async function readConfig(root: string): Promise<ConfigSnapshot> {
  const path = join(root, fileName);
  const contents = await readOptionalFile(path);
  if (contents === undefined) return { config: { presets: {} }, revision: revisionHash("") };
  const value = parseJson(contents.toString("utf8"), path);
  if (!isConfig(value)) throw new Error(`Invalid presets in ${path}.`);
  return { config: value, revision: revisionHash(contents) };
}

export async function changeConfig(
  root: string, change: PresetChange, check?: string | ((preset: Preset) => Promise<boolean>),
): Promise<ConfigSnapshot | null> {
  if (!isPresetChange(change)) throw new Error("Invalid preset change.");
  let confirmed: Preset | undefined;
  for (;;) {
    const result = await withDirectoryLock(join(root, `.${fileName}.lock`), fileName, "these presets", async () => {
      const current = await readConfig(root);
      if (typeof check === "string" && current.revision !== check) {
        return { snapshot: { ...current, stale: true } } as const;
      }
      if (typeof check === "function" && change.action === "save" && Object.hasOwn(current.config.presets, change.name)) {
        const existing = current.config.presets[change.name];
        if (!isDeepStrictEqual(existing, confirmed)) return { existing, confirmReplace: check } as const;
      }
      const config = applyPresetChange(current.config, change);
      return { snapshot: config && { config, revision: revisionHash(await saveJson(root, fileName, config)) } } as const;
    });
    if (result.existing === undefined) return result.snapshot;
    if (!await result.confirmReplace(result.existing)) return null;
    confirmed = result.existing;
  }
}

export async function loadDeviceState(root: string) {
  const [{ config, revision }, discovery] = await Promise.all([readConfig(root), discoverDevices(root)]);
  return { ...deviceState(discovery, config, {
    platform: process.platform, abi: process.arch === "arm64" ? "arm64-v8a" : process.arch === "x64" ? "x86_64" : undefined,
  }), revision };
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
