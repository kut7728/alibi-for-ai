const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");

const { saveCapture } = require("../dist/capture");
const { RunStore } = require("../dist/store");
const { hasPngFigmaMetadata, normalizeScreenKey, targetsCompatible } = require("../dist/visual-evidence");

const cli = join(__dirname, "../dist/cli.js");

function repo(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "alibai-visual-data-"));
  const previousData = process.env.ALIBAI_DATA_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  const cwd = mkdtempSync(join(tmpdir(), "alibai-visual-guard-"));
  t.after(() => {
    if (previousData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = previousData;
    rmSync(cwd, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });
  git(cwd, "init", "--initial-branch=main");
  return cwd;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commit(cwd, message) {
  git(cwd, "-c", "user.email=test@example.com", "-c", "user.name=Test",
    "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function invoke(cwd, ...args) {
  return spawnSync(process.execPath, [cli, "--json", ...args], { cwd, encoding: "utf8" });
}

function run(cwd, ...args) {
  const child = invoke(cwd, ...args);
  assert.equal(child.status, 0, child.stderr);
  return { data: JSON.parse(child.stdout), stderr: child.stderr };
}

function fail(cwd, args, pattern) {
  const child = invoke(cwd, ...args);
  assert.equal(child.status, 1, `Expected exit 1, got ${child.status}. stdout=${child.stdout} stderr=${child.stderr}`);
  assert.equal(child.stdout, "");
  const { error } = JSON.parse(child.stderr);
  assert.match(error, pattern);
  return error;
}

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function pngBuffer(width, height, { idatByte = 0, textChunk } = {}) {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const chunk = (type, data) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, "ascii");
    return Buffer.concat([header, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const chunks = [sig, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([idatByte]))];
  if (textChunk) chunks.push(chunk(textChunk.type ?? "tEXt", Buffer.from(textChunk.data, "utf8")));
  chunks.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

test("visual-evidence helpers normalize screen keys, match targets, and detect PNG Figma metadata", () => {
  assert.equal(normalizeScreenKey("home-screen"), "home-screen");
  assert.equal(normalizeScreenKey("Home Screen"), "home-screen");
  assert.equal(normalizeScreenKey("  home_screen  "), "home-screen");
  assert.equal(normalizeScreenKey("--Home__Screen--"), "home-screen");

  // Web targets match by normalized width when both are present.
  assert.equal(targetsCompatible("web", { viewport: "375x812" }, { viewport: "375px" }), true);
  assert.equal(targetsCompatible("web", { viewport: "375x812" }, { viewport: "1440x900" }), false);
  assert.equal(targetsCompatible("web", { viewport: "375x812" }, {}), true);

  // App targets match by device/OS, falling back to viewport only when neither specifies device/OS.
  assert.equal(targetsCompatible("flutter", { device: "iPhone 16", os: "iOS 18" }, { device: "iPhone 16", os: "iOS 18" }), true);
  assert.equal(targetsCompatible("flutter", { device: "iPhone 16" }, { device: "Pixel 8" }), false);
  assert.equal(targetsCompatible("ios", { device: "iPhone 16", os: "iOS 17" }, { device: "iPhone 16", os: "iOS 18" }), false);
  assert.equal(targetsCompatible("flutter", { device: "iPhone 16" }, {}), true);
  assert.equal(targetsCompatible("flutter", { viewport: "390x844" }, { viewport: "1024x1366" }), false);
  assert.equal(targetsCompatible("flutter", { viewport: "390x844" }, { viewport: "390x844" }), true);

  // PNG metadata detection catches Figma in tEXt / iTXt without false positives.
  assert.equal(hasPngFigmaMetadata(pngBuffer(390, 844)), false);
  assert.equal(hasPngFigmaMetadata(pngBuffer(390, 844, { textChunk: { type: "tEXt", data: "Software\0Figma" } })), true);
  assert.equal(hasPngFigmaMetadata(pngBuffer(390, 844, { textChunk: { type: "iTXt", data: "Comment\0\0\0\0\0Exported from Figma" } })), true);
  assert.equal(hasPngFigmaMetadata(pngBuffer(390, 844, { textChunk: { type: "tEXt", data: "Software\0Sketch" } })), false);
  assert.equal(hasPngFigmaMetadata(Buffer.from("not a png")), false);
});

test("step rejects duplicate registration against an existing alibai design checkpoint without orphan files", (t) => {
  const cwd = repo(t);
  const sha = commit(cwd, "base");
  const { data: { id, path } } = run(cwd, "run", "start", "--platform", "flutter", "--base", sha, "--title", "Figma comparison");
  const screenshots = join(dirname(path), "screenshots");

  const figmaHome = join(cwd, "figma-home.png");
  const appHome = join(cwd, "app-home.png");
  const appHomeRetake = join(cwd, "app-home-retake.png");
  const appBase = join(cwd, "app-base.png");
  const appSettings = join(cwd, "app-settings.png");
  writeFileSync(figmaHome, pngBuffer(390, 844, { idatByte: 1 }));
  writeFileSync(appHome, pngBuffer(390, 844, { idatByte: 2 }));
  writeFileSync(appHomeRetake, pngBuffer(390, 844, { idatByte: 3 }));
  writeFileSync(appBase, pngBuffer(390, 844, { idatByte: 4 }));
  writeFileSync(appSettings, pngBuffer(390, 844, { idatByte: 5 }));

  const first = run(cwd, "design", "--run", id, "--checkpoint", "home-screen",
    "--frame", figmaHome, "--app", appHome, "--device", "iPhone 16", "--os", "iOS 18.2");
  assert.equal(first.stderr, "");
  assert.equal(read(path).steps.length, 1);
  const beforeFiles = readdirSync(screenshots).sort();

  // 1. Exact duplicate: same checkpoint/action + same final image.
  fail(cwd, ["step", "--run", id, "--action", "home-screen", "--after", appHome, "--device", "iPhone 16", "--os", "iOS 18.2"],
    /Checkpoint "home-screen" already groups this final capture.*Do not register the final capture again with alibai step/);

  // 2. Normalized action name ("Home Screen") even with a different retake image.
  fail(cwd, ["step", "--run", id, "--action", "Home Screen", "--after", appHomeRetake, "--device", "iPhone 16"],
    /Checkpoint "home-screen" already has a design comparison via alibai design/);

  // 3. Different action label, but identical final capture bytes (even when omitting --device).
  fail(cwd, ["step", "--run", id, "--action", "Verify home layout", "--after", appHome],
    /This final capture is already grouped with a design frame under checkpoint "home-screen"/);

  // 4. Duplicate standalone `alibai design` on the same checkpoint (exact and normalized key) & target.
  fail(cwd, ["design", "--run", id, "--checkpoint", "home-screen", "--frame", figmaHome, "--app", appHome, "--device", "iPhone 16"],
    /Checkpoint "home-screen" already has a design frame for this target/);
  fail(cwd, ["design", "--run", id, "--checkpoint", "home_screen", "--frame", figmaHome, "--app", appHomeRetake, "--device", "iPhone 16"],
    /Checkpoint "home-screen" already has a design frame for this target/);

  // Rejected attempts leave run.json and screenshots untouched.
  assert.equal(read(path).steps.length, 1);
  assert.deepEqual(readdirSync(screenshots).sort(), beforeFiles);

  // Legitimate non-duplicates succeed silently:
  // (a) Different screen name and different image on the same device.
  const distinct = run(cwd, "step", "--run", id, "--action", "settings-screen", "--after", appSettings, "--device", "iPhone 16");
  assert.equal(distinct.stderr, "");
  // (b) Different screen whose --before matches the previous design's --app (multi-screen transition).
  const transition = run(cwd, "step", "--run", id, "--action", "settings", "--before", appHome, "--after", appHomeRetake, "--device", "iPhone 16");
  assert.equal(transition.stderr, "");
  // (c) Same screen name on a DIFFERENT device.
  const otherDevice = run(cwd, "step", "--run", id, "--action", "home-screen", "--after", appHome, "--device", "Pixel 8", "--os", "Android 15");
  assert.equal(otherDevice.stderr, "");
  // (d) Manual --before + --after pair alongside standalone design: allowed with warning (schema forbids before+design without capture).
  const beforeAfter = run(cwd, "step", "--run", id, "--action", "home-screen", "--before", appBase, "--after", appHome, "--device", "iPhone 16");
  assert.match(beforeAfter.stderr, /Checkpoint "home-screen" already has a design comparison card/);
  assert.equal(read(path).steps.length, 5);
});

test("step rejects duplicate registration against a verified capture checkpoint and web DPR variants", async (t) => {
  const cwd = repo(t);
  const baseSha = commit(cwd, "base");
  writeFileSync(join(cwd, "app.html"), "<!doctype html><p>final</p>");
  git(cwd, "add", "app.html");
  const headSha = commit(cwd, "final");

  // Case 1: Verified capture checkpoint (chromium-html) rejects any manual step for the same checkpoint/image.
  const { data: { id, path } } = run(cwd, "run", "start", "--platform", "web", "--base", baseSha, "--title", "Verified capture dedup");
  const store = new RunStore();
  const target = { device: "HeadlessChrome/130", os: "Darwin", viewport: "375x600", formFactor: "small-phone" };
  const basePng = pngBuffer(375, 600, { idatByte: 9 });
  const capturedPng = pngBuffer(375, 600, { idatByte: 10 });
  const otherPng = pngBuffer(375, 600, { idatByte: 11 });
  const desktopPng = pngBuffer(1440, 900, { idatByte: 12 });
  const baseFile = join(cwd, "base.png");
  const capturedFile = join(cwd, "captured.png");
  const otherFile = join(cwd, "other.png");
  const desktopFile = join(cwd, "desktop.png");
  writeFileSync(baseFile, basePng);
  writeFileSync(capturedFile, capturedPng);
  writeFileSync(otherFile, otherPng);
  writeFileSync(desktopFile, desktopPng);

  await saveCapture(store, id, "open-cart", "base",
    { adapter: "chromium-html", entry: "app.html", replaySha256: "a".repeat(64) },
    target,
    { id: randomUUID(), capturedAt: new Date().toISOString(), sha: baseSha, dirty: false, artifactSha256: "1".repeat(64) },
    basePng,
    async () => {},
  );
  await saveCapture(store, id, "open-cart", "final",
    { adapter: "chromium-html", entry: "app.html", replaySha256: "a".repeat(64) },
    target,
    { id: randomUUID(), capturedAt: new Date().toISOString(), sha: headSha, dirty: false, artifactSha256: "2".repeat(64) },
    capturedPng,
    async () => {},
  );

  fail(cwd, ["step", "--run", id, "--action", "open-cart", "--after", capturedFile, "--viewport", "375x600"],
    /Checkpoint "open-cart" already has a verified capture.*alibai capture --checkpoint open-cart.*alibai design --checkpoint open-cart/);
  fail(cwd, ["step", "--run", id, "--action", "Open Cart", "--before", otherFile, "--after", otherFile, "--viewport", "375px"],
    /Checkpoint "open-cart" already has a verified capture/);
  fail(cwd, ["step", "--run", id, "--action", "Unrelated label", "--after", capturedFile, "--viewport", "375x600"],
    /This screenshot is already recorded under verified capture checkpoint "open-cart"/);

  // Legitimate multi-screen transitions must NOT false-positive when comparing image hashes:
  // (a) Different screen whose --before matches the verified capture's final PNG and whose --after is distinct.
  const nextScreen = run(cwd, "step", "--run", id, "--action", "settings", "--before", capturedFile, "--after", otherFile, "--viewport", "375x600");
  assert.equal(nextScreen.stderr, "");
  // (b) Different screen whose --after matches the verified capture's base (before) PNG.
  const splashScreen = run(cwd, "step", "--run", id, "--action", "splash", "--after", baseFile, "--viewport", "375x600");
  assert.equal(splashScreen.stderr, "");

  // Different web viewport width (1440x900) for the same screen name is allowed.
  const desktopStep = run(cwd, "step", "--run", id, "--action", "open-cart", "--after", desktopFile, "--viewport", "1440x900");
  assert.equal(desktopStep.stderr, "");
  assert.equal(read(path).steps.length, 4);

  // Case 2: Web 2x DPR screenshot registered via `design --viewport 375x812`, then re-submitted via `step` without `--viewport`.
  const { data: webRun } = run(cwd, "run", "start", "--platform", "web", "--base", baseSha, "--title", "Web DPR dedup");
  const figma2x = join(cwd, "figma-2x.png");
  const app2x = join(cwd, "app-2x.png");
  writeFileSync(figma2x, pngBuffer(750, 1624, { idatByte: 20 }));
  writeFileSync(app2x, pngBuffer(750, 1624, { idatByte: 21 }));
  run(cwd, "design", "--run", webRun.id, "--checkpoint", "checkout", "--frame", figma2x, "--app", app2x, "--viewport", "375x812");
  fail(cwd, ["step", "--run", webRun.id, "--action", "checkout-dup", "--after", app2x],
    /This final capture is already grouped with a design frame under checkpoint "checkout"/);
});

test("design rejects reverse-order duplicate after an --after-only manual step, and warns on before+after step", (t) => {
  const cwd = repo(t);
  const sha = commit(cwd, "base");
  const { data: { id, path } } = run(cwd, "run", "start", "--platform", "flutter", "--base", sha, "--title", "Reverse order dedup");

  const figma = join(cwd, "figma.png");
  const appAfterOnly = join(cwd, "app-after-only.png");
  const appOther = join(cwd, "app-other.png");
  const appBefore = join(cwd, "app-before.png");
  const appPairAfter = join(cwd, "app-pair-after.png");
  writeFileSync(figma, pngBuffer(390, 844, { idatByte: 30 }));
  writeFileSync(appAfterOnly, pngBuffer(390, 844, { idatByte: 31 }));
  writeFileSync(appOther, pngBuffer(390, 844, { idatByte: 32 }));
  writeFileSync(appBefore, pngBuffer(390, 844, { idatByte: 33 }));
  writeFileSync(appPairAfter, pngBuffer(390, 844, { idatByte: 34 }));

  run(cwd, "step", "--run", id, "--action", "Profile Screen", "--after", appAfterOnly, "--device", "iPhone 16");
  // Same normalized screen name.
  fail(cwd, ["design", "--run", id, "--checkpoint", "profile-screen", "--frame", figma, "--app", appOther, "--device", "iPhone 16"],
    /manual `alibai step` \("Profile Screen"\) already recorded this final capture/);
  // Different checkpoint name, identical image bytes.
  fail(cwd, ["design", "--run", id, "--checkpoint", "account-view", "--frame", figma, "--app", appAfterOnly, "--device", "iPhone 16"],
    /manual `alibai step` \("Profile Screen"\) already recorded this final capture/);

  // Manual before+after step followed by standalone design is allowed with a warning.
  run(cwd, "step", "--run", id, "--action", "billing-screen", "--before", appBefore, "--after", appPairAfter, "--device", "iPhone 16");
  const paired = run(cwd, "design", "--run", id, "--checkpoint", "billing-screen", "--frame", figma, "--app", appPairAfter, "--device", "iPhone 16");
  assert.match(paired.stderr, /Manual step "billing-screen" already records this screen with --before/);
  assert.equal(read(path).steps.length, 3);
});

test("reference rejects Figma/mockup uploads, warns on ambiguous design context, and allows legitimate references", async (t) => {
  const cwd = repo(t);
  const baseSha = commit(cwd, "base");
  writeFileSync(join(cwd, "app.html"), "<!doctype html><p>final</p>");
  git(cwd, "add", "app.html");
  const headSha = commit(cwd, "final");

  const { data: { id, path } } = run(cwd, "run", "start", "--platform", "flutter", "--base", baseSha, "--title", "Reference guard");
  const screenshots = join(dirname(path), "screenshots");

  const plainPng = pngBuffer(390, 844, { idatByte: 40 });
  const figmaMetaPng = pngBuffer(390, 844, { idatByte: 41, textChunk: { type: "tEXt", data: "Software\0Figma" } });
  const appScreen1Png = pngBuffer(390, 844, { idatByte: 42 });
  const appScreen4Png = pngBuffer(390, 844, { idatByte: 43 });
  const appScreen5Png = pngBuffer(390, 844, { idatByte: 44 });

  const figmaFile = join(cwd, "figma-settings.png");
  const mockupFile = join(cwd, "profile-mockup.png");
  const wireframeFile = join(cwd, "login_wireframe.png");
  const designFile = join(cwd, "settings-design.png");
  const frameFile = join(cwd, "frame.png");
  const genericFile = join(cwd, "screen4.png");
  const figmaMetaFile = join(cwd, "exported-screen.png");
  const initialStateFile = join(cwd, "initial-state.png");
  const appScreen1File = join(cwd, "app-screen-1.png");
  const appScreen4File = join(cwd, "app-screen-4.png");
  const appScreen5File = join(cwd, "app-screen-5.png");

  const figmaDir = join(cwd, "figma-exports");
  mkdirSync(figmaDir);
  const figmaDirFile = join(figmaDir, "screen1.png");

  // Ancestor directory containing "figma" in a project/workspace name MUST NOT trigger false positive.
  const workspaceLikeDir = join(cwd, "alibai-figma-workspace", "fixtures");
  mkdirSync(workspaceLikeDir, { recursive: true });
  const workspaceFixtureFile = join(workspaceLikeDir, "initial-state.png");

  for (const file of [figmaFile, mockupFile, wireframeFile, designFile, frameFile, genericFile, initialStateFile, figmaDirFile, workspaceFixtureFile]) {
    writeFileSync(file, plainPng);
  }
  writeFileSync(figmaMetaFile, figmaMetaPng);
  writeFileSync(appScreen1File, appScreen1Png);
  writeFileSync(appScreen4File, appScreen4Png);
  writeFileSync(appScreen5File, appScreen5Png);

  // Tier 1 rejections: explicit Figma / mockup / wireframe / PNG metadata.
  fail(cwd, ["reference", "--run", id, "--checkpoint", "settings", "--image", figmaFile],
    /Refusing to attach a Figma or design image with alibai reference.*filename "figma-settings\.png".*alibai design --checkpoint settings/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "figma-settings", "--image", genericFile],
    /Refusing to attach a Figma or design image with alibai reference.*checkpoint "figma-settings"/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "settings", "--image", figmaDirFile],
    /Refusing to attach a Figma or design image with alibai reference.*image directory "figma-exports"/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "settings", "--image", figmaMetaFile],
    /Refusing to attach a Figma or design image with alibai reference.*PNG metadata identifies Figma/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "profile", "--image", mockupFile],
    /Refusing to attach a Figma or design image with alibai reference.*design mockup/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "login", "--image", wireframeFile],
    /Refusing to attach a Figma or design image with alibai reference.*design mockup/);
  assert.equal(read(path).steps.length, 0);
  assert.deepEqual(readdirSync(screenshots), []);

  // Legitimate non-Figma references pass silently (including inside a workspace path containing "figma").
  const legit1 = run(cwd, "reference", "--run", id, "--checkpoint", "initial-flow", "--image", workspaceFixtureFile);
  assert.equal(legit1.stderr, "");
  const legit2 = run(cwd, "reference", "--run", id, "--checkpoint", "design-tokens", "--image", initialStateFile);
  assert.equal(legit2.stderr, "");

  // Standalone run (no design steps yet, no matching capture): `settings-design.png` warns without blocking.
  const warnStandalone = run(cwd, "reference", "--run", id, "--checkpoint", "settings-notes", "--image", designFile);
  assert.match(warnStandalone.stderr, /looks like a design image.*alibai design/);

  // Now simulate case a9888f16: earlier screen uses `alibai design`, later screen has an app capture without design.
  run(cwd, "design", "--run", id, "--checkpoint", "screen-1", "--frame", figmaFile, "--app", appScreen1File, "--device", "iPhone 16");
  // Supplementary non-Figma reference on an ALREADY-designed checkpoint passes silently (docs/cli.md pattern).
  const legitAlongsideDesign = run(cwd, "reference", "--run", id, "--checkpoint", "screen-1", "--image", initialStateFile, "--device", "iPhone 16");
  assert.equal(legitAlongsideDesign.stderr, "");
  // Unrelated checkpoint with no app capture using `frame.png` even when runHasDesign is true warns (exit 0) instead of rejecting.
  const warnUnrelatedFrame = run(cwd, "reference", "--run", id, "--checkpoint", "notes", "--image", frameFile, "--device", "iPhone 16");
  assert.match(warnUnrelatedFrame.stderr, /"frame\.png" looks like a design image.*alibai design --checkpoint notes/);

  // Screen 4 has an app capture without a design yet:
  run(cwd, "step", "--run", id, "--action", "screen-4", "--after", appScreen4File, "--device", "iPhone 16");
  // Design/frame filename on screen-4 is REJECTED.
  fail(cwd, ["reference", "--run", id, "--checkpoint", "screen-4", "--image", designFile, "--device", "iPhone 16"],
    /Refusing to attach a Figma or design image with alibai reference.*design frame.*alibai design --checkpoint screen-4/);
  fail(cwd, ["reference", "--run", id, "--checkpoint", "screen-4", "--image", frameFile, "--device", "iPhone 16"],
    /Refusing to attach a Figma or design image with alibai reference.*design frame.*alibai design --checkpoint screen-4/);
  // Generic filename on undesigned screen-4 in a run using `alibai design` emits a clear warning.
  const warnGeneric = run(cwd, "reference", "--run", id, "--checkpoint", "screen-4", "--image", genericFile, "--device", "iPhone 16");
  assert.match(warnGeneric.stderr, /Checkpoint "screen-4" already has an app capture without a design frame.*alibai design --checkpoint screen-4/);

  // Reverse order: reference first, then step for same checkpoint warns to use `alibai design`.
  run(cwd, "reference", "--run", id, "--checkpoint", "screen-5", "--image", genericFile, "--device", "iPhone 16");
  const warnReverse = run(cwd, "step", "--run", id, "--action", "screen-5", "--after", appScreen5File, "--device", "iPhone 16");
  assert.match(warnReverse.stderr, /Checkpoint "screen-5" already has a separate reference image.*alibai design --checkpoint screen-5/);

  // Verified capture checkpoint gives tailored `alibai design` guidance (without suggesting `--app`).
  const webCwd = repo(t);
  const webBaseSha = commit(webCwd, "base");
  writeFileSync(join(webCwd, "app.html"), "<!doctype html><p>final</p>");
  git(webCwd, "add", "app.html");
  const webHeadSha = commit(webCwd, "final");
  const { data: webRun } = run(webCwd, "run", "start", "--platform", "web", "--base", webBaseSha, "--title", "Verified capture ref hint");
  const store = new RunStore();
  await saveCapture(store, webRun.id, "open-booking", "final",
    { adapter: "chromium-html", entry: "app.html", replaySha256: "b".repeat(64) },
    { device: "HeadlessChrome/130", os: "Darwin", viewport: "375x640", formFactor: "small-phone" },
    { id: randomUUID(), capturedAt: new Date().toISOString(), sha: webHeadSha, dirty: false, artifactSha256: "3".repeat(64) },
    pngBuffer(375, 640, { idatByte: 50 }),
    async () => {},
  );
  const error = fail(webCwd, ["reference", "--run", webRun.id, "--checkpoint", "open-booking", "--image", figmaFile, "--viewport", "375x640"],
    /Checkpoint "open-booking" already has a verified capture; use `alibai design --checkpoint open-booking --frame <file>/);
  assert.doesNotMatch(error, /--app/);
});
