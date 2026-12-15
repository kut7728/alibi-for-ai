export const formFactors = ["small-phone", "large-phone", "tablet", "foldable", "desktop", "custom"] as const;
export type FormFactor = typeof formFactors[number];
export type EvidenceTarget = { formFactor?: FormFactor; device?: string; os?: string; viewport?: string };
export type MobilePlatform = "ios" | "android";
export type PresetTarget = { id?: string; platform: MobilePlatform; formFactor: FormFactor; device: string; os: string };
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
export type Runtime = { id: string; version: string; osBuild?: string };
export type SystemImage = { id: string; api: number; abi: string };
export type Minimums = { ios?: string; android?: number | null };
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

export function isWebWidth(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export const releases = ["5.0", "5.1", "6", "7.0", "7.1", "8.0", "8.1", "9", "10", "11", "12", "12L", "13", "14", "15", "16", "17"];
export function androidApi(release: string): number | undefined {
  const explicit = /\bAPI\s+(\d+)\b/i.exec(release)?.[1];
  if (explicit) return Number(explicit);
  const version = /^(?:Android\s+)?(\d+(?:\.\d+)*L?)$/i.exec(release)?.[1].toUpperCase();
  if (!version) return;
  const [major, minor = "0"] = version.split(".");
  const label = major === "12" && minor === "1" ? "12L" : `${major}.${minor}`;
  const index = releases.indexOf(label);
  const found = index >= 0 ? index : releases.indexOf(major);
  return found >= 0 ? found + 21 : undefined;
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

export function compatibleAndroidTarget(target: Device, minimum?: number | null) {
  return target.platform !== "android" || (minimum !== null && target.api !== undefined && target.api >= (minimum ?? 1));
}

export type Preset = { targets: PresetTarget[]; web?: { widths: number[] } };
export type TargetScreen = "app" | "web";
export type PresetDefaultScopes = Partial<Record<TargetScreen, boolean>>;
export type Config = { presets: Record<string, Preset>; defaultPreset?: string; defaultPresets?: Partial<Record<TargetScreen, string>> };
export type PresetChange =
  | { action: "save"; name: string; preset: Preset; setDefault?: boolean; defaultScopes?: PresetDefaultScopes; createOnly?: boolean; screen?: TargetScreen }
  | { action: "rename"; name: string; newName: string; preset?: Preset; defaultScopes?: PresetDefaultScopes; screen?: TargetScreen }
  | { action: "delete"; name: string; screen?: TargetScreen }
  | { action: "set-default"; name: string | null; screen?: TargetScreen };

type TargetRequest = PresetTarget | { platform: "web"; width: number };
export type Resolution = { requested: TargetRequest } & (
  | { status: "ok" | "substituted"; target: Device; reason?: string }
  | { status: "missing"; installCommand: string; reason: string }
);
const iosVersion = (os: string) => /^iOS (\d+(?:\.\d+)*)$/i.exec(os)?.[1];
const androidVersion = (os: string) => /^Android (\d+(?:\.\d+)*L?)(?: \(API \d+\))?$/i.exec(os)?.[1];

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export function isPresetName(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && value.trim() === value &&
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._+-]*$/u.test(value);
}

function isTarget(value: unknown): value is PresetTarget {
  if (!object(value)) return false;
  const { id, platform, formFactor, device, os } = value;
  if (!keys(value, ["id", "platform", "formFactor", "device", "os"]) ||
      (id !== undefined && (typeof id !== "string" || !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(id))) ||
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
  return widths.every(isWebWidth) && new Set(widths).size === widths.length;
}

function isDefaultScopes(value: unknown): value is PresetDefaultScopes {
  return object(value) && keys(value, ["app", "web"]) && Object.values(value).every((v) => typeof v === "boolean");
}

export function isPresetChange(value: unknown): value is PresetChange {
  if (!object(value)) return false;
  const { action, name, preset, setDefault, defaultScopes, createOnly, screen } = value;
  if (screen !== undefined && screen !== "app" && screen !== "web") return false;
  if (action === "set-default") return keys(value, ["action", "name", "screen"]) && (name === null || isPresetName(name));
  if (!isPresetName(name)) return false;
  if (action === "rename") {
    return keys(value, ["action", "name", "newName", "preset", "defaultScopes", "screen"]) &&
      isPresetName(value.newName) &&
      (preset === undefined || (screen === undefined && isPreset(preset))) &&
      (defaultScopes === undefined || (screen === undefined && isDefaultScopes(defaultScopes)));
  }
  if (action === "delete") return keys(value, ["action", "name", "screen"]);
  return action === "save" && keys(value, ["action", "name", "preset", "setDefault", "defaultScopes", "createOnly", "screen"]) &&
    isPreset(preset) && (setDefault === undefined || typeof setDefault === "boolean") &&
    (defaultScopes === undefined || (screen === undefined && isDefaultScopes(defaultScopes))) &&
    (createOnly === undefined || typeof createOnly === "boolean");
}

export function defaultForScreen(config: Config, screen: TargetScreen) {
  return config.defaultPresets?.[screen] ?? config.defaultPreset;
}

export function isConfig(value: unknown): value is Config {
  if (!object(value) || !keys(value, ["presets", "defaultPreset", "defaultPresets"]) || !object(value.presets)) return false;
  const presets = value.presets;
  const validDefault = (name: unknown) => isPresetName(name) && Object.hasOwn(presets, name);
  const defaults = value.defaultPresets;
  return Object.entries(presets).every(([name, preset]) => isPresetName(name) && isPreset(preset)) &&
    (value.defaultPreset === undefined || validDefault(value.defaultPreset)) &&
    (defaults === undefined || (object(defaults) && keys(defaults, ["app", "web"]) && Object.values(defaults).every(validDefault)));
}

function setDefault(config: Config, name: string | null, screen?: TargetScreen) {
  if (!screen) {
    if (name === null) delete config.defaultPreset;
    else {
      config.defaultPreset = name;
      delete config.defaultPresets;
    }
    return;
  }
  const defaults = config.defaultPresets ?? {};
  if (name === null) delete defaults[screen];
  else defaults[screen] = name;
  if (Object.keys(defaults).length) config.defaultPresets = defaults;
  else delete config.defaultPresets;
}

function applyDefaultScopes(config: Config, targetName: string, scopes: PresetDefaultScopes) {
  const curApp = defaultForScreen(config, "app");
  const curWeb = defaultForScreen(config, "web");
  const nextApp = scopes.app !== undefined
    ? (scopes.app ? targetName : (curApp === targetName ? undefined : curApp))
    : curApp;
  const nextWeb = scopes.web !== undefined
    ? (scopes.web ? targetName : (curWeb === targetName ? undefined : curWeb))
    : curWeb;
  delete config.defaultPreset;
  const defaults: Partial<Record<TargetScreen, string>> = {};
  if (nextApp !== undefined) defaults.app = nextApp;
  if (nextWeb !== undefined) defaults.web = nextWeb;
  if (Object.keys(defaults).length) config.defaultPresets = defaults;
  else delete config.defaultPresets;
}

function withScreenTargets(screen: TargetScreen, scoped: Preset, other: Preset): Preset {
  const { web } = screen === "web" ? scoped : other;
  return { targets: (screen === "app" ? scoped : other).targets, ...(web ? { web } : {}) };
}

export function applyPresetChange(config: Config, change: PresetChange): Config | null {
  const { action, name, screen } = change;
  const current = name !== null && Object.hasOwn(config.presets, name) ? config.presets[name] : undefined;
  if (action === "save") {
    if (change.createOnly && current) return null;
    if (screen && !change.createOnly && !current) return null;
    config.presets[name] = screen ? withScreenTargets(screen, change.preset, current ?? { targets: [] }) : change.preset;
    if (change.setDefault) setDefault(config, name, screen);
    else if (change.defaultScopes && !screen) applyDefaultScopes(config, name, change.defaultScopes);
  } else if (screen && (action === "rename" || action === "delete")) {
    if (!current) return null;
    const replacement = action === "rename" ? change.newName : null;
    if (replacement !== null && Object.hasOwn(config.presets, replacement)) return null;
    if (replacement !== null) config.presets[replacement] = withScreenTargets(screen, current, { targets: [] });
    config.presets[name] = withScreenTargets(screen, { targets: [] }, current);
  } else if (action === "rename" || action === "delete") {
    if (!Object.hasOwn(config.presets, name)) return null;
    const replacement = action === "rename" ? change.newName : null;
    if (action === "rename") {
      if (Object.hasOwn(config.presets, change.newName)) return null;
      config.presets[change.newName] = change.preset ?? config.presets[name];
    }
    delete config.presets[name];
    if (config.defaultPreset === name) {
      if (replacement === null) delete config.defaultPreset;
      else config.defaultPreset = replacement;
    }
    for (const screen of ["app", "web"] as const) {
      if (config.defaultPresets?.[screen] === name) setDefault(config, replacement, screen);
    }
    if (action === "rename" && change.defaultScopes) {
      applyDefaultScopes(config, change.newName, change.defaultScopes);
    }
  } else {
    if (name !== null && !Object.hasOwn(config.presets, name)) return null;
    setDefault(config, name, change.screen);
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

type Host = { platform: string; abi?: string };

export function installHint(discovery: Discovery, requested: Pick<PresetTarget, "platform" | "os">, host: Host) {
  const { os } = requested;
  if (requested.platform === "ios") {
    const minimum = discovery.minimums.ios;
    const desired = iosVersion(os);
    if (host.platform !== "darwin") return `Use a macOS host with Xcode to create an iOS${desired ? ` ${desired}` : ""} simulator.`;
    if (minimum && desired && compareVersions(desired, minimum) < 0) {
      return `iOS ${desired} is below the project minimum. Choose iOS ${minimum} or newer.`;
    }
    const installed = discovery.iosRuntimes.map((runtime) => runtime.version)
      .filter((runtime) => (!minimum || compareVersions(runtime, minimum) >= 0) &&
        (!desired || compareVersions(runtime, desired) === 0))
      .sort(compareVersions);
    const runtime = os === "min" ? installed[0] : installed.at(-1);
    return runtime ? `Create a matching simulator in Xcode using the installed iOS ${runtime} runtime.` :
      `xcodebuild -downloadPlatform iOS${desired ? ` -buildVersion ${desired}` : ""}`;
  }
  if (!host.abi || !["darwin", "linux", "win32"].includes(host.platform)) {
    return "Use a host supported by Android Emulator and install Android Studio.";
  }
  const minimum = discovery.minimums.android ?? 0;
  const api = androidApi(os);
  if (api === undefined && os !== "min" && os !== "latest") {
    return `Install an Android SDK image for ${os} (${host.abi}) and create a matching AVD.`;
  }
  const desired = api === undefined ? undefined : Math.max(api, minimum);
  const images = discovery.androidSystemImages
    .filter((image) => image.abi === host.abi && image.api >= minimum)
    .sort((a, b) => a.api - b.api);
  const installed = desired ? images.find((image) => image.api === desired) :
    os === "min" ? images[0] : images.at(-1);
  if (installed) return `Create an AVD in Android Studio Device Manager using the installed ${installed.id} image.`;
  const imageApi = desired ?? (os === "min" ? minimum : 0);
  return `sdkmanager "system-images;android-${imageApi || "<api>"};google_apis;${host.abi}"`;
}

function resolveTarget(discovery: Discovery, requested: PresetTarget, host: Host): Resolution {
  const { id, platform, device, formFactor, os } = requested;
  const ios = platform === "ios";
  const version = ios ? iosVersion(os) : undefined;
  const api = ios ? undefined : androidApi(os);
  const minimum = discovery.minimums[platform];
  const targetMajor = major(version);
  const alias = os === "min" || os === "latest";
  if (!ios && minimum === null) return {
    requested, status: "missing", reason: "The app's Android minimum SDK is unknown.",
    installCommand: "Verify the app's minimum SDK before selecting an Android target.",
  };
  const matchesId = (entry: MobileDevice) =>
    id !== undefined && (entry.id === id || (entry.platform === "android" && entry.avd === id));
  const devices = discovery.targets.filter((entry): entry is MobileDevice =>
    entry.platform === platform && entry.available && entry.formFactor === formFactor &&
    (ios ? Boolean(entry.version) && (!minimum || compareVersions(entry.version!, String(minimum)) >= 0) :
      (alias || api !== undefined) && compatibleAndroidTarget(entry, discovery.minimums.android)),
  );
  const exactOs = (entry: MobileDevice) => ios ?
    Boolean(version && entry.version && compareVersions(version, entry.version) === 0) : api !== undefined && api === entry.api;
  const closeness = (entry: MobileDevice) => ios ? distance(version, entry.version) : Math.abs(api! - entry.api!);
  const order = (a: MobileDevice, b: MobileDevice) =>
    ios ? compareVersions(a.version!, b.version!) : a.api! - b.api!;
  const exact = (entry: MobileDevice) => entry.device === device && exactOs(entry);
  if (id !== undefined) {
    const exactTarget = devices.find(matchesId);
    if (exactTarget) {
      const meetsRequestedMin = os !== "min" || minimum === undefined ||
        (ios ? compareVersions(exactTarget.version!, String(minimum)) === 0 : exactTarget.api === minimum);
      const matched = alias ? meetsRequestedMin : exactOs(exactTarget);
      return { requested, target: exactTarget, status: matched ? "ok" : "substituted" };
    }
  }
  const target = devices.sort((a, b) => {
    const byVersion = alias ? (os === "min" ? order(a, b) : order(b, a)) :
      Number(exact(b)) - Number(exact(a)) ||
      (targetMajor ? Number(targetMajor === major(b.version)) - Number(targetMajor === major(a.version)) : 0) ||
      closeness(a) - closeness(b) || Number(exactOs(b)) - Number(exactOs(a));
    return byVersion || Number(b.device === device) - Number(a.device === device) ||
      Number(b.booted) - Number(a.booted) || order(b, a) || a.id.localeCompare(b.id);
  })[0];
  if (id !== undefined) {
    const installed = discovery.targets.find((entry): entry is MobileDevice => entry.platform === platform && matchesId(entry));
    const idReason = installed
      ? `Saved target "${id}" is unavailable or incompatible with the project minimum.`
      : `Saved target "${id}" was not found on this machine.`;
    if (target) return { requested, target, status: "substituted", reason: idReason };
    return {
      requested, status: "missing",
      reason: `${idReason} No available ${platform} ${formFactor} target${minimum ? ` meeting the project minimum (${minimum})` : ""}.`,
      installCommand: installHint(discovery, requested, host),
    };
  }
  if (target) {
    const meetsRequestedMin = os !== "min" || minimum === undefined ||
      (ios ? compareVersions(target.version!, String(minimum)) === 0 : target.api === minimum);
    const matched = alias ? target.device === device && meetsRequestedMin : exact(target);
    return { requested, target, status: matched ? "ok" : "substituted" };
  }
  return { requested, status: "missing",
    reason: `No available ${platform} ${formFactor} target${minimum ? ` meeting the project minimum (${minimum})` : ""}.`,
    installCommand: installHint(discovery, requested, host) };
}

const demoHost = { platform: "darwin", abi: "arm64-v8a" };

export function resolvePreset(discovery: Discovery, preset: Preset, host: Host = demoHost): Resolution[] {
  return [
    ...preset.targets.map((requested) => resolveTarget(discovery, requested, host)),
    ...(preset.web?.widths ?? []).map((width): Resolution => ({
      status: "ok", requested: { platform: "web", width }, target: webDevice(width),
    })),
  ];
}

export function deviceState(
  { targets, iosRuntimes, androidSystemImages, minimums, notes }: Discovery, config: Config, host: Host = demoHost,
) {
  const discovery = { targets, iosRuntimes, androidSystemImages, minimums, notes };
  const resolvedPresets = Object.fromEntries(Object.entries(config.presets)
    .map(([name, preset]) => [name, resolvePreset(discovery, preset, host)]));
  return { ...discovery, ...config, host, resolvedPresets };
}
