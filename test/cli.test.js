const assert = require("node:assert/strict");
const { execFile, execFileSync, spawn, spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { basename, dirname, join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");
const { buildDeepLinkUrl, detectDesktopApp, resolveDesktopAppForOpen } = require("../dist/desktop-app");
const { hashSkillDirectory } = require("../dist/skill");
const { openViewer } = require("../dist/viewer");

const cli = join(__dirname, "../dist/cli.js");
const exec = promisify(execFile);

function isolatedDataDir(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "alibai-data-"));
  const previous = process.env.ALIBAI_DATA_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = previous;
    rmSync(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

function repo(t) {
  isolatedDataDir(t);
  const cwd = mkdtempSync(join(tmpdir(), "alibai-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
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

function run(cwd, ...args) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], { cwd, encoding: "utf8" }));
}

function fail(cwd, args, message, env = process.env) {
  const child = spawnSync(process.execPath, [cli, "--json", ...args], { cwd, env, encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.match(JSON.parse(child.stderr).error, message);
}

function skillHome(t) {
  const root = mkdtempSync(join(tmpdir(), "alibai-home-"));
  const home = join(root, "home");
  const configDir = join(root, "config", "alibai");
  mkdirSync(home);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, ALIBAI_CONFIG_DIR: configDir };
  delete env.XDG_CONFIG_HOME;
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: "utf8" });
  const seedOfficialSkill = (target, content = "---\nname: alibai\n---\nOld skill", extraFiles = {}) => {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "SKILL.md"), content);
    for (const [name, body] of Object.entries(extraFiles)) {
      writeFileSync(join(target, name), body);
    }
    mkdirSync(configDir, { recursive: true });
    const manifestPath = join(configDir, "skill-manifest.json");
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : { entries: {} };
    manifest.entries[target] = {
      hash: hashSkillDirectory(target),
      version: "0.9.4",
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  };
  const inject = (fault, ...args) => {
    const hook = join(home, "skill-fault.cjs");
    writeFileSync(hook, `(${fault.toString()})();`);
    return spawnSync(process.execPath, ["--require", hook, cli, "skill", "install", "--agent", "codex", "--json", ...args],
      { cwd: home, env, encoding: "utf8" });
  };
  const install = (...args) => {
    const child = run("skill", "install", "--json", ...args);
    assert.equal(child.status, 0, child.stderr);
    return { installed: JSON.parse(child.stdout).installed, notice: child.stderr };
  };
  return { home, configDir, env, run, inject, install, seedOfficialSkill };
}

function skillFailure(child, agent, path, message) {
  assert.equal(child.status, 1, child.stderr);
  const { installed, failed } = JSON.parse(child.stdout);
  assert.deepEqual(installed, []);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].agent, agent);
  assert.equal(failed[0].path, path);
  assert.match(failed[0].error, message);
}

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function assertTimestamp(value) {
  assert.equal(new Date(value).toISOString(), value);
}

test("Chromium acquires, pairs and retains independent checkpoint captures", {
  skip: !process.env.ALIBAI_TEST_CHROMIUM, timeout: 90_000,
}, async (t) => {
  const cwd = repo(t);
  const base = mkdtempSync(join(tmpdir(), "alibai-base-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = '<!doctype html><title>Cart</title><button id="cart" onclick="this.textContent=\'Cart open\'">Cart</button>';
  writeFileSync(join(cwd, "app.html"), app);
  writeFileSync(join(cwd, "other.html"), '<!doctype html><title>Other app</title>');
  writeFileSync(join(cwd, "external.html"), '<!doctype html><img src="https://example.invalid/elsewhere.png">');
  writeFileSync(join(cwd, "replay.json"), '["#cart"]');
  writeFileSync(join(cwd, "other-replay.json"), '[]');
  git(cwd, "add", ".");
  const baseSha = commit(cwd, "Base app");
  git(cwd, "worktree", "add", "--detach", base, baseSha);
  const same = run(cwd, "run", "start", "--base", baseSha, "--title", "Same source");

  const capture = (side, checkpoint, viewport = "375x600", entry = "app.html", replay = "replay.json") => [
    "capture", "--side", side, "--source", side === "base" ? base : cwd, "--checkpoint", checkpoint,
    "--entry", entry, "--viewport", viewport, "--chromium", process.env.ALIBAI_TEST_CHROMIUM, "--replay", replay,
  ];
  fail(cwd, [...capture("final", "open-cart"), "--run", same.id], /same source snapshot/);
  writeFileSync(join(cwd, "app.html"), `${app}\n<!-- distinct artifact, identical pixels -->`);
  const recording = run(cwd, "run", "start", "--base", baseSha, "--title", "Capture provenance");
  const image = join(__dirname, "fixtures", "cart-after.png");
  const args = (...options) => [...capture(...options), "--run", recording.id];
  const acquire = (...options) => exec(process.execPath, [cli, ...args(...options), "--json"], { cwd });
  const reversed = args("base", "open-cart");
  reversed[reversed.indexOf("--source") + 1] = cwd;
  fail(cwd, reversed, /does not match the run's base snapshot/);
  const wrongFinal = args("final", "open-cart");
  wrongFinal[wrongFinal.indexOf("--source") + 1] = base;
  fail(cwd, wrongFinal, /does not match the run's final snapshot/);
  git(base, "update-index", "--assume-unchanged", "app.html");
  writeFileSync(join(base, "app.html"), "Locally replaced base artifact");
  fail(cwd, args("base", "open-cart"), /hidden Git changes/);
  writeFileSync(join(base, "app.html"), app);
  git(base, "update-index", "--no-assume-unchanged", "app.html");
  fail(cwd, args("final", "open-cart", "375x600", "external.html", "other-replay.json"),
    /original self-contained app document.*https:\/\/example\.invalid\/elsewhere\.png.*alibai step/);
  writeFileSync(join(cwd, "app.html"), "The source changed after the run started");
  fail(cwd, args("final", "open-cart"), /does not match the run's final snapshot/);
  writeFileSync(join(cwd, "app.html"), `${app}\n<!-- distinct artifact, identical pixels -->`);

  await Promise.all([acquire("base", "open-cart"), acquire("final", "open-cart")]);
  const [pair] = read(recording.path).steps;
  const folder = dirname(recording.path);
  assert.equal(pair.capture.base.sha, baseSha);
  assert.equal(pair.capture.base.dirty, false);
  assert.equal(pair.capture.final.sha, baseSha);
  assert.equal(pair.capture.final.dirty, true);
  assert.match(pair.capture.final.diffSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(pair.capture.base.artifactSha256, pair.capture.final.artifactSha256);
  assert.notEqual(pair.capture.base.id, pair.capture.final.id);
  assert.notEqual(pair.before, pair.after);
  assert.deepEqual(readFileSync(join(folder, pair.before)), readFileSync(join(folder, pair.after)));
  assert.match(pair.device, /(?:Chrome|HeadlessChrome)\//);
  assert.equal(pair.viewport, "375x600");

  await acquire("base", "open-cart");
  assert.deepEqual(read(recording.path).steps, [pair]);
  fail(cwd, args("final", "open-cart", "375x600", "app.html", "other-replay.json"), /Replay script changed/);
  fail(cwd, args("final", "open-cart", "375x600", "other.html", "other-replay.json"), /different capture entry/);
  await acquire("final", "open-cart", "1024x600");
  const [, missing] = read(recording.path).steps;
  assert.equal(missing.checkpoint, pair.checkpoint);
  assert.equal(missing.before, undefined);
  assert.ok(missing.after && missing.capture.final);
  assert.equal(missing.capture.base, undefined);
  assert.equal(missing.viewport, "1024x600");
  run(cwd, "reference", "--run", recording.id, "--checkpoint", "open-cart", "--viewport", "1024x600", "--image", image);
  run(cwd, "design", "--run", recording.id, "--checkpoint", "open-cart", "--viewport", "375x600", "--frame", image);
  const [withDesign, stillMissing, reference] = read(recording.path).steps;
  assert.equal(withDesign.after, pair.after);
  assert.deepEqual(readFileSync(join(folder, withDesign.design.image)), readFileSync(image));
  assert.deepEqual(stillMissing, missing);
  assert.ok(reference.reference);
  assert.equal(reference.before, undefined);
  assert.equal(reference.after, undefined);
  assert.equal(reference.capture, undefined);
});

test("Chromium capture sets screen metrics, supports --mobile touch media queries, and reports relative blocked paths", {
  skip: !process.env.ALIBAI_TEST_CHROMIUM, timeout: 60_000,
}, async (t) => {
  const cwd = repo(t);
  const base = mkdtempSync(join(tmpdir(), "alibai-mobile-base-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const html = (color) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>
      body { margin: 0; width: 375px; height: 600px; background: ${color}; }
      @media (pointer: coarse) and (hover: none) { body { background: rgb(0, 180, 0); } }
    </style>
    <script>
      if (screen.width !== 375 || screen.height !== 600) throw new Error("unexpected screen " + screen.width + "x" + screen.height);
    </script>`;
  writeFileSync(join(cwd, "app.html"), html("rgb(20, 40, 200)"));
  writeFileSync(join(cwd, "vite.html"), '<!doctype html><script type="module" src="/src/main.js"></script>');
  git(cwd, "add", ".");
  const baseSha = commit(cwd, "Base metrics app");
  git(cwd, "worktree", "add", "--detach", base, baseSha);
  writeFileSync(join(cwd, "app.html"), html("rgb(200, 40, 20)"));
  const recording = run(cwd, "run", "start", "--base", baseSha, "--title", "Capture metrics and mobile");
  const common = ["--run", recording.id, "--viewport", "375x600", "--chromium", process.env.ALIBAI_TEST_CHROMIUM];
  const finalArgs = [...common, "--side", "final"];
  const baseArgs = [...common, "--side", "base", "--source", base];

  fail(cwd, ["capture", ...finalArgs, "--checkpoint", "multi-file", "--entry", "vite.html"],
    /original self-contained app document.*Blocked request: \/src\/main\.js.*alibai step/);
  fail(cwd, ["capture", ...finalArgs, "--checkpoint", "bad-mobile", "--entry", "app.html", "--mobile=true"],
    /--mobile does not take a value/);

  run(cwd, "capture", ...finalArgs, "--checkpoint", "desktop-metrics", "--entry", "app.html");
  run(cwd, "capture", ...finalArgs, "--checkpoint", "mobile-metrics", "--entry", "app.html", "--mobile");
  const folder = dirname(recording.path);
  let [desktopStep, mobileStep] = read(recording.path).steps;
  assert.equal(desktopStep.viewport, "375x600");
  assert.equal(mobileStep.viewport, "375x600");
  assert.equal(Object.hasOwn(desktopStep.capture, "mobile"), false);
  assert.equal(mobileStep.capture.mobile, true);
  // Mobile emulation activates (pointer: coarse) and (hover: none), producing distinct pixels from default desktop emulation.
  assert.notDeepEqual(readFileSync(join(folder, desktopStep.after)), readFileSync(join(folder, mobileStep.after)));

  // Reject mismatched --mobile across base/final and same-side re-captures.
  fail(cwd, ["capture", ...baseArgs, "--checkpoint", "desktop-metrics", "--entry", "app.html", "--mobile"],
    /Mobile emulation mode changed/);
  fail(cwd, ["capture", ...baseArgs, "--checkpoint", "mobile-metrics", "--entry", "app.html"],
    /Mobile emulation mode changed/);
  fail(cwd, ["capture", ...finalArgs, "--checkpoint", "desktop-metrics", "--entry", "app.html", "--mobile"],
    /Mobile emulation mode changed/);
  fail(cwd, ["capture", ...finalArgs, "--checkpoint", "mobile-metrics", "--entry", "app.html"],
    /Mobile emulation mode changed/);

  // Matching --mobile merges base and final cleanly, and same-side retries stay idempotent.
  run(cwd, "capture", ...baseArgs, "--checkpoint", "desktop-metrics", "--entry", "app.html");
  run(cwd, "capture", ...baseArgs, "--checkpoint", "mobile-metrics", "--entry", "app.html", "--mobile");
  run(cwd, "capture", ...finalArgs, "--checkpoint", "mobile-metrics", "--entry", "app.html", "--mobile");
  [desktopStep, mobileStep] = read(recording.path).steps;
  assert.equal(read(recording.path).steps.length, 2);
  assert.equal(Object.hasOwn(desktopStep.capture, "mobile"), false);
  assert.ok(desktopStep.before && desktopStep.after);
  assert.equal(mobileStep.capture.mobile, true);
  assert.ok(mobileStep.before && mobileStep.after);
});

test("saveCapture records mobile only when true and rejects mismatched mobile emulation", async (t) => {
  const { saveCapture } = require("../dist/capture");
  const { RunStore } = require("../dist/store");
  const cwd = repo(t);
  const baseSha = commit(cwd, "Base");
  writeFileSync(join(cwd, "app.html"), "<!doctype html><p>final</p>");
  git(cwd, "add", "app.html");
  const headSha = commit(cwd, "Final");
  const { id, path } = run(cwd, "run", "start", "--base", baseSha, "--title", "Mobile capture identity");
  const store = new RunStore();
  const target = { device: "HeadlessChrome/130", os: "Darwin", viewport: "375x600", formFactor: "small-phone" };
  const png = minimalPng(375, 600);
  const acq = (side) => ({
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    sha: side === "base" ? baseSha : headSha,
    dirty: false,
    artifactSha256: (side === "base" ? "1" : "2").repeat(64),
  });
  const idFor = (mobile) => ({
    adapter: "chromium-html", entry: "app.html", replaySha256: "a".repeat(64),
    ...(mobile !== undefined ? { mobile } : {}),
  });

  // Omit mobile when false/undefined, reject opposite mobile on other side or same side.
  await saveCapture(store, id, "desktop-step", "base", idFor(false), target, acq("base"), png, async () => {});
  assert.equal(Object.hasOwn(read(path).steps[0].capture, "mobile"), false);
  await assert.rejects(
    saveCapture(store, id, "desktop-step", "final", idFor(true), target, acq("final"), png, async () => {}),
    /Mobile emulation mode changed/,
  );
  await assert.rejects(
    saveCapture(store, id, "desktop-step", "base", idFor(true), target, acq("base"), png, async () => {}),
    /Mobile emulation mode changed/,
  );
  await saveCapture(store, id, "desktop-step", "final", idFor(undefined), target, acq("final"), png, async () => {});

  // Record mobile: true when enabled, reject non-mobile pair or retry, and merge matching --mobile base+final.
  await saveCapture(store, id, "mobile-step", "base", idFor(true), target, acq("base"), png, async () => {});
  assert.equal(read(path).steps[1].capture.mobile, true);
  await assert.rejects(
    saveCapture(store, id, "mobile-step", "final", idFor(false), target, acq("final"), png, async () => {}),
    /Mobile emulation mode changed/,
  );
  await assert.rejects(
    saveCapture(store, id, "mobile-step", "base", idFor(undefined), target, acq("base"), png, async () => {}),
    /Mobile emulation mode changed/,
  );
  await saveCapture(store, id, "mobile-step", "final", idFor(true), target, acq("final"), png, async () => {});

  const [desktopStep, mobileStep] = read(path).steps;
  assert.equal(read(path).steps.length, 2);
  assert.equal(Object.hasOwn(desktopStep.capture, "mobile"), false);
  assert.ok(desktopStep.before && desktopStep.after);
  assert.equal(mobileStep.capture.mobile, true);
  assert.ok(mobileStep.before && mobileStep.after);
});

test("a design-only checkpoint preserves originals and safely records a supplied Figma link", (t) => {
  const cwd = repo(t);
  const sha = commit(cwd, "Design review");
  const recording = run(cwd, "run", "start", "--base", sha, "--title", "Design without code changes");
  const frame = join(__dirname, "fixtures", "cart-after.png");
  const app = join(__dirname, "../examples/cart-rounding/screenshots/phone-after.webp");
  const args = ["design", "--checkpoint", "cart-layout", "--frame", frame, "--app", app];
  for (const url of ["javascript:alert(1)", "https://www.figma.com.evil.invalid/design/Fake?node-id=1-2",
    "https://user:password@www.figma.com/design/Fake?node-id=1-2", "https://www.figma.com/design/Fake",
    "https://www.figma.com/design/Fake?node-id=1-2&node-id=3-4", "https://www.figma.com/design/Fake?node-id=1-2%0A"]) {
    fail(cwd, [...args, "--figma", url], /HTTPS Figma Design link/);
  }
  writeFileSync(join(cwd, "fake.png"), "<svg>Invalid image</svg>");
  fail(cwd, ["reference", "--checkpoint", "cart-layout", "--image", "fake.png"], /Evidence image is invalid/);
  assert.deepEqual(read(recording.path).steps, []);
  run(cwd, ...args, "--figma", "https://www.figma.com/design/TestFixtureOnly123/fixture-title?node-id=123%3A456&t=excluded#fragment");
  const [design] = read(recording.path).steps;
  assert.equal(design.design.frameUrl, "https://www.figma.com/design/TestFixtureOnly123?node-id=123-456");
  assert.equal(design.capture, undefined);
  assert.equal(design.before, undefined);
  assert.deepEqual(readFileSync(join(dirname(recording.path), design.design.image)), readFileSync(frame));
  assert.deepEqual(readFileSync(join(dirname(recording.path), design.after)), readFileSync(app));
});

function addUntrackedToHash(hash, path, bytes, kind = "f") {
  return hash.update(`${kind}${Buffer.byteLength(path)}\n`).update(path)
    .update(createHash("sha256").update(bytes).digest());
}

test("CLI validates the viewer language option", (t) => {
  const cwd = repo(t);
  fail(cwd, ["open", "--lang", "ja-JP"], /--lang must be one of en, ko, ja/);
  fail(cwd, ["open", "--lang", "KO"], /--lang must be one of en, ko, ja/);
  fail(cwd, ["open", "--lang"], /--lang requires a value/);
  fail(cwd, ["list", "--lang", "ko"], /Unknown option '--lang'/);
  assert.match(run(cwd, "open", "--help").usage, /alibai open \[--lang <en\|ko\|ja>\]/);
});

test("prune validates filters and applies newest protection and a strict age cutoff", (t) => {
  const cwd = repo(t);
  const seed = run(cwd, "run", "start", "--title", "Synthetic run");
  const template = read(seed.path);
  const runs = dirname(dirname(seed.path));
  const now = Date.parse("2026-11-30T00:00:00.000Z");
  const daysAgo = (days) => new Date(now - days * 86_400_000).toISOString();
  const preload = join(cwd, "prune-clock.cjs");
  writeFileSync(preload, `Date.now = () => ${now};`);
  const env = { ...process.env, NODE_OPTIONS: `--require="${preload}"` };
  const record = (digit, created, ended, completed = true) => {
    const id = `00000000-0000-0000-0000-00000000000${digit}`;
    const path = join(runs, id, "run.json");
    mkdirSync(dirname(path));
    const details = { ...template, id, title: `Synthetic ${digit}`, createdAt: daysAgo(created) };
    if (completed) Object.assign(details, { verdict: "info", summary: "Fixture", endedAt: ended === undefined ? undefined : daysAgo(ended) });
    writeFileSync(path, JSON.stringify(details));
    return { id, path };
  };
  const recent = record(5, 50, 5);
  const boundary = record(4, 45, 30);
  const protectedTie = record(3, 70, 40);
  const eligibleTie = record(2, 100, 40);
  const locked = record(1, 55);
  const open = record(9, 80, undefined, false);
  const malformed = record(8, 90);
  writeFileSync(malformed.path, "broken");
  mkdirSync(join(dirname(eligibleTie.path), "screenshots"));
  writeFileSync(join(dirname(eligibleTie.path), "screenshots", "evidence.png"), "synthetic image");
  writeFileSync(join(dirname(eligibleTie.path), "comments.json"), "{}");
  const tieBytes = readFileSync(eligibleTie.path).length + Buffer.byteLength("synthetic image{}");
  mkdirSync(join(dirname(locked.path), ".lock"));
  const existing = readdirSync(runs).sort();

  for (const [args, message] of [
    [[], /Provide --keep/],
    ...["-1", "1.5", "1e2", "9007199254740992", "1\n"].map((value) => [["--keep", value], /non-negative safe integer/]),
    ...["0d", "30", "1d2h", "1.5d", "2y", "1d\n", "9007199254740992w"].map((value) => [
      ["--older-than", value], /positive whole duration/,
    ]),
    [["--keep", "0", "--keep", "1"], /specified once/],
    [["--keep", "0", "--yes=false"], /does not take a value/],
  ]) fail(cwd, ["prune", ...args], message, env);
  const prune = (...args) => {
    const output = spawnSync(process.execPath, [cli, "prune", "--json", ...args], { cwd, env, encoding: "utf8" });
    assert.equal(output.stderr, "");
    return { status: output.status, ...JSON.parse(output.stdout) };
  };
  const byAge = prune("--older-than", "30d", "--dry-run");
  assert.equal(byAge.status, 0);
  assert.deepEqual(byAge.planned.map(({ id }) => id), [protectedTie.id, eligibleTie.id, locked.id]);
  assert.deepEqual(prune("--keep", "1", "--older-than", "45d", "--dry-run").planned.map(({ id }) => id), [locked.id]);
  const dry = prune("--keep", "3", "--older-than", "30d", "--dry-run");
  assert.equal(dry.status, 0);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.planned, [
    { ...eligibleTie, title: "Synthetic 2", timestamp: daysAgo(40), bytes: tieBytes },
    { ...locked, title: "Synthetic 1", timestamp: daysAgo(55), bytes: readFileSync(locked.path).length },
  ]);
  assert.equal(dry.bytes, tieBytes + readFileSync(locked.path).length);
  assert.deepEqual(dry.deleted, []);
  assert.deepEqual(dry.invalidRuns.map(({ id }) => id), [malformed.id]);
  fail(cwd, ["prune", "--keep", "0"], /interactive terminal or --yes/, env);
  assert.deepEqual(readdirSync(runs).sort(), existing);

  const result = prune("--keep", "3", "--older-than", "30d", "--yes");
  assert.equal(result.status, 1);
  assert.deepEqual(result.deleted, [{ id: eligibleTie.id, bytes: tieBytes }]);
  assert.equal(result.bytes, tieBytes);
  assert.deepEqual(result.failed.map(({ id }) => id), [locked.id]);
  assert.match(result.failed[0].error, /is locked/);
  assert.equal(existsSync(dirname(eligibleTie.path)), false);
  for (const { path } of [open, recent, boundary, protectedTie, locked, malformed, seed]) assert.ok(existsSync(path));
});

test("prune removes the locked directory and preserves a replacement writer's lock", (t) => {
  const cwd = repo(t);
  const { id, path } = run(cwd, "run", "start", "--title", "Disposable record");
  run(cwd, "run", "end", "--run", id, "--verdict", "info");
  const simulatedWriter = join(cwd, "replace-during-prune.cjs");
  writeFileSync(simulatedWriter, `
    const fs = require("node:fs/promises");
    const { basename, dirname, join } = require("node:path");
    const rename = fs.rename;
    fs.rename = async (source, target) => {
      await rename(source, target);
      if (basename(source) === basename(target) &&
          (basename(dirname(target)).startsWith(".delete-") || basename(dirname(target)) === ".cleanup-pending")) {
        await fs.mkdir(source);
        await fs.mkdir(join(source, ".lock"));
        await fs.writeFile(join(source, "untouched"), "replacement record");
      }
    };
  `);
  const pruned = spawnSync(process.execPath, [cli, "prune", "--keep", "0", "--yes", "--json"], {
    cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require="${simulatedWriter}"` },
  });
  assert.equal(pruned.status, 0, pruned.stderr);
  assert.deepEqual(JSON.parse(pruned.stdout).deleted.map((run) => run.id), [id]);
  assert.deepEqual(readdirSync(dirname(path)).sort(), [".lock", "untouched"]);
  assert.deepEqual(readdirSync(dirname(dirname(path))), [id]);
});

test("CLI detects agents and installs their bundled skill outside a Git work tree", (t) => {
  const { home, install, run } = skillHome(t);
  for (const name of [".claude", ".codex", ".cursor"]) mkdirSync(join(home, name));
  mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
  const agents = [
    { agent: "claude", path: join(home, ".claude", "skills", "alibai"), status: "installed" },
    { agent: "codex", path: join(home, ".agents", "skills", "alibai"), status: "installed" },
    { agent: "cursor", path: join(home, ".cursor", "skills", "alibai"), status: "installed" },
    { agent: "antigravity", path: join(home, ".gemini", "config", "skills", "alibai"), status: "installed" },
  ];
  const bundled = join(__dirname, "../skills/alibai/SKILL.md");
  const pathCommand = run("skill", "path");
  assert.equal(pathCommand.status, 0, pathCommand.stderr);
  assert.equal(pathCommand.stdout.trim(), bundled);
  assert.deepEqual(JSON.parse(run("skill", "path", "--json").stdout), { path: bundled });
  const help = run("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /alibai skill install \[--agent <claude\|codex\|cursor\|antigravity\|opencode\|copilot\|gemini\|cline\|kiro\|pi\|grok\|kimi\|hermes\|qwen\|dsh\|muse>\]/);
  const helpJson = run("--help", "--json");
  assert.equal(helpJson.status, 0, helpJson.stderr);
  assert.match(JSON.parse(helpJson.stdout).usage, /alibai skill install \[--agent <claude\|codex\|cursor\|antigravity\|opencode\|copilot\|gemini\|cline\|kiro\|pi\|grok\|kimi\|hermes\|qwen\|dsh\|muse>\]/);

  assert.deepEqual(install(), { installed: agents, notice: "" });
  for (const { path } of agents) assert.deepEqual(readFileSync(join(path, "SKILL.md")), readFileSync(bundled));

  rmSync(join(home, ".codex"), { recursive: true });
  rmSync(join(home, ".gemini", "antigravity"), { recursive: true });
  // Removing ~/.codex while shared ~/.agents/skills/alibai remains must NOT falsely detect Codex.
  assert.deepEqual(install(), {
    installed: agents.filter((a) => a.agent !== "codex").map((agent) => ({ ...agent, status: "up to date" })),
    notice: "",
  });
});

test("CLI falls back to .agents and allows explicit repeated and comma-separated agents", (t) => {
  const { home, env, install } = skillHome(t);
  const codex = { agent: "codex", path: join(home, ".agents", "skills", "alibai") };
  const fallback = install();
  assert.match(fallback.notice, /No supported agent detected/);
  assert.deepEqual(fallback.installed, [{ ...codex, status: "installed" }]);

  fail(home, ["skill", "install", "--agent", "claude,other"], /--agent must be one of claude, codex, cursor, antigravity/, env);
  fail(home, ["skill", "install", "--agent"], /--agent requires a value/, env);
  fail(home, ["skill", "install", "--force=true"], /--force does not take a value/, env);
  fail(home, ["skill", "path", "--project"], /Unknown option '--project'/, env);
  assert.deepEqual(readdirSync(home), [".agents"]);
  assert.deepEqual(install("--agent", "claude, cursor", "--agent=codex,antigravity", "--agent", "claude").installed, [
    { agent: "claude", path: join(home, ".claude", "skills", "alibai"), status: "installed" },
    { agent: "cursor", path: join(home, ".cursor", "skills", "alibai"), status: "installed" },
    { ...codex, status: "up to date" },
    { agent: "antigravity", path: join(home, ".gemini", "config", "skills", "alibai"), status: "installed" },
  ]);
});

test("CLI detects Antigravity installation traces without false positives on generic ~/.gemini", (t) => {
  const bundled = readFileSync(join(__dirname, "../skills/alibai/SKILL.md"));

  // Generic ~/.gemini with Gemini CLI files detects Gemini CLI without triggering Antigravity.
  {
    const { home, install } = skillHome(t);
    mkdirSync(join(home, ".gemini", "skills"), { recursive: true });
    writeFileSync(join(home, ".gemini", "settings.json"), "{}");
    writeFileSync(join(home, ".gemini", "GEMINI.md"), "# Generic Gemini");
    writeFileSync(join(home, ".gemini", "config"), "not a directory");
    const result = install();
    assert.equal(result.notice, "");
    assert.deepEqual(result.installed, [
      { agent: "gemini", path: join(home, ".gemini", "skills", "alibai"), status: "installed" },
    ]);
    assert.equal(readFileSync(join(home, ".gemini", "config"), "utf8"), "not a directory");
  }

  // Empty ~/.gemini without Gemini CLI files or Antigravity subdirs detects neither.
  {
    const { home, install } = skillHome(t);
    mkdirSync(join(home, ".gemini"), { recursive: true });
    const fallback = install();
    assert.match(fallback.notice, /No supported agent detected/);
    assert.deepEqual(fallback.installed, [
      { agent: "codex", path: join(home, ".agents", "skills", "alibai"), status: "installed" },
    ]);
  }

  // Each genuine Antigravity directory under ~/.gemini is detected and installs to ~/.gemini/config/skills/alibai.
  for (const trace of ["config", "antigravity", "antigravity-cli", "antigravity-ide"]) {
    const { home, install } = skillHome(t);
    mkdirSync(join(home, ".gemini", trace), { recursive: true });
    const target = join(home, ".gemini", "config", "skills", "alibai");
    assert.deepEqual(install(), {
      installed: [{ agent: "antigravity", path: target, status: "installed" }],
      notice: "",
    });
    assert.deepEqual(readFileSync(join(target, "SKILL.md")), bundled);
    assert.deepEqual(install(), {
      installed: [{ agent: "antigravity", path: target, status: "up to date" }],
      notice: "",
    });
  }

  // Explicit --agent antigravity creates ~/.gemini/config/skills/alibai from scratch.
  {
    const { home, install } = skillHome(t);
    const target = join(home, ".gemini", "config", "skills", "alibai");
    assert.deepEqual(install("--agent", "antigravity"), {
      installed: [{ agent: "antigravity", path: target, status: "installed" }],
      notice: "",
    });
    assert.deepEqual(readFileSync(join(target, "SKILL.md")), bundled);
    assert.deepEqual(install("--agent", "antigravity"), {
      installed: [{ agent: "antigravity", path: target, status: "up to date" }],
      notice: "",
    });
  }
});

test("CLI detects and installs skills for all 12 newly added agents via config dirs and executables", { skip: process.platform === "win32" }, (t) => {
  const bundled = readFileSync(join(__dirname, "../skills/alibai/SKILL.md"));
  const { home, install } = skillHome(t);
  const localBin = join(home, ".local", "bin");
  mkdirSync(localBin, { recursive: true });
  // Mix config-directory detection and executable detection across the 12 new agents
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  mkdirSync(join(home, ".copilot"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "gemini"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".cline"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "kiro-cli"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "grok"), "#!/bin/sh\n", { mode: 0o755 });
  mkdirSync(join(home, ".kimi-code"), { recursive: true });
  mkdirSync(join(home, ".hermes"), { recursive: true });
  writeFileSync(join(home, ".local", "bin", "qwen"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, ".local", "bin", "dsh"), "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, ".local", "bin", "muse"), "#!/bin/sh\n", { mode: 0o755 });

  const res = install();
  assert.equal(res.notice, "");
  assert.deepEqual(res.installed, [
    { agent: "opencode", path: join(home, ".config", "opencode", "skills", "alibai"), status: "installed" },
    { agent: "copilot", path: join(home, ".copilot", "skills", "alibai"), status: "installed" },
    { agent: "gemini", path: join(home, ".gemini", "skills", "alibai"), status: "installed" },
    { agent: "cline", path: join(home, ".cline", "skills", "alibai"), status: "installed" },
    { agent: "kiro", path: join(home, ".kiro", "skills", "alibai"), status: "installed" },
    { agent: "pi", path: join(home, ".pi", "agent", "skills", "alibai"), status: "installed" },
    { agent: "grok", path: join(home, ".grok", "skills", "alibai"), status: "installed" },
    { agent: "kimi", path: join(home, ".kimi-code", "skills", "alibai"), status: "installed" },
    { agent: "hermes", path: join(home, ".hermes", "skills", "alibai"), status: "installed" },
    { agent: "qwen", path: join(home, ".qwen", "skills", "alibai"), status: "installed" },
    { agent: "dsh", path: join(home, ".dsh", "skills", "alibai"), status: "installed" },
    { agent: "muse", path: join(home, ".config", "muse", "skills", "alibai"), status: "installed" },
  ]);
  for (const item of res.installed) {
    assert.deepEqual(readFileSync(join(item.path, "SKILL.md")), bundled);
  }
});

test("CLI installs project skills into the Git root and deduplicates Codex, Cursor, and Antigravity", (t) => {
  const { home, env } = skillHome(t);
  const root = repo(t);
  const nested = join(root, "nested");
  mkdirSync(nested);
  const child = spawnSync(process.execPath,
    [cli, "skill", "install", "--project", "--agent", "claude,codex,cursor,antigravity", "--json"],
    { cwd: nested, env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  const gitRoot = git(root, "rev-parse", "--show-toplevel");
  assert.deepEqual(JSON.parse(child.stdout), { installed: [
    { agent: "claude", path: join(gitRoot, ".claude", "skills", "alibai"), status: "installed" },
    { agent: "codex", path: join(gitRoot, ".agents", "skills", "alibai"), status: "installed" },
  ] });
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(nested), []);
  assert.ok(!existsSync(join(root, ".cursor")));
  assert.ok(!existsSync(join(root, ".gemini")));

  // Re-running with antigravity first is idempotent and deduplicates under antigravity.
  const repeat = spawnSync(process.execPath,
    [cli, "skill", "install", "--project", "--agent", "antigravity,codex,cursor", "--json"],
    { cwd: nested, env, encoding: "utf8" });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(JSON.parse(repeat.stdout), { installed: [
    { agent: "antigravity", path: join(gitRoot, ".agents", "skills", "alibai"), status: "up to date" },
  ] });

  // Auto-detected project install with only Antigravity present installs to .agents/skills/alibai without fallback notice.
  const agyOnlyRoot = repo(t);
  const agyGitRoot = git(agyOnlyRoot, "rev-parse", "--show-toplevel");
  mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
  const autoAgy = spawnSync(process.execPath, [cli, "skill", "install", "--project", "--json"],
    { cwd: agyOnlyRoot, env, encoding: "utf8" });
  assert.equal(autoAgy.status, 0, autoAgy.stderr);
  assert.equal(autoAgy.stderr, "");
  assert.deepEqual(JSON.parse(autoAgy.stdout), { installed: [
    { agent: "antigravity", path: join(agyGitRoot, ".agents", "skills", "alibai"), status: "installed" },
  ] });
  assert.ok(!existsSync(join(agyOnlyRoot, ".gemini")));

  // Auto-detected project install alongside Claude, Codex, and Cursor deduplicates shared .agents cleanly.
  const allRoot = repo(t);
  const allGitRoot = git(allRoot, "rev-parse", "--show-toplevel");
  for (const name of [".claude", ".codex", ".cursor"]) mkdirSync(join(home, name));
  const autoAll = spawnSync(process.execPath, [cli, "skill", "install", "--project", "--json"],
    { cwd: allRoot, env, encoding: "utf8" });
  assert.equal(autoAll.status, 0, autoAll.stderr);
  assert.equal(autoAll.stderr, "");
  assert.deepEqual(JSON.parse(autoAll.stdout), { installed: [
    { agent: "claude", path: join(allGitRoot, ".claude", "skills", "alibai"), status: "installed" },
    { agent: "codex", path: join(allGitRoot, ".agents", "skills", "alibai"), status: "installed" },
  ] });
  assert.ok(!existsSync(join(allRoot, ".cursor")));
  assert.ok(!existsSync(join(allRoot, ".gemini")));

  fail(home, ["skill", "install", "--project"], /Run alibai from a Git working tree/, env);
});

test("CLI updates owned skills and requires force to replace user-modified or foreign directories", (t) => {
  const { home, configDir, install, run, seedOfficialSkill } = skillHome(t);
  const directory = join(home, ".agents", "skills");
  const target = join(directory, "alibai");
  const file = join(target, "SKILL.md");
  const sibling = join(directory, "another-skill");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "SKILL.md"), "Keep this skill");
  seedOfficialSkill(
    target,
    "\uFEFF---\r\nname: 'alibai' # old version\r\n---\r\nOld skill",
    { "stale.txt": "Remove this old Alibai file" },
  );

  const entry = { agent: "codex", path: target, status: "replaced" };
  assert.deepEqual(install().installed, [entry]);
  assert.deepEqual(readdirSync(target), ["SKILL.md"]);
  const bundled = readFileSync(file);
  const upToDate = run("skill", "install");
  assert.equal(upToDate.status, 0, upToDate.stderr);
  assert.equal(upToDate.stdout.trim(), `codex\t${target}\tup to date`);

  // User-modified copy that keeps `name: alibai` MUST be preserved unless `--force` is passed!
  const userEdited = `${readFileSync(file, "utf8")}\n## Team local checklist\nKeep my local note.\n`;
  writeFileSync(file, userEdited);
  skillFailure(run("skill", "install", "--agent", "codex", "--json"), "codex", target, /Refusing to replace.*--force/);
  assert.equal(readFileSync(file, "utf8"), userEdited);
  assert.deepEqual(install("--agent", "codex", "--force").installed, [entry]);
  assert.deepEqual(readFileSync(file), bundled);

  const foreign = "---\nname: other\nmetadata:\n  name: alibai\n---\nForeign skill";
  writeFileSync(file, foreign);
  skillFailure(run("skill", "install", "--json"), "codex", target, /Refusing to replace.*--force/);
  assert.equal(readFileSync(file, "utf8"), foreign);
  assert.deepEqual(install("--force").installed, [entry]);
  assert.deepEqual(readFileSync(file), bundled);
  assert.equal(readFileSync(join(sibling, "SKILL.md"), "utf8"), "Keep this skill");
  assert.deepEqual(readdirSync(directory).sort(), ["alibai", "another-skill"]);
  const manifest = JSON.parse(readFileSync(join(configDir, "skill-manifest.json"), "utf8"));
  assert.equal(manifest.entries[target].hash, hashSkillDirectory(target));
});

test("CLI clean first install creates skill-manifest.json and preserves user-added notes keeping name: alibai", (t) => {
  const root = mkdtempSync(join(tmpdir(), "alibai-skill-provenance-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.ALIBAI_CONFIG_DIR;
  delete env.XDG_CONFIG_HOME;

  // Clean first install without pre-existing ~/.config/alibai creates skill-manifest.json.
  const first = spawnSync(process.execPath, [cli, "skill", "install", "--agent", "claude", "--json"], {
    cwd: home, env, encoding: "utf8",
  });
  assert.equal(first.status, 0, first.stderr);
  const claudeTarget = join(home, ".claude", "skills", "alibai");
  assert.deepEqual(JSON.parse(first.stdout).installed, [
    { agent: "claude", path: claudeTarget, status: "installed" },
  ]);

  const defaultConfigDir = process.platform === "win32"
    ? join(env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "alibai")
    : join(home, ".config", "alibai");
  const manifestPath = join(defaultConfigDir, "skill-manifest.json");
  assert.equal(existsSync(manifestPath), true, "Clean first CLI install must create skill-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries[claudeTarget]?.hash, hashSkillDirectory(claudeTarget));

  // Appending user notes while keeping `name: alibai` must NOT be overwritten without --force.
  const skillFile = join(claudeTarget, "SKILL.md");
  const modified = `${readFileSync(skillFile, "utf8")}\n<!-- user custom note -->\n`;
  writeFileSync(skillFile, modified, "utf8");
  const second = spawnSync(process.execPath, [cli, "skill", "install", "--agent", "claude", "--json"], {
    cwd: home, env, encoding: "utf8",
  });
  skillFailure(second, "claude", claudeTarget, /Refusing to replace.*--force/);
  assert.equal(readFileSync(skillFile, "utf8"), modified);

  // Explicit --force overwrites cleanly and refreshes the manifest hash.
  const forced = spawnSync(process.execPath, [cli, "skill", "install", "--agent", "claude", "--force", "--json"], {
    cwd: home, env, encoding: "utf8",
  });
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(JSON.parse(forced.stdout).installed, [
    { agent: "claude", path: claudeTarget, status: "replaced" },
  ]);
  assert.doesNotMatch(readFileSync(skillFile, "utf8"), /user custom note/);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).entries[claudeTarget]?.hash, hashSkillDirectory(claudeTarget));
});

test("CLI keeps skill installs inside the chosen directory when paths are symlinked", { skip: process.platform === "win32" }, (t) => {
  const { home, install, run } = skillHome(t);
  const outside = join(home, "outside");
  const directory = join(home, ".agents", "skills");
  const path = join(directory, "alibai");
  mkdirSync(outside);
  mkdirSync(join(home, ".agents"));
  const file = join(outside, "SKILL.md");
  const original = "---\nname: alibai\n---\nLeave this file alone.";
  writeFileSync(file, original);
  symlinkSync(outside, directory);
  skillFailure(run("skill", "install", "--agent", "codex", "--json", "--force"), "codex", path, /Expected a real directory/);
  assert.deepEqual(readdirSync(outside), ["SKILL.md"]);

  unlinkSync(directory);
  mkdirSync(directory);
  symlinkSync(outside, path);
  skillFailure(run("skill", "install", "--agent", "codex", "--json"), "codex", path, /Refusing to replace.*--force/);
  assert.deepEqual(install("--agent", "codex", "--force").installed, [{ agent: "codex", path, status: "replaced" }]);
  assert.equal(readFileSync(file, "utf8"), original);

  // Nested Antigravity config parents (.gemini and .gemini/config) must also be real directories.
  const gemini = join(home, ".gemini");
  const agyPath = join(gemini, "config", "skills", "alibai");
  symlinkSync(outside, gemini);
  skillFailure(run("skill", "install", "--agent", "antigravity", "--json", "--force"), "antigravity", agyPath, /Expected a real directory/);
  assert.deepEqual(readdirSync(outside), ["SKILL.md"]);

  unlinkSync(gemini);
  mkdirSync(gemini);
  symlinkSync(outside, join(gemini, "config"));
  skillFailure(run("skill", "install", "--agent", "antigravity", "--json", "--force"), "antigravity", agyPath, /Expected a real directory/);
  assert.deepEqual(readdirSync(outside), ["SKILL.md"]);
});

test("CLI reports a successful replacement even when its old backup cannot be cleaned up", (t) => {
  const { home, inject, run, seedOfficialSkill } = skillHome(t);
  const directory = join(home, ".agents", "skills");
  const path = join(directory, "alibai");
  seedOfficialSkill(path, "---\nname: alibai\n---\nOld skill");
  const blockCleanup = () => {
    const fs = require("node:fs");
    const { join } = require("node:path");
    const rm = fs.rmSync;
    fs.rmSync = (path, options) => {
      if (fs.existsSync(join(path, "previous", "SKILL.md"))) throw new Error("Backup is read-only");
      return rm(path, options);
    };
  };
  const first = inject(blockCleanup);
  assert.equal(first.status, 0, first.stderr);
  const [leftover, ...others] = readdirSync(directory).filter((name) => name !== "alibai");
  assert.deepEqual(others, []);
  const staging = join(directory, leftover);
  assert.deepEqual(JSON.parse(first.stdout), {
    installed: [{ agent: "codex", path, status: "replaced" }],
    warnings: [`Could not clean up ${staging}: Backup is read-only`],
  });

  const retry = run("skill", "install", "--agent", "codex", "--json");
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(JSON.parse(retry.stdout), {
    installed: [{ agent: "codex", path, status: "up to date" }],
    warnings: [`Left staging or backup untouched at ${staging}.`],
  });
  assert.equal(readFileSync(join(staging, "previous", "SKILL.md"), "utf8"), "---\nname: alibai\n---\nOld skill");
});

test("CLI restores the previous skill after a failed promotion in the same run", (t) => {
  const { home, inject } = skillHome(t);
  const directory = join(home, ".agents", "skills");
  const path = join(directory, "alibai");
  const file = join(path, "SKILL.md");
  const foreign = "---\nname: foreign\n---\nKeep this skill";
  mkdirSync(path, { recursive: true });
  writeFileSync(file, foreign);

  const failed = inject(() => {
    const fs = require("node:fs");
    const { basename } = require("node:path");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (basename(from) === "next") throw new Error("Could not promote staged skill");
      return rename(from, to);
    };
  }, "--force");
  skillFailure(failed, "codex", path, /Could not promote staged skill/);
  assert.equal(readFileSync(file, "utf8"), foreign);
  assert.deepEqual(readdirSync(directory), ["alibai"]);

  const occupied = inject(() => {
    const fs = require("node:fs");
    const { basename } = require("node:path");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (basename(from) === "next") {
        fs.mkdirSync(to);
        throw new Error("Destination became occupied");
      }
      return rename(from, to);
    };
  }, "--force");
  const [staging] = readdirSync(directory).filter((name) => name !== "alibai");
  skillFailure(occupied, "codex", path, /The previous contents are at/);
  assert.deepEqual(readdirSync(path), []);
  assert.equal(readFileSync(join(directory, staging, "previous", "SKILL.md"), "utf8"), foreign);
});

test("CLI leaves the target alone if its directory changes while staging the skill", (t) => {
  const { home, inject, seedOfficialSkill } = skillHome(t);
  const directory = join(home, ".agents", "skills");
  const path = join(directory, "alibai");
  seedOfficialSkill(path, "---\nname: alibai\n---\nOld skill");
  const child = inject(() => {
    const fs = require("node:fs");
    const { dirname, join } = require("node:path");
    const copy = fs.cpSync;
    fs.cpSync = (from, to, options) => {
      copy(from, to, options);
      const target = join(dirname(dirname(to)), "alibai");
      fs.renameSync(target, target + "-moved");
      fs.mkdirSync(target);
      fs.writeFileSync(join(target, "SKILL.md"), "Unrelated skill");
    };
  });
  skillFailure(child, "codex", path, /changed during installation/);
  assert.equal(readFileSync(join(path, "SKILL.md"), "utf8"), "Unrelated skill");
  assert.deepEqual(readdirSync(directory).sort(), ["alibai", "alibai-moved"]);
});

test("CLI warns about staging and backups from earlier runs and leaves their files in place", (t) => {
  const { home, inject, run, seedOfficialSkill } = skillHome(t);
  const directory = join(home, ".agents", "skills");
  const path = join(directory, "alibai");
  const old = "---\nname: alibai\n---\nOld skill";
  seedOfficialSkill(path, old);
  const interrupted = inject(() => {
    const fs = require("node:fs");
    const { basename } = require("node:path");
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (basename(to) === "previous") process.exit(88);
    };
  });
  assert.equal(interrupted.status, 88, interrupted.stderr);
  assert.equal(existsSync(path), false);
  const [leftover] = readdirSync(directory);
  const staging = join(directory, leftover);
  const backup = join(directory, ".alibai-backup-manual");
  mkdirSync(backup);
  for (const location of [staging, backup]) writeFileSync(join(location, "notes.txt"), "Keep this note");

  const args = ["skill", "install", "--agent", "codex"];
  const result = run(...args, "--json");
  assert.equal(result.status, 0, result.stderr);
  const warnings = [backup, staging].map((location) => `Left staging or backup untouched at ${location}.`);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.installed, [{ agent: "codex", path, status: "installed" }]);
  assert.deepEqual(report.warnings.sort(), warnings);
  const plain = run(...args);
  assert.equal(plain.status, 0, plain.stderr);
  for (const warning of warnings) assert.ok(plain.stderr.includes(warning));

  for (const location of [staging, backup]) assert.equal(readFileSync(join(location, "notes.txt"), "utf8"), "Keep this note");
  assert.equal(readFileSync(join(staging, "previous", "SKILL.md"), "utf8"), old);
});

test("CLI force can replace a skill even when the existing SKILL.md is unreadable", (t) => {
  const { home, inject } = skillHome(t);
  const path = join(home, ".agents", "skills", "alibai");
  const bundled = readFileSync(join(__dirname, "../skills/alibai/SKILL.md"));
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "SKILL.md"), Buffer.alloc(bundled.length, "x"));

  const denyRead = () => {
    const fs = require("node:fs");
    const { join } = require("node:path");
    const read = fs.readFileSync;
    fs.readFileSync = (path, options) => {
      if (path === join(process.env.HOME, ".agents", "skills", "alibai", "SKILL.md")) {
        throw Object.assign(new Error("Cannot read existing SKILL.md"), { code: "EACCES" });
      }
      return read(path, options);
    };
  };
  skillFailure(inject(denyRead), "codex", path, /Cannot read existing SKILL.md/);
  const forced = inject(denyRead, "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(JSON.parse(forced.stdout), { installed: [{ agent: "codex", path, status: "replaced" }] });
  assert.deepEqual(readFileSync(join(path, "SKILL.md")), bundled);
});

test("CLI continues skill installs and reports each destination when one fails", (t) => {
  const { home, run } = skillHome(t);
  const claude = join(home, ".claude", "skills", "alibai");
  const codex = join(home, ".agents", "skills", "alibai");
  const cursor = join(home, ".cursor", "skills", "alibai");
  mkdirSync(codex, { recursive: true });
  writeFileSync(join(codex, "SKILL.md"), "Foreign skill");
  const args = ["skill", "install", "--agent", "claude,codex,cursor"];

  const result = run(...args, "--json");
  assert.equal(result.status, 1);
  const { installed, failed } = JSON.parse(result.stdout);
  assert.deepEqual(installed, [
    { agent: "claude", path: claude, status: "installed" },
    { agent: "cursor", path: cursor, status: "installed" },
  ]);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].agent, "codex");
  assert.equal(failed[0].path, codex);
  assert.match(failed[0].error, /Refusing to replace.*--force/);
  assert.equal(readFileSync(join(codex, "SKILL.md"), "utf8"), "Foreign skill");

  const plain = run(...args);
  assert.equal(plain.status, 1);
  assert.deepEqual(plain.stdout.trim().split(/\r?\n/), [`claude\t${claude}\tup to date`, `cursor\t${cursor}\tup to date`]);
  assert.ok(plain.stderr.startsWith(`codex\t${codex}\tfailed\t`));
});

test("npm package includes the bundled skill and CLI", () => {
  const args = ["pack", "--dry-run", "--json", "--ignore-scripts"];
  const npm = process.env.npm_execpath;
  const [pack] = JSON.parse(execFileSync(npm ? process.execPath : "npm", npm ? [npm, ...args] : args,
    { cwd: join(__dirname, ".."), encoding: "utf8" }));
  const paths = pack.files.map(({ path }) => path);
  assert.ok(paths.includes("skills/alibai/SKILL.md"));
  assert.ok(paths.includes("dist/cli.js"));
  for (const asset of [
    "viewer/favicon.ico",
    "viewer/favicon.svg",
    "viewer/favicon-16x16.png",
    "viewer/favicon-32x32.png",
    "viewer/apple-touch-icon.png",
    "viewer/symbol.svg",
  ]) {
    assert.ok(paths.includes(asset), `expected ${asset} in npm pack`);
  }
  assert.equal(paths.some((file) => file.startsWith("assets/")), false);
});

test("CLI records evidence from a subdirectory and completes the run", (t) => {
  const cwd = repo(t);
  const base = commit(cwd, "base");
  git(cwd, "switch", "-c", "feature");
  const head = commit(cwd, "head");
  const nested = join(cwd, "nested");
  mkdirSync(nested);
  const before = Buffer.from([0, 1, 2]);
  const after = Buffer.from([3, 4, 5]);
  writeFileSync(join(nested, "before image.png"), before);
  writeFileSync(join(nested, "after image.png"), after);

  assert.deepEqual(run(nested, "list"), { runs: [], invalidRuns: [] });
  const started = run(nested, "run", "start", "--title", "Login", "--platform", "flutter", "--agent", "Codex");
  const { id, path } = started;
  assert.equal(path, join(process.env.ALIBAI_DATA_DIR, "runs", id, "run.json"));
  assert.equal(existsSync(join(cwd, ".alibai")), false);
  const paths = ["nested/after image.png", "nested/before image.png"];
  const hash = createHash("sha256").update("0\n0\n");
  addUntrackedToHash(hash, paths[0], after);
  addUntrackedToHash(hash, paths[1], before);
  const changes = { paths, diffSha256: hash.digest("hex") };
  assert.deepEqual(read(path).git, { branch: "feature", baseSha: base, headSha: head, dirty: true, startChanges: changes });
  assert.equal(read(path).agent, "Codex");
  const realCwd = realpathSync(cwd);
  assert.deepEqual(read(path).project, {
    name: basename(realCwd),
    commonDir: join(realCwd, ".git"),
    worktree: realCwd,
  });
  assert.deepEqual(run(nested, "step", "--action", "Tap sign in", "--before", "before image.png",
    "--after", "after image.png", "--note", "Uses a test account", "--result", "pass"), started);
  assert.deepEqual(run(nested, "step", "--action", "Open home", "--after", "after image.png"), started);
  assert.deepEqual(run(cwd, "check", "--run", id, "--target", "parseAge", "--input", '{"age":"1"}',
    "--before=-1", "--after", "1", "--expected", "1", "--error", "RangeError", "--result", "fail"), started);
  assert.deepEqual(run(cwd, "run", "end", "--verdict", "pass", "--summary", "Login verified."), started);

  const recorded = read(path);
  assert.deepEqual(recorded.git.endChanges, changes);
  assert.equal(recorded.formatVersion, 2);
  assert.equal(recorded.platform, "flutter");
  assert.deepEqual(recorded.steps.map((step) => step.order), [1, 2]);
  assert.equal(recorded.steps[0].note, "Uses a test account");
  assert.equal(recorded.steps[0].result, "pass");
  assert.equal(recorded.steps[1].note, "");
  assert.equal(recorded.steps[1].result, "info");
  assert.equal(recorded.steps[1].before, undefined);
  assertTimestamp(recorded.steps[0].createdAt);
  assert.deepEqual(readFileSync(join(dirname(path), recorded.steps[0].before)), before);
  assert.deepEqual(readFileSync(join(dirname(path), recorded.steps[0].after)), after);
  assert.notEqual(recorded.steps[0].after, recorded.steps[1].after);
  const { createdAt: checkedAt, ...check } = recorded.checks[0];
  assertTimestamp(checkedAt);
  assert.deepEqual(check, {
    id: check.id, target: "parseAge", input: { age: "1" },
    before: -1, after: 1, expected: 1, error: "RangeError", result: "fail",
  });
  assert.equal(recorded.verdict, "pass");
  assert.equal(recorded.summary, "Login verified.");
  assertTimestamp(recorded.endedAt);
  assert.deepEqual(run(cwd, "list"), {
    runs: [{ id, path, title: "Login", createdAt: recorded.createdAt, platform: "flutter", verdict: "pass", project: recorded.project }],
    invalidRuns: [],
  });
  fail(cwd, ["run", "end", "--run", id, "--verdict", "pass"], /already completed/);
});

test("dirty snapshots hash staged and worktree patches independently from a linked worktree", (t) => {
  const cwd = repo(t);
  mkdirSync(join(cwd, ".alibai"));
  writeFileSync(join(cwd, ".alibai", "hidden.txt"), "old evidence");
  writeFileSync(join(cwd, ".gitignore"), "*.ignored\n");
  writeFileSync(join(cwd, "tracked.bin"), Buffer.from([0, 1]));
  writeFileSync(join(cwd, "staged.txt"), "committed");
  git(cwd, "add", ".");
  const head = commit(cwd, "project");
  const worktree = join(cwd, "linked");
  git(cwd, "worktree", "add", "-b", "linked", worktree);
  const nested = join(worktree, "nested");
  mkdirSync(nested);
  writeFileSync(join(cwd, "only-in-main.txt"), "not part of the linked worktree");

  const untracked = process.platform === "win32" ? "untracked.txt" : "new\tline\n.jp.txt";
  writeFileSync(join(nested, untracked), "untracked contents");
  writeFileSync(join(nested, "local.ignored"), "ignored");
  writeFileSync(join(worktree, ".alibai", "hidden.txt"), "private evidence");
  writeFileSync(join(worktree, "tracked.bin"), Buffer.from([0, 2]));
  writeFileSync(join(worktree, "staged.txt"), "staged payload");
  git(worktree, "add", "staged.txt");
  // The worktree cancels the index change, so a single diff against HEAD would omit staged.txt.
  writeFileSync(join(worktree, "staged.txt"), "committed");

  const expectedHash = (...paths) => {
    const patch = (...args) => execFileSync("git", ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
      "--no-color", "--no-renames", "--no-relative", "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/",
      ...args, "--", ...paths], { cwd: worktree });
    const staged = patch("--cached", head);
    const unstaged = patch();
    const hash = createHash("sha256").update(`${staged.length}\n${unstaged.length}\n`).update(staged).update(unstaged);
    return addUntrackedToHash(hash, `nested/${untracked}`, "untracked contents").digest("hex");
  };
  const expectedStart = expectedHash("staged.txt", "tracked.bin");
  const { id, path } = run(nested, "run", "start", "--title", "Linked worktree");
  const start = read(path).git;
  assert.equal(start.branch, "linked");
  assert.equal(start.headSha, head);
  assert.deepEqual(start.startChanges, {
    paths: [`nested/${untracked}`, "staged.txt", "tracked.bin"], diffSha256: expectedStart,
  });
  assert.equal(Object.hasOwn(start, "endChanges"), false);

  writeFileSync(join(worktree, "tracked.bin"), Buffer.from([0, 3]));
  writeFileSync(join(worktree, "added.txt"), "new");
  git(worktree, "add", "added.txt");
  const expectedEnd = expectedHash("added.txt", "staged.txt", "tracked.bin");
  run(nested, "run", "end", "--run", id, "--verdict", "pass");
  const end = read(path).git;
  assert.deepEqual(end.startChanges, start.startChanges);
  assert.deepEqual(end.endChanges.paths, ["added.txt", `nested/${untracked}`, "staged.txt", "tracked.bin"]);
  assert.equal(end.endChanges.diffSha256, expectedEnd);
  assert.notEqual(end.endChanges.diffSha256, expectedStart);
  assert.doesNotMatch(readFileSync(path, "utf8"), /staged payload|untracked contents|private evidence|GIT binary patch/);
});

test("dirty snapshots include untracked binary bytes and paths, with a per-file limit", (t) => {
  const cwd = repo(t);
  writeFileSync(join(cwd, ".gitignore"), "*.ignored\n");
  git(cwd, "add", ".gitignore");
  commit(cwd, "initial");
  const small = Buffer.from([0, 0xff, 1]);
  writeFileSync(join(cwd, "new.bin"), small);
  const { id, path } = run(cwd, "run", "start", "--title", "Untracked binary");
  const first = read(path).git.startChanges.diffSha256;
  assert.match(first, /^[0-9a-f]{64}$/);
  const expected = addUntrackedToHash(createHash("sha256").update("0\n0\n"), "new.bin", small).digest("hex");
  assert.equal(first, expected);

  writeFileSync(join(cwd, "new.bin"), Buffer.from([0, 0xff, 2]));
  run(cwd, "run", "end", "--run", id, "--verdict", "pass");
  const last = read(path).git.endChanges;
  assert.deepEqual(last.paths, ["new.bin"]);
  assert.match(last.diffSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(last.diffSha256, first);

  const snapshot = () => read(run(cwd, "run", "start", "--title", "Snapshot").path).git.startChanges;
  renameSync(join(cwd, "new.bin"), join(cwd, "renamed.bin"));
  const renamed = snapshot();
  assert.match(renamed.diffSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(renamed.diffSha256, last.diffSha256);
  mkdirSync(join(cwd, ".alibai"), { recursive: true });
  for (const file of ["large.ignored", ".alibai/large.bin"]) {
    const excluded = join(cwd, file);
    writeFileSync(excluded, "");
    truncateSync(excluded, 32 * 1024 * 1024 + 1);
  }
  assert.deepEqual(snapshot(), renamed);
  truncateSync(join(cwd, "renamed.bin"), 32 * 1024 * 1024);
  assert.match(snapshot().diffSha256, /^[0-9a-f]{64}$/);
  truncateSync(join(cwd, "renamed.bin"), 32 * 1024 * 1024 + 1);
  writeFileSync(join(cwd, "other.txt"), "also changed");
  assert.deepEqual(snapshot(), { paths: ["other.txt", "renamed.bin"], diffSha256: null });
});

test("untracked symlinks hash link text without reading external targets", { skip: process.platform === "win32" }, (t) => {
  const cwd = repo(t);
  const external = repo(t);
  commit(cwd, "initial");
  const target = join(external, "outside");
  const link = join(cwd, "link");
  writeFileSync(target, "external");
  truncateSync(target, 32 * 1024 * 1024 + 1);
  symlinkSync(target, link);
  const { path, id } = run(cwd, "run", "start", "--title", "Symlink");
  const digest = (text) => addUntrackedToHash(createHash("sha256").update("0\n0\n"), "link", text, "l").digest("hex");
  assert.deepEqual(read(path).git.startChanges, { paths: ["link"], diffSha256: digest(target) });
  const replacement = `${external}/./outside`;
  rmSync(link);
  symlinkSync(replacement, link);
  run(cwd, "run", "end", "--run", id, "--verdict", "pass");
  assert.deepEqual(read(path).git.endChanges, { paths: ["link"], diffSha256: digest(replacement) });
});

test("staged and worktree patches hash consistently across Git diff settings", (t) => {
  const cwd = repo(t);
  const files = ["a.txt", "z-é.txt"];
  const original = Array.from({ length: 20 }, (_, index) => index % 4 === 2 ? "" : `row ${index}`);
  const write = (lines) => files.forEach((file) => writeFileSync(join(cwd, file), lines.join("\n") + "\n"));
  write(original);
  git(cwd, "add", ".");
  commit(cwd, "initial");
  const staged = original.with(1, "staged").with(10, "also staged");
  write(staged);
  git(cwd, "add", ".");
  write(staged.with(3, "unstaged").with(16, "also unstaged"));
  const { path, id } = run(cwd, "run", "start", "--title", "Git configuration");
  const before = read(path).git.startChanges;
  assert.match(before.diffSha256, /^[0-9a-f]{64}$/);
  const preConfig = [git(cwd, "diff"), git(cwd, "diff", "--cached")];
  writeFileSync(join(cwd, ".git", "test-diff-order"), "z-*\na.txt\n");
  for (const [key, value] of Object.entries({
    "diff.orderFile": ".git/test-diff-order", "diff.noprefix": "true", "diff.mnemonicPrefix": "true",
    "color.diff": "always", "diff.context": "1", "diff.interHunkContext": "10", "diff.indentHeuristic": "false",
    "diff.algorithm": "histogram", "diff.renames": "copies", "diff.suppressBlankEmpty": "true",
    "core.quotePath": "false", "core.abbrev": "5", "core.bigFileThreshold": "1",
  })) git(cwd, "config", key, value);
  assert.notEqual(git(cwd, "diff"), preConfig[0]);
  assert.notEqual(git(cwd, "diff", "--cached"), preConfig[1]);
  execFileSync(process.execPath, [cli, "run", "end", "--run", id, "--verdict", "pass", "--json"], {
    cwd, env: { ...process.env, GIT_DIFF_OPTS: "--unified=0" },
  });
  assert.deepEqual(read(path).git.endChanges, before);
});

test("the start and end snapshots independently handle clean and unborn states", (t) => {
  const cwd = repo(t);
  const { id, path } = run(cwd, "run", "start", "--title", "Clean start");
  assert.equal(Object.hasOwn(read(path).git, "startChanges"), false);
  writeFileSync(join(cwd, "staged.txt"), "first edit");
  git(cwd, "add", "staged.txt");
  const dirty = run(cwd, "run", "start", "--title", "Unborn dirty");
  assert.deepEqual(read(dirty.path).git.startChanges, { paths: ["staged.txt"], diffSha256: null });
  run(cwd, "run", "end", "--run", id, "--verdict", "pass");
  assert.equal(read(path).git.dirty, false);
  assert.deepEqual(read(path).git.endChanges, { paths: ["staged.txt"], diffSha256: null });
  commit(cwd, "initial");
  run(cwd, "run", "end", "--run", dirty.id, "--verdict", "pass");
  assert.equal(Object.hasOwn(read(dirty.path).git, "endChanges"), false);
});

test("Git read errors preserve run evidence and retain any readable paths", { skip: process.platform === "win32" }, (t) => {
  const cwd = repo(t);
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const bin = mkdtempSync(join(tmpdir(), "alibai-git-shim-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    "for arg do",
    '  if [ "$arg" = "$ALIBAI_FAIL_GIT_COMMAND" ]; then printf "partial output"; exit 1; fi',
    "done",
    'exec "$ALIBAI_REAL_GIT" "$@"',
  ].join("\n"), { mode: 0o700 });
  const invoke = (command, ...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args, "--json"], {
    cwd, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`,
      ALIBAI_REAL_GIT: realGit, ALIBAI_FAIL_GIT_COMMAND: command },
  }));
  const head = commit(cwd, "initial");
  writeFileSync(join(cwd, "staged.txt"), "content");
  git(cwd, "add", "staged.txt");
  const { id, path } = invoke("diff", "run", "start", "--title", "Unavailable diff");
  assert.deepEqual(read(path).git.startChanges, { paths: ["staged.txt"], diffSha256: null });
  invoke("status", "run", "end", "--run", id, "--verdict", "pass");
  assert.equal(read(path).git.endChanges, null);
  assert.equal(read(path).verdict, "pass");
  const missingStatus = invoke("status", "run", "start", "--title", "Unavailable status");
  assert.deepEqual(read(missingStatus.path).git, { branch: "main", baseSha: null, headSha: head, startChanges: null });
});

test("CLI handles an unborn branch, detached HEAD, and explicit run or base", (t) => {
  const cwd = repo(t);
  const first = run(cwd, "run", "start", "--title", "Unborn");
  assert.deepEqual(read(first.path).git, { branch: "main", baseSha: null, headSha: null, dirty: false });
  assert.equal(read(first.path).platform, "web");
  assert.equal(read(first.path).agent, undefined);

  const head = commit(cwd, "only commit");
  git(cwd, "checkout", "--quiet", "--detach");
  const second = run(cwd, "run", "start", "--title", "Detached");
  assert.deepEqual(read(second.path).git, { branch: null, baseSha: null, headSha: head, dirty: false });
  const third = run(cwd, "run", "start", "--title", "Explicit base", "--base", "main");
  assert.deepEqual(read(third.path).git, { branch: null, baseSha: head, headSha: head, dirty: false });
  assert.deepEqual(run(cwd, "list").runs.map((entry) => entry.id), [third.id, second.id, first.id]);
  run(cwd, "run", "end", "--run", first.id, "--verdict", "info");
  assert.equal(read(first.path).summary, "Verdict recorded as info.");
  assert.equal(read(second.path).verdict, undefined);
  fail(cwd, ["run", "start", "--title", "Bad base", "--base", "missing"], /does not resolve/);
});

test("check records exceptions without after and preserves explicit JSON null", (t) => {
  const cwd = repo(t);
  const { path } = run(cwd, "run", "start", "--title", "Exceptions");
  const args = ["check", "--target", "parse", "--input", "null", "--before", "false"];
  fail(cwd, args, /Provide --after with a JSON value or --error for an exception/);
  run(cwd, ...args, "--error", "TypeError");
  run(cwd, ...args, "--after", "null");
  const [exception, ordinary] = read(path).checks;
  assert.equal(exception.error, "TypeError");
  assert.equal(Object.hasOwn(exception, "after"), false);
  assert.equal(ordinary.after, null);
});

test("discovery reports invalid runs and keeps implicit recording usable", (t) => {
  const cwd = repo(t);
  const started = run(cwd, "run", "start", "--title", "Healthy");
  const invalid = [randomUUID(), randomUUID(), randomUUID()].sort();
  const [missing, malformed, nonFile] = invalid.map((id) => {
    const directory = join(dirname(dirname(started.path)), id);
    mkdirSync(directory);
    return join(directory, "run.json");
  });
  writeFileSync(malformed, "not JSON");
  mkdirSync(nonFile);
  const listed = spawnSync(process.execPath, [cli, "list", "--json"], { cwd, encoding: "utf8" });
  assert.equal(listed.status, 0);
  assert.equal(listed.stderr, "");
  const { runs, invalidRuns } = JSON.parse(listed.stdout);
  assert.deepEqual(runs.map(({ id }) => id), [started.id]);
  assert.deepEqual(invalidRuns.map(({ id, path }) => ({ id, path })),
    invalid.map((id, index) => ({ id, path: [missing, malformed, nonFile][index] })));
  assert.match(invalidRuns[0].error, /ENOENT/);
  assert.match(invalidRuns[1].error, /invalid JSON/);
  assert.match(invalidRuns[2].error, /Expected a regular file/);

  writeFileSync(join(cwd, "after.png"), "test image");
  const step = spawnSync(process.execPath, [cli, "step", "--action", "Tap", "--after", "after.png"], {
    cwd, encoding: "utf8",
  });
  assert.equal(step.status, 0);
  assert.match(step.stdout, new RegExp(started.id));
  assert.match(step.stderr, /Skipping invalid run/);
  assert.deepEqual(run(cwd, "check", "--target", "parse", "--input", "null", "--before", "false", "--after", "true"), started);
  assert.deepEqual(run(cwd, "run", "end", "--verdict", "pass"), started);
  assert.equal(read(started.path).verdict, "pass");
  const human = spawnSync(process.execPath, [cli, "list"], { cwd, encoding: "utf8" });
  assert.equal(human.status, 0);
  assert.match(human.stdout, /Healthy/);
  assert.match(human.stderr, /Skipping invalid run/);
});

test("JSON mutations warn when implicit selection skips a newer damaged run", (t) => {
  const cwd = repo(t);
  const older = run(cwd, "run", "start", "--title", "Older");
  const newer = run(cwd, "run", "start", "--title", "Newer");
  writeFileSync(newer.path, "not JSON");
  writeFileSync(join(cwd, "after.png"), "test image");
  const stepArgs = ["step", "--action", "Tap", "--after", "after.png"];
  const checkArgs = ["check", "--target", "parse", "--input", "null", "--before", "null", "--after", "true"];
  const invoke = (args) => spawnSync(process.execPath, [cli, "--json", ...args], { cwd, encoding: "utf8" });

  const explicit = invoke([...checkArgs, "--run", older.id]);
  assert.equal(explicit.status, 0);
  assert.deepEqual(JSON.parse(explicit.stdout), older);
  assert.equal(explicit.stderr, "");

  for (const args of [stepArgs, checkArgs, ["run", "end", "--verdict", "pass"]]) {
    const implicit = invoke(args);
    assert.equal(implicit.status, 0);
    assert.deepEqual(JSON.parse(implicit.stdout), older);
    assert.match(implicit.stderr, /Skipping invalid run/);
    assert.ok(implicit.stderr.includes(newer.path));
  }
  assert.equal(read(older.path).verdict, "pass");
  assert.equal(readFileSync(newer.path, "utf8"), "not JSON");
});

test("a timed-out writer leaves the lock untouched and reports manual recovery", (t) => {
  const cwd = repo(t);
  const { path } = run(cwd, "run", "start", "--title", "Locked");
  const lock = join(dirname(path), ".lock");
  mkdirSync(lock);
  const preload = join(cwd, "advance-clock.cjs");
  writeFileSync(preload, "let now = Date.now(); Date.now = () => (now += 6000);");
  fail(cwd, ["run", "end", "--verdict", "info"],
    /If all writers for this run have exited, remove the empty lock with rmdir -- '/,
    { ...process.env, NODE_OPTIONS: `--require="${preload}"` });
  assert.deepEqual(readdirSync(lock), []);
  assert.equal(read(path).verdict, undefined);
});

test("global flags are recognized only in option positions", (t) => {
  const cwd = repo(t);
  const started = run(cwd, "run", "start", "--title=--json", "--agent", "--help");
  assert.equal(read(started.path).title, "--json");
  assert.equal(read(started.path).agent, "--help");
  const help = run(cwd, "step", "-h");
  assert.match(help.usage, /^Usage/);
  const literal = spawnSync(process.execPath, [cli, "run", "start", "--title", "--json"], {
    cwd, encoding: "utf8",
  });
  assert.equal(literal.status, 0);
  assert.equal(read(literal.stdout.trim().split("\t")[1]).title, "--json");
  fail(cwd, ["list", "--", "--help", "--json"], /Unexpected argument "--help"/);
});

test("bad flags and copy or write failures leave the existing record intact", (t) => {
  const cwd = repo(t);
  const { path } = run(cwd, "run", "start", "--title", "Failure cases");
  const previous = readFileSync(path);
  const screenshots = join(dirname(path), "screenshots");
  writeFileSync(join(cwd, "ok.png"), "test image");
  fail(cwd, ["step", "--action", "Tap"], /at least one screenshot/);
  fail(cwd, ["step", "--action", "Tap", "--before", "ok.png", "--after", "unsupported.svg"],
    /Screenshot must use a PNG, JPG, JPEG, or WebP extension/);
  fail(cwd, ["step", "--action", "Tap", "--before", "ok.png", "--after", "absent.png"], /Screenshot was not found/);
  fail(cwd, ["check", "--target", "T", "--input", "nope", "--before", "null", "--after", "null"], /--input: invalid JSON/);
  fail(cwd, ["run", "end", "--verdict", "pass", "--summary", "two\nlines"], /one non-empty line/);
  fail(cwd, ["run", "end", "--verdict", "pass", "--run", "../outside"], /run UUID/);
  fail(cwd, ["list", "--title", "unexpected"], /Unknown option/);

  const preload = join(cwd, "fail-write.cjs");
  writeFileSync(preload, `
    const fs = require("node:fs/promises");
    const rename = fs.rename;
    fs.rename = (source, destination) => destination.endsWith("run.json")
      ? Promise.reject(Object.assign(new Error("simulated write failure"), { code: "EIO" }))
      : rename(source, destination);
  `);
  fail(cwd, ["step", "--action", "Tap", "--before", "ok.png"], /simulated write failure/,
    { ...process.env, NODE_OPTIONS: `--require="${preload}"` });
  assert.deepEqual(readFileSync(path), previous);
  assert.deepEqual(readdirSync(screenshots), []);
  assert.deepEqual(readdirSync(dirname(path)).sort(), ["run.json", "screenshots"]);

  writeFileSync(preload, `
    const fs = require("node:fs/promises");
    fs.rmdir = () => Promise.reject(new Error("simulated cleanup failure"));
  `);
  fail(cwd, ["step", "--action", "Tap", "--after", "absent.png"], /Screenshot was not found/,
    { ...process.env, NODE_OPTIONS: `--require="${preload}"` });
});

test("parallel CLI writers preserve every check and keep step order consecutive", async (t) => {
  const cwd = repo(t);
  const { id, path } = run(cwd, "run", "start", "--title", "Concurrent");
  writeFileSync(join(cwd, "after.png"), "test image");
  await Promise.all(Array.from({ length: 12 }, (_, index) => {
    const args = index % 2 === 0
      ? ["step", "--action", String(index), "--after", "after.png"]
      : ["check", "--target", String(index), "--input", "null", "--before", "null", "--after", "[]"];
    return exec(process.execPath, [cli, ...args, "--run", id], { cwd });
  }));
  const recorded = read(path);
  assert.deepEqual(recorded.steps.map((step) => step.order), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(recorded.steps.map((step) => Number(step.action)).sort((a, b) => a - b), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(recorded.checks.map((check) => Number(check.target)).sort((a, b) => a - b), [1, 3, 5, 7, 9, 11]);
  assert.equal(readdirSync(join(dirname(path), "screenshots")).length, 6);
});

function minimalPng(width, height, physPpu) {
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
  const chunks = [sig, chunk("IHDR", ihdr)];
  if (physPpu !== undefined) {
    const phys = Buffer.alloc(9);
    phys.writeUInt32BE(physPpu, 0);
    phys.writeUInt32BE(physPpu, 4);
    phys[8] = 1; // meter
    chunks.push(chunk("pHYs", phys));
  }
  chunks.push(chunk("IDAT", Buffer.alloc(0)), chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

test("step validates screenshot dimensions against --viewport and before/after consistency", (t) => {
  const cwd = repo(t);
  const { id, path } = run(cwd, "run", "start", "--title", "Viewport validation", "--platform", "web");
  const screenshots = join(dirname(path), "screenshots");
  const writePng = (name, w, h, ppu) => {
    const file = join(cwd, name);
    writeFileSync(file, minimalPng(w, h, ppu));
    return file;
  };
  const phone1x = writePng("phone-1x.png", 375, 812);
  const phone2x = writePng("phone-2x.png", 750, 1624);
  const phone3x = writePng("phone-3x.png", 1125, 2436);
  const phone2xPhys = writePng("phone-2x-phys.png", 750, 1624, 5669); // 144 DPI -> 2x
  const phone3x288 = writePng("phone-3x-288.png", 1125, 2436, 11339); // 288 DPI (96*3) -> 3x
  const phoneTall = writePng("phone-tall.png", 375, 2400);
  const phoneTall2x = writePng("phone-tall-2x.png", 750, 4800);
  const phoneShort2xTall = writePng("phone-mid-2x.png", 750, 2400);
  const clamped = writePng("clamped.png", 500, 725);
  const wrongHalfHeight = writePng("wrong-half.png", 750, 812);
  const desktop1x = writePng("desktop-1x.png", 1440, 900);
  const desktop2x = writePng("desktop-2x.png", 2880, 1800);

  // Reject clamped, mislabeled, pHYs-mismatched, and mismatched before/after pairs without leaving orphan files.
  fail(cwd, ["step", "--run", id, "--action", "Clamped", "--before", clamped, "--after", clamped, "--viewport", "375x812"],
    /500x725px.*does not match --viewport 375x812/);
  fail(cwd, ["step", "--run", id, "--action", "Clamped px", "--after", clamped, "--viewport", "375px"],
    /500x725px.*does not match --viewport 375px/);
  fail(cwd, ["step", "--run", id, "--action", "Mislabeled", "--after", desktop1x, "--viewport", "375x812"],
    /1440x900px.*does not match --viewport 375x812/);
  fail(cwd, ["step", "--run", id, "--action", "Short 2x width", "--after", wrongHalfHeight, "--viewport", "375x812"],
    /750x812px.*does not match --viewport 375x812/);
  fail(cwd, ["step", "--run", id, "--action", "pHYs 2x as physical", "--after", phone2xPhys, "--viewport", "750x1624"],
    /750x1624px.*does not match --viewport 750x1624 at 2x \(from PNG pHYs\)/);
  fail(cwd, ["step", "--run", id, "--action", "pHYs 288 as physical", "--after", phone3x288, "--viewport", "1125x2436"],
    /1125x2436px.*does not match --viewport 1125x2436 at 3x \(from PNG pHYs\)/);
  fail(cwd, ["step", "--run", id, "--action", "Mismatch pair", "--before", phone1x, "--after", desktop1x, "--viewport", "375x812"],
    /Screenshot dimensions do not match.*375x812px.*1440x900px/);
  fail(cwd, ["step", "--run", id, "--action", "Mismatch clamped pair", "--before", phone1x, "--after", clamped, "--viewport", "375x812"],
    /Screenshot dimensions do not match.*375x812px.*500x725px/);
  fail(cwd, ["step", "--run", id, "--action", "Mismatch tall height pair", "--before", phone1x, "--after", phoneShort2xTall, "--viewport", "375x812"],
    /Screenshot dimensions do not match.*375x812px.*750x2400px/);
  fail(cwd, ["step", "--run", id, "--action", "Mixed DPR with fixed --dpr", "--before", phone1x, "--after", phone2x, "--viewport", "375x812", "--dpr", "2"],
    /Screenshot dimensions do not match.*375x812px.*750x1624px/);
  fail(cwd, ["step", "--run", id, "--action", "Wrong dpr", "--after", phone1x, "--viewport", "375x812", "--dpr", "2"],
    /375x812px.*does not match --viewport 375x812 at --dpr 2/);
  fail(cwd, ["step", "--run", id, "--action", "Bad dpr", "--after", phone1x, "--dpr", "0"], /--dpr must be a positive number/);
  assert.deepEqual(read(path).steps, []);
  assert.deepEqual(readdirSync(screenshots), []);

  // Accept valid 1x, 2x, 3x, mixed-DPR logical pairs, pHYs logical matches, full-page, width-only, and custom labels.
  run(cwd, "step", "--run", id, "--action", "Phone 1x", "--before", phone1x, "--after", phone1x, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone 2x", "--before", phone2x, "--after", phone2x, "--viewport", "375x812", "--dpr", "2");
  run(cwd, "step", "--run", id, "--action", "Phone 1x+2x mixed DPR", "--before", phone1x, "--after", phone2x, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone 1x+3x 288 DPI", "--before", phone1x, "--after", phone3x288, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone pHYs 2x", "--after", phone2xPhys, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone 3x", "--after", phone3x, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone tall", "--before", phoneTall, "--after", phoneTall2x, "--viewport", "375x812");
  run(cwd, "step", "--run", id, "--action", "Phone px", "--before", phone1x, "--after", phone2x, "--viewport", "375px");
  run(cwd, "step", "--run", id, "--action", "Desktop 2x", "--before", desktop2x, "--after", desktop2x, "--viewport", "1440x900");
  run(cwd, "step", "--run", id, "--action", "Custom label", "--after", desktop1x, "--viewport", "custom desktop");
  assert.deepEqual(read(path).steps.map(({ viewport }) => viewport), [
    "375x812", "375x812", "375x812", "375x812", "375x812", "375x812", "375x812", "375px", "1440x900", "custom desktop",
  ]);
});

test("screenshot helpers map pHYs DPI accurately and validate logical dimensions", () => {
  const { dimensionsMatch, imageDimensions, logicalViewport, matchesViewportDimensions } = require("../dist/screenshot");

  const phys144 = imageDimensions(minimalPng(750, 1624, 5669)); // 144 DPI (72*2) -> 2x
  const phys192 = imageDimensions(minimalPng(750, 1624, 7559)); // 192 DPI (96*2) -> 2x
  const phys216 = imageDimensions(minimalPng(1125, 2436, 8504)); // 216 DPI (72*3) -> 3x
  const phys288 = imageDimensions(minimalPng(1125, 2436, 11339)); // 288 DPI (96*3) -> 3x
  const phys384 = imageDimensions(minimalPng(1500, 3248, 15118)); // 384 DPI (96*4) -> 4x

  assert.equal(phys144.dpr, 2);
  assert.equal(phys192.dpr, 2);
  assert.equal(phys216.dpr, 3);
  assert.equal(phys288.dpr, 3);
  assert.equal(phys384.dpr, 4);
  assert.deepEqual(logicalViewport(phys288), { viewport: "375x812", scaled: true });
  assert.deepEqual(logicalViewport(phys384), { viewport: "375x812", scaled: true });

  // pHYs DPR is enforced against --viewport unless overridden by explicit --dpr.
  assert.equal(matchesViewportDimensions(phys144, "750x1624"), false);
  assert.equal(matchesViewportDimensions(phys144, "375x812"), true);
  assert.equal(matchesViewportDimensions(phys144, "750x1624", 1), true);
  assert.equal(matchesViewportDimensions(phys288, "1125x2436"), false);
  assert.equal(matchesViewportDimensions(phys288, "281x609"), false);
  assert.equal(matchesViewportDimensions(phys288, "375x812"), true);

  // Logical before/after comparison allows mixed valid DPRs for the same logical viewport and rejects mismatches.
  const plain1x = { width: 375, height: 812 };
  const plain2x = { width: 750, height: 1624 };
  assert.equal(dimensionsMatch(plain1x, plain2x, "375x812"), true);
  assert.equal(dimensionsMatch(plain1x, plain2x, "375px"), true);
  assert.equal(dimensionsMatch(plain1x, plain2x), true);
  assert.equal(dimensionsMatch(plain1x, phys288, "375x812"), true);
  assert.equal(dimensionsMatch(plain1x, plain2x, "375x812", 2), false);
  assert.equal(dimensionsMatch(plain1x, { width: 1440, height: 900 }, "375x812"), false);
  assert.equal(dimensionsMatch(plain1x, { width: 500, height: 725 }, "375x812"), false);
  assert.equal(dimensionsMatch(plain1x, { width: 750, height: 2400 }, "375x812"), false);
  assert.equal(dimensionsMatch(plain1x, { width: 450, height: 974 }), false);
});

test("step infers logical Retina viewport from PNG pHYs or --dpr and warns on unscaled web inference", (t) => {
  const cwd = repo(t);
  const webRun = run(cwd, "run", "start", "--title", "Web DPR inference", "--platform", "web");
  const iosRun = run(cwd, "run", "start", "--title", "iOS inference", "--platform", "ios");
  const plain2x = join(cwd, "plain-2x.png");
  const phys2x = join(cwd, "phys-2x.png");
  const phys3x = join(cwd, "phys-3x.png");
  const phys3x288 = join(cwd, "phys-3x-288.png");
  writeFileSync(plain2x, minimalPng(750, 1624));
  writeFileSync(phys2x, minimalPng(750, 1624, 5669)); // 144 DPI -> 2x
  writeFileSync(phys3x, minimalPng(1125, 2436, 8504)); // 216 DPI -> 3x
  writeFileSync(phys3x288, minimalPng(1125, 2436, 11339)); // 288 DPI -> 3x

  const invoke = (...args) => spawnSync(process.execPath, [cli, "--json", ...args], { cwd, encoding: "utf8" });

  // Web run without --viewport or DPR metadata emits stderr warning and stores physical dimensions.
  const warned = invoke("step", "--run", webRun.id, "--action", "Unscaled", "--after", plain2x);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /Inferred --viewport 750x1624 from physical image pixels/);

  // Web run with --dpr 2 derives logical 375x812 with no warning.
  const withDpr = invoke("step", "--run", webRun.id, "--action", "Explicit dpr", "--after", plain2x, "--dpr", "2");
  assert.equal(withDpr.status, 0, withDpr.stderr);
  assert.equal(withDpr.stderr, "");

  // Web run with PNG pHYs 144 DPI / 216 DPI / 288 DPI derives logical 375x812 with no warning.
  const withPhys2x = invoke("step", "--run", webRun.id, "--action", "pHYs 2x", "--after", phys2x);
  assert.equal(withPhys2x.status, 0, withPhys2x.stderr);
  assert.equal(withPhys2x.stderr, "");

  const withPhys3x = invoke("step", "--run", webRun.id, "--action", "pHYs 3x", "--after", phys3x);
  assert.equal(withPhys3x.status, 0, withPhys3x.stderr);
  assert.equal(withPhys3x.stderr, "");

  const withPhys3x288 = invoke("step", "--run", webRun.id, "--action", "pHYs 3x 288 DPI", "--after", phys3x288);
  assert.equal(withPhys3x288.status, 0, withPhys3x288.stderr);
  assert.equal(withPhys3x288.stderr, "");

  assert.deepEqual(read(webRun.path).steps.map(({ viewport }) => viewport), [
    "750x1624", "375x812", "375x812", "375x812", "375x812",
  ]);

  // Non-web run omitting --viewport does not emit the web physical-pixel warning.
  const iosStep = invoke("step", "--run", iosRun.id, "--action", "iOS", "--after", plain2x);
  assert.equal(iosStep.status, 0, iosStep.stderr);
  assert.equal(iosStep.stderr, "");
  assert.equal(read(iosRun.path).steps[0].viewport, "750x1624");
});

test("sharedDataDir resolves overrides and XDG paths and rejects relative or blank ALIBAI_DATA_DIR", (t) => {
  const { sharedDataDir } = require("../dist/store");
  const custom = join(tmpdir(), "alibai-data-override");
  assert.equal(sharedDataDir({ ALIBAI_DATA_DIR: custom }), custom);
  for (const invalid of ["", "   ", "relative/path", ".", "./local-data", "../up"]) {
    assert.throws(() => sharedDataDir({ ALIBAI_DATA_DIR: invalid }), /ALIBAI_DATA_DIR must be an absolute path/);
  }
  if (process.platform !== "win32") {
    const xdg = join(tmpdir(), "alibai-xdg-data");
    assert.equal(sharedDataDir({ XDG_DATA_HOME: xdg }), join(xdg, "alibai"));
    assert.notEqual(sharedDataDir({ XDG_DATA_HOME: "relative/xdg" }), join("relative/xdg", "alibai"));
  }

  const cwd = repo(t);
  for (const bad of ["", "   ", "./relative-runs"]) {
    const badEnv = { ...process.env, ALIBAI_DATA_DIR: bad };
    for (const args of [
      ["run", "start", "--title", "Bad data dir"],
      ["list"],
      ["prune", "--keep", "0", "--dry-run"],
      ["open"],
      ["runs", "import"],
    ]) {
      fail(cwd, args, /ALIBAI_DATA_DIR must be an absolute path/, badEnv);
    }
  }
});

test("gitProject normalizes sibling worktrees, strips remote credentials, and isolates concurrent open runs", (t) => {
  const { sanitizeRemoteUrl } = require("../dist/git");
  assert.equal(sanitizeRemoteUrl("https://user:ghp_secret@github.com/org/repo.git"), "https://github.com/org/repo.git");
  assert.equal(sanitizeRemoteUrl("https://token@github.com/org/repo.git"), "https://github.com/org/repo.git");
  assert.equal(sanitizeRemoteUrl("ssh://user:pass@github.com:22/org/repo.git"), "ssh://github.com:22/org/repo.git");
  assert.equal(sanitizeRemoteUrl("git@github.com:kut7728/alibi-for-ai.git"), "git@github.com:kut7728/alibi-for-ai.git");
  assert.equal(sanitizeRemoteUrl("alice:secret@github.com:org/repo.git"), "github.com:org/repo.git");
  assert.equal(sanitizeRemoteUrl("   "), undefined);

  const dataDir = isolatedDataDir(t);
  const baseDir = mkdtempSync(join(tmpdir(), "alibai-multi-wt-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const repoA = join(baseDir, "repo-alpha");
  const repoAWorktree = join(baseDir, "repo-alpha-feat");
  const repoB = join(baseDir, "repo-beta");
  mkdirSync(repoA);
  mkdirSync(repoB);
  git(repoA, "init", "--initial-branch=main");
  git(repoA, "remote", "add", "origin", "https://alice:secret_token@github.com/example/repo-alpha.git");
  commit(repoA, "init A");
  git(repoA, "worktree", "add", "-b", "feat/ui", repoAWorktree);
  git(repoB, "init", "--initial-branch=main");
  commit(repoB, "init B");

  const runMain = run(repoA, "run", "start", "--title", "Main worktree run");
  const runLinked = run(repoAWorktree, "run", "start", "--title", "Linked worktree run");
  const runB = run(repoB, "run", "start", "--title", "Repo B run");

  const mainRecord = read(runMain.path);
  const linkedRecord = read(runLinked.path);
  const bRecord = read(runB.path);
  assert.equal(mainRecord.formatVersion, 2);
  assert.equal(linkedRecord.formatVersion, 2);
  assert.equal(mainRecord.project.name, "repo-alpha");
  assert.equal(linkedRecord.project.name, "repo-alpha");
  assert.equal(mainRecord.project.commonDir, linkedRecord.project.commonDir);
  assert.notEqual(mainRecord.project.worktree, linkedRecord.project.worktree);
  assert.equal(mainRecord.project.remote, "https://github.com/example/repo-alpha.git");
  assert.equal(linkedRecord.project.remote, "https://github.com/example/repo-alpha.git");
  assert.equal(bRecord.project.remote, undefined);
  assert.equal(dirname(dirname(runMain.path)), join(dataDir, "runs"));

  // Implicit check in repoA main MUST attach to runMain, NOT the newer runLinked or runB!
  const checkMain = run(repoA, "check", "--target", "calcMain", "--input", "1", "--before", "1", "--after", "2", "--result", "pass");
  assert.equal(checkMain.id, runMain.id);
  const checkLinked = run(repoAWorktree, "check", "--target", "calcLinked", "--input", "2", "--before", "2", "--after", "3", "--result", "pass");
  assert.equal(checkLinked.id, runLinked.id);
  const checkB = run(repoB, "check", "--target", "calcB", "--input", "3", "--before", "3", "--after", "4", "--result", "pass");
  assert.equal(checkB.id, runB.id);

  // Explicit --run <id> resolves any UUID in central storage even from a different worktree.
  const explicit = run(repoA, "check", "--run", runLinked.id, "--target", "explicit", "--input", "0", "--before", "0", "--after", "1", "--result", "pass");
  assert.equal(explicit.id, runLinked.id);
  assert.equal(read(runMain.path).checks.length, 1);
  assert.equal(read(runLinked.path).checks.length, 2);

  // Ending main worktree run implicitly ends only runMain; second implicit end fails because no open run remains in main worktree.
  assert.equal(run(repoA, "run", "end", "--verdict", "pass").id, runMain.id);
  fail(repoA, ["run", "end", "--verdict", "pass"], /No open run/);
  assert.equal(run(repoAWorktree, "run", "end", "--verdict", "fail").id, runLinked.id);
  assert.equal(run(repoB, "run", "end", "--verdict", "pass").id, runB.id);

  // list defaults to current repo (both sibling worktrees share repoA), --all spans all repos, outside git spans all repos.
  const listA = run(repoA, "list");
  assert.deepEqual(listA.runs.map(({ id }) => id).sort(), [runMain.id, runLinked.id].sort());
  const listALinked = run(repoAWorktree, "list");
  assert.deepEqual(listALinked.runs.map(({ id }) => id).sort(), [runMain.id, runLinked.id].sort());
  const listB = run(repoB, "list");
  assert.deepEqual(listB.runs.map(({ id }) => id), [runB.id]);
  const listAllFromA = run(repoA, "list", "--all");
  assert.deepEqual(listAllFromA.runs.map(({ id }) => id).sort(), [runMain.id, runLinked.id, runB.id].sort());

  const outside = mkdtempSync(join(tmpdir(), "alibai-outside-git-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const listOutside = run(outside, "list");
  assert.deepEqual(listOutside.runs.map(({ id }) => id).sort(), [runMain.id, runLinked.id, runB.id].sort());

  // prune defaults to current repo (keeps repoB untouched), --all spans all repos, and outside git spans all repos.
  const dryPruneA = run(repoA, "prune", "--keep", "1", "--dry-run");
  assert.equal(dryPruneA.planned.length, 1);
  assert.ok([runMain.id, runLinked.id].includes(dryPruneA.planned[0].id));
  const pruneA = run(repoA, "prune", "--keep", "0", "--yes");
  assert.deepEqual(pruneA.deleted.map(({ id }) => id).sort(), [runMain.id, runLinked.id].sort());
  assert.deepEqual(run(repoB, "list").runs.map(({ id }) => id), [runB.id]);

  // Outside git repo, prune operates across all remaining runs cleanly.
  const pruneOutside = run(outside, "prune", "--keep", "0", "--yes");
  assert.deepEqual(pruneOutside.deleted.map(({ id }) => id), [runB.id]);
  assert.deepEqual(run(outside, "list").runs, []);
});

test("alibai runs import copies worktree and shared runs atomically, enriches v1 in repos, and preserves originals", (t) => {
  const dataDir = isolatedDataDir(t);
  const baseDir = mkdtempSync(join(tmpdir(), "alibai-import-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const repoDir = join(baseDir, "legacy-app");
  const wtDir = join(baseDir, "legacy-app-wt");
  const externalDir = join(baseDir, "external-share");
  mkdirSync(repoDir);
  mkdirSync(externalDir);
  git(repoDir, "init", "--initial-branch=main");
  commit(repoDir, "base");
  git(repoDir, "worktree", "add", "-b", "feat/old", wtDir);

  const sampleRun = require("../examples/cart-rounding/run.json");
  const sampleComments = require("../examples/cart-rounding/comments.json");
  const sampleShot = readFileSync(join(__dirname, "fixtures/cart-after.png"));

  function makeLegacyV1Run(parentRunsDir, id, title, branch) {
    const dir = join(parentRunsDir, id);
    mkdirSync(join(dir, "screenshots"), { recursive: true });
    const stepId = randomUUID();
    const runObj = {
      formatVersion: 1,
      id,
      title,
      createdAt: sampleRun.createdAt,
      endedAt: sampleRun.endedAt,
      platform: "web",
      git: { branch, baseSha: null, headSha: "a".repeat(40), dirty: false },
      steps: [{
        id: stepId, order: 1, action: "Check", after: "screenshots/shot.png", note: "", result: "pass",
      }],
      checks: [],
      verdict: "pass",
      summary: "Legacy summary.",
    };
    const commentsObj = { [stepId]: [{ id: randomUUID(), text: "Imported note", createdAt: sampleRun.createdAt }] };
    const runText = JSON.stringify(runObj, null, 2) + "\n";
    const commentsText = JSON.stringify(commentsObj, null, 2) + "\n";
    writeFileSync(join(dir, "run.json"), runText);
    writeFileSync(join(dir, "screenshots", "shot.png"), sampleShot);
    writeFileSync(join(dir, "comments.json"), commentsText);
    return { dir, runText, commentsText };
  }

  const mainId = randomUUID();
  const wtId = randomUUID();
  const extSingleId = randomUUID();
  const extContainerId = randomUUID();

  const mainLegacy = makeLegacyV1Run(join(repoDir, ".alibai", "runs"), mainId, "Main legacy run", "main");
  const wtLegacy = makeLegacyV1Run(join(wtDir, ".alibai", "runs"), wtId, "Worktree legacy run", "feat/old");
  const extSingle = makeLegacyV1Run(externalDir, extSingleId, "External shared single run", "release");
  const extRunsDir = join(externalDir, "shared-runs");
  const extContainer = makeLegacyV1Run(extRunsDir, extContainerId, "External container run", "hotfix");

  // Never auto-migrate when listing!
  assert.deepEqual(run(repoDir, "list").runs, []);
  assert.deepEqual(run(repoDir, "list", "--all").runs, []);

  // 1. Default `alibai runs import` discovers ALL worktrees of repoDir and upgrades copied runs v1 -> v2.
  const firstImport = run(repoDir, "runs", "import");
  assert.equal(firstImport.target, join(dataDir, "runs"));
  assert.deepEqual(firstImport.imported.map(({ id }) => id).sort(), [mainId, wtId].sort());
  assert.ok(firstImport.imported.every(({ upgraded }) => upgraded === true));
  assert.deepEqual(firstImport.skipped, []);
  assert.deepEqual(firstImport.invalid, []);

  // Source files remain untouched byte-for-byte!
  assert.equal(readFileSync(join(mainLegacy.dir, "run.json"), "utf8"), mainLegacy.runText);
  assert.equal(readFileSync(join(wtLegacy.dir, "run.json"), "utf8"), wtLegacy.runText);

  // Copied runs in central store are upgraded to v2 with each worktree's project metadata and preserve screenshots + comments.
  const centralMain = read(join(dataDir, "runs", mainId, "run.json"));
  const centralWt = read(join(dataDir, "runs", wtId, "run.json"));
  assert.equal(centralMain.formatVersion, 2);
  assert.equal(centralWt.formatVersion, 2);
  assert.equal(centralMain.project.name, "legacy-app");
  assert.equal(centralWt.project.name, "legacy-app");
  assert.equal(centralMain.project.commonDir, centralWt.project.commonDir);
  assert.equal(centralMain.project.worktree, realpathSync(repoDir));
  assert.equal(centralWt.project.worktree, realpathSync(wtDir));
  assert.deepEqual(readFileSync(join(dataDir, "runs", mainId, "screenshots", "shot.png")), sampleShot);
  assert.equal(readFileSync(join(dataDir, "runs", mainId, "comments.json"), "utf8"), mainLegacy.commentsText);

  // `alibai list` inside repoDir immediately shows both imported runs!
  assert.deepEqual(run(repoDir, "list").runs.map(({ id }) => id).sort(), [mainId, wtId].sort());

  // Re-running `alibai runs import` is idempotent and skips duplicates cleanly.
  const secondImport = run(repoDir, "runs", "import");
  assert.deepEqual(secondImport.imported, []);
  assert.deepEqual(secondImport.skipped.map(({ id }) => id).sort(), [mainId, wtId].sort());
  assert.deepEqual(secondImport.invalid, []);

  // 2. `--from <singleRunDir>` outside a Git repo keeps v1 valid without project metadata.
  const singleImport = run(externalDir, "runs", "import", "--from", extSingle.dir);
  assert.deepEqual(singleImport.imported.map(({ id, upgraded }) => ({ id, upgraded })), [{ id: extSingleId, upgraded: false }]);
  assert.equal(read(join(dataDir, "runs", extSingleId, "run.json")).formatVersion, 1);
  assert.equal(Object.hasOwn(read(join(dataDir, "runs", extSingleId, "run.json")), "project"), false);
  assert.equal(readFileSync(join(extSingle.dir, "run.json"), "utf8"), extSingle.runText);
  assert.deepEqual(readFileSync(join(dataDir, "runs", extSingleId, "screenshots", "shot.png")), sampleShot);
  // Duplicate single-run import skips cleanly.
  const singleDup = run(externalDir, "runs", "import", "--from", extSingle.dir);
  assert.deepEqual(singleDup.imported, []);
  assert.deepEqual(singleDup.skipped.map(({ id }) => id), [extSingleId]);

  // 3. `--from <runsDir>` outside a Git repo imports container runs as v1.
  const containerImport = run(externalDir, "runs", "import", "--from", extRunsDir);
  assert.deepEqual(containerImport.imported.map(({ id, upgraded }) => ({ id, upgraded })), [{ id: extContainerId, upgraded: false }]);
  assert.equal(read(join(dataDir, "runs", extContainerId, "run.json")).formatVersion, 1);
  assert.equal(readFileSync(join(extContainer.dir, "run.json"), "utf8"), extContainer.runText);

  // External v1 runs do NOT show in repoDir's default list, but DO show in `list --all` and outside Git!
  assert.deepEqual(run(repoDir, "list").runs.map(({ id }) => id).sort(), [mainId, wtId].sort());
  assert.deepEqual(run(repoDir, "list", "--all").runs.map(({ id }) => id).sort(), [mainId, wtId, extSingleId, extContainerId].sort());
  assert.deepEqual(run(externalDir, "list").runs.map(({ id }) => id).sort(), [mainId, wtId, extSingleId, extContainerId].sort());

  // 4. Error & security validation: outside git without --from, non-existent --from, bad UUID, symlinks.
  fail(externalDir, ["runs", "import"], /Run alibai runs import from a Git working tree or pass --from/);
  fail(externalDir, ["runs", "import", "--from", join(externalDir, "missing")], /Import source was not found/);

  const badRunsDir = join(externalDir, "bad-runs");
  const badNameDir = join(badRunsDir, "not-a-uuid");
  mkdirSync(badNameDir, { recursive: true });
  writeFileSync(join(badNameDir, "run.json"), extSingle.runText);
  const corruptId = randomUUID();
  mkdirSync(join(badRunsDir, corruptId), { recursive: true });
  writeFileSync(join(badRunsDir, corruptId, "run.json"), "{broken");
  if (process.platform !== "win32") {
    const symlinkId = randomUUID();
    symlinkSync(extSingle.dir, join(badRunsDir, symlinkId));
    const shotLinkId = randomUUID();
    makeLegacyV1Run(badRunsDir, shotLinkId, "Symlink shot", "main");
    rmSync(join(badRunsDir, shotLinkId, "screenshots", "shot.png"));
    symlinkSync(join(extSingle.dir, "screenshots", "shot.png"), join(badRunsDir, shotLinkId, "screenshots", "shot.png"));
    symlinkSync(extSingle.dir, join(externalDir, "symlink-source"));
    fail(externalDir, ["runs", "import", "--from", join(externalDir, "symlink-source")], /real directory without symlinks/);
  }
  const badChild = spawnSync(process.execPath, [cli, "runs", "import", "--from", badRunsDir, "--json"], {
    cwd: externalDir, encoding: "utf8",
  });
  assert.equal(badChild.status, 1);
  const badReport = JSON.parse(badChild.stdout);
  assert.deepEqual(badReport.imported, []);
  assert.ok(badReport.invalid.length >= 2);
  // Central store must have no leftover staging dirs and none of the invalid runs.
  assert.equal(readdirSync(join(dataDir, "runs")).some((name) => name.startsWith(".import-")), false);
  assert.equal(existsSync(join(dataDir, "runs", corruptId)), false);
  assert.equal(existsSync(join(dataDir, "runs", "not-a-uuid")), false);
});

test("alibai open validates --run, --port, and --browser options", (t) => {
  const cwd = repo(t);
  fail(cwd, ["open", "--run", "not-a-uuid"], /--run must be a valid run ID/);
  fail(cwd, ["open", "--run", "../escape"], /--run must be a valid run ID/);
  fail(cwd, ["open", "--run", randomUUID().toUpperCase()], /--run must be a valid run ID/);
  fail(cwd, ["open", "--run"], /--run requires a value/);
  fail(cwd, ["open", "--port", "70000"], /--port must be an integer between 0 and 65535/);
  fail(cwd, ["open", "--port", "abc"], /--port must be an integer between 0 and 65535/);
  fail(cwd, ["open", "--browser=true"], /--browser does not take a value/);
  const help = run(cwd, "open", "--help").usage;
  assert.match(help, /alibai open \[--lang <en\|ko\|ja>\] \[--run <id>\] \[--port <port>\] \[--browser\]/);
});

test("desktop app detection and openViewer handoff, bypasses, and fallback", async (t) => {
  const dataDir = isolatedDataDir(t);
  const workDir = mkdtempSync(join(tmpdir(), "alibai-open-unit-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const sampleRunId = randomUUID();
  const fakeHome = join(workDir, "home");
  const userApp = join(fakeHome, "Applications", "Alibai.app");
  const customApp = join(workDir, "CustomAlibai.app");
  mkdirSync(join(userApp, "Contents"), { recursive: true });
  writeFileSync(join(userApp, "Contents", "Info.plist"), "<plist/>");
  mkdirSync(join(customApp, "Contents"), { recursive: true });
  writeFileSync(join(customApp, "Contents", "Info.plist"), "<plist/>");

  // buildDeepLinkUrl builds valid alibai:// URLs and rejects invalid run IDs.
  assert.equal(buildDeepLinkUrl(), "alibai://");
  assert.equal(buildDeepLinkUrl(sampleRunId), `alibai://run/${sampleRunId}`);
  assert.throws(() => buildDeepLinkUrl("../bad"), /--run must be a valid run ID/);

  // Non-macOS never detects the macOS desktop app.
  assert.equal(detectDesktopApp({ platform: "linux", env: { ALIBAI_DESKTOP_APP_PATH: customApp } }), null);
  assert.equal(detectDesktopApp({ platform: "win32", env: { ALIBAI_DESKTOP_APP_PATH: customApp } }), null);

  // macOS detects ~/Applications/Alibai.app, /Applications/Alibai.app, and ALIBAI_DESKTOP_APP_PATH.
  assert.equal(
    detectDesktopApp({
      platform: "darwin",
      env: {},
      homeDir: fakeHome,
      isAppBundle: (candidate) => candidate === userApp,
    }),
    userApp,
  );
  assert.equal(
    detectDesktopApp({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: customApp },
    }),
    customApp,
  );
  assert.equal(
    detectDesktopApp({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: join(workDir, "Missing.app") },
    }),
    null,
  );
  assert.equal(
    detectDesktopApp({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: customApp, ALIBAI_NO_DESKTOP_APP: "1" },
    }),
    null,
  );

  // All browser-forcing flags & isolated data dirs bypass desktop handoff.
  const darwinInstalled = {
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: customApp },
  };
  assert.equal(resolveDesktopAppForOpen(darwinInstalled), customApp);
  assert.equal(resolveDesktopAppForOpen({ ...darwinInstalled, browser: true }), null);
  assert.equal(resolveDesktopAppForOpen({ ...darwinInstalled, port: 0 }), null);
  assert.equal(resolveDesktopAppForOpen({ ...darwinInstalled, lang: "ko" }), null);
  assert.equal(
    resolveDesktopAppForOpen({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: customApp, ALIBAI_DATA_DIR: dataDir },
    }),
    null,
  );
  assert.equal(
    resolveDesktopAppForOpen({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: customApp, XDG_DATA_HOME: join(workDir, "custom-xdg") },
    }),
    null,
  );
  assert.equal(
    resolveDesktopAppForOpen({
      platform: "darwin",
      env: { ALIBAI_DESKTOP_APP_PATH: customApp, ALIBAI_NO_DESKTOP_APP: "true" },
    }),
    null,
  );

  // openViewer hands off to desktop app for both bare open and --run <id> without starting an HTTP server.
  const launchedDeepLinks = [];
  const launchedBrowsers = [];
  const desktopBare = await openViewer(undefined, {
    json: true,
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: customApp },
    launchDeepLink: async (url) => { launchedDeepLinks.push(url); return true; },
    launchBrowser: (url) => { launchedBrowsers.push(url); },
  });
  assert.deepEqual(desktopBare, { mode: "desktop", url: "alibai://", app: customApp });
  assert.deepEqual(launchedDeepLinks, ["alibai://"]);
  assert.deepEqual(launchedBrowsers, []);

  const desktopRun = await openViewer(undefined, {
    json: true,
    run: sampleRunId,
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: customApp },
    launchDeepLink: async (url) => { launchedDeepLinks.push(url); return true; },
    launchBrowser: (url) => { launchedBrowsers.push(url); },
  });
  assert.deepEqual(desktopRun, {
    mode: "desktop",
    url: `alibai://run/${sampleRunId}`,
    app: customApp,
    run: sampleRunId,
  });
  assert.deepEqual(launchedDeepLinks, ["alibai://", `alibai://run/${sampleRunId}`]);
  assert.deepEqual(launchedBrowsers, []);

  // Default npm user (no Alibai.app installed): opens local HTTP viewer + browser as before.
  const noAppResult = await openViewer(undefined, {
    json: true,
    run: sampleRunId,
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: join(workDir, "NotInstalled.app") },
    launchDeepLink: async () => { throw new Error("should not attempt desktop launch"); },
    launchBrowser: (url) => { launchedBrowsers.push(url); },
  });
  t.after(() => noAppResult.mode === "browser" && noAppResult.server.close());
  assert.equal(noAppResult.mode, "browser");
  assert.match(noAppResult.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/#case/${sampleRunId}$`));
  assert.equal(launchedBrowsers.at(-1), noAppResult.url);

  // When desktop open fails, openViewer gracefully falls back to browser viewer.
  const fallbackResult = await openViewer(undefined, {
    json: true,
    run: sampleRunId,
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: customApp },
    launchDeepLink: async () => false,
    launchBrowser: (url) => { launchedBrowsers.push(url); },
  });
  t.after(() => fallbackResult.mode === "browser" && fallbackResult.server.close());
  assert.equal(fallbackResult.mode, "browser");
  assert.match(fallbackResult.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/#case/${sampleRunId}$`));
  assert.equal(launchedBrowsers.at(-1), fallbackResult.url);

  // --browser bypasses desktop handoff even when Alibai.app is installed.
  const browserFlagResult = await openViewer(undefined, {
    json: true,
    browser: true,
    lang: "ja",
    run: sampleRunId,
    platform: "darwin",
    env: { ALIBAI_DESKTOP_APP_PATH: customApp },
    launchDeepLink: async () => { throw new Error("should not attempt desktop launch with --browser"); },
    launchBrowser: (url) => { launchedBrowsers.push(url); },
  });
  t.after(() => browserFlagResult.mode === "browser" && browserFlagResult.server.close());
  assert.equal(browserFlagResult.mode, "browser");
  assert.match(browserFlagResult.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/\\?lang=ja#case/${sampleRunId}$`));
});

test("macOS CLI subprocess alibai open hands off to desktop app and honors bypasses and fallback", {
  skip: process.platform !== "darwin",
}, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "alibai-open-subproc-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const fakeBin = join(workDir, "bin");
  const fakeApp = join(workDir, "Alibai.app");
  const fakeDataDir = join(workDir, "data");
  const openLog = join(workDir, "open.log");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(fakeApp, "Contents"), { recursive: true });
  mkdirSync(fakeDataDir, { recursive: true });
  writeFileSync(join(fakeApp, "Contents", "Info.plist"), "<plist/>");

  const fakeOpen = join(fakeBin, "open");
  writeFileSync(
    fakeOpen,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$ALIBAI_TEST_OPEN_LOG"
if [ "$ALIBAI_TEST_FAIL_DEEPLINK" = "1" ]; then
  case "$1" in
    alibai://*) exit 1 ;;
  esac
fi
exit 0
`,
  );
  chmodSync(fakeOpen, 0o755);

  const baseEnv = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    ALIBAI_DESKTOP_APP_PATH: fakeApp,
    ALIBAI_TEST_OPEN_LOG: openLog,
  };
  delete baseEnv.ALIBAI_DATA_DIR;
  delete baseEnv.XDG_DATA_HOME;
  delete baseEnv.ALIBAI_NO_DESKTOP_APP;

  const sampleRunId = randomUUID();

  // 1. Bare `alibai open --json` hands off to `alibai://` and exits 0 immediately.
  const bare = spawnSync(process.execPath, [cli, "open", "--json"], {
    cwd: workDir,
    env: baseEnv,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(bare.status, 0, bare.stderr);
  assert.deepEqual(JSON.parse(bare.stdout), {
    url: "alibai://",
    target: "desktop",
    app: fakeApp,
  });

  // 2. `alibai open --run <id> --json` hands off to `alibai://run/<id>` and exits 0 immediately.
  const withRun = spawnSync(process.execPath, [cli, "open", "--run", sampleRunId, "--json"], {
    cwd: workDir,
    env: baseEnv,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(withRun.status, 0, withRun.stderr);
  assert.deepEqual(JSON.parse(withRun.stdout), {
    url: `alibai://run/${sampleRunId}`,
    target: "desktop",
    app: fakeApp,
    run: sampleRunId,
  });

  assert.deepEqual(
    readFileSync(openLog, "utf8").trim().split("\n"),
    ["alibai://", `alibai://run/${sampleRunId}`],
  );

  // Helper to spawn `alibai open` when we expect browser mode (long-lived HTTP server) and read first JSON line.
  async function expectBrowserOpen(args, env) {
    const child = spawn(process.execPath, [cli, "open", ...args, "--json"], {
      cwd: workDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let stdout = "";
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const line = await new Promise((resolveLine, rejectLine) => {
      const timer = setTimeout(() => rejectLine(new Error(`Timed out waiting for open JSON; stderr=${stderr}`)), 5000);
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk;
        const nl = stdout.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolveLine(stdout.slice(0, nl));
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectLine(new Error(`Unexpected exit ${code}; stdout=${stdout}; stderr=${stderr}`));
      });
    });
    const parsed = JSON.parse(line);
    assert.match(parsed.url, /^http:\/\/127\.0\.0\.1:\d+\//);
    child.kill("SIGTERM");
    await once(child, "exit");
    return parsed;
  }

  // 3. Bypasses: --browser, --port 0, custom ALIBAI_DATA_DIR, ALIBAI_NO_DESKTOP_APP=1, and fallback when `open alibai://` fails.
  const viaBrowserFlag = await expectBrowserOpen(["--browser"], baseEnv);
  assert.equal(viaBrowserFlag.target, undefined);

  const viaPortFlag = await expectBrowserOpen(["--port", "0"], baseEnv);
  assert.equal(viaPortFlag.target, undefined);

  const viaCustomDataDir = await expectBrowserOpen([], { ...baseEnv, ALIBAI_DATA_DIR: fakeDataDir });
  assert.equal(viaCustomDataDir.target, undefined);

  const viaNoDesktopEnv = await expectBrowserOpen([], { ...baseEnv, ALIBAI_NO_DESKTOP_APP: "1" });
  assert.equal(viaNoDesktopEnv.target, undefined);

  const viaFallback = await expectBrowserOpen(["--run", sampleRunId], {
    ...baseEnv,
    ALIBAI_TEST_FAIL_DEEPLINK: "1",
  });
  assert.match(viaFallback.url, new RegExp(`#case/${sampleRunId}$`));
});
