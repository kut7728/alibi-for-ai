const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { chmod, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { randomBytes, randomUUID } = require("node:crypto");
const { startViewer } = require("../dist/viewer");
const { RunStore } = require("../dist/store");
const { hashSkillDirectory } = require("../dist/skill");

const REAL_HOME = process.env.HOME;
const chromium = process.env.ALIBAI_TEST_CHROMIUM;

async function isolatedFixture(t, { agents = ["claude", "codex"], seedPresets = null, seedRun = false, desktop = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "alibai-desktop-e2e-"));
  const homeDir = join(root, "home");
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
  ]);

  for (const agent of agents) {
    if (agent === "claude") await mkdir(join(homeDir, ".claude"), { recursive: true });
    if (agent === "codex") await mkdir(join(homeDir, ".agents"), { recursive: true });
    if (agent === "cursor") await mkdir(join(homeDir, ".cursor"), { recursive: true });
    if (agent === "antigravity") await mkdir(join(homeDir, ".gemini", "config"), { recursive: true });
  }

  if (seedPresets) {
    await writeFile(join(configDir, "config.json"), JSON.stringify(seedPresets, null, 2) + "\n", "utf8");
  }

  const prevHome = process.env.HOME;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevToken = process.env.ALIBAI_DESKTOP_SESSION_TOKEN;
  process.env.HOME = homeDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  process.env.ALIBAI_DATA_DIR = dataDir;
  delete process.env.ALIBAI_DESKTOP_SESSION_TOKEN;

  let seededRunId = null;
  if (seedRun) {
    const store = new RunStore(dataDir);
    seededRunId = randomUUID();
    await store.start({
      formatVersion: 2,
      id: seededRunId,
      title: "Pre-existing run",
      platform: "web",
      createdAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      verdict: "pass",
      summary: "Existing run untouched.",
      git: { baseSha: "a".repeat(40), branch: "main", headSha: "a".repeat(40), dirty: false },
      project: { name: "existing-repo", commonDir: join(root, "existing/.git"), worktree: join(root, "existing") },
      steps: [],
      checks: [],
    });
  }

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

  return { root, homeDir, configDir, dataDir, url, seededRunId, desktopSessionToken };
}

async function connectChromium(t, root, onEvent) {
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
      const { id, error, result, method, params } = JSON.parse(packet);
      if (method) onEvent?.(method, params);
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

test("/api/skills is disabled on plain browser viewer and strictly token+origin guarded on managed desktop sidecar", async (t) => {
  const plain = await isolatedFixture(t, { agents: ["claude"], desktop: false });
  assert.equal((await fetch(`${plain.url}api/skills`)).status, 404);
  assert.equal((await fetch(`${plain.url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: plain.url.replace(/\/$/, "") },
    body: JSON.stringify({ agents: ["claude"] }),
  })).status, 404);
});

test("/api/skills distinguishes verified official releases from user-modified name:alibai copies and isolates unreadable agent dirs", async (t) => {
  const { homeDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "cursor", "codex"],
  });
  const origin = url.replace(/\/$/, "");
  const authHeaders = { "X-Alibai-Desktop-Token": desktopSessionToken };

  // Seed an unmodified historical official skill for claude (recorded in skill-manifest.json)
  // AND a user-modified skill for cursor that STILL keeps `name: alibai` in frontmatter!
  const claudeDir = join(homeDir, ".claude", "skills", "alibai");
  await mkdir(claudeDir, { recursive: true });
  const oldOfficialBody = "---\nname: alibai\nversion: 0.9.4\n---\nOfficial old skill\n";
  await writeFile(join(claudeDir, "SKILL.md"), oldOfficialBody, "utf8");
  const oldDirHash = hashSkillDirectory(claudeDir);
  await writeFile(
    join(configDir, "skill-manifest.json"),
    JSON.stringify({ entries: { [claudeDir]: { hash: oldDirHash, version: "0.9.4", updatedAt: new Date().toISOString() } } }, null, 2),
    "utf8",
  );

  const cursorDir = join(homeDir, ".cursor", "skills", "alibai");
  await mkdir(cursorDir, { recursive: true });
  await writeFile(
    join(cursorDir, "SKILL.md"),
    "---\nname: alibai\nversion: 0.9.4\n---\nOfficial old skill\n\n## My custom team rules\nKeep me!\n",
    "utf8",
  );

  // Reject missing/wrong desktop token and missing/cross-origin Origin header!
  assert.equal((await fetch(`${url}api/skills`)).status, 403);
  assert.equal((await fetch(`${url}api/skills`, { headers: { "X-Alibai-Desktop-Token": "f".repeat(64) } })).status, 403);
  assert.equal((await fetch(`${url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({ agents: ["claude"] }),
  })).status, 403);
  assert.equal((await fetch(`${url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://evil.example", ...authHeaders },
    body: JSON.stringify({ agents: ["claude"] }),
  })).status, 403);
  assert.equal((await fetch(`${url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...authHeaders },
    body: JSON.stringify({ agents: ["../escape"] }),
  })).status, 400);

  const snap = await (await fetch(`${url}api/skills`, { headers: authHeaders })).json();
  assert.equal(snap.outdatedCount, 1);
  assert.equal(snap.agents.find((a) => a.id === "claude").status, "outdated");
  assert.equal(snap.agents.find((a) => a.id === "claude").installedVersion, "0.9.4");
  // User-modified copy keeping `name: alibai` MUST be classified as custom (NOT outdated)!
  assert.equal(snap.agents.find((a) => a.id === "cursor").status, "custom");
  assert.equal(snap.agents.find((a) => a.id === "cursor").customModified, true);

  // Without force: claude updates, cursor fails safely without overwriting user edits!
  const partialRes = await fetch(`${url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...authHeaders },
    body: JSON.stringify({ agents: ["claude", "cursor"], force: false }),
  });
  assert.equal(partialRes.status, 200);
  const partial = await partialRes.json();
  assert.equal(partial.installed.length, 1);
  assert.equal(partial.installed[0].agent, "claude");
  assert.equal(partial.failed.length, 1);
  assert.equal(partial.failed[0].agent, "cursor");
  assert.match(await readFile(join(cursorDir, "SKILL.md"), "utf8"), /My custom team rules/);

  // Explicit force replaces cursor on retry.
  const retryRes = await fetch(`${url}api/skills/install`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...authHeaders },
    body: JSON.stringify({ agents: ["cursor"], force: true }),
  });
  const retried = await retryRes.json();
  assert.equal(retried.failed.length, 0);
  assert.equal(retried.snapshot.agents.find((a) => a.id === "cursor").status, "up_to_date");

  // Per-agent error isolation: unreadable Codex skills dir must NOT cause HTTP 500 or drop Claude!
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const codexSkillsDir = join(homeDir, ".agents", "skills");
    await mkdir(codexSkillsDir, { recursive: true });
    await chmod(codexSkillsDir, 0o000);
    t.after(async () => {
      await chmod(codexSkillsDir, 0o700).catch(() => {});
    });

    const isolatedSnapRes = await fetch(`${url}api/skills`, { headers: authHeaders });
    assert.equal(isolatedSnapRes.status, 200);
    const isolatedSnap = await isolatedSnapRes.json();
    assert.equal(isolatedSnap.agents.find((a) => a.id === "claude").status, "up_to_date");
    assert.equal(isolatedSnap.agents.find((a) => a.id === "codex").status, "error");
    assert.ok(isolatedSnap.agents.find((a) => a.id === "codex").error);

    const mixedInstallRes = await fetch(`${url}api/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, ...authHeaders },
      body: JSON.stringify({ agents: ["claude", "codex"], force: false }),
    });
    assert.equal(mixedInstallRes.status, 200);
    const mixedInstall = await mixedInstallRes.json();
    assert.deepEqual(mixedInstall.installed.map((x) => x.agent), ["claude"]);
    assert.deepEqual(mixedInstall.failed.map((x) => x.agent), ["codex"]);
    assert.ok(mixedInstall.failed[0].error);
  }
});

test("two separate git repos read the exact same shared preset & default without mutating originals", async (t) => {
  const { root, configDir, dataDir } = await isolatedFixture(t, {
    seedPresets: {
      presets: {
        "공통 모바일+웹": { targets: [], web: { widths: [375, 1440] } },
      },
      defaultPreset: "공통 모바일+웹",
    },
    seedRun: true,
  });

  const repoA = join(root, "repo-a");
  const repoB = join(root, "repo-b");
  for (const repo of [repoA, repoB]) {
    await mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
  }

  const cliPath = join(__dirname, "..", "dist", "cli.js");
  const env = { ...process.env, ALIBAI_CONFIG_DIR: configDir, ALIBAI_DATA_DIR: dataDir };
  const outA = JSON.parse(execFileSync(process.execPath, [cliPath, "devices", "--json"], { cwd: repoA, env, encoding: "utf8" }));
  const outB = JSON.parse(execFileSync(process.execPath, [cliPath, "devices", "--json"], { cwd: repoB, env, encoding: "utf8" }));

  assert.deepEqual(Object.keys(outA.presets), ["공통 모바일+웹"]);
  assert.deepEqual(outA.presets, outB.presets);
  assert.equal(outA.defaultPreset, "공통 모바일+웹");
  assert.equal(outB.defaultPreset, "공통 모바일+웹");
});

test("first-run onboarding v2 end-to-end: centered Welcome, CLI install, skill install, shared preset save, and live run arrival", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, homeDir, configDir, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
  });
  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(JSON.stringify(params));
  });
  await send("Page.enable");
  await send("Runtime.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        window.__copiedText = null;
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async (text) => { window.__copiedText = text; },
          },
        });
        window.__mockState = {
          onboardingCompleted: false,
          onboardingSkipped: false,
          autoCheckUpdates: true,
          reduceTransparency: false,
          cliInstalled: false,
          calls: [],
        };
        window.__emitEvent = (name, payload) => {
          for (const cb of listeners.get(name) ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__mockState.calls.push({ cmd, args: args ?? null });
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "set_autostart_enabled") return Boolean(args?.enabled);
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: window.__mockState.onboardingCompleted,
                  onboardingSkipped: window.__mockState.onboardingSkipped,
                  shouldShowOnboarding: !window.__mockState.onboardingCompleted && !window.__mockState.onboardingSkipped,
                  autoCheckUpdates: window.__mockState.autoCheckUpdates,
                  reduceTransparency: window.__mockState.reduceTransparency,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") {
                window.__mockState.onboardingCompleted = Boolean(args?.completed);
                window.__mockState.onboardingSkipped = Boolean(args?.skipped);
                return { ok: true };
              }
              if (cmd === "get_cli_status") {
                return {
                  status: window.__mockState.cliInstalled ? "installed_bundled" : "not_installed",
                  linkPath: "/tmp/isolated-bin/alibai",
                  targetPath: window.__mockState.cliInstalled ? "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar" : null,
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  manualInstallCommand: "sudo ln -s /app/sidecar /tmp/isolated-bin/alibai",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  error: null,
                };
              }
              if (cmd === "install_cli_command") {
                window.__mockState.cliInstalled = true;
                return {
                  outcome: "installed",
                  status: await window.__TAURI__.core.invoke("get_cli_status"),
                  manualCommand: null,
                  message: null,
                };
              }
              if (cmd === "get_updater_status") {
                return {
                  phase: "up_to_date",
                  currentVersion: "0.1.0",
                  availableVersion: null,
                  releaseNotes: null,
                  downloadedBytes: 0,
                  totalBytes: null,
                  lastCheckedAt: null,
                  autoCheckEnabled: window.__mockState.autoCheckUpdates,
                  configured: true,
                  error: null,
                };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (name, cb) => {
              const list = listeners.get(name) ?? [];
              list.push(cb);
              listeners.set(name, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Step 1: Welcome v2 — centered, NO step indicator, NO install-order card grid!
  await waitFor('document.querySelector(".welcome-title")?.textContent === "Alibai에 오신 것을 환영합니다"');
  const welcomeCheck = await evaluate(`({
    hasStepsNav: Boolean(document.querySelector(".ob-steps")),
    hasOrderGrid: Boolean(document.querySelector(".welcome-steps-grid")),
    isCentered: document.querySelector(".ob-body")?.classList.contains("ob-body--center"),
    prominentCount: document.querySelectorAll(".al-desktop-overlay .al-btn--prominent").length,
    startText: document.querySelector(".ob-footer .al-btn--prominent")?.textContent,
    laterText: document.querySelector(".ob-footer .al-btn--quiet")?.textContent,
  })`);
  assert.deepEqual(welcomeCheck, {
    hasStepsNav: false,
    hasOrderGrid: false,
    isCentered: true,
    prominentCount: 1,
    startText: "시작하기",
    laterText: "나중에 설정에서 진행",
  });

  // Step 1 -> Step 2 (CLI install): step indicators appear from Step 2!
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "alibai 명령을 터미널에 연결하세요"');
  assert.equal(await evaluate('Boolean(document.querySelector(".ob-steps"))'), true);
  assert.equal(await evaluate('document.querySelectorAll(".al-desktop-overlay .al-btn--prominent").length'), 1);

  // Install CLI -> transitions to installed -> Next
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "alibai 명령이 연결되었습니다"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');

  // Step 3: Real /api/skills detects isolated ~/.claude & ~/.agents and installs real SKILL.md!
  await waitFor('document.querySelector(".step-title")?.textContent === "사용 중인 AI 에이전트에 스킬을 설치하세요"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "선택한 에이전트에 alibai 스킬을 설치했습니다"');
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai", "SKILL.md")), true);
  assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true);

  // Step 3 -> Step 4 (Shared Device Presets)
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "자주 검수할 기기와 웹 폭을 골라 두세요"');
  await waitFor('!document.querySelector(".ob-footer .al-btn--prominent")?.disabled');
  const sharedNotice = await evaluate('document.querySelector(".al-banner--info .al-banner__desc")?.textContent');
  assert.match(sharedNotice, /이 Mac의 공통 프리셋이에요/);
  assert.match(sharedNotice, /어느 저장소나 워크트리에서 검수하든/);

  // Save preset via real PUT /api/devices into isolated ALIBAI_CONFIG_DIR/config.json
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "에이전트에게 첫 검수를 요청해 보세요"');
  const savedConfig = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(savedConfig.defaultPreset, "기본 검수");
  assert.deepEqual(savedConfig.presets["기본 검수"].web.widths, [375, 1440]);

  // Step 5: Switch UI/Logic prompt + Copy + Live Run Arrival -> Open Review Result!
  await evaluate('document.querySelectorAll(".al-prompt-bar .al-seg button")[1].click()');
  assert.match(await evaluate('document.querySelector(".al-prompt-quote").textContent'), /계산·API 로직/);
  await evaluate('document.querySelector(".al-prompt-bar .al-btn").click()');
  await waitFor('document.querySelector(".al-prompt-bar .al-btn")?.textContent.includes("복사됨")');
  assert.match(await evaluate('window.__copiedText'), /계산·API 로직/);

  // Record a real run in isolated ALIBAI_DATA_DIR and emit alibai://runs-changed
  const store = new RunStore(dataDir);
  const newRunId = randomUUID();
  await store.start({
    formatVersion: 2,
    id: newRunId,
    title: "장바구니 소계 반올림 수정",
    platform: "web",
    agent: "Claude Code",
    createdAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    verdict: "pass",
    summary: "Rounded cleanly.",
    git: { baseSha: "a".repeat(40), branch: "feat/cart-rounding", headSha: "b".repeat(40), dirty: false },
    project: { name: "shop-app", commonDir: join(root, "shop/.git"), worktree: join(root, "shop") },
    steps: [],
    checks: [{
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      target: "roundSubtotal",
      input: { cents: 125 },
      before: 120,
      after: 130,
      expected: 130,
      result: "pass",
    }],
  });

  await evaluate('window.__emitEvent("alibai://runs-changed", { added: ["' + newRunId + '"], modified: [], removed: [] })');
  await waitFor('Boolean(document.querySelector(".al-run-arrival-card"))');
  assert.equal(await evaluate('document.querySelector(".al-run-arrival-title").textContent'), "장바구니 소계 반올림 수정");

  // Click "검수 결과 열기" -> completes onboarding and navigates to #case/<id>
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay") && location.hash === "#case/' + newRunId + '"');
  assert.equal(await evaluate('window.__mockState.onboardingCompleted'), true);
  assert.deepEqual(consoleErrors, []);
});

test("Settings 4 tabs: broken CLI repair, npm conflict, partial skill retry, outdated skill alert jump, updater install IPC, and reduce transparency", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, homeDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "cursor"],
    seedPresets: {
      presets: { "기존 프리셋": { targets: [], web: { widths: [375, 1440] } } },
      defaultPreset: "기존 프리셋",
    },
    seedRun: true,
  });

  // Seed verified outdated official claude skill (recorded in skill-manifest.json) + custom cursor skill
  const claudeOldBody = "---\nname: alibai\nversion: 0.9.4\n---\nOld\n";
  const claudeSkillDir = join(homeDir, ".claude", "skills", "alibai");
  await mkdir(claudeSkillDir, { recursive: true });
  await writeFile(join(claudeSkillDir, "SKILL.md"), claudeOldBody, "utf8");
  const oldDirHash = hashSkillDirectory(claudeSkillDir);
  await writeFile(
    join(configDir, "skill-manifest.json"),
    JSON.stringify({ entries: { [claudeSkillDir]: { hash: oldDirHash, version: "0.9.4", updatedAt: new Date().toISOString() } } }, null, 2),
    "utf8",
  );
  await mkdir(join(homeDir, ".cursor", "skills", "alibai"), { recursive: true });
  await writeFile(join(homeDir, ".cursor", "skills", "alibai", "SKILL.md"), "---\nname: user-custom\n---\nCustom\n", "utf8");

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        window.__mock = {
          cliMode: "broken",
          autoCheck: true,
          installCalls: 0,
          updater: {
            phase: "idle",
            currentVersion: "0.1.0",
            availableVersion: null,
            releaseNotes: null,
            downloadedBytes: 0,
            totalBytes: null,
            lastCheckedAt: null,
            autoCheckEnabled: true,
            configured: true,
            error: null,
          },
          repaired: false,
          invokes: [],
        };
        window.__emitEvent = (name, payload) => {
          for (const cb of listeners.get(name) ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__mock.invokes.push({ cmd, args: args ?? null });
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "set_autostart_enabled") return Boolean(args?.enabled);
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: true,
                  onboardingSkipped: false,
                  shouldShowOnboarding: false,
                  autoCheckUpdates: window.__mock.autoCheck,
                  reduceTransparency: true,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_cli_status") {
                if (window.__mock.cliMode === "broken") {
                  return {
                    status: "broken_symlink",
                    linkPath: "/tmp/bin/alibai",
                    targetPath: "~/Downloads/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: "/tmp/bin/alibai",
                    existingVersion: null,
                    existingKind: "broken_app_symlink",
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: false,
                    manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    error: null,
                  };
                }
                if (window.__mock.cliMode === "npm_conflict") {
                  return {
                    status: "existing_npm",
                    linkPath: "/opt/homebrew/bin/alibai",
                    targetPath: "/opt/homebrew/lib/node_modules/alibai/dist/cli.js",
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: "/opt/homebrew/bin/alibai",
                    existingVersion: "0.9.4",
                    existingKind: "npm",
                    pathConflict: true,
                    canReplaceDirectly: false,
                    isLegacyOutdated: true,
                    manualInstallCommand: "sudo ln -sf /app/sidecar /usr/local/bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    error: null,
                  };
                }
                return {
                  status: "installed_bundled",
                  linkPath: "/tmp/bin/alibai",
                  targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  error: null,
                };
              }
              if (cmd === "repair_cli_command") {
                window.__mock.cliMode = "connected";
                window.__mock.repaired = true;
                return { outcome: "repaired", status: await window.__TAURI__.core.invoke("get_cli_status"), manualCommand: null, message: null };
              }
              if (cmd === "get_updater_status") return window.__mock.updater;
              if (cmd === "check_for_updates") {
                window.__mock.updater = {
                  ...window.__mock.updater,
                  phase: "available",
                  availableVersion: "0.2.0",
                  releaseNotes: "- Added onboarding and 4-tab settings",
                  lastCheckedAt: new Date().toISOString(),
                  error: null,
                };
                return window.__mock.updater;
              }
              if (cmd === "install_available_update") {
                window.__mock.installCalls++;
                if (window.__mock.installCalls === 1) {
                  window.__mock.updater = {
                    ...window.__mock.updater,
                    phase: "error",
                    error: "Simulated download interruption",
                  };
                  return window.__mock.updater;
                }
                window.__mock.updater = {
                  ...window.__mock.updater,
                  phase: "downloading",
                  downloadedBytes: 500,
                  totalBytes: 1000,
                  error: null,
                };
                return window.__mock.updater;
              }
              if (cmd === "set_auto_check_updates") {
                window.__mock.autoCheck = Boolean(args?.enabled);
                window.__mock.updater = { ...window.__mock.updater, autoCheckEnabled: window.__mock.autoCheck };
                return window.__mock.updater;
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (name, cb) => {
              const list = listeners.get(name) ?? [];
              list.push(cb);
              listeners.set(name, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Verify native Reduce Transparency attribute applied
  await waitFor('document.documentElement.dataset.reduceTransparency === "true"');

  // Open Settings via Cmd+, keyboard shortcut
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true }))');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "CLI"');

  // Verify broken CLI banner + sidebar 복구 badge + 1-click repair
  assert.match(await evaluate('document.querySelector(\'[data-settings-tab="cli"]\').textContent'), /복구/);
  await evaluate('document.querySelector(".al-banner--fail .al-btn--prominent").click()');
  await waitFor('window.__mock.repaired === true && !document.querySelector(".al-banner--fail")');

  // Verify npm PATH conflict + legacy < 0.10.0 alibai runs import guidance
  await evaluate('window.__mock.cliMode = "npm_conflict"');
  await evaluate('document.querySelector(".al-settings-pane-body .al-btn--outline").click()');
  await waitFor('document.querySelector(".al-code-card code")?.textContent === "npm uninstall -g alibai"');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /alibai runs import/);

  // Switch to Updates tab -> verify outdated skill alert banner & updater check
  await evaluate('document.querySelector(\'[data-settings-tab="updates"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "업데이트"');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /앱에 포함된 CLI는 앱 업데이트 시 함께 갱신/);
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /새 스킬 버전/);

  // Trigger check_for_updates -> click "설치 후 재시작" -> handles error + retry + download progress!
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn")).find((b) => b.textContent.includes("업데이트 확인")).click()');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("Alibai v0.2.0 업데이트 가능")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn")).find((b) => b.textContent.includes("설치 후 재시작")).click()');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("Simulated download interruption")');
  assert.equal(await evaluate('window.__mock.installCalls'), 1);

  // Retry via "다시 확인" -> available again -> click "설치 후 재시작" -> downloading progress bar
  await evaluate('Array.from(document.querySelectorAll(".al-banner--fail .al-btn")).find((b) => b.textContent.includes("다시 확인")).click()');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("Alibai v0.2.0 업데이트 가능")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn")).find((b) => b.textContent.includes("설치 후 재시작")).click()');
  await waitFor('document.querySelector("progress.al-progress")?.value === 50');
  assert.equal(await evaluate('window.__mock.installCalls'), 2);

  // Click "에이전트 탭에서 업데이트" -> jumps straight to Agents tab with outdated claude pre-selected!
  await evaluate('Array.from(document.querySelectorAll(".al-banner .al-btn")).find((b) => b.textContent.includes("에이전트 탭에서 업데이트")).click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "에이전트"');

  // Test Devices tab preserves existing preset & shows shared notice
  await evaluate('document.querySelector(\'[data-settings-tab="devices"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "테스트 기기"');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("기존 프리셋")');
  const devicesText = await evaluate('document.querySelector(".al-settings-pane-body").textContent');
  assert.match(devicesText, /기존 프리셋/);
  assert.match(devicesText, /이 Mac의 공통 프리셋이에요/);
});

test("onboarding failure & retry flows: npm keep vs confirmed switch, CLI permission retry, no-agents empty state, partial skill retry, and existing preset preservation", { skip: !chromium, timeout: 45000 }, async (t) => {
  const originalPresets = {
    presets: { "기존 보존 프리셋": { targets: [], web: { widths: [375, 1280] } } },
    defaultPreset: "기존 보존 프리셋",
  };
  const { root, homeDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: [], // Start with 0 detected agents to test empty state!
    seedPresets: originalPresets,
    seedRun: true,
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__flow = {
          cliMode: "npm_direct",
          permFailOnce: false,
          replaceCalls: 0,
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") {
                if (window.__flow.cliMode === "npm_direct") {
                  return {
                    status: "existing_npm",
                    linkPath: "/tmp/usr-local-bin/alibai",
                    targetPath: "/tmp/npm/node_modules/alibai/dist/cli.js",
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: "/tmp/usr-local-bin/alibai",
                    existingVersion: "0.9.4",
                    existingKind: "npm",
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: true,
                    manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/usr-local-bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    error: null,
                  };
                }
                if (window.__flow.cliMode === "not_installed") {
                  return {
                    status: "not_installed",
                    linkPath: "/tmp/usr-local-bin/alibai",
                    targetPath: null,
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: null,
                    existingVersion: null,
                    existingKind: null,
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: false,
                    manualInstallCommand: "sudo mkdir -p '/tmp/usr-local-bin' && sudo ln -s '/app/sidecar' '/tmp/usr-local-bin/alibai'",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    error: null,
                  };
                }
                return {
                  status: "installed_bundled",
                  linkPath: "/tmp/usr-local-bin/alibai",
                  targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/usr-local-bin/alibai",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  error: null,
                };
              }
              if (cmd === "install_cli_command") {
                if (args?.replaceExisting) {
                  window.__flow.replaceCalls++;
                  window.__flow.cliMode = "installed";
                  return { outcome: "switched", status: await window.__TAURI__.core.invoke("get_cli_status"), manualCommand: null, message: null };
                }
                if (window.__flow.permFailOnce) {
                  window.__flow.permFailOnce = false;
                  return {
                    outcome: "permission_denied",
                    status: await window.__TAURI__.core.invoke("get_cli_status"),
                    manualCommand: "sudo mkdir -p '/tmp/usr-local-bin' && sudo ln -s '/app/sidecar' '/tmp/usr-local-bin/alibai'",
                    message: "Permission denied",
                  };
                }
                window.__flow.cliMode = "installed";
                return { outcome: "installed", status: await window.__TAURI__.core.invoke("get_cli_status"), manualCommand: null, message: null };
              }
              if (cmd === "get_updater_status") {
                return { phase: "unconfigured", currentVersion: "0.1.0", autoCheckEnabled: true, configured: false, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Step 1 -> Step 2 (npm direct detected): first keep existing npm CLI (verify replaceCalls === 0!)
  await waitFor('document.querySelector(".welcome-title")');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--info .al-banner__title")?.textContent === "기존 npm CLI가 이미 설치되어 있습니다"');
  await evaluate('Array.from(document.querySelectorAll(".al-banner .al-btn")).find((b) => b.textContent.includes("기존 npm CLI 유지")).click()');

  // Step 3: No agents detected -> empty state!
  await waitFor('document.querySelector(".al-empty-box__title")?.textContent === "감지된 AI 에이전트가 없습니다"');
  assert.equal(await evaluate('window.__flow.replaceCalls'), 0);

  // Back to Step 2 -> test user-confirmed switch (click 앱 CLI로 전환 -> requires 전환 확인!)
  await evaluate('document.querySelector(".ob-footer .al-btn--quiet").click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "앱 CLI로 전환"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner .al-btn--prominent")?.textContent === "전환 확인"');
  assert.equal(await evaluate('window.__flow.replaceCalls'), 0);
  await evaluate('document.querySelector(".al-banner .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "alibai 명령이 연결되었습니다"');
  assert.equal(await evaluate('window.__flow.replaceCalls'), 1);

  // Also test CLI permission_denied -> sudo command + retry succeeds
  await evaluate('window.__flow.cliMode = "not_installed"; window.__flow.permFailOnce = true;');
  await evaluate('document.querySelectorAll(".ob-step-dot")[1].click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "CLI 설치"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-code-card code")?.textContent.includes("sudo ln -s")');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "alibai 명령이 연결되었습니다"');

  // Seed 1 clean agent (.claude) and 1 custom-conflict agent (.cursor) -> Step 3 rescan -> partial failure -> retry failed!
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await mkdir(join(homeDir, ".cursor", "skills", "alibai"), { recursive: true });
  await writeFile(join(homeDir, ".cursor", "skills", "alibai", "SKILL.md"), "---\nname: foreign\n---\nUser custom\n", "utf8");

  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "사용 중인 AI 에이전트에 스킬을 설치하세요"');
  // Select cursor too (which has custom skill) without force -> partial success (1 installed, 1 failed)
  await evaluate('Array.from(document.querySelectorAll(".ob-body input.al-check")).forEach((el) => { if (!el.checked) el.click(); })');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--fail .al-banner__title")?.textContent === "1개 설치됨 · 1개 실패"');

  // Enable explicit force overwrite checkbox and click "실패 항목 재시도 (1)"
  await evaluate('Array.from(document.querySelectorAll(".ob-body label")).find((l) => l.textContent.includes("덮어쓰기")).querySelector("input").click()');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "선택한 에이전트에 alibai 스킬을 설치했습니다"');

  // Step 4: Existing presets detected -> defaults to "기존 프리셋 사용" & preserves existing config untouched!
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-body .al-seg button[aria-selected=\\"true\\"]")?.textContent === "기존 프리셋 사용"');
  const configAfter = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(configAfter, originalPresets);
});

test("regressions #4 & #6: CLI permission retry preserves repair/switch action, Step 5 gates on finished run and truthful clipboard", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, dataDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude"], seedRun: true });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: {
            writeText: async () => { throw new DOMException("Denied", "NotAllowedError"); },
          },
        });
        window.__reg = {
          mode: "broken",
          failNext: true,
          calls: [],
        };
        window.__emitEvent = (name, payload) => {
          for (const cb of listeners.get(name) ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__reg.calls.push({ cmd, args: args ?? null });
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") {
                if (window.__reg.mode === "broken") {
                  return {
                    status: "broken_symlink",
                    linkPath: "/tmp/bin/alibai",
                    targetPath: "/old/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: "/tmp/bin/alibai",
                    existingVersion: null,
                    existingKind: "broken_app_symlink",
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: false,
                    manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    shadowedPath: null,
                    error: null,
                  };
                }
                if (window.__reg.mode === "npm_direct") {
                  return {
                    status: "existing_npm",
                    linkPath: "/tmp/bin/alibai",
                    targetPath: "/tmp/npm/cli.js",
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: "/tmp/bin/alibai",
                    existingVersion: "0.10.0",
                    existingKind: "npm",
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: false,
                    manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    shadowedPath: null,
                    error: null,
                  };
                }
                return {
                  status: "installed_bundled",
                  linkPath: "/tmp/bin/alibai",
                  targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  manualInstallCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  shadowedPath: "/opt/homebrew/bin/alibai",
                  error: null,
                };
              }
              if (cmd === "repair_cli_command") {
                if (window.__reg.failNext) {
                  window.__reg.failNext = false;
                  return {
                    outcome: "permission_denied",
                    status: await window.__TAURI__.core.invoke("get_cli_status"),
                    manualCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                    message: "Permission denied",
                  };
                }
                window.__reg.mode = "connected";
                return { outcome: "repaired", status: await window.__TAURI__.core.invoke("get_cli_status"), manualCommand: null, message: null };
              }
              if (cmd === "install_cli_command") {
                if (window.__reg.failNext) {
                  window.__reg.failNext = false;
                  return {
                    outcome: "permission_denied",
                    status: await window.__TAURI__.core.invoke("get_cli_status"),
                    manualCommand: "sudo ln -sf /app/sidecar /tmp/bin/alibai",
                    message: "Permission denied",
                  };
                }
                window.__reg.mode = "connected";
                return { outcome: "switched", status: await window.__TAURI__.core.invoke("get_cli_status"), manualCommand: null, message: null };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (name, cb) => {
              const list = listeners.get(name) ?? [];
              list.push(cb);
              listeners.set(name, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Step 1 -> Step 2 (broken_symlink) -> click "명령 연결 복구" -> permission_denied -> click "다시 시도"
  await waitFor('document.querySelector(".welcome-title")');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "명령 연결 복구"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "다시 시도"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "alibai 명령이 연결되었습니다"');

  // Verify Retry replayed repair_cli_command (NOT install_cli_command)!
  const repairCalls = await evaluate('window.__reg.calls.filter((c) => c.cmd === "repair_cli_command" || c.cmd === "install_cli_command")');
  assert.deepEqual(repairCalls.map((c) => c.cmd), ["repair_cli_command", "repair_cli_command"]);
  // Verify shadowedPath informational banner appears when bundled CLI wins PATH.
  assert.match(await evaluate('document.querySelector(".ob-body").textContent'), /\/opt\/homebrew\/bin\/alibai/);

  // Now test confirmed npm switch permission_denied -> Retry MUST replay install_cli_command({ replaceExisting: true })!
  await evaluate('window.__reg.mode = "npm_direct"; window.__reg.failNext = true; window.__reg.calls = [];');
  await evaluate('document.querySelectorAll(".ob-step-dot")[1].click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "앱 CLI로 전환"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner .al-btn--prominent")?.textContent === "전환 확인"');
  await evaluate('document.querySelector(".al-banner .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-footer .al-btn--prominent")?.textContent === "다시 시도"');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--pass .al-banner__title")?.textContent === "alibai 명령이 연결되었습니다"');
  const switchCalls = await evaluate('window.__reg.calls.filter((c) => c.cmd === "install_cli_command")');
  assert.deepEqual(switchCalls, [
    { cmd: "install_cli_command", args: { replaceExisting: true } },
    { cmd: "install_cli_command", args: { replaceExisting: true } },
  ]);

  // Jump to Step 5: test truthful clipboard failure (writeText rejects -> NOT "복사됨", shows manual hint!)
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('document.querySelector(".al-prompt-bar .al-btn")?.textContent.includes("예문 복사")');
  await evaluate('document.querySelector(".al-prompt-bar .al-btn").click()');
  await waitFor('document.querySelector(".al-banner--fail")?.textContent.includes("직접 선택해 복사")');
  assert.match(await evaluate('document.querySelector(".al-prompt-bar .al-btn").textContent'), /예문 복사/);
  assert.doesNotMatch(await evaluate('document.querySelector(".al-prompt-bar .al-btn").textContent'), /복사됨/);

  // Unfinished run (no endedAt / verdict) MUST NOT trigger arrival card or "검수 결과 열기"!
  const store = new RunStore(dataDir);
  const runId = randomUUID();
  await store.start({
    formatVersion: 2,
    id: runId,
    title: "진행 중인 첫 검수",
    platform: "web",
    createdAt: new Date().toISOString(),
    git: { baseSha: "a".repeat(40), branch: "feat/in-progress", headSha: "b".repeat(40), dirty: false },
    project: { name: "demo", commonDir: join(root, "demo/.git"), worktree: join(root, "demo") },
    steps: [],
    checks: [],
  });
  await evaluate('window.__emitEvent("alibai://runs-changed", { added: ["' + runId + '"], modified: [], removed: [] })');
  await waitFor('document.querySelector(".ob-body").textContent.includes("검수 기록 진행 중: 진행 중인 첫 검수")');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-run-arrival-card"))'), false);
  assert.equal(await evaluate('document.querySelector(".ob-footer").textContent.includes("검수 결과 열기")'), false);

  // Once finished with verdict + summary even when optional endedAt is omitted (matching RunStore/run.schema.json),
  // arrival card & "검수 결과 열기" appear!
  await store.mutate(runId, async (run) => {
    run.verdict = "pass";
    run.summary = "Finished cleanly without optional endedAt.";
  });
  await evaluate('window.__emitEvent("alibai://runs-changed", { added: [], modified: ["' + runId + '"], removed: [] })');
  await waitFor('Boolean(document.querySelector(".al-run-arrival-card"))');
  assert.equal(await evaluate('document.querySelector(".ob-footer .al-btn--prominent")?.textContent'), "검수 결과 열기");
});

test("regression #5: shared presets collision protection, disconnected device & platform default preservation, selection propagation, and accurate badges", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: {
      presets: {
        AppOnly: {
          targets: [{ id: "offline-sim-1", platform: "ios", formFactor: "large-phone", device: "iPhone 15 Pro", os: "iOS 17.5" }],
          web: { widths: [375] },
        },
        WebOnly: {
          targets: [],
          web: { widths: [1440] },
        },
        Secondary: {
          targets: [],
          web: { widths: [768] },
        },
      },
      defaultPresets: {
        app: "AppOnly",
        web: "WebOnly",
      },
    },
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Go to Onboarding Step 4 via Step 2 -> step dot 4
  await waitFor('document.querySelector(".welcome-title")');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-steps")');
  await evaluate('document.querySelectorAll(".ob-step-dot")[3].click()');
  await waitFor('document.querySelector(".ob-body").textContent.includes("AppOnly")');

  // 1. Accurate platform default badges in Step 4!
  const badges = await evaluate(`Array.from(document.querySelectorAll(".ob-body .al-group .al-row")).map((row) => ({
    title: row.querySelector(".al-row__title")?.textContent,
    badge: row.querySelector(".al-badge")?.textContent ?? null,
  }))`);
  assert.equal(badges.find((b) => b.title.includes("AppOnly"))?.badge, "앱 기본");
  assert.equal(badges.find((b) => b.title.includes("WebOnly"))?.badge, "웹 기본");
  assert.equal(badges.find((b) => b.title.includes("Secondary"))?.badge, null);

  // 2. Name collision protection in Step 4 "새로 저장": colliding name warns & does NOT overwrite!
  await evaluate('document.querySelectorAll(".ob-body .al-seg button")[1].click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "WebOnly";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-banner--fail")?.textContent.includes("이미 있습니다")');
  const afterCollision = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterCollision.presets.WebOnly.web.widths, [1440]);

  // 3. Selection propagation: pick non-default "Secondary" -> Step 5 prompt reflects "Secondary"!
  await evaluate('document.querySelectorAll(".ob-body .al-seg button")[0].click()');
  await waitFor('document.querySelector(".ob-body").textContent.includes("Secondary")');
  await evaluate('Array.from(document.querySelectorAll(".ob-body .al-row")).find((r) => r.textContent.includes("Secondary")).querySelector("input").click()');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".al-prompt-quote")');
  assert.match(await evaluate('document.querySelector(".al-prompt-quote").textContent'), /Secondary/);
  assert.match(await evaluate('document.querySelector(".al-prompt-card").textContent'), /선택한 프리셋: Secondary/);

  // 4. Open Settings -> Test Devices: verify badges, edit "AppOnly" preserves offline iPhone 15 Pro AND WebOnly default!
  await evaluate('Array.from(document.querySelectorAll(".ob-footer .al-btn")).find((b) => b.textContent.includes("설정 창 보기")).click()');
  await waitFor('document.querySelector(\'[data-settings-tab="devices"]\')');
  await evaluate('document.querySelector(\'[data-settings-tab="devices"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("AppOnly")');

  // Click Edit on AppOnly
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-row")).find((r) => r.textContent.includes("AppOnly")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await waitFor('!Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장"))?.disabled');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /iPhone 15 Pro · iOS 17\.5 \(연결 안 됨\)/);
  // Add 1280px width and save
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-tag--btn")).find((b) => b.textContent.includes("1280px")).click()');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장")).click()');
  await waitFor('!document.getElementById("al-st-preset-name") && document.querySelector(".al-settings-pane-body").textContent.includes("AppOnly")');

  const afterEdit = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(afterEdit.presets.AppOnly.targets.length, 1);
  assert.equal(afterEdit.presets.AppOnly.targets[0].id, "offline-sim-1");
  assert.deepEqual(afterEdit.presets.AppOnly.web.widths, [375, 1280]);
  assert.equal(afterEdit.defaultPresets.app, "AppOnly");
  assert.equal(afterEdit.defaultPresets.web, "WebOnly");

  // 5. Settings -> New Preset with colliding name "WebOnly" warns & does NOT overwrite until confirmed!
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-actions .al-btn")).find((b) => b.textContent.includes("새 프리셋")).click()');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-st-preset-name");
    input.value = "WebOnly";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장")).click()');
  await waitFor('document.querySelector(".al-banner--fail")?.textContent.includes("이미 있습니다")');
  const stillProtected = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(stillProtected.presets.WebOnly.web.widths, [1440]);
});

test("regression #5 rescan-while-editing: preserves detected mobile target when it disappears during device rescan before Save", { skip: !chromium, timeout: 45000 }, async (t) => {
  const iphoneTarget = {
    id: "sim-iphone-16",
    platform: "ios",
    formFactor: "large-phone",
    device: "iPhone 16 Pro",
    os: "iOS 18.2",
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: {
      presets: {
        AppOnly: {
          targets: [iphoneTarget],
          web: { widths: [375] },
        },
        WebOnly: {
          targets: [],
          web: { widths: [1440] },
        },
      },
      defaultPresets: {
        app: "AppOnly",
        web: "WebOnly",
      },
    },
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__mockPhoneVisible = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          const res = await origFetch(input, init);
          if (method === "GET" && urlStr.includes("/api/devices")) {
            const data = await res.json();
            data.targets = window.__mockPhoneVisible
              ? [{
                  id: "sim-iphone-16",
                  platform: "ios",
                  formFactor: "large-phone",
                  kind: "simulator",
                  device: "iPhone 16 Pro",
                  os: "iOS 18.2",
                  booted: true,
                  available: true,
                }]
              : [];
            return new Response(JSON.stringify(data), {
              status: res.status,
              headers: { "Content-Type": "application/json" },
            });
          }
          return res;
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: true,
                  onboardingSkipped: false,
                  shouldShowOnboarding: false,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: { tab: "devices", checkUpdates: false },
                };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Wait for Test Devices list and open Edit for AppOnly while iPhone 16 Pro IS detected!
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("AppOnly")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-row")).find((r) => r.textContent.includes("AppOnly")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await waitFor('!Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장"))?.disabled');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /iPhone 16 Pro · iOS 18\.2/);
  assert.doesNotMatch(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /연결 안 됨/);

  // Remove iPhone from discovery and click "이 Mac 기기 다시 검색" WITHOUT touching any checkboxes!
  await evaluate('window.__mockPhoneVisible = false');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-actions .al-btn")).find((b) => b.textContent.includes("이 Mac 기기 다시 검색")).click()');
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("iPhone 16 Pro · iOS 18.2 (연결 안 됨)")');

  // Click Save without touching checkboxes -> saved preset MUST preserve iPhone 16 Pro AND both App/Web defaults!
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장")).click()');
  await waitFor('!document.getElementById("al-st-preset-name") && document.querySelector(".al-settings-pane-body").textContent.includes("AppOnly")');

  const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(saved.presets.AppOnly.targets, [iphoneTarget]);
  assert.deepEqual(saved.presets.AppOnly.web.widths, [375]);
  assert.equal(saved.defaultPresets.app, "AppOnly");
  assert.equal(saved.defaultPresets.web, "WebOnly");
});

test("edge-case #1: platform-qualified target keys preserve iOS and Android targets sharing the exact same id across rescan and save", { skip: !chromium, timeout: 45000 }, async (t) => {
  const iosTarget = {
    id: "shared-device-id",
    platform: "ios",
    formFactor: "large-phone",
    device: "iPhone 16 Pro",
    os: "iOS 18.2",
  };
  const androidTarget = {
    id: "shared-device-id",
    platform: "android",
    formFactor: "large-phone",
    device: "Pixel 9",
    os: "Android 15",
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: {
      presets: {
        DualPlatform: {
          targets: [iosTarget, androidTarget],
          web: { widths: [375] },
        },
        WebOnly: {
          targets: [],
          web: { widths: [1440] },
        },
      },
      defaultPresets: {
        app: "DualPlatform",
        web: "WebOnly",
      },
    },
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__androidVisible = true;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          const res = await origFetch(input, init);
          if (method === "GET" && urlStr.includes("/api/devices")) {
            const data = await res.json();
            data.targets = [
              {
                id: "shared-device-id",
                platform: "ios",
                formFactor: "large-phone",
                kind: "simulator",
                device: "iPhone 16 Pro",
                os: "iOS 18.2",
                booted: true,
                available: true,
              },
              ...(window.__androidVisible ? [{
                id: "shared-device-id",
                platform: "android",
                formFactor: "large-phone",
                kind: "avd",
                device: "Pixel 9",
                os: "Android 15",
                booted: true,
                available: true,
              }] : []),
            ];
            return new Response(JSON.stringify(data), {
              status: res.status,
              headers: { "Content-Type": "application/json" },
            });
          }
          return res;
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: true,
                  onboardingSkipped: false,
                  shouldShowOnboarding: false,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: { tab: "devices", checkUpdates: false },
                };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("DualPlatform")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-row")).find((r) => r.textContent.includes("DualPlatform")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await waitFor('!Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장"))?.disabled');

  const bodyBeforeRescan = await evaluate('document.querySelector(".al-settings-pane-body").textContent');
  assert.match(bodyBeforeRescan, /iPhone 16 Pro · iOS 18\.2/);
  assert.match(bodyBeforeRescan, /Pixel 9 · Android 15/);

  // Hide Android device and rescan -> Pixel 9 becomes offline while iPhone 16 Pro remains online!
  await evaluate('window.__androidVisible = false');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-actions .al-btn")).find((b) => b.textContent.includes("이 Mac 기기 다시 검색")).click()');
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("Pixel 9 · Android 15 (연결 안 됨)")');

  // Click Save without touching checkboxes -> BOTH iOS and Android targets + App/Web defaults preserved!
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장")).click()');
  await waitFor('!document.getElementById("al-st-preset-name") && document.querySelector(".al-settings-pane-body").textContent.includes("DualPlatform")');

  const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(saved.presets.DualPlatform.targets, [iosTarget, androidTarget]);
  assert.deepEqual(saved.presets.DualPlatform.web.widths, [375]);
  assert.equal(saved.defaultPresets.app, "DualPlatform");
  assert.equal(saved.defaultPresets.web, "WebOnly");
});

test("edge-case #2 & #3: Step 5 freezes pre-entry baseline before rendering, handles delayed/failed baseline fetches, and never absorbs post-entry completions", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true, // Pre-existing ALREADY-COMPLETED run must remain excluded!
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        window.__delayNextRunsFetch = false;
        window.__failNextRunsFetch = false;
        window.__releaseDelayedRunsFetch = null;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          if (urlStr.includes("/api/runs")) {
            if (window.__delayNextRunsFetch) {
              window.__delayNextRunsFetch = false;
              await new Promise((resolve) => { window.__releaseDelayedRunsFetch = resolve; });
            }
            if (window.__failNextRunsFetch) {
              window.__failNextRunsFetch = false;
              return new Response("Simulated baseline failure", { status: 500 });
            }
          }
          return origFetch(input, init);
        };
        window.__emitEvent = (name, payload) => {
          for (const cb of listeners.get(name) ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (name, cb) => {
              const list = listeners.get(name) ?? [];
              list.push(cb);
              listeners.set(name, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Step 1 -> Step 2
  await waitFor('document.querySelector(".welcome-title")');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-steps")');

  // (d1) Delayed baseline fetch while user navigates to Step 3: Step 5 MUST NOT render before baseline resolves,
  // and resolving the stale fetch MUST keep the UI on Step 3!
  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2);
  assert.equal(await evaluate('Boolean(document.querySelector(".al-prompt-quote"))'), false);
  await evaluate('document.querySelectorAll(".ob-step-dot")[2].click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "사용 중인 AI 에이전트에 스킬을 설치하세요"');
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 3);

  // (d2) Delayed baseline fetch while user closes onboarding (via Welcome "나중에 설정에서 진행"):
  // resolving delayed fetch MUST NOT reopen onboarding!
  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  await evaluate('document.querySelectorAll(".ob-step-dot")[0].click()');
  await waitFor('Boolean(document.querySelector(".welcome-title"))');
  await evaluate('document.querySelector(".ob-footer .al-btn--quiet").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate('Boolean(document.querySelector(".al-desktop-overlay"))'), false);

  // Reopen onboarding cleanly and navigate to Step 2
  await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('Boolean(document.querySelector(".welcome-title"))');
  await evaluate('document.querySelector(".ob-footer .al-btn--prominent").click()');
  await waitFor('document.querySelector(".ob-steps")');

  // (c) Delayed baseline fetch fails (HTTP 500): UI stays un-wedged on Step 2 and user can retry cleanly!
  await evaluate('window.__delayNextRunsFetch = true; window.__failNextRunsFetch = true;');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');
  await waitFor('!document.querySelectorAll(".ob-step-dot")[4].disabled');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2);
  assert.equal(await evaluate('document.querySelector(".al-toast")?.classList.contains("al-toast--show")'), true);

  // (a) Start an UNFINISHED run during Step 2, enter Step 5 with a delayed pre-entry baseline fetch:
  // Step 5 stays hidden until baseline freezes, then shows in-progress, and finishing WITHOUT endedAt arrives cleanly!
  const store = new RunStore(dataDir);
  const earlyRunId = randomUUID();
  await store.start({
    formatVersion: 2,
    id: earlyRunId,
    title: "2단계에서 시작된 진행 중 검수",
    platform: "web",
    createdAt: new Date().toISOString(),
    git: { baseSha: "a".repeat(40), branch: "feat/early-run", headSha: "b".repeat(40), dirty: false },
    project: { name: "demo", commonDir: join(root, "demo/.git"), worktree: join(root, "demo") },
    steps: [],
    checks: [],
  });

  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2);
  assert.equal(await evaluate('Boolean(document.querySelector(".al-prompt-quote"))'), false);
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');

  // Once baseline is frozen and Step 5 becomes active: pre-existing completed run is excluded, early run is in-progress!
  await waitFor('window.AlibaiDesktopUI.getState().obStep === 5 && document.querySelector(".ob-body")?.textContent.includes("검수 기록 진행 중: 2단계에서 시작된 진행 중 검수")');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-run-arrival-card"))'), false);
  assert.equal(await evaluate('document.querySelector(".ob-footer").textContent.includes("검수 결과 열기")'), false);

  // Re-click active Step 5 button while on Step 5 with in-progress run: MUST be a pure no-op (must NOT trigger a new baseline fetch or reset state)!
  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate('window.__releaseDelayedRunsFetch'), null);
  assert.equal(await evaluate('window.__delayNextRunsFetch'), true);
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 5);

  // Hold the follow-up check, complete earlyRunId (verdict + summary, NO endedAt), then release follow-up -> arrival card & "검수 결과 열기" appear!
  await evaluate('window.__emitEvent("alibai://runs-changed", { added: [], modified: ["' + earlyRunId + '"], removed: [] })');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  await store.mutate(earlyRunId, async (run) => {
    run.verdict = "pass";
    run.summary = "Early run completed without endedAt.";
  });
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');
  await waitFor('Boolean(document.querySelector(".al-run-arrival-card"))');
  assert.equal(await evaluate('document.querySelector(".al-run-arrival-title")?.textContent'), "2단계에서 시작된 진행 중 검수");
  assert.equal(await evaluate('document.querySelector(".ob-footer .al-btn--prominent")?.textContent'), "검수 결과 열기");

  // Re-click active Step 5 button while arrival card & "검수 결과 열기" are already visible: MUST keep card & button intact!
  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(await evaluate('window.__releaseDelayedRunsFetch'), null);
  assert.equal(await evaluate('window.__delayNextRunsFetch'), true);
  await evaluate('window.__delayNextRunsFetch = false');
  assert.equal(await evaluate('document.querySelector(".al-run-arrival-title")?.textContent'), "2단계에서 시작된 진행 중 검수");
  assert.equal(await evaluate('document.querySelector(".ob-footer .al-btn--prominent")?.textContent'), "검수 결과 열기");

  // (b) Re-enter Step 5 fresh (via Step 4 -> Step 5): earlyRunId is now already completed (excluded),
  // and a brand-new run started right after Step 5 becomes active (without endedAt, while follow-up check is held) arrives cleanly!
  await evaluate('document.querySelectorAll(".ob-step-dot")[3].click()');
  await waitFor('document.querySelector(".step-title")?.textContent === "자주 검수할 기기와 웹 폭을 골라 두세요"');
  await evaluate('document.querySelectorAll(".ob-step-dot")[4].click()');
  await waitFor('window.AlibaiDesktopUI.getState().obStep === 5 && document.querySelector(".ob-body")?.textContent.includes("새 검수 결과를 기다리는 중")');

  const freshRunId = randomUUID();
  await evaluate('window.__delayNextRunsFetch = true');
  await evaluate('window.__emitEvent("alibai://runs-changed", { added: ["' + freshRunId + '"], modified: [], removed: [] })');
  await waitFor('typeof window.__releaseDelayedRunsFetch === "function"');
  await store.start({
    formatVersion: 2,
    id: freshRunId,
    title: "5단계 이후 시작된 새 검수",
    platform: "web",
    createdAt: new Date().toISOString(),
    git: { baseSha: "a".repeat(40), branch: "feat/fresh-run", headSha: "c".repeat(40), dirty: false },
    project: { name: "demo", commonDir: join(root, "demo/.git"), worktree: join(root, "demo") },
    steps: [],
    checks: [],
  });
  await store.mutate(freshRunId, async (run) => {
    run.verdict = "pass";
    run.summary = "Fresh post-Step-5 run completed without endedAt.";
  });
  await evaluate('window.__releaseDelayedRunsFetch(); window.__releaseDelayedRunsFetch = null;');
  await waitFor('document.querySelector(".al-run-arrival-title")?.textContent === "5단계 이후 시작된 새 검수"');
  assert.equal(await evaluate('document.querySelector(".ob-footer .al-btn--prominent")?.textContent'), "검수 결과 열기");
});
