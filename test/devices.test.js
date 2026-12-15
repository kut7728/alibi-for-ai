const assert = require("node:assert/strict");
const { execFile, execFileSync, spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");
const { parseSimctl, parseAvd, parseAdbDevices, parseAdbTarget, classify, parseIosMinimum, parseAndroidMinimum } =
  require("../dist/devices");
const { resolvePreset } = require("../dist/device-state");
const { changeConfig, readConfig, sharedConfigDir } = require("../dist/presets");
const { startViewer } = require("../dist/viewer");

const fixtures = join(__dirname, "fixtures/devices");
const sample = (name) => readFileSync(join(fixtures, name), "utf8");
const simctl = () => parseSimctl(sample("simctl-devices.json"), sample("simctl-runtimes.json"));
const cli = join(__dirname, "../dist/cli.js");

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "alibai-devices-"));
  const dataDir = mkdtempSync(join(tmpdir(), "alibai-devices-data-"));
  const previousData = process.env.ALIBAI_DATA_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  t.after(() => {
    if (previousData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = previousData;
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  execFileSync("git", ["init", "-q", root]);
  return root;
}

function isolatedConfig(t, nested = "shared") {
  const base = mkdtempSync(join(tmpdir(), "alibai-config-"));
  const configDir = join(base, nested);
  const dataDir = join(base, "data");
  const configPath = join(configDir, "config.json");
  const previous = process.env.ALIBAI_CONFIG_DIR;
  const previousData = process.env.ALIBAI_DATA_DIR;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  process.env.ALIBAI_DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = previous;
    if (previousData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = previousData;
    rmSync(base, { recursive: true, force: true });
  });
  return { configDir, dataDir, configPath, env: { ...process.env, ALIBAI_CONFIG_DIR: configDir, ALIBAI_DATA_DIR: dataDir } };
}

function write(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

test("discovery parses simulator runtimes, AVD config, and ADB device metadata", () => {
  const { targets, iosRuntimes } = simctl();
  assert.deepEqual(iosRuntimes.map(({ version }) => version), ["17.5", "18.2"]);
  assert.deepEqual(targets.map(({ device, os, formFactor, booted }) => [device, os, formFactor, booted]), [
    ["QA phone", "iOS 17.5", "small-phone", true],
    ["iPad mini", "iOS 17.5", "tablet", false],
    ["iPhone Duo", "iOS 18.2", "foldable", false],
  ]);
  assert.equal(targets[0].osBuild, "21F79");
  const avd = parseAvd("Pixel_Fold", sample("avd-config.ini"));
  assert.deepEqual([avd.kind, avd.os, avd.abi, avd.screen, avd.formFactor, avd.available],
    ["avd", "Android 14 (API 34)", "arm64-v8a", "1080×2092", "foldable", true]);
  const [emulator, phone] = parseAdbDevices(sample("adb-devices.txt"));
  assert.equal(phone.model, "Pixel 8");
  const booted = parseAdbTarget(emulator.serial, emulator.model, sample("getprop.txt"));
  assert.deepEqual([booted.avd, booted.booted, booted.kind, booted.screen, booted.osBuild],
    ["Pixel_Fold", true, "android-emulator", "1000×2000", "UE1A.230829.036"]);
  assert.equal(parseAdbDevices(sample("adb-devices.txt")).length, 2);
});

test("form factors use known models and logical screen width", () => {
  assert.equal(classify("iPhone 13 mini"), "small-phone");
  assert.equal(classify("iPhone 15 Pro Max"), "large-phone");
  assert.equal(classify("iPad mini"), "tablet");
  assert.equal(classify("Galaxy Z Flip"), "foldable");
  assert.equal(classify("Generic device", 375), "small-phone");
  assert.equal(classify("Generic device", 376), "large-phone");
  assert.equal(classify("Generic device", 600), "tablet");
  assert.equal(classify("Desktop", 1440), "desktop");
  assert.equal(classify("Watching"), "custom");
});

test("minimums read the app configuration and ignore unrelated build settings", () => {
  const project = sample("project.pbxproj");
  const inherited = project.replace('IPHONEOS_DEPLOYMENT_TARGET = "17.0";', "");
  assert.equal(parseIosMinimum(project, "platform :ios, '8.1'"), "17.0");
  assert.equal(parseIosMinimum(inherited, ""), "13.0");
  assert.equal(parseIosMinimum(inherited.replace(
    "BBBBBBBBBBBBBBBBBBBBBBB2 = {", "BBBBBBBBBBBBBBBBBBBBBBB2 = {\n  baseConfigurationReference = OTHER;",
  ), "platform :ios, '8.1'"), undefined);
  assert.equal(parseIosMinimum("IPHONEOS_DEPLOYMENT_TARGET = 9.0;", ""), undefined);
  assert.equal(parseIosMinimum("", 'platform :ios, "16.4"'), "16.4");
  assert.equal(parseAndroidMinimum("val minSdk = 21\nandroid { defaultConfig { minSdk = 26 } }"), 26);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk(34) } }"), 34);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdkVersion(26) } }"), 26);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk 34 } }"), 34);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdkVersion 34 } }"), 34);
  assert.equal(parseAndroidMinimum("android { defaultConfig { // minSdk = 29\nminSdk = 23 } }"), 23);
  assert.equal(parseAndroidMinimum('android { defaultConfig { applicationId = "inside{ }"; minSdk =\n 35 } }'), 35);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk = flutter.minSdkVersion } }"), undefined);
  assert.equal(parseAndroidMinimum("val minSdk = 21\nandroid { defaultConfig { minSdk = libs.versions.sdk } }"), undefined);
  assert.equal(parseAndroidMinimum("android { defaultConfig { if (flag) {\nminSdk = 23\n} } }"), undefined);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk = 23\n + 2 } }"), undefined);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk = 035 } }"), undefined);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk 34 + 1 } }"), undefined);
  assert.equal(parseAndroidMinimum("android { defaultConfig { minSdk = 23 }; productFlavors { demo { minSdk = 26 } } }"), undefined);
});

test("preset resolution preserves form factor and ranks exact, same-major, nearest, min, and latest matches", () => {
  const requested = { platform: "ios", formFactor: "small-phone", device: "QA phone", os: "iOS 17.5" };
  const { targets, iosRuntimes } = simctl();
  targets.push(
    { ...targets[0], version: "16.4", os: "iOS 16.4", id: "ios-16", booted: false },
    { ...targets[0], version: "18.1", os: "iOS 18.1", id: "ios-18", device: "Local phone", booted: false },
    { ...targets[0], version: "25.1", os: "iOS 25.1", id: "ios-25", device: "Old Mac naming", booted: false },
  );
  const discovery = { ...require("../viewer/demo-devices.json").discovery, targets, iosRuntimes };
  const rows = resolvePreset(discovery, {
    targets: [
      requested,
      { ...requested, os: "iOS 17.0", device: "Team phone" },
      { ...requested, os: "iOS 23.4" },
      { ...requested, os: "min" },
      { ...requested, os: "latest" },
      { ...requested, platform: "android", os: "Android 14 (API 34)" },
      { ...requested, formFactor: "desktop" },
    ],
    web: { widths: [412, 1440] },
  });
  assert.deepEqual(rows.map((row) => [row.status, row.target?.id]), [
    ["ok", "fixture-se"], ["substituted", "fixture-se"], ["substituted", "ios-25"],
    ["ok", "ios-16"], ["substituted", "ios-25"], ["missing", undefined], ["missing", undefined],
    ["ok", "web:412"], ["ok", "web:1440"],
  ]);
  assert.match(rows[5].installCommand, /Create an AVD.*system-images;android-34;google_apis;arm64-v8a/);
  assert.match(rows[6].installCommand, /Create a matching simulator.*installed iOS 17\.5/);
  discovery.minimums = { ios: "17.4" };
  const [minimum] = resolvePreset(discovery, { targets: [{ ...requested, os: "min" }] });
  assert.equal(minimum.target.id, "fixture-se");
  assert.equal(minimum.status, "substituted");
  discovery.minimums = { ios: "18.0" };
  const [compatible] = resolvePreset(discovery, { targets: [requested] });
  assert.equal(compatible.target.id, "ios-18");
  const android = parseAvd("Pixel_Fold", sample("avd-config.ini"));
  discovery.targets = [{ ...android, available: false }, { ...android, id: "ready" }];
  const [fold] = resolvePreset(discovery, { targets: [{
    platform: "android", formFactor: "foldable", device: android.device, os: "Android 14",
  }] });
  assert.equal(fold.target.id, "ready");
  assert.equal(fold.status, "ok");
});

test("Android matching uses only the API level and uses 12L to label API 32", () => {
  const target = parseAvd("Pixel_Fold", sample("avd-config.ini"));
  const discovery = { targets: [target], minimums: {} };
  const rows = resolvePreset(discovery, { targets: [
    "Android 14", "Android 14.0.0 (API 34)", "Android 14.0.1", "Android 14.0.1 (API 34)",
    "Android 14 (API 35)", "Android API 34",
  ].map((os) => ({ platform: target.platform, formFactor: target.formFactor, device: target.device, os })) });
  assert.deepEqual(rows.map(({ status }) => status), ["ok", "ok", "ok", "ok", "substituted", "ok"]);
  const booted = parseAdbTarget("emulator-5554", "_", sample("getprop.txt").replace(/^14\n34/, "12\n32"));
  const avd = parseAvd("Pixel_Fold", sample("avd-config.ini").replace("android-34", "android-32"));
  assert.equal(booted.os, avd.os);
  const { platform, formFactor, device } = booted;
  const api32 = resolvePreset({ ...discovery, targets: [booted] }, {
    targets: ["Android 12L", "Android 12.1.0", "Android 12", "Android API 31"].map((os) => ({ platform, formFactor, device, os })),
  });
  assert.deepEqual(api32.map(({ status }) => status), ["ok", "ok", "substituted", "substituted"]);
  const android17 = parseAvd("Pixel_Fold", sample("avd-config.ini").replace("android-34", "android-37"));
  const [release17, wrongApi] = resolvePreset({ ...discovery, targets: [android17] }, {
    targets: ["Android 17", "Android 17 (API 36)"].map((os) => ({
      platform, formFactor: android17.formFactor, device: android17.device, os,
    })),
  });
  assert.equal(release17.status, "ok");
  assert.equal(release17.target.api, 37);
  assert.equal(wrongApi.status, "substituted");
  const sameApi = resolvePreset({ ...discovery, targets: [
    { ...target, id: "a", version: "14.0.1" }, { ...target, id: "b", version: "14.0.4" },
  ] }, { targets: [{ platform, formFactor: target.formFactor, device: target.device, os: "Android 14.0.2" }] });
  assert.equal(sameApi[0].status, "ok");
  assert.equal(sameApi[0].target.id, "a");
  const preview = parseAdbTarget("emulator-5554", "_", sample("getprop.txt").replace(/^14/, "Preview"));
  const [unknownRelease, knownApi] = resolvePreset({ ...discovery, targets: [preview] }, { targets: [
    { ...preview, os: "Android 14" },
    { ...preview, os: "Android API 34" },
  ] });
  assert.deepEqual([unknownRelease.status, knownApi.status], ["ok", "ok"]);
});

test("missing targets suggest compatible installed runtimes, images, and host prerequisites", () => {
  const discovery = {
    ...require("../viewer/demo-devices.json").discovery, targets: [],
    iosRuntimes: [{ id: "com.apple.CoreSimulator.SimRuntime.iOS-17-5", version: "17.5" }],
    androidSystemImages: [{ id: "system-images;android-36;google_apis_playstore;arm64-v8a", api: 36, abi: "arm64-v8a" }],
  };
  const ios = { platform: "ios", formFactor: "foldable", device: "iPhone", os: "iOS 17.5" };
  const android = { platform: "android", formFactor: "foldable", device: "Pixel Fold", os: "latest" };
  const hints = (targets, host) => resolvePreset(discovery, { targets }, host).map(({ installCommand }) => installCommand);
  assert.deepEqual(hints([ios, { ...ios, os: "iOS 16.4" }, android]), [
    "Create a matching simulator in Xcode using the installed iOS 17.5 runtime.",
    "xcodebuild -downloadPlatform iOS -buildVersion 16.4",
    "Create an AVD in Android Studio Device Manager using the installed system-images;android-36;google_apis_playstore;arm64-v8a image.",
  ]);
  assert.deepEqual(hints([ios, { ...android, os: "Android API 36" }], { platform: "linux", abi: "x86_64" }), [
    "Use a macOS host with Xcode to create an iOS 17.5 simulator.",
    'sdkmanager "system-images;android-36;google_apis;x86_64"',
  ]);
});

test("the picker write checks for concurrent creates and asks again for changed presets", async (t) => {
  isolatedConfig(t);
  const save = (width) => ({ action: "save", name: "release", preset: { targets: [], web: { widths: [width] } } });
  const widths = (preset) => preset.web.widths[0];
  await changeConfig(save(412));
  const seen = [];
  const cancelled = await changeConfig({ ...save(375), setDefault: true }, async (current) => {
    seen.push(widths(current));
    if (seen.length > 1) return false;
    await changeConfig(save(768));
    return true;
  });
  assert.deepEqual(seen, [412, 768]);
  assert.equal(cancelled, null);
  assert.deepEqual((await readConfig()).config, { presets: { release: save(768).preset } });
  const saved = await changeConfig({ ...save(375), setDefault: true }, async (current) => widths(current) === 768);
  assert.deepEqual(saved.config, { defaultPreset: "release", presets: { release: save(375).preset } });
});

test("discovery kills a tool that ignores SIGTERM at the timeout", { skip: process.platform === "win32", timeout: 12000 }, async (t) => {
  const root = repository(t);
  const { env } = isolatedConfig(t);
  const xcrun = join(root, "bin/xcrun");
  write(xcrun, `#!/usr/bin/env node
process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(${JSON.stringify(join(root, "started"))}, "");
setTimeout(() => console.log("{}"), 10000);
`);
  chmodSync(xcrun, 0o755);
  const preload = join(root, "platform.cjs");
  write(preload, 'Object.defineProperty(process, "platform", { value: "darwin" });');
  const { stdout } = await promisify(execFile)(process.execPath, ["--require", preload, cli, "devices", "--json"], {
    cwd: root,
    env: { ...env, PATH: `${dirname(xcrun)}:${process.env.PATH}`, ANDROID_HOME: join(root, "sdk") },
    timeout: 8000,
  });
  assert.equal(readFileSync(join(root, "started"), "utf8"), "");
  const { notes, targets } = JSON.parse(stdout);
  assert.ok(notes.includes("Xcode simctl device or runtime listing is unavailable."));
  assert.equal(targets.filter(({ platform }) => platform === "ios").length, 0);
});

test("devices JSON resolves explicit, default, and booted selections without launching a target", async (t) => {
  const root = repository(t);
  const { env: configEnv } = isolatedConfig(t);
  const responses = {
    "host:devices-l": sample("adb-devices.txt").split("\n").slice(1).join("\n"),
    "host:transport:emulator-5554": sample("getprop.txt"),
    "host:transport:34351CA9": "14\n34\nPixel 8\narm64-v8a\n1\n\n\nBUILD1\n",
  };
  const adb = createServer((client) => {
    let buffer = "";
    let transport;
    client.on("data", (chunk) => {
      buffer += chunk;
      while (buffer.length >= 4) {
        const size = parseInt(buffer.slice(0, 4), 16);
        if (buffer.length < size + 4) break;
        const service = buffer.slice(4, size + 4);
        buffer = buffer.slice(size + 4);
        if (service === "host:devices-l") {
          const data = responses[service];
          client.end("OKAY" + Buffer.byteLength(data).toString(16).padStart(4, "0") + data);
        } else if (Object.hasOwn(responses, service)) {
          transport = service;
          client.write("OKAY");
        } else if (service.startsWith("shell:getprop ro.build.version.release") && transport) {
          client.end("OKAY" + responses[transport]);
        } else {
          client.end("FAIL0000");
        }
      }
    });
  });
  adb.listen(0, "127.0.0.1");
  await once(adb, "listening");
  t.after(() => new Promise((resolve) => adb.close(resolve)));

  const preload = join(root, "discovery.cjs");
  write(preload, `
    Object.defineProperty(process, "platform", { value: "darwin" });
    const child = require("node:child_process");
    const fs = require("node:fs");
    child.execFile = () => { throw new Error("unexpected tool call"); };
    child.execFile[require("node:util").promisify.custom] = async (file, args) => {
      if (file === "emulator" && args.join(" ") === "-list-avds") return { stdout: "Pixel_Fold\\n" };
      if (file !== "xcrun" || args[0] !== "simctl" || args[1] !== "list") throw new Error("unexpected discovery command");
      return { stdout: fs.readFileSync(${JSON.stringify(fixtures)} + "/simctl-" + args[2] + ".json", "utf8") };
    };`);
  write(join(root, "sdk/system-images/android-34/google_apis/arm64-v8a/source.properties"), "AndroidVersion.ApiLevel=34\n");
  write(join(root, "avd/Pixel_Fold.avd/config.ini"), sample("avd-config.ini"));
  write(join(root, "ios/Runner.xcodeproj/project.pbxproj"), sample("project.pbxproj"));
  const gradle = join(root, "android/app/build.gradle.kts");
  write(gradle, "android { defaultConfig { minSdk = 24 } }");
  const env = {
    ...configEnv, ANDROID_HOME: join(root, "sdk"), ANDROID_AVD_HOME: join(root, "avd"),
    ADB_SERVER_SOCKET: `tcp:127.0.0.1:${adb.address().port}`,
  };
  const invoke = async (...args) => JSON.parse((await promisify(execFile)(
    process.execPath, ["--require", preload, cli, "devices", "--json", ...args], { cwd: root, env },
  )).stdout);
  const booted = await invoke();
  assert.deepEqual(booted.targets.filter(({ platform }) => platform === "web").map(({ width }) => width), [375, 768, 1440]);
  assert.deepEqual(booted.minimums, { ios: "17.0", android: 24 });
  assert.equal(booted.targets.find(({ id }) => id === "emulator-5554").device, "Pixel Fold API 34");
  assert.equal(booted.targets.some(({ kind }) => kind === "avd"), false);
  assert.ok(booted.targets.some(({ kind }) => kind === "android-device"));
  assert.equal(booted.androidSystemImages[0].api, 34);
  assert.equal(booted.selection.source, "booted");
  assert.equal(booted.selection.preset, null);
  assert.deepEqual(booted.selection.targets.map(({ target }) => target.id), ["emulator-5554", "fixture-se"]);

  write(join(root, "alibai.config.json"), JSON.stringify({
    defaultPreset: "release",
    presets: { release: { targets: [], web: { widths: [1440] } }, compact: { targets: [], web: { widths: [375] } } },
  }));
  const selected = await invoke();
  assert.equal(selected.selection.source, "default");
  assert.deepEqual(selected.selection.targets, selected.resolvedPresets.release);
  const named = await invoke("--preset", "compact");
  assert.equal(named.selection.source, "named");
  assert.equal(named.selection.targets[0].target.width, 375);
  write(join(root, "alibai.config.json"), JSON.stringify({
    defaultPresets: { app: "native", web: "compact" },
    presets: {
      compact: { targets: [], web: { widths: [375] } },
      native: {
        targets: [{ platform: "android", formFactor: "foldable", device: "Pixel Fold API 34", os: "Android API 34" }],
        web: { widths: [1440] },
      },
    },
  }));
  const scoped = await invoke();
  assert.equal(scoped.selection.preset, null);
  assert.deepEqual(scoped.selection.presets, { app: "native", web: "compact" });
  assert.deepEqual(scoped.selection.targets.map(({ target }) => target.id), ["emulator-5554", "web:375"]);
  await assert.rejects(invoke("--preset", "toString"), /Unknown preset/);
  await assert.rejects(invoke("pick"), /requires an interactive terminal/);

  const androidPreset = ["min", "latest", "Android API 34"].map((os) => ({
    platform: "android", formFactor: "foldable", device: "Pixel Fold API 34", os,
  }));
  write(join(root, "alibai.config.json"), JSON.stringify({ presets: { release: { targets: androidPreset } } }));
  write(gradle, "android { defaultConfig { minSdk =\n 35 } }");
  const knownMinimum = await invoke();
  assert.equal(knownMinimum.minimums.android, 35);
  assert.ok(knownMinimum.resolvedPresets.release.every(({ status }) => status === "missing"));
  assert.deepEqual(knownMinimum.selection.targets.map(({ target }) => target.id), ["fixture-se"]);

  write(gradle, "android { defaultConfig { minSdk = flutter.minSdkVersion } }");
  const unknownMinimum = await invoke();
  assert.equal(unknownMinimum.minimums.android, null);
  assert.match(unknownMinimum.notes.join("\n"), /minimum SDK unknown/);
  for (const { status, reason } of unknownMinimum.resolvedPresets.release) {
    assert.equal(status, "missing");
    assert.match(reason, /minimum SDK is unknown/);
  }
  assert.deepEqual(unknownMinimum.selection.targets.map(({ target }) => target.id), ["fixture-se"]);
  assert.ok(unknownMinimum.targets.some(({ id }) => id === "emulator-5554"));
});

test("devices save handles mixed, native-only, and web-only presets without a TTY", async (t) => {
  const root = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const preload = join(root, "discovery.cjs");
  const { targets, iosRuntimes } = simctl();
  const [phone, tablet] = ["fixture-se", "fixture-ipad"].map((id) => targets.find((target) => target.id === id));
  const discovery = { targets: [...targets, { ...phone, id: "fixture-se-copy" }], iosRuntimes,
    androidSystemImages: [], minimums: {}, notes: [] };
  write(preload, `require(${JSON.stringify(require.resolve("../dist/devices"))}).discoverDevices =
    async () => (${JSON.stringify(discovery)});`);
  const invoke = (...args) => spawnSync(process.execPath, ["--require", preload, cli, "devices", "--json", ...args],
    { cwd: root, env, encoding: "utf8", input: "" });
  const run = (...args) => {
    const child = invoke(...args);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  const mobile = [phone, tablet].map(({ id, platform, formFactor, device, os }) => ({ id, platform, formFactor, device, os }));
  const mixed = run("save", "--name", "First run", "--target", phone.id, "--target", tablet.device,
    "--target", phone.id, "--web-width", "375", "--web-width", "01440", "--default");
  assert.deepEqual(mixed, { name: "First run", preset: { targets: mobile, web: { widths: [375, 1440] } }, setDefault: true });
  assert.equal(existsSync(join(root, "alibai.config.json")), false);
  assert.equal(existsSync(configPath), true);
  const first = run();
  assert.equal(first.selection.preset, mixed.name);
  assert.deepEqual(first.selection.targets.map(({ target }) => target.id), [phone.id, tablet.id, "web:375", "web:1440"]);

  const web = run("save", "--name", "web", "--web-width", "412");
  assert.deepEqual(web.preset, { targets: [], web: { widths: [412] } });
  const { config } = await readConfig();
  config.defaultPresets = { app: mixed.name, web: web.name };
  write(configPath, JSON.stringify(config));
  const before = readFileSync(configPath, "utf8");
  for (const [args, error] of [
    [["--name", mixed.name, "--web-width", "768", "--default"], /already exists.*--force/],
    [["--name", "ambiguous", "--target", phone.device], /Ambiguous target/],
  ]) {
    const child = invoke("save", ...args);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.match(JSON.parse(child.stderr).error, error);
    assert.equal(readFileSync(configPath, "utf8"), before);
  }
  const native = run("save", "--name", mixed.name, "--force", "--target", tablet.id);
  assert.deepEqual(native.preset, { targets: [mobile[1]] });
  assert.deepEqual((await readConfig()).config, { ...config, presets: { [mixed.name]: native.preset, web: web.preset } });
  assert.deepEqual(run().selection.targets.map(({ target }) => target.id), [tablet.id, "web:412"]);
  run("save", "--name", "web", "--force", "--web-width", "1440", "--default");
  const shared = run();
  assert.equal(shared.defaultPreset, "web");
  assert.equal(shared.defaultPresets, undefined);
  assert.deepEqual(shared.selection.targets.map(({ target }) => target.id), ["web:1440"]);
});

test("devices save rejects invalid arguments and config without modifying the file", (t) => {
  const root = repository(t);
  const { configPath: path, env } = isolatedConfig(t);
  const valid = '{"presets":{}}';
  write(path, valid);
  for (const [args, error] of [
    [[], /--name requires/],
    [["--name", "bad/name", "--web-width", "375"], /Use a preset name/],
    [["--name", "one", "--name", "two", "--web-width", "375"], /--name can only be specified once/],
    [["--name", "empty"], /at least one --target or --web-width/],
    [["--name", "bad", "--target", "--force", "--web-width", "375"], /--target requires a value/],
    [["--name", "bad", "--target", "unknown-fixture-device"], /Unknown target/],
    ...["0", "-5", "375.5", "0xff", "9007199254740992"].map((width) =>
      [["--name", "bad", "--web-width", "375", "--web-width", width], /Invalid --web-width/]),
    [["--name", "bad", "--web-width", "375", "--default=false"], /--default does not take a value/],
    [["--name", "bad", "--web-width", "375", "--screen", "web"], /Unknown option '--screen'/],
  ]) {
    const child = spawnSync(process.execPath, [cli, "devices", "save", "--json", ...args], { cwd: root, env, encoding: "utf8" });
    assert.equal(child.status, 1, args.join(" "));
    assert.equal(child.stdout, "");
    assert.match(JSON.parse(child.stderr).error, error);
    assert.equal(readFileSync(path, "utf8"), valid);
  }
  const invalid = '{"presets":{},"extra":true}';
  write(path, invalid);
  const child = spawnSync(process.execPath,
    [cli, "devices", "save", "--name", "recovery", "--web-width", "375", "--force", "--json"], { cwd: root, env, encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.match(JSON.parse(child.stderr).error, /Invalid presets/);
  assert.equal(readFileSync(path, "utf8"), invalid);
});

test("the loopback preset API validates, serializes writes, and protects existing data", async (t) => {
  const root = repository(t);
  const { configPath } = isolatedConfig(t);
  const { server, url } = await startViewer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = url + "api/devices";
  const get = async () => (await fetch(endpoint)).json();
  let { revision } = await get();
  const put = async (value, headers = {}) => {
    const response = await fetch(endpoint, {
      method: "PUT", headers: { "Content-Type": "application/json", "If-Match": `"${revision}"`, ...headers },
      body: JSON.stringify(value),
    });
    if (response.ok) ({ revision } = await response.clone().json());
    return response;
  };
  const preset = { targets: [{ platform: "ios", formFactor: "small-phone", device: "iPhone SE", os: "min" }] };
  const save = { action: "save", name: "release", preset, setDefault: true };
  const invalid = [
    null, { ...save, name: "../../release" }, { ...save, name: "__proto__" }, { ...save, setDefault: 1 },
    { ...save, preset: { targets: [], web: { widths: [-1] } } },
    { ...save, preset: { targets: [{ ...preset.targets[0], os: "Android 14" }] } },
    { ...save, preset: { targets: [{ ...preset.targets[0], formFactor: "fridge" }] } },
  ];
  for (const input of invalid) assert.equal((await put(input)).status, 400);
  assert.equal((await put(save, { Origin: "https://example.com" })).status, 403);
  assert.equal((await put(save, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await put(save, { "If-Match": "" })).status, 400);
  assert.equal((await put({ ...save, name: "x".repeat(32768) })).status, 413);
  assert.throws(() => readFileSync(configPath), { code: "ENOENT" });
  const initialRevision = revision;
  const simultaneous = await Promise.all([put(save), put(save)]);
  const accepted = simultaneous.find(({ status }) => status === 200);
  const rejected = simultaneous.find(({ status }) => status === 409);
  assert.ok(accepted && rejected);
  assert.deepEqual(await accepted.json(), await rejected.json());
  assert.notEqual(revision, initialRevision);
  assert.equal((await put({ ...save, name: "secondary", setDefault: false })).status, 200);
  assert.equal(existsSync(join(root, "alibai.config.json")), false);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), {
    defaultPreset: "release", presets: { release: preset, secondary: preset },
  });
  const state = await get();
  assert.equal(state.defaultPreset, "release");
  assert.equal(state.resolvedPresets.release.length, 1);
  assert.equal(state.host.platform, process.platform);
  assert.equal(state.revision, createHash("sha256").update(readFileSync(configPath)).digest("hex"));
  assert.equal((await put({ ...save, preset: { targets: [] }, createOnly: true })).status, 409);
  assert.equal((await put({ action: "rename", name: "release", newName: "secondary" })).status, 409);
  const { revision: renamedRevision, ...renamed } =
    await (await put({ action: "rename", name: "release", newName: "小型 폰 + 최신 OS" })).json();
  assert.deepEqual(renamed, { defaultPreset: "小型 폰 + 최신 OS", presets: { "小型 폰 + 최신 OS": preset, secondary: preset } });
  assert.equal(renamedRevision, revision);
  assert.equal((await put({ action: "rename", name: "小型 폰 + 최신 OS", newName: "release" })).status, 200);
  assert.equal((await put({ action: "set-default", name: "toString" })).status, 404);
  const updated = { targets: [], web: { widths: [375, 1440] } };
  assert.deepEqual((await (await put({ ...save, preset: updated, setDefault: false })).json()).presets.release, updated);
  assert.equal((await (await put({ action: "set-default", name: "secondary" })).json()).defaultPreset, "secondary");
  assert.equal((await (await put({ action: "set-default", name: null })).json()).defaultPreset, undefined);
  const emptyApp = await (await put({ action: "delete", screen: "app", name: "release" })).json();
  assert.deepEqual(emptyApp.presets.release, updated);
  await put(save);
  assert.equal((await put({ action: "set-default", screen: "ios", name: "secondary" })).status, 400);
  await put({ action: "set-default", screen: "web", name: "secondary" });
  const emptyWeb = await (await put({ action: "delete", screen: "web", name: "secondary" })).json();
  assert.deepEqual(emptyWeb.presets.secondary, preset);
  assert.deepEqual(emptyWeb.defaultPresets, { web: "secondary" });
  await put({ action: "set-default", screen: "app", name: "release" });
  assert.deepEqual((await get()).defaultPresets, { app: "release", web: "secondary" });
  await put({ action: "rename", name: "release", newName: "wide" });
  assert.deepEqual((await get()).defaultPresets, { app: "wide", web: "secondary" });
  await put({ action: "rename", name: "wide", newName: "release" });
  await put({ action: "set-default", name: "release" });
  assert.equal((await get()).defaultPresets, undefined);
  const beforeDelete = revision;
  const withoutDefault = await (await put({ action: "delete", name: "release" })).json();
  assert.deepEqual(withoutDefault, { revision, presets: { secondary: preset } });
  const staleSave = await put(save, { "If-Match": `"${beforeDelete}"` });
  assert.equal(staleSave.status, 409);
  assert.deepEqual(await staleSave.json(), withoutDefault);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { presets: { secondary: preset } });
  const mixed = { ...preset, web: { widths: [375] } };
  assert.equal((await put({ ...save, name: "mixed", preset: mixed })).status, 200);
  const web = await (await put({ action: "save", screen: "web", name: "mixed", preset: updated })).json();
  assert.deepEqual(web.presets.mixed, { ...preset, web: updated.web });
  await put({ action: "set-default", screen: "app", name: "secondary" });
  await put({ action: "set-default", screen: "web", name: "mixed" });
  const split = await (await put({ action: "delete", screen: "app", name: "mixed" })).json();
  assert.deepEqual(split.presets.mixed, updated);
  assert.deepEqual(split.defaultPresets, { app: "secondary", web: "mixed" });
  const empty = await (await put({ action: "delete", screen: "web", name: "mixed" })).json();
  assert.deepEqual(empty.presets.mixed, { targets: [] });
  assert.deepEqual(empty.defaultPresets, split.defaultPresets);
  assert.equal(empty.defaultPreset, "mixed");
  const filled = await (await put({ action: "save", screen: "app", name: "mixed", preset })).json();
  assert.deepEqual(filled.presets.mixed, preset);
  assert.deepEqual(filled.defaultPresets, split.defaultPresets);
  writeFileSync(configPath, "{bad json");
  assert.equal((await put(save)).status, 500);
  assert.equal(readFileSync(configPath, "utf8"), "{bad json");
  writeFileSync(configPath, '{"presets":{},"extra":true}');
  assert.equal((await put(save)).status, 500);
  assert.equal(readFileSync(configPath, "utf8"), '{"presets":{},"extra":true}');
  if (process.platform !== "win32") {
    const linked = join(root, "unrelated.json");
    write(linked, '{"presets":{}}');
    rmSync(configPath);
    symlinkSync(linked, configPath);
    assert.equal((await put(save)).status, 500);
    assert.equal(readFileSync(linked, "utf8"), '{"presets":{}}');
  }
});

test("step stores optional target fields and infers dimensions from PNG, WebP, and JPEG", (t) => {
  const root = repository(t);
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { cwd: root, encoding: "utf8" }));
  const { path } = run("run", "start", "--title", "Targets", "--preset", "Small phones");
  const examples = join(__dirname, "../examples");
  const png = join(__dirname, "fixtures/cart-after.png");
  const webpBefore = join(examples, "kanjiyomi-design-refresh/screenshots/f8e083e2-2721-49bb-847e-44366d88726d-before.webp");
  const webp = join(examples, "kanjiyomi-design-refresh/screenshots/f8e083e2-2721-49bb-847e-44366d88726d-after.webp");
  const jpeg = join(root, "capture.jpg");
  write(jpeg, Buffer.from("ffd8ffc0000b08032004b001011100ffd9", "hex"));
  run("step", "--action", "Pixel", "--before", webpBefore, "--after", webp,
    "--form-factor", "small-phone", "--device", "iPhone SE", "--os", "iOS 17.5");
  run("step", "--action", "PNG", "--after", png);
  run("step", "--action", "JPEG", "--after", jpeg);
  run("step", "--action", "Explicit", "--after", png, "--viewport", "mobile layout");
  run("check", "--target", "total", "--input", "0", "--before", "0", "--after", "0",
    "--form-factor", "desktop", "--device", "Browser", "--os", "Linux 6", "--viewport", "1440x900");
  const { formatVersion, preset, steps, checks } = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(formatVersion, 2);
  assert.equal(preset, "Small phones");
  assert.deepEqual(steps.map(({ viewport }) => viewport), ["600x1304", "800x500", "1200x800", "mobile layout"]);
  assert.deepEqual([steps[0].formFactor, steps[0].device, steps[0].os], ["small-phone", "iPhone SE", "iOS 17.5"]);
  assert.deepEqual([checks[0].formFactor, checks[0].device, checks[0].os, checks[0].viewport],
    ["desktop", "Browser", "Linux 6", "1440x900"]);
  const invalid = spawnSync(process.execPath, [cli, "step", "--action", "invalid", "--after", png, "--form-factor", "tv"], { cwd: root });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr.toString(), /--form-factor must be one of/);
});

test("sharedConfigDir resolves ALIBAI_CONFIG_DIR, XDG_CONFIG_HOME, and default paths, and rejects relative ALIBAI_CONFIG_DIR", async (t) => {
  const custom = join(tmpdir(), "alibai-override");
  assert.equal(sharedConfigDir({ ALIBAI_CONFIG_DIR: custom }), custom);
  for (const relative of ["relative/path", ".", "./local-config", "../up", "   "]) {
    assert.throws(() => sharedConfigDir({ ALIBAI_CONFIG_DIR: relative }), /ALIBAI_CONFIG_DIR must be an absolute path/);
  }
  if (process.platform !== "win32") {
    const xdg = join(tmpdir(), "alibai-xdg");
    assert.equal(sharedConfigDir({ XDG_CONFIG_HOME: xdg }), join(xdg, "alibai"));
    assert.notEqual(sharedConfigDir({ XDG_CONFIG_HOME: "relative/path" }), join("relative/path", "alibai"));
  }
  const root = repository(t);
  const relEnv = { ...process.env, ALIBAI_CONFIG_DIR: "./relative-alibai-config" };
  for (const args of [
    ["devices"],
    ["devices", "save", "--name", "rel", "--web-width", "375"],
    ["devices", "import", "--from", join(root, "alibai.config.json")],
  ]) {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: root, env: relEnv, encoding: "utf8" });
    assert.equal(child.status, 1, args.join(" "));
    assert.match(JSON.parse(child.stderr).error, /ALIBAI_CONFIG_DIR must be an absolute path/);
  }
  const previous = process.env.ALIBAI_CONFIG_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = previous;
  });
  process.env.ALIBAI_CONFIG_DIR = "relative-viewer-config";
  await assert.rejects(startViewer(root), /ALIBAI_CONFIG_DIR must be an absolute path/);
  const { configDir } = isolatedConfig(t);
  process.env.ALIBAI_CONFIG_DIR = configDir;
  const { server, url } = await startViewer(root);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.ALIBAI_CONFIG_DIR = "relative-after-start";
  const failedGet = await fetch(url + "api/devices");
  assert.equal(failedGet.status, 500);
  assert.match(await failedGet.text(), /ALIBAI_CONFIG_DIR must be an absolute path/);
});

test("fresh install outside any Git repo starts empty, creates shared config on first save, and has no preset count limit", (t) => {
  const outside = mkdtempSync(join(tmpdir(), "alibai-no-repo-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const { configDir, configPath, env } = isolatedConfig(t, join("nested", "user-config"));
  const run = (...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: outside, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  const initial = run("devices");
  assert.deepEqual(initial.presets, {});
  assert.deepEqual(initial.resolvedPresets, {});
  assert.equal(initial.selection.source, "booted");
  assert.equal(initial.selection.preset, null);
  assert.equal(existsSync(configDir), false);
  assert.equal(existsSync(configPath), false);

  const first = run("devices", "save", "--name", "preset-01", "--web-width", "375", "--default");
  assert.equal(first.name, "preset-01");
  assert.equal(existsSync(configPath), true);

  for (let i = 2; i <= 25; i++) {
    const name = `preset-${String(i).padStart(2, "0")}`;
    run("devices", "save", "--name", name, "--web-width", String(300 + i * 10));
  }
  const listed = run("devices");
  assert.equal(Object.keys(listed.presets).length, 25);
  assert.equal(Object.keys(listed.resolvedPresets).length, 25);
  assert.equal(listed.defaultPreset, "preset-01");
  assert.deepEqual(listed.presets["preset-25"], { targets: [], web: { widths: [550] } });
  const named = run("devices", "--preset", "preset-25");
  assert.equal(named.selection.source, "named");
  assert.equal(named.selection.preset, "preset-25");
  assert.deepEqual(named.selection.targets.map(({ target }) => target.id), ["web:550"]);
});

test("shared presets stay identical across two Git repositories, a linked worktree, run start, and viewer", async (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const worktreeBase = mkdtempSync(join(tmpdir(), "alibai-worktree-"));
  const linkedWorktree = join(worktreeBase, "wt");
  t.after(() => rmSync(worktreeBase, { recursive: true, force: true }));
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "init"], { cwd: repoA });
  execFileSync("git", ["worktree", "add", "-b", "wt-branch", linkedWorktree], { cwd: repoA });
  t.after(() => {
    try { execFileSync("git", ["worktree", "remove", "--force", linkedWorktree], { cwd: repoA }); } catch {}
  });
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "init"], { cwd: repoB });

  const { configPath, env } = isolatedConfig(t);
  const run = (cwd, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  run(repoA, "devices", "save", "--name", "shared-qa", "--web-width", "375", "--web-width", "1440", "--default");
  run(repoA, "devices", "save", "--name", "wide-only", "--web-width", "1280");
  assert.equal(existsSync(join(repoA, "alibai.config.json")), false);
  assert.equal(existsSync(configPath), true);

  const states = [repoA, repoB, linkedWorktree].map((dir) => run(dir, "devices"));
  for (const state of states) {
    assert.deepEqual(state.presets, states[0].presets);
    assert.equal(state.defaultPreset, "shared-qa");
    assert.equal(state.revision, states[0].revision);
    assert.equal(state.selection.source, "default");
    assert.equal(state.selection.preset, "shared-qa");
    assert.deepEqual(state.selection.targets.map(({ target }) => target.id), ["web:375", "web:1440"]);
  }

  for (const dir of [repoA, repoB, linkedWorktree]) {
    const selected = run(dir, "devices", "--preset", "wide-only");
    assert.equal(selected.selection.source, "named");
    assert.equal(selected.selection.preset, "wide-only");
    assert.deepEqual(selected.selection.targets.map(({ target }) => target.id), ["web:1280"]);

    const started = run(dir, "run", "start", "--title", "Cross-repo preset check", "--preset", "wide-only");
    const recorded = JSON.parse(readFileSync(started.path, "utf8"));
    assert.equal(recorded.preset, "wide-only");
  }

  const viewerA = await startViewer(repoA);
  const viewerB = await startViewer(repoB);
  t.after(() => Promise.all([
    new Promise((resolve) => viewerA.server.close(resolve)),
    new Promise((resolve) => viewerB.server.close(resolve)),
  ]));
  const [stateA, stateB] = await Promise.all([
    (await fetch(viewerA.url + "api/devices")).json(),
    (await fetch(viewerB.url + "api/devices")).json(),
  ]);
  assert.deepEqual(stateA.presets, stateB.presets);
  assert.equal(stateA.defaultPreset, "shared-qa");
  assert.equal(stateB.defaultPreset, "shared-qa");
  assert.equal(stateA.revision, stateB.revision);

  const put = await fetch(viewerB.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${stateB.revision}"` },
    body: JSON.stringify({
      action: "save", name: "viewer-added", preset: { targets: [], web: { widths: [768] } }, setDefault: true,
    }),
  });
  assert.equal(put.status, 200);
  const updatedInA = await (await fetch(viewerA.url + "api/devices")).json();
  assert.equal(updatedInA.defaultPreset, "viewer-added");
  assert.deepEqual(updatedInA.presets["viewer-added"], { targets: [], web: { widths: [768] } });
  const cliInWorktree = run(linkedWorktree, "devices");
  assert.equal(cliInWorktree.defaultPreset, "viewer-added");
  assert.deepEqual(cliInWorktree.selection.targets.map(({ target }) => target.id), ["web:768"]);
  assert.equal(existsSync(join(repoB, "alibai.config.json")), false);
});

test("legacy alibai.config.json fallback works while shared presets take deterministic precedence", (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const run = (cwd, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  write(join(repoA, "alibai.config.json"), JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375] } },
      "legacy-only": { targets: [], web: { widths: [412] } },
    },
  }));

  const legacyFallback = run(repoA, "devices");
  assert.equal(legacyFallback.selection.source, "default");
  assert.equal(legacyFallback.selection.preset, "release");
  assert.deepEqual(legacyFallback.selection.targets.map(({ target }) => target.id), ["web:375"]);
  assert.deepEqual(run(repoA, "devices", "--preset", "legacy-only").selection.targets.map(({ target }) => target.id), ["web:412"]);

  run(repoB, "devices", "save", "--name", "release", "--web-width", "1440", "--default");
  const fromA = run(repoA, "devices");
  const fromB = run(repoB, "devices");
  assert.deepEqual(fromA.presets.release, { targets: [], web: { widths: [1440] } });
  assert.deepEqual(fromB.presets.release, { targets: [], web: { widths: [1440] } });
  assert.deepEqual(fromA.selection.targets.map(({ target }) => target.id), ["web:1440"]);
  assert.deepEqual(fromB.selection.targets.map(({ target }) => target.id), ["web:1440"]);
  assert.match(fromA.notes.join("\n"), /Shared preset "release" takes precedence over legacy alibai\.config\.json/);
  assert.deepEqual(run(repoA, "devices", "--preset", "legacy-only").selection.targets.map(({ target }) => target.id), ["web:412"]);

  // Shared defaultPreset supersedes legacy per-screen defaultPresets.
  write(join(repoA, "alibai.config.json"), JSON.stringify({
    defaultPresets: { web: "legacy-only" },
    presets: { "legacy-only": { targets: [], web: { widths: [412] } } },
  }));
  assert.deepEqual(run(repoA, "devices").selection.targets.map(({ target }) => target.id), ["web:1440"]);

  // Invalid legacy alibai.config.json does not break shared presets.
  write(join(repoA, "alibai.config.json"), "{broken");
  const resilient = run(repoA, "devices");
  assert.deepEqual(resilient.presets.release, { targets: [], web: { widths: [1440] } });
  assert.match(resilient.notes.join("\n"), /Ignored invalid legacy presets/);
  assert.equal(existsSync(configPath), true);
});

test("devices import copies legacy presets once, preserves originals, handles identical entries, and protects against conflicts", (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const worktreeBase = mkdtempSync(join(tmpdir(), "alibai-import-wt-"));
  const linkedWorktree = join(worktreeBase, "wt");
  const outside = mkdtempSync(join(tmpdir(), "alibai-import-outside-"));
  t.after(() => {
    rmSync(worktreeBase, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "init"], { cwd: repoA });
  execFileSync("git", ["worktree", "add", "-b", "import-wt", linkedWorktree], { cwd: repoA });
  t.after(() => {
    try { execFileSync("git", ["worktree", "remove", "--force", linkedWorktree], { cwd: repoA }); } catch {}
  });

  const { configPath, env } = isolatedConfig(t);
  const invoke = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env, encoding: "utf8" });

  const legacyAPath = join(repoA, "alibai.config.json");
  const legacyAContent = JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375, 1440] } },
      mobile: { targets: [], web: { widths: [390] } },
    },
  }, null, 2) + "\n";
  write(legacyAPath, legacyAContent);

  const firstImport = invoke(repoA, "devices", "import");
  assert.equal(firstImport.status, 0, firstImport.stderr);
  const firstResult = JSON.parse(firstImport.stdout);
  assert.deepEqual(firstResult.imported, ["release", "mobile"]);
  assert.deepEqual(firstResult.unchanged, []);
  assert.deepEqual(firstResult.conflicts, []);
  assert.equal(firstResult.defaultsImported, true);
  // Original legacy alibai.config.json is preserved untouched.
  assert.equal(readFileSync(legacyAPath, "utf8"), legacyAContent);

  // Immediately visible and usable in Repo B, linked worktree, and outside any Git repo.
  for (const dir of [repoB, linkedWorktree, outside]) {
    const listed = invoke(dir, "devices");
    assert.equal(listed.status, 0, listed.stderr);
    const data = JSON.parse(listed.stdout);
    assert.equal(data.defaultPreset, "release");
    assert.deepEqual(Object.keys(data.presets).sort(), ["mobile", "release"]);
    assert.deepEqual(data.selection.targets.map(({ target }) => target.id), ["web:375", "web:1440"]);
  }

  // Re-importing identical entries is clean and idempotent.
  const beforeRepeat = readFileSync(configPath, "utf8");
  const repeatImport = invoke(repoA, "devices", "import");
  assert.equal(repeatImport.status, 0, repeatImport.stderr);
  const repeatResult = JSON.parse(repeatImport.stdout);
  assert.deepEqual(repeatResult.imported, []);
  assert.deepEqual(repeatResult.unchanged, ["release", "mobile"]);
  assert.deepEqual(repeatResult.conflicts, []);
  assert.equal(repeatResult.defaultsImported, false);
  assert.equal(readFileSync(configPath, "utf8"), beforeRepeat);

  // Conflict: same name with different content is reported and nothing is overwritten.
  const legacyBPath = join(repoB, "alibai.config.json");
  const legacyBContent = JSON.stringify({
    defaultPreset: "tablet",
    presets: {
      release: { targets: [], web: { widths: [768] } },
      mobile: { targets: [], web: { widths: [390] } },
      tablet: { targets: [], web: { widths: [1024] } },
    },
  }, null, 2) + "\n";
  write(legacyBPath, legacyBContent);
  const conflict = invoke(repoB, "devices", "import");
  assert.equal(conflict.status, 1);
  const conflictResult = JSON.parse(conflict.stdout);
  assert.deepEqual(conflictResult.conflicts, ["release"]);
  assert.deepEqual(conflictResult.unchanged, ["mobile"]);
  assert.deepEqual(conflictResult.imported, []);
  assert.equal(conflictResult.defaultsImported, false);
  assert.match(conflictResult.error, /conflict.*release/i);
  assert.equal(readFileSync(configPath, "utf8"), beforeRepeat);
  assert.equal(readFileSync(legacyBPath, "utf8"), legacyBContent);

  // Explicit --from outside any Git repo imports non-conflicting presets without replacing existing shared defaults.
  const extraPath = join(outside, "legacy-extra.json");
  const extraContent = JSON.stringify({
    defaultPreset: "tablet",
    presets: {
      mobile: { targets: [], web: { widths: [390] } },
      tablet: { targets: [], web: { widths: [1024] } },
    },
  });
  write(extraPath, extraContent);
  const fromImport = invoke(outside, "devices", "import", "--from", extraPath);
  assert.equal(fromImport.status, 0, fromImport.stderr);
  const fromResult = JSON.parse(fromImport.stdout);
  assert.deepEqual(fromResult.imported, ["tablet"]);
  assert.deepEqual(fromResult.unchanged, ["mobile"]);
  assert.deepEqual(fromResult.conflicts, []);
  assert.equal(fromResult.defaultsImported, false);
  assert.equal(readFileSync(extraPath, "utf8"), extraContent);
  const afterExtra = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(afterExtra.defaultPreset, "release");
  assert.deepEqual(Object.keys(afterExtra.presets).sort(), ["mobile", "release", "tablet"]);

  // Error handling for missing source, outside repo without --from, duplicate --from, and invalid JSON.
  for (const [cwd, args, error] of [
    [outside, ["devices", "import"], /Run alibai devices import from a Git working tree or pass --from/],
    [outside, ["devices", "import", "--from", join(outside, "missing.json")], /No legacy config found/],
    [outside, ["devices", "import", "--from", extraPath, "--from", extraPath], /--from can only be specified once/],
  ]) {
    const failed = invoke(cwd, ...args);
    assert.equal(failed.status, 1);
    assert.match(JSON.parse(failed.stderr).error, error);
  }
  const badLegacy = join(outside, "bad.json");
  write(badLegacy, '{"presets":{},"extra":1}');
  const invalidImport = invoke(outside, "devices", "import", "--from", badLegacy);
  assert.equal(invalidImport.status, 1);
  assert.match(JSON.parse(invalidImport.stderr).error, /Invalid presets/);
});

test("explicit device IDs stay pinned to shutdown targets, survive Android AVD boot, and report missing IDs", (t) => {
  const root = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const { targets, iosRuntimes } = simctl();
  const bootedPhone = targets.find(({ id }) => id === "fixture-se");
  const shutdownPhone = { ...bootedPhone, id: "fixture-se-shutdown", booted: false };
  const avdOff = parseAvd("Pixel_Fold", sample("avd-config.ini"));
  const avdOn = { ...avdOff, kind: "android-emulator", id: "emulator-5554", booted: true };

  const discoveryFile = join(root, "discovery-state.json");
  const preload = join(root, "dynamic-discovery.cjs");
  write(preload, `const fs = require("node:fs");
    require(${JSON.stringify(require.resolve("../dist/devices"))}).discoverDevices =
      async () => JSON.parse(fs.readFileSync(${JSON.stringify(discoveryFile)}, "utf8"));`);
  const run = (...args) => {
    const child = spawnSync(process.execPath, ["--require", preload, cli, "devices", "--json", ...args],
      { cwd: root, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  // Two iOS simulators share identical name + OS; one is booted, one is shutdown.
  write(discoveryFile, JSON.stringify({
    targets: [bootedPhone, shutdownPhone, avdOff],
    iosRuntimes,
    androidSystemImages: [{ id: "system-images;android-34;google_apis;arm64-v8a", api: 34, abi: "arm64-v8a" }],
    minimums: { android: 24 },
    notes: [],
  }));
  const saved = run("save", "--name", "pinned", "--target", shutdownPhone.id, "--target", avdOff.id, "--default");
  assert.deepEqual(saved.preset.targets.map(({ id }) => id), ["fixture-se-shutdown", "Pixel_Fold"]);

  // Resolving keeps the exact powered-off simulator and does NOT swap it for the booted duplicate.
  const whileOff = run("--preset", "pinned");
  assert.deepEqual(whileOff.selection.targets.map(({ status, target }) => [status, target.id, target.booted]), [
    ["ok", "fixture-se-shutdown", false],
    ["ok", "Pixel_Fold", false],
  ]);

  // Once the Android AVD boots (id changes to emulator-5554, avd remains Pixel_Fold), it resolves as ok.
  write(discoveryFile, JSON.stringify({
    targets: [bootedPhone, shutdownPhone, avdOn],
    iosRuntimes,
    androidSystemImages: [{ id: "system-images;android-34;google_apis;arm64-v8a", api: 34, abi: "arm64-v8a" }],
    minimums: { android: 24 },
    notes: [],
  }));
  const whileBooted = run("--preset", "pinned");
  assert.deepEqual(whileBooted.selection.targets.map(({ status, target }) => [status, target.id, target.booted]), [
    ["ok", "fixture-se-shutdown", false],
    ["ok", "emulator-5554", true],
  ]);
  // Saving while Android emulator is booted persists the stable AVD name (Pixel_Fold) so it resolves off/on.
  const savedBooted = run("save", "--name", "from-booted", "--target", "emulator-5554");
  assert.equal(savedBooted.preset.targets[0].id, "Pixel_Fold");

  // Legacy preset omitting `id` keeps legacy matching (prefers booted duplicate).
  const legacyRows = resolvePreset({
    targets: [bootedPhone, shutdownPhone], iosRuntimes, androidSystemImages: [], minimums: {}, notes: [],
  }, { targets: [{ platform: "ios", formFactor: "small-phone", device: bootedPhone.device, os: bootedPhone.os }] });
  assert.equal(legacyRows[0].status, "ok");
  assert.equal(legacyRows[0].target.id, bootedPhone.id);

  // When saved ID is deleted from machine, fallback is marked substituted with a clear reason (never ok).
  write(discoveryFile, JSON.stringify({
    targets: [bootedPhone],
    iosRuntimes,
    androidSystemImages: [],
    minimums: {},
    notes: [],
  }));
  const afterDelete = run("--preset", "pinned");
  assert.equal(afterDelete.selection.targets[0].status, "substituted");
  assert.equal(afterDelete.selection.targets[0].target.id, bootedPhone.id);
  assert.match(afterDelete.selection.targets[0].reason, /Saved target "fixture-se-shutdown" was not found on this machine/);
  assert.equal(afterDelete.selection.targets[1].status, "missing");
  assert.match(afterDelete.selection.targets[1].reason, /Saved target "Pixel_Fold" was not found on this machine/);

  // When saved ID is installed but incompatible with project minimum, reports incompatibility clearly.
  write(discoveryFile, JSON.stringify({
    targets: [avdOff],
    iosRuntimes: [],
    androidSystemImages: [],
    minimums: { android: 35 },
    notes: [],
  }));
  const incompatible = run("--preset", "from-booted");
  assert.equal(incompatible.selection.targets[0].status, "missing");
  assert.match(incompatible.selection.targets[0].reason, /Saved target "Pixel_Fold" is unavailable or incompatible/);
  assert.equal(existsSync(configPath), true);
});

test("effective-name collision protection blocks shadowing legacy presets without --force and preserves both configs", async (t) => {
  const repoA = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const legacyPath = join(repoA, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "release",
    presets: { release: { targets: [], web: { widths: [375] } } },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  // CLI save without --force rejects collision against legacy preset and touches neither file.
  const blocked = spawnSync(process.execPath,
    [cli, "devices", "save", "--name", "release", "--web-width", "1440", "--json"],
    { cwd: repoA, env, encoding: "utf8" });
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, "");
  assert.match(JSON.parse(blocked.stderr).error, /already exists.*--force/);
  assert.equal(existsSync(configPath), false);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Interactive pick callback also sees legacy preset and aborts untouched when declined.
  const seen = [];
  const declined = await changeConfig(
    { action: "save", name: "release", preset: { targets: [], web: { widths: [1440] } } },
    async (existing) => { seen.push(existing); return false; },
    repoA,
  );
  assert.equal(declined, null);
  assert.deepEqual(seen, [{ targets: [], web: { widths: [375] } }]);
  assert.equal(existsSync(configPath), false);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Explicit --force saves override to shared config while preserving legacy alibai.config.json untouched.
  const forced = spawnSync(process.execPath,
    [cli, "devices", "save", "--name", "release", "--web-width", "1440", "--force", "--json"],
    { cwd: repoA, env, encoding: "utf8" });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);
  assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).presets.release, { targets: [], web: { widths: [1440] } });
});

test("devices import merges missing app and web defaults independently across scopes", (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const run = (cwd, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  // Shared already has an app default, but no web default.
  write(configPath, JSON.stringify({
    defaultPresets: { app: "shared-app" },
    presets: {
      "shared-app": {
        targets: [{ platform: "ios", formFactor: "small-phone", device: "iPhone SE", os: "latest" }],
      },
    },
  }));
  // Legacy defines both app and web defaults.
  const legacyAPath = join(repoA, "alibai.config.json");
  const legacyAContent = JSON.stringify({
    defaultPresets: { app: "legacy-app", web: "legacy-web" },
    presets: {
      "legacy-app": { targets: [{ platform: "ios", formFactor: "tablet", device: "iPad mini", os: "latest" }] },
      "legacy-web": { targets: [], web: { widths: [375, 1440] } },
    },
  }, null, 2) + "\n";
  write(legacyAPath, legacyAContent);

  const imported = run(repoA, "devices", "import");
  assert.deepEqual(imported.imported.sort(), ["legacy-app", "legacy-web"]);
  assert.equal(imported.defaultsImported, true);
  assert.equal(readFileSync(legacyAPath, "utf8"), legacyAContent);

  const saved = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(saved.defaultPresets, { app: "shared-app", web: "legacy-web" });
  // Repo B (no legacy file) immediately uses both defaults.
  const fromRepoB = run(repoB, "devices");
  assert.deepEqual(fromRepoB.defaultPresets, { app: "shared-app", web: "legacy-web" });
  assert.deepEqual(fromRepoB.selection.presets, { app: "shared-app", web: "legacy-web" });
  assert.deepEqual(
    fromRepoB.selection.targets.filter(({ requested }) => requested.platform === "web").map(({ target }) => target.id),
    ["web:375", "web:1440"],
  );

  // Reverse scope: shared has web default only, legacy has shared defaultPreset -> imports missing app default only.
  const { configPath: configPath2, env: env2 } = isolatedConfig(t, "shared-web-only");
  const run2 = (cwd, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env: env2, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  write(configPath2, JSON.stringify({
    defaultPresets: { web: "shared-web" },
    presets: { "shared-web": { targets: [], web: { widths: [1280] } } },
  }));
  write(join(repoB, "alibai.config.json"), JSON.stringify({
    defaultPreset: "legacy-both",
    presets: {
      "legacy-both": {
        targets: [{ platform: "ios", formFactor: "small-phone", device: "iPhone SE", os: "latest" }],
        web: { widths: [375] },
      },
    },
  }));
  const imported2 = run2(repoB, "devices", "import");
  assert.equal(imported2.defaultsImported, true);
  assert.deepEqual(JSON.parse(readFileSync(configPath2, "utf8")).defaultPresets, { app: "legacy-both", web: "shared-web" });
  // Re-running import is idempotent.
  assert.equal(run2(repoB, "devices", "import").defaultsImported, false);
});

test("viewer GET/PUT aligns with CLI effective presets before import and protects legacy configs", async (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const { configPath, env } = isolatedConfig(t);
  const legacyPath = join(repoA, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "legacy-default",
    presets: {
      "legacy-default": { targets: [], web: { widths: [375] } },
      "legacy-extra": { targets: [], web: { widths: [768] } },
    },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  const cliState = JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd: repoA, env, encoding: "utf8" }));
  const viewerA = await startViewer(repoA);
  const viewerB = await startViewer(repoB);
  t.after(() => Promise.all([
    new Promise((resolve) => viewerA.server.close(resolve)),
    new Promise((resolve) => viewerB.server.close(resolve)),
  ]));

  const initialA = await (await fetch(viewerA.url + "api/devices")).json();
  assert.deepEqual(initialA.presets, cliState.presets);
  assert.equal(initialA.defaultPreset, cliState.defaultPreset);
  assert.equal(initialA.revision, cliState.revision);

  let revision = initialA.revision;
  const put = async (value) => {
    const response = await fetch(viewerA.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
      body: JSON.stringify(value),
    });
    if (response.ok) ({ revision } = await response.clone().json());
    return response;
  };

  // Creating a new preset with the same name as a legacy preset is rejected with 409, leaving both configs untouched.
  assert.equal((await put({
    action: "save", name: "legacy-default", preset: { targets: [], web: { widths: [1440] } }, createOnly: true,
  })).status, 409);
  assert.equal(existsSync(configPath), false);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Creating a distinct preset writes only to shared config and preserves legacy presets in the effective response.
  const createdRes = await put({
    action: "save", name: "viewer-new", preset: { targets: [], web: { widths: [1024] } }, createOnly: true,
  });
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.deepEqual(Object.keys(created.presets).sort(), ["legacy-default", "legacy-extra", "viewer-new"]);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Renaming onto an existing legacy preset name is also rejected with 409.
  assert.equal((await put({ action: "rename", name: "viewer-new", newName: "legacy-extra" })).status, 409);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Editing or setting default on a legacy-only preset writes a standalone valid shared config without mutating legacy.
  const editedRes = await put({
    action: "save", screen: "web", name: "legacy-default", preset: { targets: [], web: { widths: [375, 1440] } },
  });
  assert.equal(editedRes.status, 200);
  const defaultedRes = await put({ action: "set-default", screen: "web", name: "legacy-extra" });
  assert.equal(defaultedRes.status, 200);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Repo B (no legacy file) sees all shared writes and the newly set web default cleanly.
  const fromB = await (await fetch(viewerB.url + "api/devices")).json();
  assert.deepEqual(fromB.presets["legacy-default"], { targets: [], web: { widths: [375, 1440] } });
  assert.deepEqual(fromB.presets["legacy-extra"], { targets: [], web: { widths: [768] } });
  assert.deepEqual(fromB.presets["viewer-new"], { targets: [], web: { widths: [1024] } });
  assert.deepEqual(fromB.defaultPresets, { web: "legacy-extra" });
});

test("legacy-only rename, delete, and default clear work before import without mutating legacy or resurrecting", async (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const { env } = isolatedConfig(t);
  const legacyPath = join(repoA, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375] } },
      mobile: { targets: [], web: { widths: [390] } },
    },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  const cliDevices = (cwd) => JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd, env, encoding: "utf8" }));
  // Pre-import legacy presets are visible only in that worktree, not in other repos.
  assert.deepEqual(Object.keys(cliDevices(repoA).presets).sort(), ["mobile", "release"]);
  assert.deepEqual(cliDevices(repoB).presets, {});

  const viewerA = await startViewer(repoA);
  const viewerB = await startViewer(repoB);
  t.after(() => Promise.all([
    new Promise((resolve) => viewerA.server.close(resolve)),
    new Promise((resolve) => viewerB.server.close(resolve)),
  ]));

  let { revision } = await (await fetch(viewerA.url + "api/devices")).json();
  const putA = async (value) => {
    const response = await fetch(viewerA.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
      body: JSON.stringify(value),
    });
    if (response.ok) ({ revision } = await response.clone().json());
    return response;
  };

  // Non-conflicting rename (without screen) on legacy-only preset succeeds (200), moves default, and does not resurrect "release".
  const renamedRes = await putA({ action: "rename", name: "release", newName: "prod" });
  assert.equal(renamedRes.status, 200);
  const renamed = await renamedRes.json();
  assert.deepEqual(Object.keys(renamed.presets).sort(), ["mobile", "prod"]);
  assert.equal(renamed.defaultPreset, "prod");
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // Subsequent GET and CLI reads in Repo A keep "prod" + "mobile" without resurrecting "release".
  const afterRenameViewer = await (await fetch(viewerA.url + "api/devices")).json();
  const afterRenameCli = cliDevices(repoA);
  assert.deepEqual(Object.keys(afterRenameViewer.presets).sort(), ["mobile", "prod"]);
  assert.deepEqual(Object.keys(afterRenameCli.presets).sort(), ["mobile", "prod"]);
  assert.equal(afterRenameViewer.defaultPreset, "prod");
  assert.equal(afterRenameCli.defaultPreset, "prod");
  // Repo B sees promoted "prod" immediately, still without unimported "mobile".
  assert.deepEqual(Object.keys((await (await fetch(viewerB.url + "api/devices")).json()).presets), ["prod"]);

  // Conflicting rename onto another legacy preset still returns 409 and preserves everything.
  assert.equal((await putA({ action: "rename", name: "prod", newName: "mobile" })).status, 409);

  // Delete (without screen) on legacy-only "mobile" succeeds (200), does not resurrect, and preserves "prod" + legacy file.
  const deletedRes = await putA({ action: "delete", name: "mobile" });
  assert.equal(deletedRes.status, 200);
  const deleted = await deletedRes.json();
  assert.deepEqual(Object.keys(deleted.presets), ["prod"]);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);
  assert.deepEqual(Object.keys((await (await fetch(viewerA.url + "api/devices")).json()).presets), ["prod"]);
  assert.deepEqual(Object.keys(cliDevices(repoA).presets), ["prod"]);
  // Deleting an already-deleted legacy preset returns 404.
  assert.equal((await putA({ action: "delete", name: "mobile" })).status, 404);

  // Clearing default before import does not resurrect the legacy defaultPreset.
  const { configPath: clearConfigPath, env: clearEnv } = isolatedConfig(t, "pre-import-clear");
  const repoC = repository(t);
  const legacyCPath = join(repoC, "alibai.config.json");
  const legacyCContent = JSON.stringify({
    defaultPreset: "release",
    presets: { release: { targets: [], web: { widths: [375] } }, other: { targets: [], web: { widths: [768] } } },
  });
  write(legacyCPath, legacyCContent);
  const viewerC = await startViewer(repoC);
  t.after(() => new Promise((resolve) => viewerC.server.close(resolve)));
  const initC = await (await fetch(viewerC.url + "api/devices")).json();
  assert.equal(initC.defaultPreset, "release");
  const clearRes = await fetch(viewerC.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${initC.revision}"` },
    body: JSON.stringify({ action: "set-default", name: null }),
  });
  assert.equal(clearRes.status, 200);
  const clearedC = await (await fetch(viewerC.url + "api/devices")).json();
  assert.equal(clearedC.defaultPreset, undefined);
  assert.equal(clearedC.defaultPresets, undefined);
  assert.deepEqual(Object.keys(clearedC.presets).sort(), ["other", "release"]);
  const clearedCli = JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd: repoC, env: clearEnv, encoding: "utf8" }));
  assert.equal(clearedCli.defaultPreset, undefined);
  assert.deepEqual(Object.keys(clearedCli.presets).sort(), ["other", "release"]);
  assert.equal(readFileSync(legacyCPath, "utf8"), legacyCContent);
  assert.equal(existsSync(clearConfigPath), true);
});

test("post-import rename, delete, and clear-default never resurrect presets or defaults from untouched legacy config", async (t) => {
  const repoA = repository(t);
  const repoB = repository(t);
  const { env } = isolatedConfig(t);
  const legacyPath = join(repoA, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375, 1440] } },
      keeper: { targets: [], web: { widths: [768] } },
    },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  const cliRun = (cwd, ...args) => {
    const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd, env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  // Explicit one-time import preserves legacy file byte-for-byte.
  const imported = cliRun(repoA, "devices", "import");
  assert.deepEqual(imported.imported.sort(), ["keeper", "release"]);
  assert.equal(imported.defaultsImported, true);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  const viewerA = await startViewer(repoA);
  const viewerB = await startViewer(repoB);
  t.after(() => Promise.all([
    new Promise((resolve) => viewerA.server.close(resolve)),
    new Promise((resolve) => viewerB.server.close(resolve)),
  ]));

  let { revision } = await (await fetch(viewerA.url + "api/devices")).json();
  const putA = async (value) => {
    const response = await fetch(viewerA.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
      body: JSON.stringify(value),
    });
    if (response.ok) ({ revision } = await response.clone().json());
    return response;
  };

  // 1. Post-import rename: "release" -> "prod" does NOT resurrect "release" in Viewer or CLI.
  assert.equal((await putA({ action: "rename", name: "release", newName: "prod" })).status, 200);
  for (const [label, state] of [
    ["viewerA", await (await fetch(viewerA.url + "api/devices")).json()],
    ["viewerB", await (await fetch(viewerB.url + "api/devices")).json()],
    ["cliA", cliRun(repoA, "devices")],
    ["cliB", cliRun(repoB, "devices")],
  ]) {
    assert.deepEqual(Object.keys(state.presets).sort(), ["keeper", "prod"], label);
    assert.equal(state.defaultPreset, "prod", label);
  }

  // 2. Post-import clear default: does NOT resurrect legacy defaultPreset "release".
  assert.equal((await putA({ action: "set-default", name: null })).status, 200);
  for (const state of [
    await (await fetch(viewerA.url + "api/devices")).json(),
    cliRun(repoA, "devices"),
    cliRun(repoB, "devices"),
  ]) {
    assert.equal(state.defaultPreset, undefined);
    assert.equal(state.defaultPresets, undefined);
    assert.deepEqual(Object.keys(state.presets).sort(), ["keeper", "prod"]);
  }

  // 3. Post-import delete: deleting "prod" leaves only "keeper"; neither "prod" nor "release" resurrects.
  assert.equal((await putA({ action: "delete", name: "prod" })).status, 200);
  for (const state of [
    await (await fetch(viewerA.url + "api/devices")).json(),
    await (await fetch(viewerB.url + "api/devices")).json(),
    cliRun(repoA, "devices"),
    cliRun(repoB, "devices"),
  ]) {
    assert.deepEqual(Object.keys(state.presets), ["keeper"]);
    assert.equal(state.defaultPreset, undefined);
  }
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // 4. Direct post-import delete of an imported default preset (without renaming first) never resurrects preset or default.
  const { env: env2 } = isolatedConfig(t, "post-import-direct-delete");
  const repoD = repository(t);
  const legacyDPath = join(repoD, "alibai.config.json");
  write(legacyDPath, legacyContent);
  const imp2 = spawnSync(process.execPath, [cli, "devices", "import", "--json"], { cwd: repoD, env: env2, encoding: "utf8" });
  assert.equal(imp2.status, 0, imp2.stderr);
  const viewerD = await startViewer(repoD);
  t.after(() => new Promise((resolve) => viewerD.server.close(resolve)));
  const stateD = await (await fetch(viewerD.url + "api/devices")).json();
  const delD = await fetch(viewerD.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${stateD.revision}"` },
    body: JSON.stringify({ action: "delete", name: "release" }),
  });
  assert.equal(delD.status, 200);
  const afterDelViewer = await (await fetch(viewerD.url + "api/devices")).json();
  const afterDelCli = JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd: repoD, env: env2, encoding: "utf8" }));
  assert.deepEqual(Object.keys(afterDelViewer.presets), ["keeper"]);
  assert.deepEqual(Object.keys(afterDelCli.presets), ["keeper"]);
  assert.equal(afterDelViewer.defaultPreset, undefined);
  assert.equal(afterDelCli.defaultPreset, undefined);
  assert.equal(readFileSync(legacyDPath, "utf8"), legacyContent);
});

test("re-import preserves pre-import clears, post-import deletes/renames/edits, imports new entries, and leaks no internal state", async (t) => {
  const legacyFixture = JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375, 1440] } },
      keeper: { targets: [], web: { widths: [768] } },
    },
  }, null, 2) + "\n";

  // 1. Pre-import clear default -> import keeps default cleared and imports presets cleanly.
  {
    const repo = repository(t);
    const { configDir, configPath, env } = isolatedConfig(t, "reimport-clear");
    const legacyPath = join(repo, "alibai.config.json");
    write(legacyPath, legacyFixture);
    const viewer = await startViewer(repo);
    t.after(() => new Promise((resolve) => viewer.server.close(resolve)));
    const init = await (await fetch(viewer.url + "api/devices")).json();
    assert.equal(Object.hasOwn(init, "legacyState"), false);
    const cleared = await fetch(viewer.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${init.revision}"` },
      body: JSON.stringify({ action: "set-default", name: null }),
    });
    assert.equal(cleared.status, 200);
    const clearedBody = await cleared.json();
    assert.equal(Object.hasOwn(clearedBody, "legacyState"), false);
    assert.equal(existsSync(join(configDir, "legacy-state.json")), false);

    const imp = spawnSync(process.execPath, [cli, "devices", "import", "--json"], { cwd: repo, env, encoding: "utf8" });
    assert.equal(imp.status, 0, imp.stderr);
    const impData = JSON.parse(imp.stdout);
    assert.deepEqual(impData.imported.sort(), ["keeper", "release"]);
    assert.equal(impData.defaultsImported, false);
    const afterCli = JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd: repo, env, encoding: "utf8" }));
    const afterViewer = await (await fetch(viewer.url + "api/devices")).json();
    assert.equal(afterCli.defaultPreset, undefined);
    assert.equal(afterViewer.defaultPreset, undefined);
    assert.equal(Object.hasOwn(afterCli, "legacyState"), false);
    assert.equal(Object.hasOwn(afterViewer, "legacyState"), false);
    assert.equal(readFileSync(legacyPath, "utf8"), legacyFixture);
    assert.equal(existsSync(join(configDir, "legacy-state.json")), false);
    assert.equal(existsSync(configPath), true);
  }

  // 2. Import -> delete preset -> re-import same file stays idempotent with zero resurrection, then new legacy entry imports cleanly.
  {
    const repo = repository(t);
    const { configDir, configPath, env } = isolatedConfig(t, "reimport-delete");
    const legacyPath = join(repo, "alibai.config.json");
    write(legacyPath, legacyFixture);
    const cliRun = (...args) => {
      const child = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: repo, env, encoding: "utf8" });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout);
    };
    cliRun("devices", "import");
    const viewer = await startViewer(repo);
    t.after(() => new Promise((resolve) => viewer.server.close(resolve)));
    const st = await (await fetch(viewer.url + "api/devices")).json();
    assert.equal((await fetch(viewer.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${st.revision}"` },
      body: JSON.stringify({ action: "delete", name: "release" }),
    })).status, 200);

    const beforeReimport = readFileSync(configPath, "utf8");
    const reimport = cliRun("devices", "import");
    assert.deepEqual(reimport.imported, []);
    assert.deepEqual(reimport.unchanged, ["keeper"]);
    assert.deepEqual(reimport.conflicts, []);
    assert.equal(reimport.defaultsImported, false);
    assert.equal(readFileSync(configPath, "utf8"), beforeReimport);
    assert.equal(readFileSync(legacyPath, "utf8"), legacyFixture);
    assert.deepEqual(Object.keys(cliRun("devices").presets), ["keeper"]);
    assert.equal(cliRun("devices").defaultPreset, undefined);

    // Edit "keeper" in shared config, then re-import unchanged legacy file -> clean no-op without bogus conflict.
    cliRun("devices", "save", "--name", "keeper", "--web-width", "1024", "--force");
    const reimportAfterEdit = cliRun("devices", "import");
    assert.deepEqual(reimportAfterEdit.conflicts, []);
    assert.deepEqual(cliRun("devices").presets.keeper, { targets: [], web: { widths: [1024] } });

    // Adding a brand-new preset to the legacy file imports only the new preset while keeping deleted/edited entries intact.
    write(legacyPath, JSON.stringify({
      defaultPreset: "release",
      presets: {
        release: { targets: [], web: { widths: [375, 1440] } },
        keeper: { targets: [], web: { widths: [768] } },
        tablet: { targets: [], web: { widths: [834] } },
      },
    }));
    const withNew = cliRun("devices", "import");
    assert.deepEqual(withNew.imported, ["tablet"]);
    assert.deepEqual(withNew.conflicts, []);
    assert.deepEqual(Object.keys(cliRun("devices").presets).sort(), ["keeper", "tablet"]);
    assert.deepEqual(cliRun("devices").presets.keeper, { targets: [], web: { widths: [1024] } });
    assert.equal(cliRun("devices").defaultPreset, undefined);
    assert.equal(existsSync(join(configDir, "legacy-state.json")), false);
  }

  // 3. Pre-import rename -> import -> re-import AND post-import rename -> re-import never resurrect old name.
  {
    const repoPre = repository(t);
    const { env: envPre } = isolatedConfig(t, "reimport-pre-rename");
    const legacyPrePath = join(repoPre, "alibai.config.json");
    write(legacyPrePath, legacyFixture);
    const viewerPre = await startViewer(repoPre);
    t.after(() => new Promise((resolve) => viewerPre.server.close(resolve)));
    const initPre = await (await fetch(viewerPre.url + "api/devices")).json();
    assert.equal((await fetch(viewerPre.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${initPre.revision}"` },
      body: JSON.stringify({ action: "rename", name: "release", newName: "prod" }),
    })).status, 200);
    const impPre = JSON.parse(execFileSync(process.execPath, [cli, "devices", "import", "--json"], { cwd: repoPre, env: envPre, encoding: "utf8" }));
    assert.deepEqual(impPre.imported, ["keeper"]);
    assert.deepEqual(impPre.conflicts, []);
    assert.equal(impPre.defaultsImported, false);
    const statePre = JSON.parse(execFileSync(process.execPath, [cli, "devices", "--json"], { cwd: repoPre, env: envPre, encoding: "utf8" }));
    assert.deepEqual(Object.keys(statePre.presets).sort(), ["keeper", "prod"]);
    assert.equal(statePre.defaultPreset, "prod");
    assert.equal(readFileSync(legacyPrePath, "utf8"), legacyFixture);

    const repoPost = repository(t);
    const { configPath: postConfigPath, env: envPost } = isolatedConfig(t, "reimport-post-rename");
    const legacyPostPath = join(repoPost, "alibai.config.json");
    write(legacyPostPath, legacyFixture);
    execFileSync(process.execPath, [cli, "devices", "import", "--json"], { cwd: repoPost, env: envPost, encoding: "utf8" });
    const viewerPost = await startViewer(repoPost);
    t.after(() => new Promise((resolve) => viewerPost.server.close(resolve)));
    const initPost = await (await fetch(viewerPost.url + "api/devices")).json();
    assert.equal((await fetch(viewerPost.url + "api/devices", {
      method: "PUT",
      headers: { "Content-Type": "application/json", "If-Match": `"${initPost.revision}"` },
      body: JSON.stringify({ action: "rename", name: "release", newName: "prod" }),
    })).status, 200);
    const beforePostReimport = readFileSync(postConfigPath, "utf8");
    const reimpPost = JSON.parse(execFileSync(process.execPath, [cli, "devices", "import", "--json"], { cwd: repoPost, env: envPost, encoding: "utf8" }));
    assert.deepEqual(reimpPost.imported, []);
    assert.deepEqual(reimpPost.unchanged, ["keeper"]);
    assert.deepEqual(reimpPost.conflicts, []);
    assert.equal(readFileSync(postConfigPath, "utf8"), beforePostReimport);
    assert.deepEqual(Object.keys((await (await fetch(viewerPost.url + "api/devices")).json()).presets).sort(), ["keeper", "prod"]);
    assert.equal(readFileSync(legacyPostPath, "utf8"), legacyFixture);
  }
});

test("single atomic snapshot prevents torn reads under concurrency and preserves prior snapshot on EIO failure", async (t) => {
  const repo = repository(t);
  const { configDir, configPath, env } = isolatedConfig(t, "atomic-snapshot");
  const legacyPath = join(repo, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "release",
    presets: {
      release: { targets: [], web: { widths: [375] } },
      mobile: { targets: [], web: { widths: [390] } },
    },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  // 1. Existing shared config.json without legacyState loads cleanly; invalid legacyState is rejected strictly.
  const plainShared = JSON.stringify({ presets: { existing: { targets: [], web: { widths: [1280] } } } }, null, 2) + "\n";
  write(configPath, plainShared);
  assert.deepEqual((await readConfig()).config, { presets: { existing: { targets: [], web: { widths: [1280] } } } });

  // 2. Injected EIO during rename preserves prior config.json 100% intact with zero partial state or sidecars.
  const faultPreload = join(repo, "eio-rename.cjs");
  write(faultPreload, `
    const fsp = require("node:fs/promises");
    const origRename = fsp.rename.bind(fsp);
    fsp.rename = async (oldPath, newPath) => {
      if (String(newPath).endsWith("config.json")) {
        const err = new Error("EIO: injected disk error");
        err.code = "EIO";
        throw err;
      }
      return origRename(oldPath, newPath);
    };
  `);
  const failedImport = spawnSync(process.execPath, ["--require", faultPreload, cli, "devices", "import", "--json"],
    { cwd: repo, env, encoding: "utf8" });
  assert.equal(failedImport.status, 1);
  assert.match(JSON.parse(failedImport.stderr).error, /EIO: injected disk error/);
  assert.equal(readFileSync(configPath, "utf8"), plainShared);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);
  assert.equal(existsSync(join(configDir, "legacy-state.json")), false);

  // 3. Concurrent reader polls during legacy rename never observe torn state (never both "release" and "prod").
  const viewer = await startViewer(repo);
  t.after(() => new Promise((resolve) => viewer.server.close(resolve)));
  const before = await (await fetch(viewer.url + "api/devices")).json();
  const observed = [];
  let writing = true;
  const readerLoop = (async () => {
    while (writing) {
      const snap = await (await fetch(viewer.url + "api/devices")).json();
      observed.push(Object.keys(snap.presets).sort());
      assert.equal(Object.hasOwn(snap, "legacyState"), false);
    }
  })();
  const renameRes = await fetch(viewer.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${before.revision}"` },
    body: JSON.stringify({ action: "rename", name: "release", newName: "prod" }),
  });
  assert.equal(renameRes.status, 200);
  writing = false;
  await readerLoop;
  assert.ok(observed.length >= 1);
  for (const names of observed) {
    assert.equal(names.includes("release") && names.includes("prod"), false, `torn state observed: ${JSON.stringify(names)}`);
  }
  assert.equal(existsSync(join(configDir, "legacy-state.json")), false);
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);

  // 4. Corrupt legacyState inside config.json is rejected strictly.
  write(configPath, '{"presets":{},"legacyState":"invalid"}');
  await assert.rejects(readConfig(), /Invalid presets/);
});

test("atomic rename with preset content and defaultScopes preserves original preset on collision or invalid payload", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "alibai-atomic-rename-"));
  const configDir = mkdtempSync(join(tmpdir(), "alibai-atomic-rename-cfg-"));
  const prevConfigDir = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfigDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  });

  const configPath = join(configDir, "config.json");
  write(configPath, JSON.stringify({
    presets: {
      alpha: { targets: [], web: { widths: [390, 1280] } },
      existing: { targets: [], web: { widths: [768] } },
    },
    defaultPresets: { web: "alpha" },
  }, null, 2));

  const viewer = await startViewer(repo);
  t.after(() => new Promise((resolve) => viewer.server.close(resolve)));
  const put = async (payload, revision) => fetch(viewer.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
    body: JSON.stringify(payload),
  });

  const initial = await (await fetch(viewer.url + "api/devices")).json();

  // 1. Collision with existing name rejects (409) and preserves original alpha + existing untouched on disk.
  const collision = await put({
    action: "rename",
    name: "alpha",
    newName: "existing",
    preset: { targets: [], web: { widths: [375, 1440] } },
    defaultScopes: { web: false },
  }, initial.revision);
  assert.equal(collision.status, 409);
  const afterCollision = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(afterCollision.presets.alpha, { targets: [], web: { widths: [390, 1280] } });
  assert.deepEqual(afterCollision.presets.existing, { targets: [], web: { widths: [768] } });
  assert.deepEqual(afterCollision.defaultPresets, { web: "alpha" });

  // 2. Invalid preset payload rejects (400) and preserves original alpha untouched on disk.
  const invalid = await put({
    action: "rename",
    name: "alpha",
    newName: "beta-invalid",
    preset: { targets: [], web: { widths: [-1] } },
  }, initial.revision);
  assert.equal(invalid.status, 400);
  const afterInvalid = JSON.parse(readFileSync(configPath, "utf8"));
  assert.deepEqual(Object.keys(afterInvalid.presets).sort(), ["alpha", "existing"]);
  assert.deepEqual(afterInvalid.presets.alpha, { targets: [], web: { widths: [390, 1280] } });

  // 3. Valid atomic rename + content edit + defaultScopes succeeds in a single PUT.
  const okRes = await put({
    action: "rename",
    name: "alpha",
    newName: "beta",
    preset: { targets: [], web: { widths: [375, 768, 1440] } },
    defaultScopes: { app: true, web: false },
  }, initial.revision);
  assert.equal(okRes.status, 200);
  const afterOk = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(Object.hasOwn(afterOk.presets, "alpha"), false);
  assert.deepEqual(afterOk.presets.beta, { targets: [], web: { widths: [375, 768, 1440] } });
  assert.deepEqual(afterOk.defaultPresets, { app: "beta" });
});

test("editing or renaming shared preset alpha with defaultScopes.web=false preserves unrelated legacy web default beta", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "alibai-legacy-web-default-"));
  const configDir = mkdtempSync(join(tmpdir(), "alibai-legacy-web-default-cfg-"));
  const prevConfigDir = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevConfigDir === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfigDir;
    rmSync(repo, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  });

  const legacyPath = join(repo, "alibai.config.json");
  const legacyContent = JSON.stringify({
    presets: {
      beta: { targets: [], web: { widths: [768] } },
    },
    defaultPresets: { web: "beta" },
  }, null, 2) + "\n";
  write(legacyPath, legacyContent);

  const configPath = join(configDir, "config.json");
  write(configPath, JSON.stringify({
    presets: {
      alpha: { targets: [], web: { widths: [390, 1280] } },
    },
  }, null, 2));

  const viewer = await startViewer(repo);
  t.after(() => new Promise((resolve) => viewer.server.close(resolve)));
  const put = async (payload, revision) => fetch(viewer.url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
    body: JSON.stringify(payload),
  });

  const initial = await (await fetch(viewer.url + "api/devices")).json();
  assert.deepEqual(initial.defaultPresets, { web: "beta" });

  // 1. Failed rename+edit (collision with legacy beta) preserves original alpha and legacy web default beta.
  const collisionRes = await put({
    action: "rename",
    name: "alpha",
    newName: "beta",
    preset: { targets: [], web: { widths: [375, 1440] } },
    defaultScopes: { app: true, web: false },
  }, initial.revision);
  assert.equal(collisionRes.status, 409);
  const afterCollision = await (await fetch(viewer.url + "api/devices")).json();
  assert.deepEqual(afterCollision.presets.alpha, { targets: [], web: { widths: [390, 1280] } });
  assert.deepEqual(afterCollision.defaultPresets, { web: "beta" });

  // 2. Atomic rename+edit of alpha with defaultScopes.web=false MUST preserve unrelated legacy web default beta.
  const renameRes = await put({
    action: "rename",
    name: "alpha",
    newName: "alpha-v2",
    preset: { targets: [], web: { widths: [375, 1440] } },
    defaultScopes: { app: true, web: false },
  }, afterCollision.revision);
  assert.equal(renameRes.status, 200);
  const afterRename = await renameRes.json();
  assert.equal(Object.hasOwn(afterRename.presets, "alpha"), false);
  assert.deepEqual(afterRename.presets["alpha-v2"], { targets: [], web: { widths: [375, 1440] } });
  assert.deepEqual(afterRename.defaultPresets, { app: "alpha-v2", web: "beta" });
  const reloadedAfterRename = await (await fetch(viewer.url + "api/devices")).json();
  assert.deepEqual(reloadedAfterRename.defaultPresets, { app: "alpha-v2", web: "beta" });

  // 3. Saving alpha-v2 in-place with defaultScopes.web=false also preserves unrelated legacy web default beta.
  const saveAlphaRes = await put({
    action: "save",
    name: "alpha-v2",
    preset: { targets: [], web: { widths: [375, 1280] } },
    defaultScopes: { web: false },
  }, afterRename.revision);
  assert.equal(saveAlphaRes.status, 200);
  const afterSaveAlpha = await saveAlphaRes.json();
  assert.deepEqual(afterSaveAlpha.defaultPresets, { app: "alpha-v2", web: "beta" });

  // 4. Editing beta itself (the actual owner of web default) with defaultScopes.web=false unsets web default while keeping app default.
  const unsetBetaRes = await put({
    action: "save",
    name: "beta",
    preset: { targets: [], web: { widths: [768, 1024] } },
    defaultScopes: { web: false },
  }, afterSaveAlpha.revision);
  assert.equal(unsetBetaRes.status, 200);
  const afterUnset = await unsetBetaRes.json();
  assert.deepEqual(afterUnset.presets.beta, { targets: [], web: { widths: [768, 1024] } });
  assert.deepEqual(afterUnset.defaultPresets, { app: "alpha-v2" });
  assert.equal(readFileSync(legacyPath, "utf8"), legacyContent);
});
