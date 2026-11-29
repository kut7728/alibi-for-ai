export const formFactors = ["small-phone", "large-phone", "tablet", "foldable", "desktop", "custom"] as const;
export type FormFactor = typeof formFactors[number];
export type MobilePlatform = "ios" | "android";
export type PresetTarget = { platform: MobilePlatform; formFactor: FormFactor; device: string; os: string };
export type MobileDevice = PresetTarget & {
  id: string;
  kind: "simulator" | "avd" | "android-emulator" | "android-device";
  booted: boolean;
  version?: string;
  osBuild?: string;
  screen?: string;
  api?: number;
  abi?: string;
  avd?: string;
  available: boolean;
};
export type WebDevice = { platform: "web"; formFactor: FormFactor; kind: "viewport"; id: string; width: number; available: true };
export type Device = MobileDevice | WebDevice;
export type Runtime = { id: string; version: string };
export type SystemImage = { id: string; api: number; abi: string };
export type Minimums = { ios?: string; android?: number };
export type Discovery = {
  targets: Device[];
  iosRuntimes: Runtime[];
  androidSystemImages: SystemImage[];
  minimums: Minimums;
  notes: string[];
};

export function webDevice(width: number): WebDevice {
  const formFactor = width <= 375 ? "small-phone" : width < 600 ? "large-phone" : width < 1024 ? "tablet" : "desktop";
  return { id: `web:${width}`, platform: "web", formFactor, kind: "viewport", width, available: true };
}

export const releases = ["5.0", "5.1", "6", "7.0", "7.1", "8.0", "8.1", "9", "10", "11", "12", "12L", "13", "14", "15", "16"];
export function androidApi(release: string): number | undefined {
  const explicit = /\bAPI\s+(\d+)\b/i.exec(release)?.[1];
  if (explicit) return Number(explicit);
  const version = /^(?:Android\s+)?(\d+(?:\.\d+)*L?)$/i.exec(release)?.[1];
  if (!version) return;
  const exact = releases.indexOf(version);
  const major = releases.findIndex((candidate) => candidate.split(".")[0] === version.split(".")[0]);
  return exact >= 0 ? exact + 21 : major >= 0 ? major + 21 : undefined;
}

export function compareVersions(a: string, b: string) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export type Preset = { targets: PresetTarget[]; web?: { widths: number[] } };
export type Config = { presets: Record<string, Preset>; defaultPreset?: string };
export type PresetChange =
  | { action: "save"; name: string; preset: Preset; setDefault?: boolean }
  | { action: "delete"; name: string }
  | { action: "set-default"; name: string | null };

type TargetRequest = PresetTarget | { platform: "web"; width: number };
export type Resolution = { requested: TargetRequest } & (
  | { status: "ok" | "substituted"; target: Device }
  | { status: "missing"; installCommand: string; reason: string }
);
const iosVersion = (os: string) => /^iOS (\d+(?:\.\d+)*)$/i.exec(os)?.[1];
const androidVersion = (os: string) => /^Android (\d+(?:\.\d+)*)(?:L)?(?: \(API \d+\))?$/i.exec(os)?.[1];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function isPresetName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
}

function isTarget(value: unknown): value is PresetTarget {
  if (!object(value)) return false;
  const { platform, formFactor, device, os } = value;
  if (!keys(value, ["platform", "formFactor", "device", "os"]) ||
      typeof formFactor !== "string" || !formFactors.some((factor) => factor === formFactor) ||
      typeof device !== "string" || !device.trim() || device.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(device) ||
      typeof os !== "string" || os.length > 64) return false;
  const alias = os === "min" || os === "latest";
  if (platform === "ios") return alias || Boolean(iosVersion(os));
  return platform === "android" &&
    (alias || Boolean(androidVersion(os)) || /^Android API [1-9]\d{0,3}$/i.test(os));
}

function isPreset(value: unknown): value is Preset {
  if (!object(value) || !keys(value, ["targets", "web"]) || !Array.isArray(value.targets) ||
      !value.targets.every(isTarget)) return false;
  if (value.web === undefined) return true;
  if (!object(value.web) || !keys(value.web, ["widths"]) || !Array.isArray(value.web.widths)) return false;
  const { widths } = value.web;
  return widths.every((width) => Number.isSafeInteger(width) && width > 0) && new Set(widths).size === widths.length;
}

export function isPresetChange(value: unknown): value is PresetChange {
  if (!object(value)) return false;
  const { action, name, preset, setDefault } = value;
  if (action === "set-default") return keys(value, ["action", "name"]) && (name === null || isPresetName(name));
  if (!isPresetName(name)) return false;
  if (action === "delete") return keys(value, ["action", "name"]);
  return action === "save" && keys(value, ["action", "name", "preset", "setDefault"]) &&
    isPreset(preset) && (setDefault === undefined || typeof setDefault === "boolean");
}

export function isConfig(value: unknown): value is Config {
  return object(value) && keys(value, ["presets", "defaultPreset"]) && object(value.presets) &&
    Object.entries(value.presets).every(([name, preset]) => isPresetName(name) && isPreset(preset)) &&
    (value.defaultPreset === undefined || (isPresetName(value.defaultPreset) && Object.hasOwn(value.presets, value.defaultPreset)));
}

export function applyPresetChange(config: Config, change: PresetChange): Config | null {
  const { action, name } = change;
  if (action === "save") {
    config.presets[name] = change.preset;
    if (change.setDefault) config.defaultPreset = name;
  } else if (action === "delete") {
    if (!Object.hasOwn(config.presets, name)) return null;
    delete config.presets[name];
    if (config.defaultPreset === name) delete config.defaultPreset;
  } else if (name === null) {
    delete config.defaultPreset;
  } else {
    if (!Object.hasOwn(config.presets, name)) return null;
    config.defaultPreset = name;
  }
  return config;
}

function major(version?: string) {
  return Number(/^\d+/.exec(version ?? "")?.[0]) || undefined;
}

function distance(a: string | undefined, b: string | undefined) {
  if (!a || !b) return Infinity;
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left.reduce((total, value, i) => total + Math.abs(value - (right[i] ?? 0)) / (1000 ** i),
    right.slice(left.length).reduce((total, value, i) => total + value / (1000 ** (i + left.length)), 0));
}

function resolveTarget(discovery: Discovery, requested: PresetTarget, hostAbi: string): Resolution {
  const { platform, device, formFactor, os } = requested;
  const ios = platform === "ios";
  const version = ios ? iosVersion(os) : androidVersion(os);
  const api = ios ? undefined : androidApi(os);
  const minimum = discovery.minimums[platform];
  const targetMajor = major(version);
  const alias = os === "min" || os === "latest";
  const devices = discovery.targets.filter((entry): entry is MobileDevice =>
    entry.platform === platform && entry.available && entry.formFactor === formFactor &&
    (ios ? Boolean(entry.version) && (!minimum || compareVersions(entry.version!, String(minimum)) >= 0) :
      (entry.api !== undefined || entry.version !== undefined) && (!minimum || (entry.api ?? 0) >= Number(minimum))),
  );
  const exactOs = (entry: MobileDevice) => ios ?
    Boolean(version && entry.version && compareVersions(version, entry.version) === 0) :
    api !== undefined ? api === entry.api : Boolean(version && entry.version && compareVersions(version, entry.version) === 0);
  const closeness = (entry: MobileDevice) => ios || api === undefined ? distance(version, entry.version) :
    Math.abs(api - (entry.api ?? Infinity));
  const order = (a: MobileDevice, b: MobileDevice) =>
    ios ? compareVersions(a.version!, b.version!) :
      (a.api ?? 0) - (b.api ?? 0) || compareVersions(a.version ?? "0", b.version ?? "0");
  const exact = (entry: MobileDevice) => entry.device === device && exactOs(entry);
  const target = devices.sort((a, b) => {
    const byVersion = alias ? (os === "min" ? order(a, b) : order(b, a)) :
      Number(exact(b)) - Number(exact(a)) ||
      (targetMajor ? Number(targetMajor === major(b.version)) - Number(targetMajor === major(a.version)) : 0) ||
      closeness(a) - closeness(b) || Number(exactOs(b)) - Number(exactOs(a));
    return byVersion || Number(b.device === device) - Number(a.device === device) ||
      Number(b.booted) - Number(a.booted) || order(b, a) || a.id.localeCompare(b.id);
  })[0];
  if (target) {
    const meetsRequestedMin = os !== "min" || minimum === undefined ||
      (ios ? compareVersions(target.version!, String(minimum)) === 0 : target.api === minimum);
    const matched = alias ? target.device === device && meetsRequestedMin : exact(target);
    return { requested, target, status: matched ? "ok" : "substituted" };
  }
  const androidMinimum = discovery.minimums.android ?? 0;
  const imageApi = os === "min" && androidMinimum ? androidMinimum :
    Math.max(androidMinimum, api ?? Math.max(0, ...discovery.androidSystemImages.map((image) => image.api)));
  const abi = discovery.androidSystemImages.find((image) => image.api === imageApi)?.abi ??
    hostAbi;
  return { requested, status: "missing",
    reason: `No available ${platform} ${formFactor} target${minimum ? ` meeting the project minimum (${minimum})` : ""}.`,
    installCommand: ios ? "xcodebuild -downloadPlatform iOS" :
      `sdkmanager "system-images;android-${imageApi || "<api>"};google_apis;${abi}"` };
}

export function resolvePreset(discovery: Discovery, preset: Preset, hostAbi = "x86_64"): Resolution[] {
  return [
    ...preset.targets.map((requested) => resolveTarget(discovery, requested, hostAbi)),
    ...(preset.web?.widths ?? []).map((width): Resolution => ({
      status: "ok", requested: { platform: "web", width }, target: webDevice(width),
    })),
  ];
}

export function deviceState(discovery: Discovery, config: Config, hostAbi?: string) {
  const resolvedPresets = Object.fromEntries(Object.entries(config.presets)
    .map(([name, preset]) => [name, resolvePreset(discovery, preset, hostAbi)]));
  return { ...discovery, ...config, resolvedPresets };
}
