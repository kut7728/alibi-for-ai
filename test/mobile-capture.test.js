const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const { gitMetadata } = require("../dist/git");
const { RunStore } = require("../dist/store");
const tools = require("../dist/mobile-device");
const { startMobileCapture, recordMobileCapture } = require("../dist/mobile-capture");
const { recordDesign, recordReference } = require("../dist/visual-evidence");

for (const [adapter, device] of [["ios-simulator", "fc257afa-4635-43a5-ba76-02a3faaec2ff"], ["android-emulator", "emulator-5554"]]) {
  test(`${adapter} binds each acquisition to its installed build, foreground launch and exact target`, async (t) => {
    const final = await mkdtemp(join(tmpdir(), "alibai-mobile-test-"));
    const base = await mkdtemp(join(tmpdir(), "alibai-mobile-base-"));
    const dataDir = await mkdtemp(join(tmpdir(), "alibai-mobile-data-"));
    t.after(() => Promise.all([final, base, dataDir].map((path) => rm(path, { recursive: true, force: true }))));
    const git = (...args) => execFileSync("git", args, { cwd: final, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (message) => git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "commit", "-qm", message);
    git("init", "-b", "main");
    await writeFile(join(final, "main.dart"), "base");
    git("add", ".");
    commit("base");
    const sha = git("rev-parse", "HEAD");
    git("worktree", "add", "--detach", base, sha);
    await writeFile(join(final, "main.dart"), "final dirty worktree");
    const store = new RunStore(dataDir);
    const id = randomUUID();
    const { path } = await store.start({ id, formatVersion: 1, title: "Mobile fixtures", createdAt: new Date().toISOString(),
      git: gitMetadata(final, sha), platform: "flutter", steps: [], checks: [] });
    const fixture = join(__dirname, "fixtures", "cart-after.png");
    const image = await readFile(fixture);
    const originalTarget = { id: device, model: "Test Phone", os: "Test OS", build: "test-build", instance: "test-boot",
      ...(adapter === "android-emulator" ? { userdataFingerprint: "a".repeat(64) } : {}) };
    let target = originalTarget;
    let installed;
    let foreground = true;
    let launch = 100;
    let instance = 0;
    let captureHook = () => {};
    let installDigestOverride;
    let shotCount = 0;
    t.mock.method(tools, "identifyTarget", async () => target);
    t.mock.method(tools, "iosForeground", async () => "org.alibai.test");
    t.mock.method(tools, "inspectArtifact", async (_, path) => ({ path, digest: (path.endsWith("base.app") ? "a" : "b").repeat(64) }));
    t.mock.method(tools, "installApp", async (_, __, path) => {
      installed = { digest: installDigestOverride ?? (path.endsWith("base.app") ? "a" : "b").repeat(64), instance: String(++instance) };
    });
    t.mock.method(tools, "installedArtifact", async () => installed);
    t.mock.method(tools, "launchApp", async () => String(++launch));
    t.mock.method(tools, "foregroundApp", async () => {
      if (!foreground) throw new Error("App is not foreground or has exited");
      return { pid: String(launch), identity: `start-${launch}` };
    });
    t.mock.method(tools, "mobileScreenshot", async () => { shotCount++; captureHook(); return image; });

    const start = (side, overrides) => startMobileCapture(store, id, final, { adapter, side,
      device, appId: "org.alibai.test", source: side === "base" ? base : final, artifact: `${side}.app`, ...overrides });
    const save = ({ session }, checkpoint = "open-booking") => recordMobileCapture(store, id, final, session, checkpoint);
    const read = async () => JSON.parse(await readFile(path));
    const snapshot = async () => [await readFile(path, "utf8"), (await readdir(join(dirname(path), "screenshots"))).sort()];
    async function rejectsWithoutEvidence(save, reason) {
      const before = await snapshot();
      await assert.rejects(save, reason);
      assert.deepEqual(await snapshot(), before);
    }

    await rejectsWithoutEvidence(() => start("base", { source: final }), /base snapshot/);
    installDigestOverride = "b".repeat(64);
    await rejectsWithoutEvidence(() => start("base"), /installed app bytes/);
    installDigestOverride = undefined;
    const first = await start("base");
    await save(first);
    const [baseOnly] = (await read()).steps;
    assert.ok(baseOnly.before && !baseOnly.after);
    const originalInstall = installed;
    for (const replacement of [{ ...installed, digest: "e".repeat(64) }, { ...installed, instance: "reinstalled" }]) {
      installed = replacement;
      await rejectsWithoutEvidence(() => save(first, "extra"), /changed or was reinstalled/);
    }
    installed = originalInstall;
    for (const change of [{ os: "Wrong OS" }, { id: "Wrong device" }, { instance: "emulator reboot" }]) {
      target = { ...originalTarget, ...change };
      await rejectsWithoutEvidence(() => save(first, "extra"), /device, OS or emulator boot changed/);
    }
    target = originalTarget;
    foreground = false;
    await rejectsWithoutEvidence(() => save(first, "extra"), /not foreground or has exited/);
    foreground = true;
    assert.equal(shotCount, 1);
    captureHook = () => { foreground = false; };
    await rejectsWithoutEvidence(() => save(first, "extra"), /not foreground or has exited/);
    foreground = true;
    captureHook = () => { installed = { ...installed, instance: "reinstalled during capture" }; };
    await rejectsWithoutEvidence(() => save(first, "extra"), /changed or was reinstalled/);
    captureHook = () => {};
    installed = originalInstall;
    launch++;
    await rejectsWithoutEvidence(() => save(first, "extra"), /launch identity changed/);
    await rejectsWithoutEvidence(() => start("final", { artifact: "base.app" }), /same capture artifact/);

    const last = await start("final");
    await Promise.all([save(last), save(last)]);
    const [both] = (await read()).steps;
    assert.notEqual(both.capture.base.id, both.capture.final.id);
    assert.equal(both.capture.base.sessionId, first.session);
    assert.equal(both.capture.final.sessionId, last.session);
    assert.equal(both.capture.final.dirty, true);
    assert.notEqual(both.before, both.after);
    assert.deepEqual(await readFile(join(dirname(path), both.before)), await readFile(join(dirname(path), both.after)));
    await recordDesign(store, id, "open-booking", {}, { frame: fixture });
    await recordReference(store, id, "open-booking", {}, fixture);
    const [paired, reference] = (await read()).steps;
    assert.equal(paired.after, both.after);
    assert.ok(paired.design.image && !paired.design.frameUrl);
    assert.ok(reference.reference && !reference.capture && !reference.after);
    if (adapter === "android-emulator") {
      target = { ...originalTarget, userdataFingerprint: "c".repeat(64) };
      const recreated = await start("final");
      await save(recreated);
      const newTarget = (await read()).steps.at(-1);
      assert.notEqual(newTarget.capture.targetId, paired.capture.targetId);
      assert.ok(newTarget.after && !newTarget.before);
    }
  });
}
