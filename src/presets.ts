import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { discoverDevices } from "./devices";
import {
  applyPresetChange, compatibleAndroidTarget, deviceState, isConfig, isPresetChange,
  type Config, type Preset, type PresetChange, type Resolution,
} from "./device-state";
import { readOptionalJson, saveJson, withDirectoryLock } from "./files";

const fileName = "alibai.config.json";

export async function readConfig(root: string): Promise<Config> {
  const path = join(root, fileName);
  const value = await readOptionalJson(path);
  if (value === undefined) return { presets: {} };
  if (!isConfig(value)) throw new Error(`Invalid presets in ${path}.`);
  return value;
}

export async function changeConfig(
  root: string, change: PresetChange, confirmReplace?: (preset: Preset) => Promise<boolean>,
): Promise<Config | null> {
  if (!isPresetChange(change)) throw new Error("Invalid preset change.");
  let confirmed: Preset | undefined;
  for (;;) {
    const result = await withDirectoryLock(join(root, `.${fileName}.lock`), fileName, "these presets", async () => {
      const current = await readConfig(root);
      if (confirmReplace && change.action === "save" && Object.hasOwn(current.presets, change.name)) {
        const existing = current.presets[change.name];
        if (!isDeepStrictEqual(existing, confirmed)) return { existing, confirmReplace } as const;
      }
      const config = applyPresetChange(current, change);
      if (config) await saveJson(root, fileName, config);
      return { config } as const;
    });
    if (result.existing === undefined) return result.config;
    if (!await result.confirmReplace(result.existing)) return null;
    confirmed = result.existing;
  }
}

export async function loadDeviceState(root: string) {
  const [config, discovery] = await Promise.all([readConfig(root), discoverDevices(root)]);
  return deviceState(discovery, config, {
    platform: process.platform, abi: process.arch === "arm64" ? "arm64-v8a" : process.arch === "x64" ? "x86_64" : undefined,
  });
}

export function selectPreset(state: ReturnType<typeof deviceState>, name?: string) {
  const preset = name ?? state.defaultPreset;
  if (preset !== undefined) {
    if (!Object.hasOwn(state.resolvedPresets, preset)) throw new Error(`Unknown preset "${preset}".`);
    return { source: name === undefined ? "default" : "named", preset, targets: state.resolvedPresets[preset] };
  }
  const targets = state.targets.flatMap((target): Resolution[] => {
    if ((target.kind !== "simulator" && target.kind !== "android-emulator") || !target.booted) return [];
    if (!compatibleAndroidTarget(target, state.minimums.android)) return [];
    const { platform, formFactor, device, os } = target;
    return [{ status: "ok", requested: { platform, formFactor, device, os }, target }];
  });
  return { source: "booted", preset: null, targets };
}
