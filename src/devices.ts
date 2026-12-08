import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile, readdir, stat } from "node:fs/promises";
import { connect, type NetConnectOpts } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import {
  compareVersions, releases, webDevice, type Device, type Discovery, type FormFactor, type Minimums, type MobileDevice,
} from "./device-state";
import type { Runtime, SystemImage } from "./device-state";

const exec = promisify(execFile);

async function command(file: string, args: string[]) {
  try {
    const { stdout } = await exec(file, args, {
      timeout: 5000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, windowsHide: true,
    });
    return stdout;
  } catch {
    return;
  }
}

async function optionalText(path: string) {
  try {
    if ((await stat(path)).isFile()) return await readFile(path, "utf8");
  } catch {
    // A missing or unreadable SDK/project metadata file contributes no data.
  }
  return "";
}

async function directories(path: string) {
  return (await readdir(path, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
}

export function classify(name: string, shortestSide?: number): FormFactor {
  // shortcut: use model names and logical width, extend when a device catalog provides calibrated dimensions.
  const model = name.replace(/[-_]/g, " ");
  if (/\b(fold\w*|flip|duo)\b/i.test(model)) return "foldable";
  if (/\b(desktop|laptop)\b/i.test(model)) return "desktop";
  if (/\b(watch|tv|automotive|wear|vision)\b/i.test(model)) return "custom";
  if (/\b(tablet|ipad)\b/i.test(model) || (shortestSide ?? 0) >= 600) return "tablet";
  if (shortestSide !== undefined) return shortestSide <= 375 ? "small-phone" : "large-phone";
  if (/\b(iphone se|iphone [578](?! (plus|pro))|mini|small phone|compact|pixel [3-8]a)\b/i.test(model)) return "small-phone";
  return /\b(phone|iphone|pixel|galaxy|nexus|mobile)\b/i.test(model) ? "large-phone" : "custom";
}

type SimRuntime = { identifier: string; version: string; buildversion?: string; isAvailable?: boolean };
type Simulator = { name: string; udid: string; deviceTypeIdentifier?: string; state?: string; isAvailable?: boolean };
const iosRuntime = /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+(?:-\d+)*)/;

export function parseSimctl(deviceJson: string, runtimeJson: string) {
  const runtimes = new Map<string, Runtime & { osBuild?: string }>();
  const unavailable = new Set<string>();
  const listings = (JSON.parse(runtimeJson) as { runtimes?: SimRuntime[] }).runtimes ?? [];
  for (const { identifier: id, version, buildversion: osBuild, isAvailable } of listings) {
    if (!iosRuntime.test(id)) continue;
    if (isAvailable === false) unavailable.add(id);
    else runtimes.set(id, { id, version, osBuild });
  }
  const devices = (JSON.parse(deviceJson) as { devices?: Record<string, Simulator[]> }).devices ?? {};
  const targets: MobileDevice[] = [];
  for (const [runtime, sims] of Object.entries(devices)) {
    if (unavailable.has(runtime) && !runtimes.has(runtime)) continue;
    const version = runtimes.get(runtime)?.version ?? iosRuntime.exec(runtime)?.[1].replaceAll("-", ".");
    if (!version) continue;
    for (const { name, udid, deviceTypeIdentifier, state, isAvailable } of sims) {
      if (isAvailable === false || !name || !udid) continue;
      const model = deviceTypeIdentifier?.split(".").at(-1) ?? name;
      targets.push({ platform: "ios", kind: "simulator", id: udid, device: name, os: `iOS ${version}`,
        version, osBuild: runtimes.get(runtime)?.osBuild, formFactor: classify(model),
        booted: state === "Booted", available: true });
    }
  }
  return { targets, iosRuntimes: [...runtimes.values()] };
}

function properties(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(/^\s*([\w.]+)\s*=\s*([^\r\n]*\S)[ \t]*$/gm)]
    .map(([, key, value]) => [key, value.trim()]));
}

function androidOs(version?: string, api?: number) {
  return version ? `Android ${version}${api ? ` (API ${api})` : ""}` : api ? `Android API ${api}` : "Android";
}

export function parseAvd(name: string, content: string, imageMetadata?: SystemImage): MobileDevice {
  const config = properties(content);
  const api = imageMetadata?.api ??
    (Number(/\bandroid-(\d+)\b/.exec(config["image.sysdir.1"] ?? config.target ?? "")?.[1]) || undefined);
  const version = api ? releases[api - 21] : undefined;
  const width = Number(config["hw.lcd.width"]);
  const height = Number(config["hw.lcd.height"]);
  const shortPixels = Math.min(width, height);
  const density = Number(config["hw.lcd.density"]);
  const device = config["avd.ini.displayname"] ?? name;
  return { platform: "android", kind: "avd", id: name, avd: name, device,
    os: androidOs(version, api), version, api, abi: config["abi.type"] ?? imageMetadata?.abi, booted: false, available: Boolean(api),
    screen: shortPixels > 0 ? `${width}×${height}` : undefined,
    formFactor: classify(`${config["hw.device.name"] ?? ""} ${device} ${name}`,
      shortPixels > 0 && density > 0 ? shortPixels * 160 / density : undefined) };
}

export function parseAdbDevices(text: string) {
  return [...text.matchAll(/^(\S+)[ \t]+device(?:[ \t]+([^\r\n]*))?\r?$/gm)]
    .map(([, serial, fields]) => ({ serial, model: /\bmodel:(\S+)/.exec(fields ?? "")?.[1].replaceAll("_", " ") }));
}

export function parseAdbTarget(serial: string, model: string | undefined, output: string): MobileDevice | undefined {
  const [release, sdk, deviceModel, abi, boot, bootAvd, kernelAvd, osBuild, ...display] = output.split(/\r?\n/);
  const api = /^\d+$/.test(sdk ?? "") ? Number(sdk) : undefined;
  const version = api === 32 ? "12L" : /^\d+(?:\.\d+)*L?$/.test(release) ? release : undefined;
  if (!api && !version) return;
  const emulator = /^emulator-\d+$/.test(serial);
  const avd = (bootAvd || kernelAvd) || undefined;
  const device = (emulator && avd) || deviceModel || model || serial;
  const metrics = display.join("\n");
  const size = [...metrics.matchAll(/size: (\d+)x(\d+)/gi)].at(-1);
  const density = [...metrics.matchAll(/density: (\d+)/gi)].at(-1);
  return { platform: "android", kind: emulator ? "android-emulator" : "android-device", id: serial, device,
    formFactor: classify(`${device} ${deviceModel ?? ""}`,
      size && Number(density?.[1]) > 0 ? Math.min(Number(size[1]), Number(size[2])) * 160 / Number(density?.[1]) : undefined),
    os: androidOs(version, api), version, api, abi: abi || undefined, osBuild: osBuild || undefined,
    screen: size ? `${size[1]}×${size[2]}` : undefined, available: true, booted: emulator ? boot === "1" : true, avd };
}

export function parseIosMinimum(project: string, podfile: string): string | undefined {
  if (!project) return /^platform\s*:?\s*ios\s*,\s*['"](\d+(?:\.\d+)*)['"]/m.exec(podfile)?.[1];
  // shortcut: read canonical pbxproj objects and literal settings, resolve xcconfig files if indirect settings are needed.
  const objects = new Map([...project.matchAll(/^([ \t]*)([A-F0-9]{24,32})\b[^=\n]*=\s*\{([\s\S]*?)^\1\};/gm)]
    .map(([, , id, body]) => [id, body.replace(/\/\*[\s\S]*?\*\//g, "")]));
  const configs = (object: string) => {
    const list = /\bbuildConfigurationList\s*=\s*([A-F0-9]+)\b/.exec(object)?.[1];
    const ids = /\bbuildConfigurations\s*=\s*\(([^)]*)\)/.exec(objects.get(list ?? "") ?? "")?.[1];
    return (ids?.match(/[A-F0-9]{24,32}/g) ?? []).map((id) => objects.get(id) ?? "");
  };
  const name = (config: string) => /^[ \t]*name\s*=\s*(.+?)\s*;/m.exec(config)?.[1];
  const literal = (config: string) => {
    if (/IPHONEOS_DEPLOYMENT_TARGET\[/.test(config)) return;
    return /\bIPHONEOS_DEPLOYMENT_TARGET\s*=\s*"?(\d+(?:\.\d+)*)"?\s*;/.exec(config)?.[1];
  };
  const appTargets = [...objects.values()].filter((body) => /\bisa\s*=\s*PBXNativeTarget\s*;/.test(body) &&
    /\bproductType\s*=\s*"?com\.apple\.product-type\.application"?\s*;/.test(body));
  if (appTargets.length !== 1) return;
  const appConfigs = configs(appTargets[0]);
  const projectConfigs = configs([...objects.values()].find((body) => /\bisa\s*=\s*PBXProject\s*;/.test(body)) ?? "");
  const versions = appConfigs.map((config) => {
    if (/\bIPHONEOS_DEPLOYMENT_TARGET\b/.test(config)) return literal(config);
    if (/\bbaseConfigurationReference(?:Anchor)?\s*=/.test(config)) return;
    const parent = projectConfigs.find((entry) => name(config) && name(entry) === name(config));
    return parent && literal(parent);
  });
  return versions.every((version) => version !== undefined) ? versions.sort(compareVersions)[0] : undefined;
}

function gradleBlock(source: string, name: string): string {
  let depth = 0;
  let start: number | undefined;
  let block: string | undefined;
  for (const match of source.matchAll(/\b(\w+)\s*\{|[{}]/g)) {
    if (match[0] === "}") {
      if (--depth === 0 && start !== undefined) {
        block = source.slice(start, match.index);
        start = undefined;
      }
    } else {
      if (depth++ === 0 && match[1] === name) {
        if (block !== undefined) return "";
        start = match.index + match[0].length;
      }
    }
  }
  return depth === 0 ? block ?? "" : "";
}

export function parseAndroidMinimum(gradle: string): number | undefined {
  // shortcut: read literal app defaults without evaluating Gradle or resolving flavor-specific builds.
  const code = gradle.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (part) => part.replace(/[^\r\n]/g, part.startsWith("/") ? " " : "~"));
  const android = gradleBlock(code, "android");
  if ([...android.matchAll(/\bminSdk(?:Version)?\b/g)].length !== 1) return;
  const defaults = gradleBlock(android, "defaultConfig");
  const setting = /(?:^|[;\r\n])\s*(?:minSdk\s*=\s*([1-9]\d*)|minSdk(?:Version)?[ \t]+([1-9]\d*)|minSdk(?:Version)?\s*\(\s*([1-9]\d*)\s*\))[ \t]*(?=$|[;\r\n])/.exec(defaults);
  if (!setting) return;
  const braces = defaults.slice(0, setting.index).match(/[{}]/g) ?? [];
  if (braces.reduce((depth, brace) => depth + (brace === "{" ? 1 : -1), 0) !== 0) return;
  if (/^\s*[.+*/%?&|^-]/.test(defaults.slice(setting.index + setting[0].length))) return;
  const value = Number(setting[1] ?? setting[2] ?? setting[3]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

async function projectMinimums(root: string): Promise<Minimums> {
  const projects = (await Promise.all([directories(join(root, "ios")), directories(root)]))
    .flatMap((names, i) => names.filter((name) => name.endsWith(".xcodeproj"))
      .map((name) => join(root, i === 0 ? "ios" : "", name, "project.pbxproj")));
  projects.sort((a, b) => Number(b.includes("/Runner.xcodeproj/")) - Number(a.includes("/Runner.xcodeproj/")));
  const [projectFiles, podfiles, gradlePaths] = await Promise.all([
    Promise.all(projects.map(optionalText)),
    Promise.all(["ios/Podfile", "Podfile"].map((name) => optionalText(join(root, name)))),
    Promise.all(["android/app/build.gradle.kts", "android/app/build.gradle", "app/build.gradle.kts", "app/build.gradle"]
      .map(async (name) => {
        const path = join(root, name);
        return lstat(path).then(() => path, (error) => error.code === "ENOENT" || error.code === "ENOTDIR" ? undefined : path);
      })),
  ]);
  const ios = parseIosMinimum(projectFiles.find(Boolean) ?? "", podfiles.find(Boolean) ?? "");
  const appGradle = gradlePaths.find(Boolean);
  const android = appGradle ? parseAndroidMinimum(await optionalText(appGradle)) ?? null : undefined;
  return { ios, android };
}

async function discoverIos(notes: string[]) {
  if (process.platform !== "darwin") {
    notes.push("iOS simulator discovery requires macOS.");
    return parseSimctl("{}", "{}");
  }
  const [devices, runtimes] = await Promise.all([
    command("xcrun", ["simctl", "list", "devices", "available", "-j"]),
    command("xcrun", ["simctl", "list", "runtimes", "-j"]),
  ]);
  if (devices === undefined || runtimes === undefined) notes.push("Xcode simctl device or runtime listing is unavailable.");
  try { return parseSimctl(devices ?? "{}", runtimes ?? "{}"); }
  catch {
    notes.push("Xcode simctl returned unreadable discovery data.");
    return parseSimctl("{}", "{}");
  }
}

async function sdkImages(sdk: string): Promise<SystemImage[]> {
  const imageRoot = join(sdk, "system-images");
  const images = [];
  for (const platform of await directories(imageRoot)) {
    for (const tag of await directories(join(imageRoot, platform))) {
      const tagRoot = join(imageRoot, platform, tag);
      for (const abi of await directories(tagRoot)) {
        if (![platform, tag, abi].every((part) => /^[\w.-]+$/.test(part))) continue;
        const metadata = properties(await optionalText(join(tagRoot, abi, "source.properties")));
        const api = Number(metadata["AndroidVersion.ApiLevel"]);
        if (api > 0) images.push({ id: `system-images;${platform};${tag};${abi}`, api, abi });
      }
    }
  }
  return images;
}

function adbAddress(): NetConnectOpts | undefined {
  const socket = process.env.ADB_SERVER_SOCKET;
  if (socket?.startsWith("localfilesystem:")) return { path: socket.slice("localfilesystem:".length) };
  const tcp = socket && /^tcp:(?:(\[[^\]]+\]|[^:]+):)?(\d+)$/.exec(socket);
  if (socket && !tcp) return;
  const host = (tcp && tcp[1]?.replace(/^\[|\]$/g, "")) || process.env.ANDROID_ADB_SERVER_ADDRESS || "localhost";
  const port = Number((tcp && tcp[2]) || process.env.ANDROID_ADB_SERVER_PORT || 5037);
  if (port > 0 && port <= 65535) return { host, port };
}

async function adbQuery(address: NetConnectOpts, services: string[]) {
  // Use the running ADB server directly. The adb CLI starts a daemon when one is absent.
  const socket = connect(address);
  socket.setTimeout(2000, () => socket.destroy(new Error("ADB request timed out.")));
  const input = socket.iterator({ destroyOnReturn: false });
  let buffer = Buffer.alloc(0);
  async function read(size: number) {
    while (buffer.length < size) {
      const chunk = await input.next();
      if (chunk.done) throw new Error("Incomplete ADB response.");
      buffer = Buffer.concat([buffer, chunk.value]);
    }
    const value = buffer.subarray(0, size);
    buffer = buffer.subarray(size);
    return value.toString("utf8");
  }
  try {
    for (const service of services) {
      socket.write(Buffer.byteLength(service).toString(16).padStart(4, "0") + service);
      if (await read(4) !== "OKAY") return;
    }
    if (services.length === 1) return await read(Number.parseInt(await read(4), 16));
    while (buffer.length < 65536) {
      const chunk = await input.next();
      if (chunk.done) return buffer.toString("utf8");
      buffer = Buffer.concat([buffer, chunk.value]);
    }
  } catch {
    return;
  } finally {
    socket.destroy();
  }
}

async function discoverAndroid(root: string | undefined, local: Record<string, string>, notes: string[]) {
  const home = homedir();
  const systemSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
    (process.platform === "darwin" ? join(home, "Library", "Android", "sdk") :
      process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Android", "Sdk") :
        join(home, "Android", "Sdk"));
  const sdk = root && local["sdk.dir"] ? resolve(root, "android", local["sdk.dir"].replace(/\\([:\\ ])/g, "$1")) : systemSdk;
  const executableName = process.platform === "win32" ? "emulator.exe" : "emulator";
  const executable = join(systemSdk, "emulator", executableName);
  const avdHome = process.env.ANDROID_AVD_HOME ||
    join(process.env.ANDROID_EMULATOR_HOME || process.env.ANDROID_USER_HOME || join(home, ".android"), "avd");
  const address = adbAddress();
  const [listed, avdFiles, androidSystemImages, connected] = await Promise.all([
    access(executable, constants.X_OK).then(() => command(executable, ["-list-avds"]),
      () => command("emulator", ["-list-avds"])),
    readdir(avdHome).catch(() => []), sdkImages(sdk), address && adbQuery(address, ["host:devices-l"]),
  ]);
  if (listed === undefined) notes.push("Android emulator listing is unavailable. Checking the local AVD directory.");
  if (connected === undefined) notes.push("ADB server unavailable. Connected Android devices were skipped.");
  if (!androidSystemImages.length) notes.push("No installed Android system images found.");

  const emulatorInstalled = listed !== undefined ||
    await access(join(sdk, "emulator", executableName), constants.X_OK).then(() => true, () => false);
  const avdNames = new Set([...(listed ?? "").split(/\r?\n/), ...avdFiles.filter((name) => /\.(avd|ini)$/.test(name))
    .map((name) => name.slice(0, -4))].filter((name) => name && !/[\\/\0]/.test(name)));
  const avds = await Promise.all([...avdNames].map(async (name) => {
    const pointer = properties(await optionalText(join(avdHome, `${name}.ini`)));
    const config = await optionalText(join(pointer.path ?? join(avdHome, `${name}.avd`), "config.ini"));
    const image = properties(config)["image.sysdir.1"]?.replace(/\\/g, "/");
    const imageId = /(?:^|\/)(system-images\/[^/]+\/[^/]+\/[^/]+)\/?$/.exec(image ?? "")?.[1].replaceAll("/", ";");
    const avd = parseAvd(name, config, androidSystemImages.find(({ id }) => id === imageId));
    if (!emulatorInstalled || !config || (image && !(await stat(resolve(sdk, image)).catch(() => undefined))?.isDirectory())) {
      avd.available = false;
    }
    return avd;
  }));

  const props = ["ro.build.version.release", "ro.build.version.sdk", "ro.product.model", "ro.product.cpu.abi",
    "sys.boot_completed", "ro.boot.qemu.avd_name", "ro.kernel.qemu.avd_name", "ro.build.id"];
  const shell = `shell:${props.map((key) => `getprop ${key}`).join("; ")}; wm size; wm density`;
  const live = address ? await Promise.all(parseAdbDevices(connected ?? "").map(async ({ serial, model }) => {
    const output = await adbQuery(address, [`host:transport:${serial}`, shell]);
    return output === undefined ? undefined : parseAdbTarget(serial, model, output);
  })) : [];
  const targets = live.filter((device): device is MobileDevice => device !== undefined);
  for (const avd of avds) {
    const running = targets.find(({ avd: name }) => name === avd.avd);
    if (running) {
      running.device = avd.device;
      if (running.formFactor === "custom") running.formFactor = avd.formFactor;
    } else targets.push(avd);
  }
  return { targets, androidSystemImages };
}

export async function discoverDevices(root?: string): Promise<Discovery> {
  const local = root ? properties(await optionalText(join(root, "android", "local.properties"))) : {};
  const iosNotes: string[] = [];
  const androidNotes: string[] = [];
  const [ios, android, minimums] = await Promise.all([
    discoverIos(iosNotes), discoverAndroid(root, local, androidNotes),
    root ? projectMinimums(root) : Promise.resolve<Minimums>({}),
  ]);
  if (minimums.android === null) androidNotes.push("Project Android minimum SDK unknown. Android targets are excluded from selection.");
  const targets = [...ios.targets, ...android.targets].sort((a, b) =>
    a.platform.localeCompare(b.platform) || a.device.localeCompare(b.device) || a.os.localeCompare(b.os) ||
    a.id.localeCompare(b.id));
  return { targets: [...targets, ...[375, 768, 1440].map(webDevice)], iosRuntimes: ios.iosRuntimes,
    androidSystemImages: android.androidSystemImages, minimums, notes: [...iosNotes, ...androidNotes] };
}
