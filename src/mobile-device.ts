import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MobileAdapter } from "./report";
import { readEvidenceImage } from "./screenshot";

const execute = promisify(execFile);
export const simulatorId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const emulatorId = /^emulator-[0-9]{4,5}$/;
export const applicationId = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+$/i;

async function bytes(program: string, args: string[], timeout = 25_000) {
  try {
    return (await execute(program, args, { encoding: "buffer", timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  } catch (error) {
    const detail = (error as NodeJS.ErrnoException).code === "ENOENT" ? "tool unavailable" : "the tool did not complete successfully";
    throw new Error(`${program.split(/[\\/]/).at(-1)} ${args[0]}: ${detail}.`);
  }
}
const text = async (program: string, ...args: string[]) => (await bytes(program, args)).toString("utf8").trim();
const sim = (...args: string[]) => text("xcrun", "simctl", ...args);
const adb = (transport: string, ...args: string[]) => text("adb", "-t", transport, ...args);

const statKey = (file: Awaited<ReturnType<typeof stamp>>) => `${file.dev}:${file.ino}:${file.birthtimeNs}:${file.ctimeNs}:${file.size}`;
const stamp = (path: string) => lstat(path, { bigint: true });

async function fileHash(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile()) throw new Error("Expected a regular file in the mobile artifact.");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
    if (statKey(before) !== statKey(await file.stat({ bigint: true }))) throw new Error("The mobile artifact changed while being read.");
    return { digest: hash.digest("hex"), instance: statKey(before) };
  } finally {
    await file.close();
  }
}

async function appBundle(path: string) {
  const files = createHash("sha256");
  const instance = createHash("sha256");
  async function visit(directory: string, prefix: string) {
    const before = await stamp(directory);
    if (!before.isDirectory()) throw new Error("Expected an iOS .app directory without symlinks.");
    instance.update(JSON.stringify([prefix, statKey(before)]));
    for (const name of (await readdir(directory)).sort()) {
      const child = join(directory, name);
      const relative = `${prefix}${name}`;
      const current = await stamp(child);
      if (current.isDirectory()) await visit(child, `${relative}/`);
      else {
        const file = await fileHash(child);
        if (file.instance !== statKey(current)) throw new Error("The iOS bundle changed while being read.");
        // CoreSimulator normalizes permissions when it copies the bundle.
        files.update(JSON.stringify([relative, file.digest]));
        instance.update(JSON.stringify([relative, file.instance]));
      }
    }
    if (statKey(before) !== statKey(await stamp(directory))) throw new Error("The iOS bundle changed while being read.");
  }
  await visit(path, "");
  return { digest: files.digest("hex"), instance: instance.digest("hex") };
}

export type MobileTarget = { id: string; model: string; os: string; build: string; instance: string; transport?: string;
  shortSideDp?: number; userdataFingerprint?: string };
export type Installation = { digest: string; instance: string };

export async function identifyTarget(adapter: MobileAdapter, id: string): Promise<MobileTarget> {
  if (adapter === "ios-simulator") {
    if (!simulatorId.test(id)) throw new Error("Select an iOS simulator by UUID.");
    const { devices } = JSON.parse(await sim("list", "devices", "-j")) as { devices: Record<string,
      { udid: string; deviceTypeIdentifier?: string; state: string; isAvailable?: boolean }[]> };
    const row = Object.entries(devices).filter(([runtime]) => runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-")).flatMap(([, rows]) => rows)
      .find((row) => row.udid === id.toUpperCase() && row.state === "Booted" && row.isAvailable !== false);
    if (!row?.deviceTypeIdentifier?.startsWith("com.apple.CoreSimulator.SimDeviceType.")) throw new Error("The selected iOS simulator is not booted or its model is unavailable.");
    const [version, build] = await Promise.all([sim("getenv", row.udid, "SIMULATOR_RUNTIME_VERSION"), sim("getenv", row.udid, "SIMULATOR_RUNTIME_BUILD_VERSION")]);
    if (!/^\d+(?:\.\d+)*$/.test(version) || !/^[a-z0-9]+$/i.test(build)) throw new Error("The iOS simulator runtime could not be verified.");
    const model = row.deviceTypeIdentifier.split(".").at(-1)!.replaceAll("-", " ");
    return { id: row.udid, model, os: `iOS ${version}`, build, instance: row.udid };
  }
  if (!emulatorId.test(id)) throw new Error("Select an Android emulator by emulator-NNNN serial.");
  const row = (await text("adb", "devices", "-l")).split(/\r?\n/).find((line) => line.split(/\s+/)[0] === id);
  const transport = row && /^\S+\s+device\s+.*\btransport_id:(\d+)\s*$/.exec(row)?.[1];
  if (!transport) throw new Error("The selected Android emulator is offline or its ADB transport is unavailable.");
  const [props, boot, avd, size, density, userdataId] = await Promise.all([
    adb(transport, "shell", "getprop"), adb(transport, "shell", "cat", "/proc/sys/kernel/random/boot_id"),
    adb(transport, "emu", "avd", "name"),
    adb(transport, "shell", "wm", "size"), adb(transport, "shell", "wm", "density"),
    adb(transport, "shell", "settings", "--user", "0", "get", "secure", "android_id"),
  ]);
  const properties = new Map([...props.matchAll(/^\[([^\]]+)\]: \[(.*)\]\r?$/gm)].map(([, key, value]) => [key, value]));
  const version = properties.get("ro.build.version.release");
  const api = properties.get("ro.build.version.sdk");
  const build = properties.get("ro.build.fingerprint");
  const model = /^([A-Za-z0-9_.-]+)\r?\nOK$/.exec(avd)?.[1];
  if (properties.get("ro.kernel.qemu") !== "1" || properties.get("sys.boot_completed") !== "1" || !model ||
      !version || !api || !build || !simulatorId.test(boot) || !/^[0-9a-f]{16}$/.test(userdataId)) {
    throw new Error("The Android emulator identity or runtime could not be verified.");
  }
  const dimensions = /(\d+)x(\d+)$/.exec(size);
  const dpi = /\d+$/.exec(density);
  if (!dimensions || !dpi || Number(dpi[0]) < 1) throw new Error("Could not read the emulator's display geometry.");
  const shortSideDp = Math.round(160 * Math.min(Number(dimensions[1]), Number(dimensions[2])) / Number(dpi[0]));
  const userdataFingerprint = createHash("sha256").update(userdataId).digest("hex");
  return { id, model, os: `Android ${version} (API ${api})`, build, instance: `${transport}:${boot}`, transport, shortSideDp, userdataFingerprint };
}

export async function inspectArtifact(adapter: MobileAdapter, artifact: string, appId: string, aapt?: string) {
  const path = await realpath(artifact);
  if (adapter === "ios-simulator") {
    if (!path.endsWith(".app")) throw new Error("The iOS simulator artifact must be an .app directory.");
    const actual = await text("/usr/bin/plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-", join(path, "Info.plist"));
    if (actual !== appId) throw new Error("The .app bundle identifier does not match --app-id.");
    return { path, digest: (await appBundle(path)).digest };
  }
  if (!path.endsWith(".apk")) throw new Error("The Android emulator artifact must be one APK file.");
  if (!aapt) {
    const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
    const builds = join(sdk, "build-tools");
    const version = (await readdir(builds).catch(() => [])).filter((name) => /^\d+(?:\.\d+)*$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
    if (!version) throw new Error("Set ANDROID_HOME to an Android SDK with build-tools or provide --aapt.");
    aapt = join(builds, version, process.platform === "win32" ? "aapt2.exe" : "aapt2");
  }
  const badging = await text(aapt, "dump", "badging", path);
  const pkg = /^package: name='([^']+)'([^\r\n]*)/m.exec(badging);
  if (pkg?.[1] !== appId) throw new Error("The APK package identifier does not match --app-id.");
  if (/\bsplit=/.test(pkg[2]) || /^uses-split:/m.test(badging)) throw new Error("Split APKs are unsupported by verified capture.");
  return { path, digest: (await fileHash(path)).digest };
}

export async function installedArtifact(adapter: MobileAdapter, target: MobileTarget, appId: string): Promise<Installation> {
  if (adapter === "ios-simulator") {
    return appBundle(await sim("get_app_container", target.id, appId, "app"));
  }
  const transport = target.transport!;
  const path = /^package:(\/data\/app\/[A-Za-z0-9._=~+/-]+\/base\.apk)$/.exec(await adb(transport, "shell", "pm", "path", "--user", "0", appId))?.[1];
  if (!path) throw new Error("The installed package is unavailable or does not have exactly one base APK.");
  const before = await adb(transport, "shell", "stat", "-c", "%d:%i:%Y:%Z:%s", path);
  const digest = /^([a-f0-9]{64})\s+/.exec(await adb(transport, "shell", "sha256sum", path))?.[1];
  const after = await adb(transport, "shell", "stat", "-c", "%d:%i:%Y:%Z:%s", path);
  if (!digest || !/^\d+(?::\d+){4}$/.test(before) || before !== after) throw new Error("The installed APK could not be fingerprinted consistently.");
  return { digest, instance: `${path}:${before}` };
}

export async function installApp(adapter: MobileAdapter, target: MobileTarget, path: string) {
  if (adapter === "ios-simulator") await bytes("xcrun", ["simctl", "install", target.id, path], 120_000);
  else {
    const result = (await bytes("adb", ["-t", target.transport!, "install", "-r", "--user", "0", path], 120_000)).toString("utf8");
    if (!/^Success\r?$/m.test(result)) throw new Error("ADB did not confirm installation.");
  }
}

export async function launchApp(adapter: MobileAdapter, target: MobileTarget, appId: string) {
  if (adapter === "ios-simulator") {
    const [bundle, pid] = (await sim("launch", "--terminate-running-process", target.id, appId)).split(": ");
    if (bundle !== appId || !/^\d+$/.test(pid)) throw new Error("simctl did not confirm the app launch PID.");
    await text("sim-use", "app-state", "--reset", "--device", target.id);
    return pid;
  }
  const transport = target.transport!;
  const resolved = (await adb(transport, "shell", "cmd", "package", "resolve-activity", "--brief", "--user", "0", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER", appId)).split(/\r?\n/).at(-1);
  if (!resolved || !resolved.startsWith(`${appId}/`) || !/^[a-z0-9_./$]+$/i.test(resolved) || resolved.includes("$")) {
    throw new Error("ADB could not resolve a launch activity for this app.");
  }
  await adb(transport, "shell", "am", "force-stop", "--user", "0", appId);
  const launched = await adb(transport, "shell", "am", "start", "-W", "--user", "0", "-n", resolved);
  if (!/^Status: ok\r?$/m.test(launched) || /^(?:Error|Warning):/m.test(launched)) throw new Error("ADB did not confirm a new app launch.");
  const pid = await adb(transport, "shell", "pidof", appId).catch(() => "");
  if (!/^\d+$/.test(pid)) throw new Error("The launched Android app process is unavailable.");
  return pid;
}

export async function iosForeground(target: MobileTarget): Promise<string> {
  const state = JSON.parse(await text("sim-use", "ui", "--device", target.id, "--json", "--no-raw"));
  if (state.ok !== true || state.data?.platform !== "ios" || state.data?.kind === "physical" || state.advisory ||
      typeof state.data?.appPackage !== "string" || !applicationId.test(state.data.appPackage)) {
    throw new Error("sim-use could not verify the iOS simulator foreground.");
  }
  return state.data.appPackage;
}

export async function foregroundApp(adapter: MobileAdapter, target: MobileTarget, appId: string, expectedPid?: string) {
  if (adapter === "ios-simulator") {
    if (await iosForeground(target) !== appId) throw new Error("The managed iOS app is not in the foreground.");
    const jobs = (await sim("spawn", target.id, "launchctl", "list")).split(/\r?\n/).map((line) => line.split(/\s+/))
      .filter(([pid, , job]) => /^\d+$/.test(pid) && job?.startsWith(`UIKitApplication:${appId}[`));
    const pid = jobs[0]?.[0];
    if (jobs.length !== 1 || (expectedPid && expectedPid !== pid)) throw new Error("The managed iOS app process exited or relaunched.");
    const started = await text("ps", "-p", pid, "-o", "lstart=");
    if (!started) throw new Error("The iOS process start time is unavailable.");
    return { pid, identity: `${jobs[0][2]}:${started}` };
  }
  const transport = target.transport!;
  const [activity, window, pid, processes] = await Promise.all([
    adb(transport, "shell", "dumpsys", "activity", "activities"), adb(transport, "shell", "dumpsys", "window", "displays"),
    adb(transport, "shell", "pidof", appId).catch(() => ""), adb(transport, "shell", "dumpsys", "activity", "top"),
  ]);
  const top = [...activity.matchAll(/^\s*topResumedActivity=ActivityRecord\{\S+ u0 (\S+) /gm)];
  const resumed = top.length ? top : [...activity.matchAll(/^\s*ResumedActivity:\s*ActivityRecord\{\S+ u0 (\S+) /gm)];
  const focus = [...window.matchAll(/^\s*mCurrentFocus=Window\{\S+ u0 ([^/\s]+)\//gm)];
  const resumedProcess = [...processes.matchAll(/^\s*ACTIVITY (\S+) \S+ pid=(\d+)\b/gm)]
    .filter(([, component]) => component === resumed[0]?.[1]);
  if (resumed.length !== 1 || !resumed[0][1].startsWith(`${appId}/`) || focus.length !== 1 || focus[0][1] !== appId ||
      resumedProcess.length !== 1 || resumedProcess[0][2] !== pid ||
      !/^\d+$/.test(pid) || (expectedPid && expectedPid !== pid)) throw new Error("The managed Android app is not the focused, resumed process.");
  const stat = await adb(transport, "shell", "cat", `/proc/${pid}/stat`);
  const start = stat.slice(stat.lastIndexOf(") ") + 2).split(/\s+/)[19];
  if (!stat.startsWith(`${pid} (`) || !/^\d+$/.test(start)) throw new Error("The Android process start time is unavailable.");
  return { pid, identity: start };
}

export async function mobileScreenshot(adapter: MobileAdapter, target: MobileTarget) {
  if (adapter === "android-emulator") return bytes("adb", ["-t", target.transport!, "exec-out", "screencap", "-p"]);
  const directory = await mkdtemp(join(tmpdir(), "alibai-ios-shot-"));
  try {
    const path = join(directory, "screen.png");
    await sim("io", target.id, "screenshot", path);
    return (await readEvidenceImage(path)).bytes;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
