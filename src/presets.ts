import { join } from "node:path";
import { discoverDevices } from "./devices";
import {
  applyPresetChange, deviceState, isConfig, isPresetChange, type Config, type PresetChange, type Resolution,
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

export async function changeConfig(root: string, change: PresetChange): Promise<Config | null> {
  if (!isPresetChange(change)) throw new Error("Invalid preset change.");
  return withDirectoryLock(join(root, `.${fileName}.lock`), fileName, "these presets", async () => {
    const config = applyPresetChange(await readConfig(root), change);
    if (config) await saveJson(root, fileName, config);
    return config;
  });
}

export async function loadDeviceState(root: string) {
  const [config, discovery] = await Promise.all([readConfig(root), discoverDevices(root)]);
  return deviceState(discovery, config, process.arch === "arm64" ? "arm64-v8a" : "x86_64");
}

export function selectPreset(state: ReturnType<typeof deviceState>, name?: string) {
  const preset = name ?? state.defaultPreset;
  if (preset !== undefined) {
    if (!Object.hasOwn(state.resolvedPresets, preset)) throw new Error(`Unknown preset "${preset}".`);
    return { source: name === undefined ? "default" : "named", preset, targets: state.resolvedPresets[preset] };
  }
  const targets = state.targets.flatMap((target): Resolution[] => {
    if ((target.kind !== "simulator" && target.kind !== "android-emulator") || !target.booted) return [];
    const { platform, formFactor, device, os } = target;
    return [{ status: "ok", requested: { platform, formFactor, device, os }, target }];
  });
  return { source: "booted", preset: null, targets };
}
