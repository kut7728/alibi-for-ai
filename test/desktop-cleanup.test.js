const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { startViewer } = require("../dist/viewer");
const { RunStore } = require("../dist/store");
const { hashSkillDirectory, installSkill } = require("../dist/skill");
const { importPresets, legacyConfigPath, loadDeviceState } = require("../dist/presets");

const REAL_HOME = process.env.HOME;
const chromium = process.env.ALIBAI_TEST_CHROMIUM;

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function isolatedCleanupFixture(t, { desktop = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "alibai-cleanup-test-"));
  const homeDir = join(root, "home");
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);

  const prevHome = process.env.HOME;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevToken = process.env.ALIBAI_DESKTOP_SESSION_TOKEN;
  process.env.HOME = homeDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  process.env.ALIBAI_DATA_DIR = dataDir;
  delete process.env.ALIBAI_DESKTOP_SESSION_TOKEN;

  const desktopSessionToken = desktop ? randomBytes(32).toString("hex") : undefined;
  const { server, url } = await startViewer(undefined, desktopSessionToken ? { desktopSessionToken } : {});

  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevToken === undefined) delete process.env.ALIBAI_DESKTOP_SESSION_TOKEN;
    else process.env.ALIBAI_DESKTOP_SESSION_TOKEN = prevToken;
    await rm(root, { recursive: true, force: true });
  });

  return { root, homeDir, configDir, dataDir, url, desktopSessionToken };
}

async function seedCompletedAndInProgressRuns(dataDir, root) {
  const store = new RunStore(dataDir);
  const completedId = randomUUID();
  const inProgressId = randomUUID();
  const stepId = randomUUID();
  const commentId = randomUUID();

  await store.start({
    formatVersion: 2,
    id: completedId,
    title: "Completed Checkout Audit",
    platform: "web",
    createdAt: "2026-12-10T10:00:00.000Z",
    endedAt: "2026-12-10T10:02:00.000Z",
    verdict: "pass",
    summary: "All checks passed.",
    git: { baseSha: "a".repeat(40), branch: "main", headSha: "a".repeat(40), dirty: false },
    project: { name: "demo-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
    steps: [
      {
        id: stepId,
        order: 1,
        action: "Verify checkout",
        note: "Checkout total matches.",
        result: "pass",
        after: "screenshots/checkout.png",
      },
    ],
    checks: [],
  });
  await writeFile(join(dataDir, "runs", completedId, "screenshots", "checkout.png"), PNG_1X1);
  await store.changeComment(completedId, stepId, { id: commentId, action: "add", text: "Looks great!" });

  await store.start({
    formatVersion: 2,
    id: inProgressId,
    title: "Live Running Inspection",
    platform: "web",
    createdAt: "2026-12-10T11:00:00.000Z",
    git: { baseSha: "b".repeat(40), branch: "feat/live", headSha: "b".repeat(40), dirty: false },
    project: { name: "demo-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
    steps: [],
    checks: [],
  });

  return { store, completedId, inProgressId };
}

async function connectChromium(t, root) {
  const profile = await mkdtemp(`${root}-chromium-`);
  const browser = spawn(chromium, [
    "--headless",
    "--no-first-run",
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
  ], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { ...process.env, ...(REAL_HOME ? { HOME: REAL_HOME } : {}) },
  });
  const closed = new Promise((resolve) => browser.once("close", resolve));
  t.after(async () => {
    browser.kill();
    const forceKill = setTimeout(() => browser.kill("SIGKILL"), 2000);
    forceKill.unref();
    await closed;
    clearTimeout(forceKill);
    await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  let seq = 0;
  let buffer = "";
  let sessionId;
  const pending = new Map();
  browser.stdio[3].on("error", () => {});
  browser.stdio[4].on("error", () => {});
  browser.stdio[4].setEncoding("utf8").on("data", (data) => {
    const packets = (buffer + data).split("\0");
    buffer = packets.pop();
    for (const packet of packets) {
      const { id, error, result } = JSON.parse(packet);
      const req = pending.get(id);
      if (!req) continue;
      pending.delete(id);
      if (error) req.reject(new Error(error.message));
      else req.resolve(result);
    }
  });
  browser.once("exit", (code) => {
    for (const { reject } of pending.values()) reject(new Error(`Chromium exited (${code})`));
  });

  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });

  const target = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { ...target, flatten: true }));
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 840,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = (predicate) => evaluate(`new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (${predicate}) { clearInterval(timer); resolve(true); }
      else if (Date.now() - started > 10000) { clearInterval(timer); reject(new Error("waitFor timeout: " + ${JSON.stringify(predicate)})); }
    }, 25);
  })`);
  return { send, evaluate, waitFor };
}

test("/api/desktop/cleanup enforces desktop auth, strict same-origin + Sec-Fetch-Site, method, content-type, and rejects arbitrary paths or forged retryIds", async (t) => {
  const plain = await isolatedCleanupFixture(t, { desktop: false });
  assert.equal((await fetch(`${plain.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: plain.url.replace(/\/$/, ""), "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 404);

  const managed = await isolatedCleanupFixture(t, { desktop: true });
  const origin = managed.url.replace(/\/$/, "");
  const tokenHeaders = { "X-Alibai-Desktop-Token": managed.desktopSessionToken };
  const strictHeaders = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin", ...tokenHeaders };

  // Wrong HTTP method -> 405
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, { headers: tokenHeaders })).status, 405);
  // Missing / wrong token -> 403
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Alibai-Desktop-Token": "0".repeat(64) },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  // Missing, empty, "null", or cross-origin Origin -> 403 (fail-closed)
  for (const badOriginHeaders of [
    { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: "", "Sec-Fetch-Site": "same-origin", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: "null", "Sec-Fetch-Site": "same-origin", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: "http://evil.example", "Sec-Fetch-Site": "same-origin", ...tokenHeaders },
  ]) {
    assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
      method: "POST",
      headers: badOriginHeaders,
      body: JSON.stringify({ scope: "skills" }),
    })).status, 403);
  }
  // Missing, empty, or non-same-origin Sec-Fetch-Site -> 403 (fail-closed)
  for (const badSiteHeaders of [
    { "Content-Type": "application/json", Origin: origin, ...tokenHeaders },
    { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "none", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-site", ...tokenHeaders },
    { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "cross-site", ...tokenHeaders },
  ]) {
    assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
      method: "POST",
      headers: badSiteHeaders,
      body: JSON.stringify({ scope: "skills" }),
    })).status, 403);
  }
  // Non-JSON content-type -> 415
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Origin: origin, "Sec-Fetch-Site": "same-origin", ...tokenHeaders },
    body: "skills",
  })).status, 415);
  // Arbitrary path payload fields, invalid scopes, or forged/unknown retryIds -> 400
  for (const badBody of [
    { scope: "skills", path: "/etc/passwd" },
    { scope: "skills_and_data", targetDir: "/tmp" },
    { scope: "skills", retryId: "a".repeat(32) },
    { retryId: "a".repeat(32) }, // forged / unknown session
    { retryId: "../escape" },
    { scope: "everything" },
    {},
    null,
    ["skills"],
  ]) {
    assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
      method: "POST",
      headers: strictHeaders,
      body: JSON.stringify(badBody),
    })).status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
  }
});

test("/api/desktop/cleanup enforces exact Action 1 and Action 2 removal & preservation boundaries, idempotency, and permission retry", async (t) => {
  const { root, homeDir, configDir, dataDir, url, desktopSessionToken } = await isolatedCleanupFixture(t);
  const origin = url.replace(/\/$/, "");
  const headers = {
    "Content-Type": "application/json",
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
    "X-Alibai-Desktop-Token": desktopSessionToken,
  };

  // Seed official current skills (shared + claude), official historical skill (antigravity),
  // user-modified custom skill (cursor), symlinked skill (cline), and sibling non-Alibai skills.
  installSkill(undefined, ["shared", "claude"], false);

  const antigravityDir = join(homeDir, ".gemini", "config", "skills", "alibai");
  await mkdir(antigravityDir, { recursive: true });
  await writeFile(join(antigravityDir, "SKILL.md"), "---\nname: alibai\nversion: 0.9.4\n---\nOfficial historical\n", "utf8");
  const historicalHash = hashSkillDirectory(antigravityDir);
  const manifestPath = join(configDir, "skill-manifest.json");
  const existingManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  existingManifest.entries[antigravityDir] = { hash: historicalHash, version: "0.9.4", updatedAt: new Date().toISOString() };
  await writeFile(manifestPath, JSON.stringify(existingManifest, null, 2) + "\n", "utf8");

  const cursorDir = join(homeDir, ".cursor", "skills", "alibai");
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(cursorDir, "SKILL.md"), "---\nname: alibai\n---\nUser customized rules!\n", "utf8");

  const outsideTarget = join(root, "outside-secret");
  await mkdir(outsideTarget, { recursive: true });
  await writeFile(join(outsideTarget, "secret.txt"), "do not delete", "utf8");
  await mkdir(join(homeDir, ".cline", "skills"), { recursive: true });
  await symlink(outsideTarget, join(homeDir, ".cline", "skills", "alibai"));

  const siblingSkill = join(homeDir, ".claude", "skills", "other-tool", "SKILL.md");
  await mkdir(join(homeDir, ".claude", "skills", "other-tool"), { recursive: true });
  await writeFile(siblingSkill, "---\nname: other-tool\n---\nKeep sibling\n", "utf8");

  // Seed desktop.json, unrelated config file, legacy project config, presets, and runs.
  const desktopPrefsPath = join(configDir, "desktop.json");
  const desktopPrefsContent = JSON.stringify({ onboardingCompleted: true, onboardingSkipped: false, autoCheckUpdates: true }, null, 2) + "\n";
  await writeFile(desktopPrefsPath, desktopPrefsContent, "utf8");
  const unrelatedConfig = join(configDir, "notes.txt");
  await writeFile(unrelatedConfig, "keep me", "utf8");
  const legacyProjectConfig = join(root, "project-repo", "alibai.config.json");
  await mkdir(join(root, "project-repo"), { recursive: true });
  await writeFile(legacyProjectConfig, JSON.stringify({ presets: { Legacy: { targets: [], web: { widths: [375] } } } }), "utf8");

  const presetsPath = join(configDir, "config.json");
  await writeFile(presetsPath, JSON.stringify({
    presets: { Default: { targets: [], web: { widths: [375, 1440] } } },
    defaultPresets: { app: "Default", web: "Default" },
  }, null, 2) + "\n", "utf8");

  const { completedId, inProgressId } = await seedCompletedAndInProgressRuns(dataDir, root);
  const unrelatedDataFile = join(dataDir, "unrelated.txt");
  await writeFile(unrelatedDataFile, "keep data sibling", "utf8");

  // ── Action 1 (scope: "skills") ──
  const res1 = await fetch(`${url}api/desktop/cleanup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "skills" }),
  });
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.scope, "skills");
  assert.equal(body1.runs, null);
  assert.equal(body1.presets, null);
  assert.deepEqual(body1.skills.removed.map((x) => x.target).sort(), ["antigravity", "claude", "shared"]);
  assert.equal(body1.skills.failed.length, 0);

  // Skipped custom skill & symlink boundary reported with paths and reasons!
  const skippedCursor = body1.skills.skipped.find((x) => x.target === "cursor");
  assert.ok(skippedCursor);
  assert.equal(skippedCursor.path, cursorDir);
  assert.equal(skippedCursor.reason, "custom_modified");
  const skippedCline = body1.skills.skipped.find((x) => x.target === "cline");
  assert.ok(skippedCline);
  assert.equal(skippedCline.reason, "symlink_boundary");

  // Verified official skills removed; custom, symlink target, sibling skill, runs, presets, desktop.json all preserved!
  assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai")), false);
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai")), false);
  assert.equal(existsSync(antigravityDir), false);
  assert.equal(existsSync(join(cursorDir, "SKILL.md")), true);
  assert.equal(existsSync(join(outsideTarget, "secret.txt")), true);
  assert.equal(existsSync(siblingSkill), true);
  assert.equal(existsSync(join(dataDir, "runs", completedId, "run.json")), true);
  assert.equal(existsSync(join(dataDir, "runs", completedId, "comments.json")), true);
  assert.equal(existsSync(join(dataDir, "runs", inProgressId, "run.json")), true);
  assert.equal(existsSync(presetsPath), true);
  assert.equal(await readFile(desktopPrefsPath, "utf8"), desktopPrefsContent);

  // ── Action 2 (scope: "skills_and_data") with permission error + retry ──
  // Re-install one official skill in a read-only parent dir to verify partial failure separation + retry!
  installSkill(undefined, ["claude"], false);
  const claudeSkillsDir = join(homeDir, ".claude", "skills");
  const canChmodTest = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  if (canChmodTest) {
    await chmod(claudeSkillsDir, 0o555);
    t.after(async () => {
      await chmod(claudeSkillsDir, 0o755).catch(() => {});
    });
  }

  const res2 = await fetch(`${url}api/desktop/cleanup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "skills_and_data" }),
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.scope, "skills_and_data");

  // Completed run (with screenshots & comments) and presets removed; in-progress run & unrelated files preserved!
  assert.deepEqual(body2.runs.removed.map((r) => r.id), [completedId]);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), false);
  assert.equal(body2.runs.skipped.length, 1);
  assert.equal(body2.runs.skipped[0].id, inProgressId);
  assert.equal(body2.runs.skipped[0].reason, "in_progress");
  assert.equal(existsSync(join(dataDir, "runs", inProgressId, "run.json")), true);
  assert.deepEqual(body2.presets.removedPresets, ["Default"]);
  assert.equal(body2.presets.defaultsCleared, true);
  assert.equal(existsSync(presetsPath), false);

  // Preserved desktop.json, unrelated files, pre-import project config, and custom skill!
  assert.equal(await readFile(desktopPrefsPath, "utf8"), desktopPrefsContent);
  assert.equal(await readFile(unrelatedConfig, "utf8"), "keep me");
  assert.equal(await readFile(unrelatedDataFile, "utf8"), "keep data sibling");
  assert.equal(existsSync(legacyProjectConfig), true);
  assert.equal(existsSync(join(cursorDir, "SKILL.md")), true);

  if (canChmodTest) {
    // Claude skill failed with permission_denied, cleanly separated from removed runs/presets & skipped custom/in-progress!
    assert.equal(body2.skills.failed.length, 1);
    assert.equal(body2.skills.failed[0].target, "claude");
    assert.equal(body2.skills.failed[0].code, "permission_denied");
    assert.equal(body2.retryId, undefined, "direct retryId must not exist");
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai")), true);

    // Fix permission and run a fresh confirmed cleanup -> succeeds cleanly!
    await chmod(claudeSkillsDir, 0o755);
    const reconfirmRes = await fetch(`${url}api/desktop/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "skills_and_data" }),
    });
    assert.equal(reconfirmRes.status, 200);
    const reconfirmBody = await reconfirmRes.json();
    assert.deepEqual(reconfirmBody.skills.removed.map((x) => x.target), ["claude"]);
    assert.equal(reconfirmBody.skills.failed.length, 0);
    assert.equal(reconfirmBody.runs.removed.length, 0);
    assert.equal(reconfirmBody.presets.alreadyAbsent, true);
  }

  // Final idempotency check when already removed (only custom/symlink/in-progress left): 0 failures, 0 removed.
  const idempotentRes = await fetch(`${url}api/desktop/cleanup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "skills_and_data" }),
  });
  assert.equal(idempotentRes.status, 200);
  const idempotentBody = await idempotentRes.json();
  assert.equal(idempotentBody.skills.removed.length, 0);
  assert.equal(idempotentBody.skills.failed.length, 0);
  assert.equal(idempotentBody.runs.removed.length, 0);
  assert.equal(idempotentBody.presets.alreadyAbsent, true);
});

test("Must-Fix 1 & 2: pending_runs + directory (dev/ino) + per-file manifest verification cleans ONLY unchanged verified pending leftovers and preserves live same-ID runs, skills, presets, modified/unexpected/replaced pending dirs, foreign folders, and legacyState", async (t) => {
  const { root, homeDir, configDir, dataDir, url, desktopSessionToken } = await isolatedCleanupFixture(t);
  const origin = url.replace(/\/$/, "");
  const headers = {
    "Content-Type": "application/json",
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
    "X-Alibai-Desktop-Token": desktopSessionToken,
  };

  // Seed a legacy project alibai.config.json and import it into shared config.json (creating legacyState).
  const projectDir = join(root, "legacy-project");
  await mkdir(projectDir, { recursive: true });
  const legacyFile = legacyConfigPath(projectDir);
  await writeFile(legacyFile, JSON.stringify({
    presets: { LegacyMobile: { targets: [], web: { widths: [390, 1280] } } },
    defaultPreset: "LegacyMobile",
  }, null, 2) + "\n", "utf8");
  const imported = await importPresets(legacyFile);
  assert.deepEqual(imported.imported, ["LegacyMobile"]);
  const sharedCfgPath = join(configDir, "config.json");

  // Helper to seed a completed run with a screenshot & comment
  const store = new RunStore(dataDir);
  const seedNamedCompletedRun = async (title) => {
    const id = randomUUID();
    const stepId = randomUUID();
    const commentId = randomUUID();
    await store.start({
      formatVersion: 2,
      id,
      title,
      platform: "web",
      createdAt: "2026-12-10T10:00:00.000Z",
      endedAt: "2026-12-10T10:02:00.000Z",
      verdict: "pass",
      summary: `${title} summary`,
      git: { baseSha: "a".repeat(40), branch: "main", headSha: "a".repeat(40), dirty: false },
      project: { name: "demo-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
      steps: [{ id: stepId, order: 1, action: "Check", note: "OK", result: "pass", after: "screenshots/checkout.png" }],
      checks: [],
    });
    await writeFile(join(dataDir, "runs", id, "screenshots", "checkout.png"), PNG_1X1);
    await store.changeComment(id, stepId, { id: commentId, action: "add", text: "Looks good" });
    return id;
  };

  installSkill(undefined, ["shared", "claude"], false);
  const { completedId: okRunId, inProgressId } = await seedCompletedAndInProgressRuns(dataDir, root);
  const modRunId = await seedNamedCompletedRun("Pending Modified Screenshot Run");
  const extraRunId = await seedNamedCompletedRun("Pending Unexpected File Run");
  const swapRunId = await seedNamedCompletedRun("Pending Replaced Directory Run");

  const runsDir = join(dataDir, "runs");
  const pendingRoot = join(runsDir, ".cleanup-pending");
  const claudeSkillsDir = join(homeDir, ".claude", "skills");

  // Snapshot exact bytes of okRunId so we can recreate a live run at the SAME ID with IDENTICAL bytes later!
  const originalRunJsonBytes = await readFile(join(runsDir, okRunId, "run.json"));
  const originalCommentsBytes = await readFile(join(runsDir, okRunId, "comments.json"));

  const canChmodTest = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  if (canChmodTest) {
    for (const id of [okRunId, modRunId, extraRunId, swapRunId]) {
      await chmod(join(runsDir, id, "screenshots"), 0o555);
    }
    await chmod(claudeSkillsDir, 0o555);
    t.after(async () => {
      for (const id of [okRunId, modRunId, extraRunId, swapRunId]) {
        await chmod(join(runsDir, id, "screenshots"), 0o755).catch(() => {});
        await chmod(join(pendingRoot, id, "screenshots"), 0o755).catch(() => {});
      }
      await chmod(pendingRoot, 0o755).catch(() => {});
      await chmod(claudeSkillsDir, 0o755).catch(() => {});
      await chmod(runsDir, 0o755).catch(() => {});
      await chmod(configDir, 0o755).catch(() => {});
    });
  }

  // Initial Action 2 execution
  const initialRes = await fetch(`${url}api/desktop/cleanup`, {
    method: "POST",
    headers,
    body: JSON.stringify({ scope: "skills_and_data" }),
  });
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.retryId, undefined);

  // Shared presets cleared AND legacyState preserved so LegacyMobile does NOT reappear!
  assert.deepEqual(initial.presets.removedPresets, ["LegacyMobile"]);
  assert.equal(initial.presets.defaultsCleared, true);
  const reloadedDeviceState = await loadDeviceState(projectDir);
  assert.deepEqual(reloadedDeviceState.presets, {}, "Legacy project presets must NOT reappear after cleanup");
  assert.equal(existsSync(legacyFile), true);

  if (canChmodTest) {
    // All 4 runs detached to `.cleanup-pending/<id>` with v2 manifest recording (dirDev, dirIno) + full file inventory!
    assert.equal(initial.runs.failed.length, 4);
    assert.equal(initial.pendingLeftovers.length, 4);
    const manifestV2 = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
    assert.equal(manifestV2.version, 2);
    for (const id of [okRunId, modRunId, extraRunId, swapRunId]) {
      const entry = manifestV2.entries[id];
      assert.ok(entry, `manifest must record ${id}`);
      assert.match(entry.dirDev, /^\d+$/);
      assert.match(entry.dirIno, /^\d+$/);
      assert.ok(entry.dirs.includes("screenshots"));
      assert.ok(entry.files["run.json"]?.sha256);
      assert.ok(entry.files["screenshots/checkout.png"]?.sha256);
    }

    // Zero ghost runs in live `/api/runs`
    const liveRuns = await (await fetch(`${url}api/runs`)).json();
    assert.equal(liveRuns.invalidRuns.length, 0);
    assert.deepEqual(liveRuns.runs.map((r) => r.id), [inProgressId]);

    // Unblock permissions on the 4 pending dirs and claude skill
    for (const id of [okRunId, modRunId, extraRunId, swapRunId]) {
      await chmod(join(pendingRoot, id, "screenshots"), 0o755);
    }
    await chmod(claudeSkillsDir, 0o755);

    // ── Mutate pending runs to verify Must-Fix 2 strict manifest enforcement ──
    // 1. Modify screenshot inside `modRunId` after initial failure
    const modShotPath = join(pendingRoot, modRunId, "screenshots", "checkout.png");
    const modifiedShotBytes = Buffer.concat([PNG_1X1, Buffer.from("modified-after-failure")]);
    await writeFile(modShotPath, modifiedShotBytes);

    // 2. Drop an unexpected extra file inside `extraRunId`
    const extraFilePath = join(pendingRoot, extraRunId, "unexpected-note.txt");
    await writeFile(extraFilePath, "user dropped file here", "utf8");

    // 3. Replace `swapRunId` directory with a brand-new directory of the SAME NAME (different inode!)
    //    Create the replacement before removing `swapDir` so Linux ext4 cannot reuse the freed inode.
    const swapDir = join(pendingRoot, swapRunId);
    const swapReplacementDir = join(pendingRoot, `${swapRunId}.replacement`);
    const swapRunJsonCopy = await readFile(join(swapDir, "run.json"));
    await mkdir(join(swapReplacementDir, "screenshots"), { recursive: true });
    await writeFile(join(swapReplacementDir, "run.json"), swapRunJsonCopy);
    await writeFile(join(swapReplacementDir, "screenshots", "checkout.png"), PNG_1X1);
    await rm(swapDir, { recursive: true, force: true });
    await rename(swapReplacementDir, swapDir);

    // 4. Seed a manifest-verified EMPTY `.cleanup-pending/<emptyId>` folder with matching (dirDev, dirIno)
    //    AND two foreign unrecorded folders inside `.cleanup-pending/`.
    const emptyStagedId = randomUUID();
    const emptyStagedDir = join(pendingRoot, emptyStagedId);
    const foreignDir = join(pendingRoot, "foreign-folder");
    const foreignUuidDir = join(pendingRoot, randomUUID());
    await mkdir(emptyStagedDir, { recursive: true });
    await mkdir(foreignDir, { recursive: true });
    await mkdir(foreignUuidDir, { recursive: true });
    await writeFile(join(foreignDir, "keep.txt"), "do not touch", "utf8");
    await writeFile(join(foreignUuidDir, "other.txt"), "unrecorded uuid dir", "utf8");
    const emptyStat = await lstat(emptyStagedDir, { bigint: true });
    manifestV2.entries[emptyStagedId] = {
      id: emptyStagedId,
      title: "Verified Empty Staged Dir",
      dirDev: emptyStat.dev.toString(),
      dirIno: emptyStat.ino.toString(),
      stagedAt: "2026-12-10T10:05:00.000Z",
      bytes: 4096,
      dirs: ["screenshots"],
      files: { "run.json": { kind: "file", sha256: "a".repeat(64), size: 100 } },
    };
    await writeFile(join(pendingRoot, "manifest.json"), JSON.stringify(manifestV2, null, 2) + "\n", "utf8");

    // ── Seed NEW live items that MUST stay 100% untouched when `pending_runs` runs ──
    // Live run at the SAME ID (`okRunId`) with IDENTICAL bytes!
    await mkdir(join(runsDir, okRunId, "screenshots"), { recursive: true });
    await writeFile(join(runsDir, okRunId, "run.json"), originalRunJsonBytes);
    await writeFile(join(runsDir, okRunId, "comments.json"), originalCommentsBytes);
    await writeFile(join(runsDir, okRunId, "screenshots", "checkout.png"), PNG_1X1);
    const brandNewLiveId = await seedNamedCompletedRun("Brand New Live Run");
    // Reinstall `shared` skill with IDENTICAL bytes!
    installSkill(undefined, ["shared"], false);
    // Save a new preset into config.json!
    const cfgAfter = JSON.parse(await readFile(sharedCfgPath, "utf8"));
    cfgAfter.presets = { PostFailurePreset: { targets: [], web: { widths: [1440] } } };
    await writeFile(sharedCfgPath, JSON.stringify(cfgAfter, null, 2) + "\n", "utf8");

    // Reject `{ retryId }` with 400 + 0 writes!
    assert.equal((await fetch(`${url}api/desktop/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ retryId: "a".repeat(32) }),
    })).status, 400);

    // Block emptyStagedDir rmdir once -> reports permission_denied & keeps it in pendingLeftovers!
    await chmod(pendingRoot, 0o555);
    const pendingBlockedRes = await fetch(`${url}api/desktop/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "pending_runs" }),
    });
    assert.equal(pendingBlockedRes.status, 200);
    const pendingBlocked = await pendingBlockedRes.json();
    assert.equal(pendingBlocked.skills, null, "pending_runs must NOT touch skills");
    assert.equal(pendingBlocked.presets, null, "pending_runs must NOT touch presets");
    assert.ok(pendingBlocked.runs.failed.some((f) => f.id === emptyStagedId && f.code === "permission_denied"));
    assert.ok(pendingBlocked.pendingLeftovers.some((p) => p.id === emptyStagedId));

    // Unblock pendingRoot and run explicit `pending_runs` cleanup!
    await chmod(pendingRoot, 0o755);
    const pendingOkRes = await fetch(`${url}api/desktop/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "pending_runs" }),
    });
    assert.equal(pendingOkRes.status, 200);
    const pendingOk = await pendingOkRes.json();
    assert.equal(pendingOk.scope, "pending_runs");
    assert.equal(pendingOk.skills, null);
    assert.equal(pendingOk.presets, null);
    assert.equal(pendingOk.runs.failed.length, 0);
    assert.equal(pendingOk.pendingLeftovers.length, 0);

    // ONLY unchanged verified pending runs (`okRunId` and `emptyStagedId`) were removed!
    const removedIds = pendingOk.runs.removed.map((r) => r.id).sort();
    assert.deepEqual(removedIds, [emptyStagedId, okRunId].sort());
    assert.equal(existsSync(join(pendingRoot, okRunId)), false);
    assert.equal(existsSync(emptyStagedDir), false);

    // Must-Fix 2 violations: modified screenshot, unexpected file, replaced dir (diff ino), and foreign dirs
    // are ALL 100% PRESERVED and explicitly reported with exact path & reason!
    assert.ok(pendingOk.runs.skipped.some((s) => s.id === modRunId && s.path === modShotPath && s.reason === "modified_pending_artifact"));
    assert.ok(pendingOk.runs.skipped.some((s) => s.id === extraRunId && s.path === extraFilePath && s.reason === "unexpected_pending_entry"));
    assert.ok(pendingOk.runs.skipped.some((s) => s.id === swapRunId && s.path === swapDir && s.reason === "pending_dir_replaced"));
    assert.equal(pendingOk.runs.skipped.filter((s) => s.reason === "ownership_uncertain").length, 2);

    assert.deepEqual(await readFile(modShotPath), modifiedShotBytes, "modified pending screenshot must be preserved");
    assert.equal(existsSync(extraFilePath), true, "unexpected pending file must be preserved");
    assert.equal(existsSync(join(swapDir, "run.json")), true, "replaced pending directory must be preserved");
    assert.equal(existsSync(join(foreignDir, "keep.txt")), true, "foreign folder must be preserved");
    assert.equal(existsSync(join(foreignUuidDir, "other.txt")), true, "unrecorded UUID folder must be preserved");

    // Must-Fix 1 strict scope boundary: live same-ID identical-bytes run, new live run, in-progress run,
    // reinstalled identical-bytes skill, claude skill, and newly saved preset are ALL 100% PRESERVED!
    assert.equal(existsSync(join(runsDir, okRunId, "run.json")), true, "live same-ID run must be untouched by pending_runs");
    assert.equal(existsSync(join(runsDir, brandNewLiveId, "run.json")), true, "new live run must be untouched by pending_runs");
    assert.equal(existsSync(join(runsDir, inProgressId, "run.json")), true);
    assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true, "reinstalled shared skill must be untouched by pending_runs");
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai", "SKILL.md")), true, "claude skill must be untouched by pending_runs");
    const preservedCfg = JSON.parse(await readFile(sharedCfgPath, "utf8"));
    assert.ok(preservedCfg.presets.PostFailurePreset, "new preset must be untouched by pending_runs");
  }
});

test("Chromium E2E: Settings cleanup confirmations, cancel/Escape 0-writes, Action 1 & 2, partial failure retry, refresh, no onboarding reopen, i18n, and plain browser guard", { skip: !chromium }, async (t) => {
  const { root, homeDir, configDir, dataDir, url, desktopSessionToken } = await isolatedCleanupFixture(t);
  installSkill(undefined, ["shared", "claude"], false);
  const cursorDir = join(homeDir, ".cursor", "skills", "alibai");
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(cursorDir, "SKILL.md"), "---\nname: alibai\n---\nTeam custom skill\n", "utf8");

  const presetsPath = join(configDir, "config.json");
  await writeFile(presetsPath, JSON.stringify({
    presets: { MobileWeb: { targets: [], web: { widths: [375, 1440] } } },
    defaultPresets: { app: "MobileWeb", web: "MobileWeb" },
  }, null, 2) + "\n", "utf8");
  const { completedId, inProgressId } = await seedCompletedAndInProgressRuns(dataDir, root);

  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.enable");

  // Inject mock Tauri IPC bridge simulating completed onboarding, installed bundled CLI + shadowed separate npm CLI,
  // and configurable CLI uninstall permission failure for retry testing.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      window.__mockState = {
        onboardingCompleted: true,
        onboardingSetCalls: 0,
        cliInstalled: true,
        cliInstallCalls: 0,
        cliUninstallCalls: 0,
        sidecarCleanupCalls: 0,
        failCliUninstallOnce: false,
        failSidecarOnce: false,
        npmPath: "/opt/homebrew/bin/alibai",
        bundledLinkPath: "/usr/local/bin/alibai",
      };
      window.__TAURI__ = {
        core: {
          invoke: async (cmd, args) => {
            const s = window.__mockState;
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.0",
                onboardingCompleted: s.onboardingCompleted,
                onboardingSkipped: false,
                shouldShowOnboarding: !s.onboardingCompleted,
                autoCheckUpdates: true,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "set_onboarding_state") {
              s.onboardingSetCalls++;
              s.onboardingCompleted = Boolean(args?.completed);
              return {
                appVersion: "0.2.0",
                onboardingCompleted: s.onboardingCompleted,
                onboardingSkipped: Boolean(args?.skipped),
                shouldShowOnboarding: !s.onboardingCompleted,
                autoCheckUpdates: true,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_updater_status") {
              return { phase: "up_to_date", currentVersion: "0.2.0", autoCheckEnabled: true, configured: true, lastCheckedAt: null, downloadedBytes: 0, totalBytes: null };
            }
            if (cmd === "get_cli_status") {
              return {
                status: s.cliInstalled ? "installed_bundled" : "not_installed",
                linkPath: s.bundledLinkPath,
                targetPath: s.cliInstalled ? "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar" : null,
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                existingPath: null,
                existingVersion: null,
                existingKind: null,
                shadowedPath: s.cliInstalled ? s.npmPath : null,
                pathConflict: false,
                canReplaceDirectly: true,
                isLegacyOutdated: false,
                manualInstallCommand: "sudo ln -s '/Applications/Alibai.app/Contents/MacOS/alibai-sidecar' '/usr/local/bin/alibai'",
                npmUninstallCommand: "npm uninstall -g alibai",
                error: null,
              };
            }
            if (cmd === "install_cli_command") {
              s.cliInstallCalls++;
              s.cliInstalled = true;
              return {
                outcome: "installed",
                status: await window.__TAURI__.core.invoke("get_cli_status"),
                manualCommand: null,
                message: null,
              };
            }
            if (cmd === "uninstall_cli_command") {
              s.cliUninstallCalls++;
              if (s.failCliUninstallOnce) {
                s.failCliUninstallOnce = false;
                return {
                  removed: [],
                  skipped: [{ path: s.npmPath, target: "/opt/homebrew/lib/node_modules/alibai/dist/cli.js", reason: "separate_npm_cli" }],
                  failed: [{ path: s.bundledLinkPath, code: "permission_denied", error: "Permission denied removing /usr/local/bin/alibai", manualCommand: "sudo rm -f '/usr/local/bin/alibai'" }],
                  alreadyAbsent: false,
                  status: await window.__TAURI__.core.invoke("get_cli_status"),
                };
              }
              const removed = s.cliInstalled ? [{ path: s.bundledLinkPath, target: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar" }] : [];
              s.cliInstalled = false;
              return {
                removed,
                skipped: [{ path: s.npmPath, target: "/opt/homebrew/lib/node_modules/alibai/dist/cli.js", reason: "separate_npm_cli" }],
                failed: [],
                alreadyAbsent: false,
                status: await window.__TAURI__.core.invoke("get_cli_status"),
              };
            }
            if (cmd === "set_desktop_language") {
              return { language: args?.language ?? "ko" };
            }
            if (cmd === "run_desktop_cleanup_command") {
              s.sidecarCleanupCalls++;
              if (s.failSidecarOnce) {
                s.failSidecarOnce = false;
                throw new Error("Simulated sidecar response loss");
              }
              const body = { scope: args?.scope };
              const res = await fetch("./api/desktop/cleanup", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Alibai-Desktop-Token": ${JSON.stringify(desktopSessionToken)},
                },
                body: JSON.stringify(body),
              });
              if (!res.ok) throw new Error((await res.text()).trim() || "HTTP " + res.status);
              return res.json();
            }
            throw new Error("Unexpected command: " + cmd);
          },
        },
        event: { listen: async () => () => {} },
      };
    `,
  });

  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor(`window.AlibaiDesktopUI && window.AlibaiDesktopUI.isActive()`);
  await evaluate(`localStorage.setItem("alibai-theme", "Dark");`);

  // Open Settings -> CLI tab shows ONLY the 2 permanent cleanup buttons (never a 3rd permanent button)
  // and MUST NOT leak literal "null" or "undefined" text below the cleanup section before any cleanup runs.
  await evaluate(`window.AlibaiDesktopUI.openSettings("cli")`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-trigger="cli_and_skills"]'))`);
  assert.equal(await evaluate(`document.querySelectorAll('button[data-cleanup-trigger]').length`), 2);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /CLI 및 스킬 제거/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /CLI·스킬 및 데이터 삭제/);
  const assertNoNullLeak = async (stage) => {
    const bodyText = await evaluate(`document.querySelector('.al-settings-pane-body')?.textContent ?? ""`);
    assert.doesNotMatch(bodyText, /\b(?:null|undefined)\b/, `Found literal null/undefined in Settings CLI pane (${stage}): ${bodyText}`);
    const directTextNodes = await evaluate(`[...(document.querySelector('.al-settings-pane-body')?.childNodes ?? [])].filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim().length > 0).map((n) => n.textContent.trim())`);
    assert.deepEqual(directTextNodes, [], `Unexpected stray text nodes in Settings CLI pane (${stage})`);
  };
  await assertNoNullLeak("initial");

  // 1. Pre-write confirmation Cancel (click Cancel) -> 0 writes, focus restored!
  // Also verify keyboard Enter/Space opens confirmation and Tab cycles inside the dialog.
  await evaluate(`
    const btn = document.querySelector('button[data-cleanup-trigger="cli_and_skills"]');
    btn.focus();
    btn.click();
  `);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog="true"]'))`);
  assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupCancel`), "true");
  // Tab from Cancel moves focus to Confirm, and Tab from Confirm wraps back to Cancel!
  await evaluate(`document.querySelector('button[data-cleanup-confirm="cli_and_skills"]').focus()`);
  await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))`);
  assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupCancel`), "true");
  await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
  await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
  assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), 0);
  assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupTrigger`), "cli_and_skills");
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai")), true);

  // 2. Escape dismisses ONLY confirmation dialog (Settings remains open) -> 0 writes!
  // Also verify Action 2 confirmation dialog explains pending-leftover runs in ko / en / ja!
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="all"]'))`);
  const dialogKo = await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`);
  assert.match(dialogKo, /되돌릴 수 없습니다/);
  assert.match(dialogKo, /이전 정리 실패로 남은 미완료 정리 항목 포함/);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
  assert.equal(await evaluate(`window.AlibaiDesktopUI.getState().mode`), "settings");
  assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupTrigger`), "all");
  assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), 0);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), true);

  // 3. Verify EN & JA translations cleanly via the General tab language control (buttons + Action 2 pending-leftover scope note)!
  const switchSettingsLang = async (langCode) => {
    await evaluate(`document.querySelector('[data-settings-tab="general"]').click()`);
    await waitFor(`Boolean(document.querySelector('button[data-st-lang="${langCode}"]'))`);
    await evaluate(`document.querySelector('button[data-st-lang="${langCode}"]').click()`);
    await waitFor(`document.querySelector('button[data-st-lang="${langCode}"]')?.getAttribute("aria-pressed") === "true"`);
    await evaluate(`document.querySelector('[data-settings-tab="cli"]').click()`);
    await waitFor(`Boolean(document.querySelector('button[data-cleanup-trigger="cli_and_skills"]'))`);
  };
  await switchSettingsLang("en");
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /Remove CLI & Skills/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /Remove CLI, Skills & Data/);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="all"]'))`);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /runs left incomplete from an earlier failed cleanup/);
  await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
  await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);

  await switchSettingsLang("ja");
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /CLIとスキルを削除/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /CLI・スキル・データを削除/);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="all"]'))`);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /前回の削除失敗で残った未完了の整理項目を含む/);
  await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
  await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
  // Switch back to KO
  await switchSettingsLang("ko");

  // 4. Action 1: Remove CLI & Skills -> removes app CLI + official skills, preserves custom skill, npm CLI, runs, presets!
  await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').click()`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="cli_and_skills"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-confirm="cli_and_skills"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-result="true"]'))`);

  assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), 1);
  assert.equal(await evaluate(`window.__mockState.cliInstalled`), false);
  assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai")), false);
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai")), false);
  assert.equal(existsSync(join(cursorDir, "SKILL.md")), true);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), true);
  assert.equal(existsSync(presetsPath), true);

  // Skipped section displays separate npm CLI AND custom cursor skill with exact paths, with zero null/undefined text!
  await assertNoNullLeak("after-completed-cleanup");
  const skippedText = await evaluate(`document.querySelector('[data-cleanup-section="skipped"]').textContent`);
  assert.match(skippedText, /\/opt\/homebrew\/bin\/alibai/);
  assert.match(skippedText, /npm/);
  assert.match(skippedText, /cursor/i);

  // 5. Non-pending failures (CLI-only failure, sidecar response loss, skill-only failure) MUST display
  //    exact paths & reasons and ONLY Close/Dismiss (NO "남은 기록 정리" button and NO full-scope retry button)!
  await evaluate(`window.__mockState.cliInstalled = true; window.__mockState.failCliUninstallOnce = true;`);
  installSkill(undefined, ["shared"], false);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="all"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-confirm="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-section="failed"]'))`);

  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="failed"]').textContent`), /\/usr\/local\/bin\/alibai/);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="failed"]').textContent`), /sudo rm -f/);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="skipped"]').textContent`), /Live Running Inspection/);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), false);
  assert.equal(existsSync(join(dataDir, "runs", inProgressId)), true);
  assert.equal(existsSync(presetsPath), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-pending="true"]'))`), false, "CLI-only failure must NOT show pending-runs cleanup button");
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-reconfirm="true"]'))`), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-retry="true"]'))`), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-dismiss="true"]'))`), true);
  await assertNoNullLeak("after-failed-cleanup");
  await evaluate(`document.querySelector('button[data-cleanup-dismiss="true"]').click()`);
  await waitFor(`!document.querySelector('[data-cleanup-result="true"]')`);
  await assertNoNullLeak("after-dismiss-failed-cleanup");

  // 5b. Response loss with no verified pending runs ALSO shows ONLY Close/Dismiss!
  await evaluate(`window.__mockState.failSidecarOnce = true;`);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').click()`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="cli_and_skills"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-confirm="cli_and_skills"]').click()`);
  await waitFor(`document.querySelector('[data-cleanup-section="failed"]')?.textContent?.includes("Simulated sidecar response loss")`);
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-pending="true"]'))`), false);
  assert.equal(await evaluate(`Boolean(document.querySelector('button[data-cleanup-dismiss="true"]'))`), true);

  // 5c. Failure WITH verified `.cleanup-pending` leftover run displays clearly named "남은 기록 정리"
  //     ("Clean Up Leftover Pending Runs" / "残った整理待ち記録を削除") with distinct confirmation dialog,
  //     0 CLI & 0 API calls on open/cancel, and ONLY runs `pending_runs` upon explicit approval!
  const canChmodE2e = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0;
  if (canChmodE2e) {
    const storeE2e = new RunStore(dataDir);
    const pendingRunId = randomUUID();
    const stepId = randomUUID();
    await storeE2e.start({
      formatVersion: 2,
      id: pendingRunId,
      title: "Partial Failure Pending Run",
      platform: "web",
      createdAt: "2026-12-10T13:00:00.000Z",
      endedAt: "2026-12-10T13:01:00.000Z",
      verdict: "pass",
      summary: "Seeded to test pending_runs UI.",
      git: { baseSha: "e".repeat(40), branch: "main", headSha: "e".repeat(40), dirty: false },
      project: { name: "demo-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
      steps: [{ id: stepId, order: 1, action: "Shot", note: "OK", result: "pass", after: "screenshots/shot.png" }],
      checks: [],
    });
    const pendingShotDir = join(dataDir, "runs", pendingRunId, "screenshots");
    await writeFile(join(pendingShotDir, "shot.png"), PNG_1X1);
    const snapshotRunJson = await readFile(join(dataDir, "runs", pendingRunId, "run.json"));
    await chmod(pendingShotDir, 0o555);
    t.after(async () => {
      await chmod(pendingShotDir, 0o755).catch(() => {});
      await chmod(join(dataDir, "runs", ".cleanup-pending", pendingRunId, "screenshots"), 0o755).catch(() => {});
    });

    await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
    await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="all"]'))`);
    await evaluate(`document.querySelector('button[data-cleanup-confirm="all"]').click()`);
    await waitFor(`Boolean(document.querySelector('button[data-cleanup-pending="true"]'))`);

    // Verify "남은 기록 정리" label & distinct confirmation dialog across ko / en / ja!
    assert.match(await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').textContent`), /남은 기록 정리/);
    await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="pending_runs"]'))`);
    assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /남은 기록을 정리할까요/);
    assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /CLI 링크, 스킬/);
    await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
    await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
    assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupPending`), "true");

    // Check EN & JA pending-runs button and dialog copy
    await switchSettingsLang("en");
    assert.match(await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').textContent`), /Clean Up Leftover Pending Runs/);
    await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="pending_runs"]'))`);
    assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /Clean Up Leftover Pending Runs\?/);
    await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
    await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);

    await switchSettingsLang("ja");
    assert.match(await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').textContent`), /残った整理待ち記録を削除/);
    await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="pending_runs"]'))`);
    assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /残った整理待ち記録を削除しますか/);
    await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
    await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
    // Switch back to KO
    await switchSettingsLang("ko");

    // Recreate live run at SAME ID (identical bytes), reinstall shared skill, mark CLI installed, and save a preset!
    await mkdir(join(dataDir, "runs", pendingRunId, "screenshots"), { recursive: true });
    await writeFile(join(dataDir, "runs", pendingRunId, "run.json"), snapshotRunJson);
    await writeFile(join(dataDir, "runs", pendingRunId, "screenshots", "shot.png"), PNG_1X1);
    installSkill(undefined, ["shared"], false);
    await evaluate(`window.__mockState.cliInstalled = true;`);
    await chmod(join(dataDir, "runs", ".cleanup-pending", pendingRunId, "screenshots"), 0o755);

    const cliBeforePending = await evaluate(`window.__mockState.cliUninstallCalls`);
    const sidecarBeforePending = await evaluate(`window.__mockState.sidecarCleanupCalls`);

    // Open & Cancel sends 0 CLI and 0 sidecar calls!
    await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="pending_runs"]'))`);
    await evaluate(`document.querySelector('button[data-cleanup-cancel="true"]').click()`);
    await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
    assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), cliBeforePending);
    assert.equal(await evaluate(`window.__mockState.sidecarCleanupCalls`), sidecarBeforePending);
    assert.equal(existsSync(join(dataDir, "runs", ".cleanup-pending", pendingRunId)), true);

    // Explicit approval of "남은 기록 정리" runs ONLY `pending_runs` (0 CLI calls!) and preserves live same-ID run + skill + CLI!
    await evaluate(`document.querySelector('button[data-cleanup-pending="true"]').click()`);
    await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="pending_runs"]'))`);
    await evaluate(`document.querySelector('button[data-cleanup-confirm="pending_runs"]').click()`);
    await waitFor(`!document.querySelector('[data-cleanup-section="failed"]') && Boolean(document.querySelector('[data-cleanup-result="true"]'))`);

    assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), cliBeforePending, "pending_runs must NEVER invoke uninstall_cli_command");
    assert.equal(await evaluate(`window.__mockState.sidecarCleanupCalls`), sidecarBeforePending + 1);
    assert.equal(await evaluate(`window.__mockState.cliInstalled`), true, "CLI must remain untouched by pending_runs");
    assert.equal(existsSync(join(dataDir, "runs", ".cleanup-pending", pendingRunId)), false, "verified pending run must be cleaned up");
    assert.equal(existsSync(join(dataDir, "runs", ".cleanup-pending")), false);
    assert.equal(existsSync(join(dataDir, "runs", pendingRunId, "run.json")), true, "live same-ID run must remain untouched by pending_runs");
    assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true, "reinstalled skill must remain untouched by pending_runs");

    // Clean up temporary recreated items so the remaining empty-state & manual-reinstall checks below start clean.
    await rm(join(dataDir, "runs", pendingRunId), { recursive: true, force: true });
    await rm(join(homeDir, ".agents", "skills", "alibai"), { recursive: true, force: true });
    await evaluate(`window.__mockState.cliInstalled = false;`);
  } else {
    await evaluate(`window.__mockState.cliInstalled = false;`);
  }

  // Check Settings Devices tab refreshed to empty state & Agents tab refreshed!
  await evaluate(`document.querySelector('[data-settings-tab="devices"]').click()`);
  await waitFor(`Boolean(document.querySelector('.al-st-empty'))`);
  assert.equal(await evaluate(`window.__mockState.onboardingSetCalls`), 0);
  assert.equal(await evaluate(`window.__mockState.cliInstallCalls`), 0);
  assert.equal(await evaluate(`localStorage.getItem("alibai-theme")`), "Dark");

  // Close Settings -> onboarding did NOT reopen; main viewer only shows the preserved in-progress run (completed run is gone)!
  await evaluate(`window.AlibaiDesktopUI.closeOverlay()`);
  await waitFor(`!document.querySelector('.al-desktop-overlay')`);
  assert.equal(await evaluate(`window.AlibaiDesktopUI.getState().mode`), null);
  const mainText = await evaluate(`document.getElementById("app").textContent`);
  assert.doesNotMatch(mainText, /Completed Checkout Audit/);
  assert.match(mainText, /Live Running Inspection/);

  // Manual reinstall afterwards works cleanly (CLI + skill + new device preset)!
  await evaluate(`window.AlibaiDesktopUI.openSettings("cli")`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-trigger="cli_and_skills"]'))`);
  await evaluate(`[...document.querySelectorAll('.al-settings-pane-body button')].find((b) => /CLI 설치/.test(b.textContent)).click()`);
  await waitFor(`window.__mockState.cliInstalled === true`);
  assert.equal(await evaluate(`window.__mockState.cliInstallCalls`), 1);

  // Reinstall shared skill from Agents tab
  await evaluate(`document.querySelector('[data-settings-tab="agents"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-shared-skill-row="true"] button'))`);
  await evaluate(`document.querySelector('[data-shared-skill-row="true"] button').click()`);
  await waitFor(`!document.querySelector('[data-shared-skill-row="true"] button')`);
  assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true);

  // Create a fresh device preset from Devices tab
  await evaluate(`document.querySelector('[data-settings-tab="devices"]').click()`);
  await waitFor(`Boolean(document.querySelector('.al-st-empty button'))`);
  await evaluate(`document.querySelector('.al-st-empty button').click()`);
  await waitFor(`Boolean(document.getElementById("al-st-preset-name"))`);
  await evaluate(`
    const input = document.getElementById("al-st-preset-name");
    input.value = "RestoredPreset";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('.al-actions-end .al-btn--prominent').click();
  `);
  await waitFor(`document.querySelector('.al-settings-pane-body').textContent.includes("RestoredPreset")`);
  assert.equal(existsSync(presetsPath), true);

  // Verify full main viewer empty state when all runs are completed and deleted via Action 2!
  await rm(join(dataDir, "runs", inProgressId), { recursive: true, force: true });
  await evaluate(`window.AlibaiDesktopUI.openSettings("cli")`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-trigger="all"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="all"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-confirm="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-result="true"]'))`);
  await evaluate(`window.AlibaiDesktopUI.closeOverlay()`);
  await waitFor(`!document.querySelector('.al-desktop-overlay')`);
  assert.equal(await evaluate(`window.AlibaiDesktopUI.getState().mode`), null);
  await waitFor(`Boolean(document.querySelector('.empty-state') && !document.querySelector('.empty-state').hidden)`);

  // Plain browser viewer (without __TAURI__) never renders desktop cleanup controls.
  const plain = await isolatedCleanupFixture(t, { desktop: false });
  const browser2 = await connectChromium(t, plain.root);
  await browser2.send("Page.enable");
  await browser2.send("Page.navigate", { url: plain.url });
  await browser2.waitFor(`Boolean(document.getElementById("app") && window.AlibaiDesktopUI)`);
  assert.equal(await browser2.evaluate(`window.AlibaiDesktopUI.isActive()`), false);
  assert.equal(await browser2.evaluate(`document.querySelector('[data-cleanup-trigger]')`), null);
});
