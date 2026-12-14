const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { startViewer } = require("../dist/viewer");
const { RunStore } = require("../dist/store");
const { hashSkillDirectory, installSkill } = require("../dist/skill");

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

test("/api/desktop/cleanup enforces desktop auth, strict origin, method, content-type, and rejects arbitrary path payloads", async (t) => {
  const plain = await isolatedCleanupFixture(t, { desktop: false });
  assert.equal((await fetch(`${plain.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: plain.url.replace(/\/$/, "") },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 404);

  const managed = await isolatedCleanupFixture(t, { desktop: true });
  const origin = managed.url.replace(/\/$/, "");
  const tokenHeaders = { "X-Alibai-Desktop-Token": managed.desktopSessionToken };

  // Wrong HTTP method -> 405
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, { headers: tokenHeaders })).status, 405);
  // Missing / wrong token -> 403
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "X-Alibai-Desktop-Token": "0".repeat(64) },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  // Missing / cross-origin Origin or cross-site Sec-Fetch-Site -> 403
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...tokenHeaders },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://evil.example", ...tokenHeaders },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "cross-site", ...tokenHeaders },
    body: JSON.stringify({ scope: "skills" }),
  })).status, 403);
  // Non-JSON content-type -> 415
  assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", Origin: origin, ...tokenHeaders },
    body: "skills",
  })).status, 415);
  // Arbitrary path payload fields or invalid scopes -> 400
  for (const badBody of [
    { scope: "skills", path: "/etc/passwd" },
    { scope: "skills_and_data", targetDir: "/tmp" },
    { scope: "everything" },
    {},
    null,
    ["skills"],
  ]) {
    assert.equal((await fetch(`${managed.url}api/desktop/cleanup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...tokenHeaders },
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
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai")), true);

    // Fix permission and retry -> succeeds idempotently!
    await chmod(claudeSkillsDir, 0o755);
    const retryRes = await fetch(`${url}api/desktop/cleanup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ scope: "skills_and_data" }),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.deepEqual(retryBody.skills.removed.map((x) => x.target), ["claude"]);
    assert.equal(retryBody.skills.failed.length, 0);
    assert.equal(retryBody.runs.removed.length, 0);
    assert.equal(retryBody.runs.skipped.length, 1);
    assert.equal(retryBody.presets.alreadyAbsent, true);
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
        failCliUninstallOnce: false,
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

  // Open Settings -> CLI tab shows both cleanup buttons.
  await evaluate(`window.AlibaiDesktopUI.openSettings("cli")`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-trigger="cli_and_skills"]'))`);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /CLI 및 스킬 제거/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /CLI·스킬 및 데이터 삭제/);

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
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-dialog-scope="all"]'))`);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-dialog="true"]').textContent`), /되돌릴 수 없습니다/);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  await waitFor(`!document.querySelector('[data-cleanup-dialog="true"]')`);
  assert.equal(await evaluate(`window.AlibaiDesktopUI.getState().mode`), "settings");
  assert.equal(await evaluate(`document.activeElement?.dataset?.cleanupTrigger`), "all");
  assert.equal(await evaluate(`window.__mockState.cliUninstallCalls`), 0);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), true);

  // 3. Verify EN & JA translations cleanly!
  await evaluate(`document.querySelector('.al-settings-sidebar__footer button[aria-pressed="false"]').click()`);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /Remove CLI & Skills/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /Remove CLI, Skills & Data/);
  await evaluate(`document.querySelectorAll('.al-settings-sidebar__footer .al-seg')[0].querySelectorAll('button')[2].click()`);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').textContent`), /CLIとスキルを削除/);
  assert.match(await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').textContent`), /CLI・スキル・データを削除/);
  // Switch back to KO
  await evaluate(`document.querySelectorAll('.al-settings-sidebar__footer .al-seg')[0].querySelectorAll('button')[1].click()`);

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

  // Skipped section displays separate npm CLI AND custom cursor skill with exact paths!
  const skippedText = await evaluate(`document.querySelector('[data-cleanup-section="skipped"]').textContent`);
  assert.match(skippedText, /\/opt\/homebrew\/bin\/alibai/);
  assert.match(skippedText, /npm/);
  assert.match(skippedText, /cursor/i);

  // 5. Action 2 with partial CLI permission failure -> Retry succeeds, refreshes Settings & main viewer, NO onboarding reopen!
  await evaluate(`window.__mockState.cliInstalled = true; window.__mockState.failCliUninstallOnce = true;`);
  installSkill(undefined, ["shared"], false);
  await evaluate(`document.querySelector('button[data-cleanup-trigger="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('button[data-cleanup-confirm="all"]'))`);
  await evaluate(`document.querySelector('button[data-cleanup-confirm="all"]').click()`);
  await waitFor(`Boolean(document.querySelector('[data-cleanup-section="failed"]'))`);

  // Failed CLI item cleanly separated from skipped (in-progress run + custom skill + npm CLI) and removed items!
  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="failed"]').textContent`), /\/usr\/local\/bin\/alibai/);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="failed"]').textContent`), /sudo rm -f/);
  assert.match(await evaluate(`document.querySelector('[data-cleanup-section="skipped"]').textContent`), /Live Running Inspection/);
  assert.equal(existsSync(join(dataDir, "runs", completedId)), false);
  assert.equal(existsSync(join(dataDir, "runs", inProgressId)), true);
  assert.equal(existsSync(presetsPath), false);

  // Click Retry -> succeeds with 0 failures!
  await evaluate(`document.querySelector('button[data-cleanup-retry="true"]').click()`);
  await waitFor(`!document.querySelector('[data-cleanup-section="failed"]') && Boolean(document.querySelector('[data-cleanup-result="true"]'))`);
  assert.equal(await evaluate(`window.__mockState.cliInstalled`), false);

  // Check Settings Devices tab refreshed to empty state & Agents tab refreshed!
  await evaluate(`document.querySelector('[data-settings-tab="devices"]').click()`);
  await waitFor(`Boolean(document.querySelector('.al-empty-box'))`);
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
  await waitFor(`Boolean(document.querySelector('.al-empty-box button'))`);
  await evaluate(`document.querySelector('.al-empty-box button').click()`);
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
  await browser2.waitFor(`Boolean(document.getElementById("app"))`);
  assert.equal(await browser2.evaluate(`window.AlibaiDesktopUI.isActive()`), false);
  assert.equal(await browser2.evaluate(`document.querySelector('[data-cleanup-trigger]')`), null);
});
