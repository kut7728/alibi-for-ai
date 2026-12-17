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
const { hashSkillDirectory, inspectSkills, installSkill } = require("../dist/skill");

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
    if (agent === "codex") await mkdir(join(homeDir, ".codex"), { recursive: true });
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

  // Bundled local agent logos (all 16 official agents) are served from viewer with exact MIME types.
  for (const [route, expectedType] of [
    ["agent-claude.png", "image/png"],
    ["agent-codex.png", "image/png"],
    ["agent-cursor.svg", "image/svg+xml"],
    ["agent-antigravity.svg", "image/svg+xml"],
    ["agent-opencode.png", "image/png"],
    ["agent-copilot.svg", "image/svg+xml"],
    ["agent-gemini.png", "image/png"],
    ["agent-cline.png", "image/png"],
    ["agent-kiro.svg", "image/svg+xml"],
    ["agent-pi.svg", "image/svg+xml"],
    ["agent-grok.png", "image/png"],
    ["agent-kimi.png", "image/png"],
    ["agent-hermes.png", "image/png"],
    ["agent-qwen.png", "image/png"],
    ["agent-dsh.png", "image/png"],
    ["agent-muse.png", "image/png"],
  ]) {
    const res = await fetch(`${plain.url}${route}`);
    assert.equal(res.status, 200, route);
    assert.equal(res.headers.get("content-type"), expectedType, route);
    assert.ok((await res.arrayBuffer()).byteLength > 0, route);
  }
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

test("first-run onboarding card end-to-end: centered card, progress bar geometry, local agent logos, real devices/web widths, Step 5 시작하기 instant entry (0 runs) & reload persistence", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, homeDir, configDir, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
  });
  const loadWaiters = [];
  const consoleErrors = [];
  const requestedUrls = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(JSON.stringify(params));
    if (method === "Network.requestWillBeSent" && params?.request?.url) {
      requestedUrls.push(params.request.url);
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");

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
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          const res = await origFetch(input, init);
          if (method === "GET" && urlStr.includes("/api/devices")) {
            const data = await res.json();
            data.targets = [
              {
                id: "sim-ios-1",
                platform: "ios",
                formFactor: "large-phone",
                kind: "simulator",
                device: "iPhone 17 Pro",
                os: "iOS 27.2",
                booted: true,
                available: true,
              },
              {
                id: "avd-android-1",
                platform: "android",
                formFactor: "large-phone",
                kind: "avd",
                device: "Pixel 9",
                os: "Android 15",
                booted: false,
                available: true,
              },
            ];
            return new Response(JSON.stringify(data), {
              status: res.status,
              headers: { "Content-Type": "application/json" },
            });
          }
          return res;
        };
        const persisted = JSON.parse(sessionStorage.getItem("__mockDesktopPrefs") || "null") || {
          onboardingCompleted: false,
          onboardingSkipped: false,
        };
        window.__mockState = {
          onboardingCompleted: persisted.onboardingCompleted,
          onboardingSkipped: persisted.onboardingSkipped,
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
                if (window.__mockState.failNextOnboardingSave) {
                  window.__mockState.failNextOnboardingSave = false;
                  return { ok: false };
                }
                window.__mockState.onboardingCompleted = Boolean(args?.completed);
                window.__mockState.onboardingSkipped = Boolean(args?.skipped);
                sessionStorage.setItem("__mockDesktopPrefs", JSON.stringify({
                  onboardingCompleted: window.__mockState.onboardingCompleted,
                  onboardingSkipped: window.__mockState.onboardingSkipped,
                }));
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

  // Step 1: Centered card Welcome — Proof app icon, restored intro copy, NO progress indicator, accessible coral primary CTA!
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")?.textContent === "Alibai에 오신 것을 환영합니다"');
  const welcomeCheck = await evaluate(`(() => {
    const card = document.querySelector(".ob-card");
    const primary = document.querySelector(".ob-card-footer .ob-btn--primary");
    const style = getComputedStyle(primary);
    return {
      hasProgress: Boolean(document.querySelector(".ob-progress")),
      hasOuterBrand: Boolean(document.querySelector(".ob-brand")),
      hasWelcomeMark: Boolean(document.querySelector(".ob-welcome-mark")),
      subText: document.querySelector(".ob-step-heading p")?.textContent,
      cardWidth: Math.round(card.getBoundingClientRect().width),
      startLabel: primary?.firstElementChild?.textContent,
      skipLabel: document.querySelector(".ob-card-footer [data-ob-nav=\\"skip\\"]")?.textContent,
      primaryBg: style.backgroundColor,
      primaryFg: style.color,
    };
  })()`);
  assert.equal(welcomeCheck.hasProgress, false);
  assert.equal(welcomeCheck.hasOuterBrand, false);
  assert.equal(welcomeCheck.hasWelcomeMark, true);
  assert.match(welcomeCheck.subText, /2분 안에 준비해 드립니다/);
  assert.equal(welcomeCheck.cardWidth, 720);
  assert.equal(welcomeCheck.startLabel, "시작하기");
  assert.equal(welcomeCheck.skipLabel, "나중에 설정");
  assert.equal(welcomeCheck.primaryBg, "rgb(184, 67, 28)"); // #B8431C (5.44:1 with white)
  assert.equal(welcomeCheck.primaryFg, "rgb(255, 255, 255)");

  // Step 1 -> Step 2 (CLI Setup): progress bar appears with equal stroke thickness, ONLY step 2 elongated, counter on right, bottom primary = "다음"
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")?.textContent === "CLI 설치"');
  const step2Progress = await evaluate(`(() => {
    const segs = [...document.querySelectorAll(".ob-progress-seg")];
    const linesRect = document.querySelector(".ob-progress-lines").getBoundingClientRect();
    const numEl = document.querySelector(".ob-progress-number");
    const numRect = numEl.getBoundingClientRect();
    return {
      count: segs.length,
      widths: segs.map((s) => Math.round(s.getBoundingClientRect().width)),
      thicknesses: segs.map((s) => getComputedStyle(s, "::before").height),
      numberText: numEl.textContent,
      numberIsRightOfLines: numRect.left >= linesRect.right,
      nextLabel: document.querySelector("[data-ob-nav=\\"next\\"]")?.firstElementChild?.textContent,
    };
  })()`);
  assert.equal(step2Progress.count, 5);
  assert.deepEqual(step2Progress.widths, [17, 31, 17, 17, 17]);
  assert.deepEqual(step2Progress.thicknesses, ["2px", "2px", "2px", "2px", "2px"]);
  assert.equal(step2Progress.numberText, "2 / 5");
  assert.equal(step2Progress.numberIsRightOfLines, true);
  assert.equal(step2Progress.nextLabel, "다음");

  // Click inline CLI install -> connects -> click "다음"
  await evaluate('document.querySelector("[data-ob-cli-action=\\"install\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"installed\\"]")?.disabled === true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');

  // Step 3: Expand undetected disclosure so all 16 local agent logos are visible immediately to the left of each agent name, zero external network requests, bottom primary = "다음"
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1")?.textContent === "에이전트 연결"');
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.click()');
  await waitFor('Array.from(document.querySelectorAll(".ob-card img.al-agent-mark")).every((img) => img.complete && img.naturalWidth > 0)');
  const step3Check = await evaluate(`(() => {
    const segs = [...document.querySelectorAll(".ob-progress-seg")];
    const rows = [...document.querySelectorAll(".ob-card .ob-agent-row")].filter((el) => el.querySelector(".al-agent-mark"));
    return {
      widths: segs.map((s) => Math.round(s.getBoundingClientRect().width)),
      numberText: document.querySelector(".ob-progress-number")?.textContent,
      nextLabel: document.querySelector("[data-ob-nav=\\"next\\"]")?.firstElementChild?.textContent,
      logos: rows.map((r) => {
        const img = r.querySelector(".al-agent-mark");
        const nameSpan = r.querySelector(".ob-agent-row__name");
        return {
          id: img.dataset.agentLogo,
          src: img.getAttribute("src"),
          leftOfName: img.getBoundingClientRect().right <= nameSpan.getBoundingClientRect().left + 1,
          name: nameSpan.textContent,
        };
      }),
    };
  })()`);
  assert.deepEqual(step3Check.widths, [17, 17, 31, 17, 17]);
  assert.equal(step3Check.numberText, "3 / 5");
  assert.equal(step3Check.nextLabel, "다음");
  assert.deepEqual(step3Check.logos.map((l) => [l.id, l.name, l.leftOfName]), [
    ["claude", "Claude Code", true],
    ["codex", "Codex", true],
    ["cursor", "Cursor", true],
    ["antigravity", "Antigravity", true],
    ["opencode", "OpenCode", true],
    ["copilot", "GitHub Copilot CLI", true],
    ["gemini", "Gemini CLI", true],
    ["cline", "Cline", true],
    ["kiro", "Kiro", true],
    ["pi", "Pi", true],
    ["grok", "Grok", true],
    ["kimi", "Kimi Code", true],
    ["hermes", "Hermes Agent", true],
    ["qwen", "Qwen Code", true],
    ["dsh", "DeepSeek Harness", true],
    ["muse", "Muse Code", true],
  ]);
  for (const logo of step3Check.logos) {
    assert.match(logo.src, /^\.\/agent-/);
  }

  // Click "다음" on Step 3 -> installs real SKILL.md for Claude & Codex and advances to Step 4!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');
  assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai", "SKILL.md")), true);
  assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true);

  // Step 4: Real discovered devices + web widths + shared scope notice + bottom primary = "저장하고 다음" (NO top preset dropdown!)
  await waitFor('document.querySelector(".ob-card")?.textContent.includes("iPhone 17 Pro")');
  const step4Check = await evaluate(`({
    numberText: document.querySelector(".ob-progress-number")?.textContent,
    nextLabel: document.querySelector("[data-ob-nav=\\"next\\"]")?.firstElementChild?.textContent,
    skipLabel: document.querySelector("[data-ob-nav=\\"skip\\"]")?.textContent,
    hasPresetDropdown: Boolean(document.getElementById("al-ob-preset-select") || document.querySelector(".ob-card[data-step=\\"4\\"] select")),
    hasBackToSavedLink: Boolean(document.querySelector("[data-ob-preset-back=\\"true\\"]")),
    devicesText: document.querySelector(".ob-step4-split")?.textContent,
    firstHintText: document.querySelector(".ob-step4-meta__hint")?.textContent,
    detailText: document.querySelector(".ob-step4-hint")?.textContent,
  })`);
  assert.equal(step4Check.numberText, "4 / 5");
  assert.equal(step4Check.nextLabel, "저장하고 다음");
  assert.equal(step4Check.skipLabel, "나중에 설정");
  assert.equal(step4Check.hasPresetDropdown, false);
  assert.equal(step4Check.hasBackToSavedLink, false);
  assert.match(step4Check.devicesText, /iPhone 17 Pro/);
  assert.match(step4Check.devicesText, /Pixel 9/);
  assert.match(step4Check.devicesText, /375px/);
  assert.match(step4Check.devicesText, /1440px/);
  assert.match(step4Check.firstHintText, /첫 프리셋은 기본 프리셋으로 저장돼요/);
  assert.match(step4Check.detailText, /같은 Mac 사용자 계정의 모든 에이전트, 저장소, 워크트리에서/);

  // Also check Pixel 9 + 768px and save preset via "저장하고 다음"
  await evaluate('document.querySelector(\'[data-device-key="android:id:avd-android-1"]\').click()');
  await evaluate('document.querySelector(\'[data-web-width="768"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');

  // Step 5: "시작하기" with chat-input prompts, inline copy button, Back nav, and "알리바이 시작하기 →"
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const savedConfig = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(savedConfig.defaultPreset, "기본 검수");
  assert.deepEqual(savedConfig.presets["기본 검수"].targets.map((d) => d.id), ["sim-ios-1", "avd-android-1"]);
  assert.deepEqual(savedConfig.presets["기본 검수"].web.widths, [375, 768, 1440]);

  const step5Check = await evaluate(`({
    numberText: document.querySelector(".ob-progress-number")?.textContent,
    title: document.querySelector(".ob-card h1")?.textContent,
    startAppLabel: document.querySelector("[data-ob-nav=\\"start-app\\"]")?.firstElementChild?.textContent,
    hasCopyInsideComposer: Boolean(document.querySelector(".ob-composer [data-ob-copy-prompt]")),
    hasWaitingCard: Boolean(document.querySelector(".al-run-arrival-card, .al-live-pipeline, .al-pulse-dot")),
    uiPrompt: document.querySelector(".ob-prompt-text")?.textContent,
  })`);
  assert.equal(step5Check.numberText, "5 / 5");
  assert.equal(step5Check.title, "시작하기");
  assert.equal(step5Check.startAppLabel, "알리바이 시작하기");
  assert.equal(step5Check.hasCopyInsideComposer, true);
  assert.equal(step5Check.hasWaitingCard, false);
  assert.match(step5Check.uiPrompt, /기본 검수/);

  // Switch to Logic prompt and copy
  await evaluate('document.querySelector(\'[data-prompt-mode="logic"]\').click()');
  assert.match(await evaluate('document.querySelector(".ob-prompt-text").textContent'), /이 로직을 수정한 뒤/);
  await evaluate('document.querySelector("[data-ob-copy-prompt]").click()');
  await waitFor('document.querySelector(".ob-copy-feedback")?.textContent === "복사됨"');
  assert.match(await evaluate('window.__copiedText'), /이 로직을 수정한 뒤/);

  // Verify Back button returns to Step 4 and Next returns to Step 5
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기" && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');

  // Verify save failure ({ ok: false }) with 0 runs stays on Step 5, shows error alert, and re-enables CTA for retry!
  await evaluate('window.__mockState.failNextOnboardingSave = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('document.querySelector(".ob-card .al-banner--fail[role=\\"alert\\"]")');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().mode'), "onboarding");
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 5);
  assert.equal(await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]")?.disabled'), false);
  assert.equal(await evaluate('window.__mockState.onboardingCompleted'), false);

  // Retry "알리바이 시작하기 →" -> immediately persists onboardingCompleted and enters main viewer even with 0 runs!
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  assert.equal(await evaluate('window.__mockState.onboardingCompleted'), true);
  assert.equal(await evaluate('window.__mockState.onboardingSkipped'), false);

  // Main viewer live watcher non-regression: recording a new run & emitting alibai://runs-changed renders it in the main viewer!
  const store = new RunStore(dataDir);
  const newRunId = randomUUID();
  await store.start({
    formatVersion: 2,
    id: newRunId,
    title: "메인 화면 실시간 도착 검증",
    platform: "web",
    agent: "Claude Code",
    createdAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    verdict: "pass",
    summary: "Main viewer live refresh still works.",
    git: { baseSha: "a".repeat(40), branch: "feat/live-check", headSha: "b".repeat(40), dirty: false },
    project: { name: "shop-app", commonDir: join(root, "shop/.git"), worktree: join(root, "shop") },
    steps: [],
    checks: [],
  });
  await evaluate('window.__emitEvent("alibai://runs-changed", { added: ["' + newRunId + '"], modified: [], removed: [] })');
  await waitFor('document.getElementById("app")?.textContent.includes("메인 화면 실시간 도착 검증")');

  // Reload page -> onboarding stays completed (opens directly into main screen, NOT onboarding)!
  const reloaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.reload");
  await reloaded;
  await waitFor('document.getElementById("app")?.textContent.includes("메인 화면 실시간 도착 검증")');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-desktop-overlay"))'), false);

  // Verify zero external network requests across the entire session!
  const localOrigin = new URL(url).origin;
  const externalRequests = requestedUrls.filter((u) => !u.startsWith(localOrigin) && !u.startsWith("data:") && !u.startsWith("about:"));
  assert.deepEqual(externalRequests, []);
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

  // Open Settings via Cmd+, keyboard shortcut -> opens General tab first
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true }))');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // Switch to CLI tab and verify broken CLI inline error + sidebar alert dot + 1-click repair
  assert.ok(await evaluate('Boolean(document.querySelector(\'[data-settings-tab="cli"] [data-alert-dot="cli"]\'))'));
  assert.match(await evaluate('document.querySelector(\'[data-settings-tab="cli"]\').textContent'), /복구/);
  await evaluate('document.querySelector(\'[data-settings-tab="cli"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "CLI"');
  await evaluate('document.querySelector(\'button[data-st-cli-repair="true"]\').click()');
  await waitFor('window.__mock.repaired === true && !document.querySelector(\'button[data-st-cli-repair="true"]\')');

  // Verify npm PATH conflict + legacy < 0.10.0 alibai runs import guidance
  await evaluate('window.__mock.cliMode = "npm_conflict"');
  await evaluate('document.querySelector(\'button[data-st-cli-recheck="true"]\').click()');
  await waitFor('document.querySelector(".al-code-card code")?.textContent === "npm uninstall -g alibai"');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /alibai runs import/);

  // Switch to Updates tab -> verify outdated skill row & updater check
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
  await evaluate('document.querySelector(\'button[data-st-updates-retry="true"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-body").textContent.includes("Alibai v0.2.0 업데이트 가능")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn")).find((b) => b.textContent.includes("설치 후 재시작")).click()');
  await waitFor('document.querySelector("progress.al-progress")?.value === 50');
  assert.equal(await evaluate('window.__mock.installCalls'), 2);

  // Click "에이전트 탭에서 업데이트" -> jumps straight to Agents tab with outdated claude pre-selected and local logos rendered!
  await evaluate('document.querySelector(\'button[data-st-updates-jump-agents="true"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "에이전트"');
  assert.ok(await evaluate('document.querySelectorAll(".al-settings-pane-body img.al-agent-mark").length >= 2'));

  // Test Devices tab preserves existing preset & shows shared notice footnote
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
          event: {
            listen: async (name) => {
              if (name === "alibai://runs-changed") window.__runsChangedListenerCount++;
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

  // Step 1 -> Step 2 (npm direct detected): first keep existing npm CLI (verify replaceCalls === 0!)
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".al-banner--info .al-banner__title")?.textContent === "기존 npm CLI가 이미 설치되어 있습니다"');
  await evaluate('Array.from(document.querySelectorAll(".al-banner .al-btn")).find((b) => b.textContent.includes("기존 npm CLI 유지")).click()');

  // Step 3: No agents detected -> v2 neutral toolbar message + collapsed 16 supported agents!
  await waitFor('document.querySelector(".ob-agents-toolbar__empty")?.textContent === "이 Mac에서 찾은 에이전트가 없어요"');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  assert.equal(await evaluate('window.__flow.replaceCalls'), 0);

  // Back to Step 2 -> test user-confirmed switch (click inline 앱 CLI로 전환 -> requires 전환 확인!)
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"switch\\"]")?.textContent === "앱 CLI로 전환"');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"switch\\"]").click()');
  await waitFor('document.querySelector(".al-banner .al-btn--prominent")?.textContent === "전환 확인"');
  assert.equal(await evaluate('window.__flow.replaceCalls'), 0);
  await evaluate('document.querySelector(".al-banner .al-btn--prominent").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"installed\\"]")?.disabled === true');
  assert.equal(await evaluate('window.__flow.replaceCalls'), 1);

  // Also test CLI permission_denied -> neutral admin notice + collapsed manual disclosure + elevated install succeeds
  await evaluate('window.__flow.cliMode = "not_installed"; window.__flow.permFailOnce = true;');
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"install\\"]")?.textContent === "CLI 설치"');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"install\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]")?.textContent === "관리자 권한으로 설치"');
  assert.equal(await evaluate('document.querySelector(\'[data-cli-manual-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  await evaluate('document.querySelector(\'[data-cli-manual-toggle="true"]\').click()');
  await waitFor('document.querySelector(".al-code-card code")?.textContent.includes("sudo ln -s")');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"installed\\"]")?.disabled === true');

  // Seed 1 clean agent (.claude) and 1 custom-conflict agent (.cursor) -> Step 3 -> partial failure -> per-agent retry!
  await mkdir(join(homeDir, ".claude"), { recursive: true });
  await mkdir(join(homeDir, ".cursor", "skills", "alibai"), { recursive: true });
  await writeFile(join(homeDir, ".cursor", "skills", "alibai", "SKILL.md"), "---\nname: foreign\n---\nUser custom\n", "utf8");

  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1")?.textContent === "에이전트 연결"');
  // Select cursor too (which has custom skill) without force -> clicking "다음" yields partial failure (shared + claude installed, cursor conflict; footer offers Continue Anyway + Retry Failed)
  await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\')) && Boolean(document.querySelector(\'[data-resolve-conflict="cursor"]\'))');

  // Open scoped conflict sheet for cursor ONLY and replace with Alibai version
  await evaluate('document.querySelector(\'[data-resolve-conflict="cursor"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-conflict-replace="cursor"]\'))');
  await evaluate('document.querySelector(\'[data-ob-conflict-replace="cursor"]\').click()');
  await waitFor('!document.querySelector(\'[data-resolve-conflict="cursor"]\') && Boolean(document.querySelector(\'[data-ob-nav="next"]\'))');

  // Step 4: Existing presets detected -> opens reuse radio list (NO dropdown) & preserves existing config untouched!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="기존 보존 프리셋"]\')?.checked === true');
  assert.equal(await evaluate('Boolean(document.getElementById("al-ob-preset-select") || document.querySelector(".ob-card[data-step=\\"4\\"] select"))'), false);
  const configAfter = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(configAfter, originalPresets);

  // Also test "나중에 설정" on Step 4 -> skips preset selection and goes to Step 5 without preset tag!
  await evaluate('document.querySelector("[data-ob-nav=\\"skip\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  assert.equal(await evaluate('Boolean(document.querySelector(".ob-composer .al-tag"))'), false);
});

test("regressions #4 & #6: CLI permission retry preserves repair/switch action, Step 5 truthful clipboard failure & immediate entry when existing runs exist", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude"], seedRun: true });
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
          onboardingCompleted: false,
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
                  onboardingCompleted: window.__reg.onboardingCompleted,
                  onboardingSkipped: false,
                  shouldShowOnboarding: !window.__reg.onboardingCompleted,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") {
                window.__reg.onboardingCompleted = Boolean(args?.completed);
                return { ok: true };
              }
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

  // Step 1 -> Step 2 (broken_symlink) -> click inline "명령 연결 복구" -> permission_denied -> click "관리자 권한으로 설치"
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"repair\\"]")?.textContent.includes("명령 연결 복구")');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"repair\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]")?.textContent === "관리자 권한으로 설치"');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"installed\\"]")?.disabled === true');

  // Verify elevated action replayed repair_cli_command({ elevate: true }) (NOT install_cli_command)!
  const repairCalls = await evaluate('window.__reg.calls.filter((c) => c.cmd === "repair_cli_command" || c.cmd === "install_cli_command")');
  assert.deepEqual(repairCalls, [
    { cmd: "repair_cli_command", args: null },
    { cmd: "repair_cli_command", args: { elevate: true } },
  ]);
  // Verify shadowedPath informational banner appears when bundled CLI wins PATH.
  assert.match(await evaluate('document.querySelector(".ob-card").textContent'), /\/opt\/homebrew\/bin\/alibai/);

  // Now test confirmed npm switch permission_denied -> elevated action MUST replay install_cli_command({ replaceExisting: true, elevate: true })!
  await evaluate('window.__reg.mode = "npm_direct"; window.__reg.failNext = true; window.__reg.calls = [];');
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"switch\\"]")?.textContent === "앱 CLI로 전환"');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"switch\\"]").click()');
  await waitFor('document.querySelector(".al-banner .al-btn--prominent")?.textContent === "전환 확인"');
  await evaluate('document.querySelector(".al-banner .al-btn--prominent").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]")?.textContent === "관리자 권한으로 설치"');
  await evaluate('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"installed\\"]")?.disabled === true');
  const switchCalls = await evaluate('window.__reg.calls.filter((c) => c.cmd === "install_cli_command")');
  assert.deepEqual(switchCalls, [
    { cmd: "install_cli_command", args: { replaceExisting: true } },
    { cmd: "install_cli_command", args: { replaceExisting: true, elevate: true } },
  ]);

  // Universal shared-skill gate: Step 2 MUST block jumping straight to Step 5 before shared skill is installed;
  // advance through Step 3 -> install shared -> jump to Step 5!
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  await evaluate('document.querySelector("[data-ob-copy-prompt]").click()');
  await waitFor('document.querySelector(".ob-copy-feedback--fail")?.textContent.includes("직접 복사")');
  assert.match(await evaluate('document.querySelector("[data-ob-copy-prompt]").textContent'), /복사/);
  assert.doesNotMatch(await evaluate('document.querySelector("[data-ob-copy-prompt]").textContent'), /복사됨/);
  assert.match(await evaluate('window.getSelection().toString()'), /이 화면을 수정하고/);

  // Click "알리바이 시작하기 →" when existing runs ALREADY exist -> immediately enters main viewer showing pre-existing run!
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay") && document.getElementById("app")?.textContent.includes("Pre-existing run")');
  assert.equal(await evaluate('window.__reg.onboardingCompleted'), true);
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
          event: {
            listen: async (name) => {
              if (name === "alibai://runs-changed") window.__runsChangedListenerCount++;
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

  // Go to Onboarding Step 4 via Step 2 -> Step 3 (installing shared skill) -> Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-progress")');
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="AppOnly"]\')?.checked === true');
  assert.equal(await evaluate('Boolean(document.getElementById("al-ob-preset-select") || document.querySelector(".ob-card[data-step=\\"4\\"] select"))'), false);

  // 1. Accurate platform default badges in Step 4 reuse list & offline target preserved in summary!
  const reuseCards = await evaluate(`Array.from(document.querySelectorAll("[data-ob-preset-card]")).map((c) => ({
    name: c.dataset.obPresetCard,
    badge: c.querySelector(".ob-preset-card__badge")?.textContent ?? "",
    sum: c.querySelector(".ob-preset-card__sum")?.textContent ?? "",
  }))`);
  assert.match(reuseCards.find((c) => c.name === "AppOnly").badge, /앱 기본/);
  assert.match(reuseCards.find((c) => c.name === "AppOnly").sum, /iPhone 15 Pro/);
  assert.match(reuseCards.find((c) => c.name === "AppOnly").sum, /연결 안 됨/);
  assert.match(reuseCards.find((c) => c.name === "WebOnly").badge, /웹 기본/);
  assert.equal(reuseCards.find((c) => c.name === "Secondary").badge, "");

  // 2. Name collision protection in Step 4 "+ 새 프리셋 만들기": colliding name warns & does NOT overwrite!
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "WebOnly";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-overwrite-blocked]"))');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false, "Out-of-scope default collision MUST block overwrite");
  const afterCollision = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterCollision.presets.WebOnly.web.widths, [1440]);

  // 3. Selection propagation (read-only reuse): return to reuse list, pick non-default "Secondary" -> Step 5 prompt reflects "Secondary"!
  await evaluate('document.querySelector(\'[data-ob-preset-back="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\')?.checked === true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-prompt-text")');
  assert.match(await evaluate('document.querySelector(".ob-prompt-text").textContent'), /Secondary/);
  assert.match(await evaluate('document.querySelector(".ob-composer").textContent'), /프리셋: Secondary/);
  const afterReuseConfig = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(afterReuseConfig.defaultPresets.app, "AppOnly");
  assert.equal(afterReuseConfig.defaultPresets.web, "WebOnly");

  // 4. Enter main app & open Settings -> Test Devices: edit "AppOnly" preserves offline iPhone 15 Pro AND WebOnly default!
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  await evaluate('void window.AlibaiDesktopUI.openSettings("devices")');
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("AppOnly")');

  // Click Edit on AppOnly
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-st-row")).find((r) => r.textContent.includes("AppOnly")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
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
  await evaluate('Array.from(document.querySelectorAll(".al-st-sec__aux .al-btn")).find((b) => b.textContent.includes("새 프리셋")).click()');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-st-preset-name");
    input.value = "WebOnly";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장")).click()');
  await waitFor('document.querySelector(\'[data-st-overwrite-conflict="true"]\')?.textContent.includes("이미 있습니다")');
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
          event: {
            listen: async (name) => {
              if (name === "alibai://runs-changed") window.__runsChangedListenerCount++;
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

  // Wait for Test Devices list and open Edit for AppOnly while iPhone 16 Pro IS detected!
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("AppOnly")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-st-row")).find((r) => r.textContent.includes("AppOnly")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await waitFor('!Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장"))?.disabled');
  assert.match(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /iPhone 16 Pro · iOS 18\.2/);
  assert.doesNotMatch(await evaluate('document.querySelector(".al-settings-pane-body").textContent'), /연결 안 됨/);

  // Remove iPhone from discovery and click "이 Mac 기기 다시 검색" WITHOUT touching any checkboxes!
  await evaluate('window.__mockPhoneVisible = false');
  await evaluate('Array.from(document.querySelectorAll(".al-st-sec__aux .al-btn")).find((b) => b.textContent.includes("이 Mac 기기 다시 검색")).click()');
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
          event: {
            listen: async (name) => {
              if (name === "alibai://runs-changed") window.__runsChangedListenerCount++;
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

  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent.includes("DualPlatform")');
  await evaluate('Array.from(document.querySelectorAll(".al-settings-pane-body .al-st-row")).find((r) => r.textContent.includes("DualPlatform")).querySelectorAll("button").forEach((b) => { if (b.textContent === "편집") b.click(); })');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await waitFor('!Array.from(document.querySelectorAll(".al-settings-pane-body .al-btn--prominent")).find((b) => b.textContent.includes("변경 저장"))?.disabled');

  const bodyBeforeRescan = await evaluate('document.querySelector(".al-settings-pane-body").textContent');
  assert.match(bodyBeforeRescan, /iPhone 16 Pro · iOS 18\.2/);
  assert.match(bodyBeforeRescan, /Pixel 9 · Android 15/);

  // Hide Android device and rescan -> Pixel 9 becomes offline while iPhone 16 Pro remains online!
  await evaluate('window.__androidVisible = false');
  await evaluate('Array.from(document.querySelectorAll(".al-st-sec__aux .al-btn")).find((b) => b.textContent.includes("이 Mac 기기 다시 검색")).click()');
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

test("Step 4 empty device list, rescan-while-editing with platform-qualified keys, and Step 5 zero arrival-watcher polling", { skip: !chromium, timeout: 45000 }, async (t) => {
  const iosTarget = {
    id: "same-id",
    platform: "ios",
    formFactor: "large-phone",
    device: "iPhone 17",
    os: "iOS 27.2",
  };
  const androidTarget = {
    id: "same-id",
    platform: "android",
    formFactor: "large-phone",
    device: "Pixel 9",
    os: "Android 15",
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: {
      presets: {
        DualOb: {
          targets: [iosTarget, androidTarget],
          web: { widths: [375] },
        },
      },
      defaultPresets: {
        app: "DualOb",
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
        window.__deviceMode = "both";
        window.__failRunsFetch = false;
        window.__runsChangedListenerCount = 0;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          if (urlStr.includes("/api/runs") && window.__failRunsFetch) {
            return new Response("Simulated runs outage", { status: 500 });
          }
          const res = await origFetch(input, init);
          if (method === "GET" && urlStr.includes("/api/devices")) {
            const data = await res.json();
            if (window.__deviceMode === "empty") {
              data.targets = [];
            } else if (window.__deviceMode === "iosOnly") {
              data.targets = [{ ...${JSON.stringify(iosTarget)}, kind: "simulator", booted: true, available: true }];
            } else {
              data.targets = [
                { ...${JSON.stringify(iosTarget)}, kind: "simulator", booted: true, available: true },
                { ...${JSON.stringify(androidTarget)}, kind: "avd", booted: false, available: true },
              ];
            }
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
            listen: async (name) => {
              if (name === "alibai://runs-changed") window.__runsChangedListenerCount++;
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

  // Enter Step 4 via Step 2 -> Step 3 (shared skill install) -> Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-progress")');
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="DualOb"]\')?.checked === true');

  // Switch to "+ 새 프리셋 만들기", select both iOS & Android targets sharing id="same-id", hide Android & rescan -> Pixel 9 stays checked as offline while iPhone 17 stays online!
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-device-key="android:id:same-id"]\'))');
  await evaluate('document.querySelector(\'[data-device-key="android:id:same-id"]\').click()');
  await waitFor('document.querySelector(\'[data-device-key="ios:id:same-id"]\')?.checked && document.querySelector(\'[data-device-key="android:id:same-id"]\')?.checked');
  await evaluate('window.__deviceMode = "iosOnly"');
  await evaluate('document.querySelector(\'[data-ob-devices-rescan="true"]\').click()');
  await waitFor('document.querySelector(".ob-step4-device-list")?.textContent.includes("연결 안 됨")');
  // Toggle 1280px width (375 & 1440 already selected) and save new preset "DualRescan" while /api/runs is failing -> Step 5 MUST enter instantaneously with zero arrival watcher!
  await evaluate('window.__failRunsFetch = true');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "DualRescan";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-web-width="1280"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');

  const saved = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(saved.presets.DualRescan.targets, [iosTarget, androidTarget]);
  assert.deepEqual(saved.presets.DualRescan.web.widths, [375, 1280, 1440]);
  // Original DualOb preset & App default MUST stay 100% untouched!
  assert.deepEqual(saved.presets.DualOb.targets, [iosTarget, androidTarget]);
  assert.equal(saved.defaultPresets.app, "DualOb");

  // Only viewer.js registers alibai://runs-changed (NO onboarding-only watcher in desktop-ui.js), and no arrival/waiting UI exists!
  assert.equal(await evaluate('window.__runsChangedListenerCount'), 1);
  assert.equal(await evaluate('Boolean(document.querySelector(".al-run-arrival-card, .al-live-pipeline, .al-pulse-dot"))'), false);
  await evaluate('window.__failRunsFetch = false');

  // Back to Step 4 with empty mobile device discovery -> click "+ 새 프리셋 만들기" -> shows clear empty message & allows saving web-only preset!
  await evaluate('window.__deviceMode = "empty"');
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기" && Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\')?.disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('document.querySelector(".ob-step4-empty")?.textContent.includes("찾지 못했어요")');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "웹 전용 프리셋";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');

  const afterWebOnly = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterWebOnly.presets["웹 전용 프리셋"], { targets: [], web: { widths: [375, 1440] } });
  assert.equal(afterWebOnly.defaultPresets.app, "DualOb");
});

test("PR #103 review fixes: Step 3 in-flight install does not clobber navigation/re-entry, 850x556 toast never overlaps Step 5 CTA, and Step 5 save failure stays on Step 5 until retry succeeds", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(JSON.stringify(params));
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width: 850,
    height: 556,
    deviceScaleFactor: 2,
    mobile: false,
  });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__holdNextSkillInstall = false;
        window.__releaseSkillInstall = null;
        window.__failNextFinishCount = 0;
        const persisted = JSON.parse(sessionStorage.getItem("__pr103FixPrefs") || "null") || {
          onboardingCompleted: false,
          onboardingSkipped: false,
        };
        window.__fixState = {
          onboardingCompleted: persisted.onboardingCompleted,
          onboardingSkipped: persisted.onboardingSkipped,
          finishAttempts: 0,
        };
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          if (method === "POST" && urlStr.includes("/api/skills/install") && window.__holdNextSkillInstall) {
            window.__holdNextSkillInstall = false;
            await new Promise((resolve) => { window.__releaseSkillInstall = resolve; });
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.1.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: window.__fixState.onboardingCompleted,
                  onboardingSkipped: window.__fixState.onboardingSkipped,
                  shouldShowOnboarding: !window.__fixState.onboardingCompleted && !window.__fixState.onboardingSkipped,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") {
                window.__fixState.finishAttempts++;
                if (window.__failNextFinishCount > 0) {
                  window.__failNextFinishCount--;
                  throw new Error("Simulated desktop.json write failure (EIO)");
                }
                window.__fixState.onboardingCompleted = Boolean(args?.completed);
                window.__fixState.onboardingSkipped = Boolean(args?.skipped);
                sessionStorage.setItem("__pr103FixPrefs", JSON.stringify({
                  onboardingCompleted: window.__fixState.onboardingCompleted,
                  onboardingSkipped: window.__fixState.onboardingSkipped,
                }));
                return { ok: true };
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

  // 0. Verify outer .ob-brand is removed on Welcome while card is centered and welcome icon/copy remain
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  const welcomeLayout = await evaluate(`(() => {
    const card = document.querySelector(".ob-card").getBoundingClientRect();
    return {
      hasBrand: Boolean(document.querySelector(".ob-brand")),
      hasWelcomeMark: Boolean(document.querySelector(".ob-welcome-mark")),
      topGap: Math.round(card.top),
      bottomGap: Math.round(window.innerHeight - card.bottom),
    };
  })()`);
  assert.equal(welcomeLayout.hasBrand, false);
  assert.equal(welcomeLayout.hasWelcomeMark, true);
  assert.ok(Math.abs(welcomeLayout.topGap - welcomeLayout.bottomGap) <= 4, `Expected centered card, got gaps ${JSON.stringify(welcomeLayout)}`);

  // 1a. Fix #1: Start delayed Step 3 install -> forward Step 4/5 segments blocked while shared is uninstalled, jump BACK Step 3 -> Step 2 -> resolve delayed install -> MUST stay on Step 2!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
  await evaluate('window.__holdNextSkillInstall = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__releaseSkillInstall === "function"');
  // Jump back to Step 2 while install is in-flight
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  // Resolve delayed install -> user MUST stay on Step 2 (never bounced to Step 4)!
  await evaluate('window.__releaseSkillInstall(); window.__releaseSkillInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2);

  // Now that shared skill IS installed, re-enter Step 3, trigger delayed cursor install, jump Step 3 -> Step 5 -> resolve delayed install -> MUST stay on Step 5!
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-step-jump=\\"5\\"]")?.disabled');
  await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
  await evaluate('window.__holdNextSkillInstall = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__releaseSkillInstall === "function"');
  await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  await evaluate('window.__releaseSkillInstall(); window.__releaseSkillInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 5);
  assert.equal(await evaluate('document.querySelector(".ob-card h1")?.textContent'), "시작하기");

  // 1b. Fix #1: Start delayed Step 3 install -> close & re-enter onboarding -> resolve delayed install -> new session unaffected & buttons not stuck!
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  // Select an uninstalled undetected agent (opencode) so clicking Next triggers /api/skills/install
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  await evaluate('document.querySelector(\'input[data-agent-id="opencode"]\').click()');
  await evaluate('window.__holdNextSkillInstall = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__releaseSkillInstall === "function"');
  // Jump to Step 1 -> skip onboarding -> reopen onboarding cleanly while install is still held
  await evaluate('document.querySelector("[data-step-jump=\\"1\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"skip\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('window.__releaseSkillInstall(); window.__releaseSkillInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 1);
  // Returning to Step 3 must NOT be stuck disabled
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

  // 2. Fix #2: Save preset on Step 4 -> immediately land on Step 5 at 850x556 -> verify toast NEVER overlaps CTA or footer in Light & Dark!
  await evaluate('document.querySelector("[data-step-jump=\\"4\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기" && document.querySelector(".al-toast")?.classList.contains("al-toast--show")');

  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    const overlap = await evaluate(`(() => {
      const toast = document.querySelector(".al-toast.al-toast--show");
      const btn = document.querySelector("[data-ob-nav=\\"start-app\\"]");
      const footer = document.querySelector(".ob-card-footer");
      const card = document.querySelector(".ob-card");
      const tr = toast.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      const fr = footer.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      const intersects = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
      const pts = [
        [br.left + br.width / 2, br.top + br.height / 2],
        [br.left + 4, br.top + br.height / 2],
        [br.right - 4, br.top + br.height / 2],
        [br.left + br.width / 2, br.top + 4],
        [br.left + br.width / 2, br.bottom - 4],
      ];
      const hitChecks = pts.map(([x, y]) => {
        const el = document.elementFromPoint(x, y);
        return Boolean(el && (el === btn || btn.contains(el)));
      });
      return {
        toastVisible: tr.width > 0 && tr.height > 0,
        intersectsBtn: intersects(tr, br),
        intersectsFooter: intersects(tr, fr),
        intersectsCard: intersects(tr, cr),
        toastBottom: Math.round(tr.bottom),
        cardTop: Math.round(cr.top),
        allHitsReachBtn: hitChecks.every(Boolean),
      };
    })()`);
    assert.equal(overlap.toastVisible, true, theme);
    assert.equal(overlap.intersectsBtn, false, `${theme} toast must not intersect start-app button: ${JSON.stringify(overlap)}`);
    assert.equal(overlap.intersectsFooter, false, `${theme} toast must not intersect footer: ${JSON.stringify(overlap)}`);
    assert.equal(overlap.intersectsCard, false, `${theme} toast must not intersect onboarding card: ${JSON.stringify(overlap)}`);
    assert.equal(overlap.allHitsReachBtn, true, `${theme} start-app button must be directly clickable across center & edges`);
  }

  // 3. Fix #3: Step 5 save failure -> MUST stay on Step 5, show error alert, re-enable CTA -> retry succeeds & persists across reload!
  await evaluate('window.__failNextFinishCount = 1');
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('document.querySelector(".ob-card .al-banner--fail[role=\\"alert\\"]")?.textContent.includes("Simulated desktop.json write failure")');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().mode'), "onboarding");
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 5);
  assert.equal(await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]")?.disabled'), false);
  assert.equal(await evaluate('window.__fixState.onboardingCompleted'), false);

  // Retry succeeds -> immediately closes onboarding, enters main screen showing pre-existing run, and persists across reload!
  await evaluate('document.querySelector("[data-ob-nav=\\"start-app\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay") && document.getElementById("app")?.textContent.includes("Pre-existing run")');
  assert.equal(await evaluate('window.__fixState.onboardingCompleted'), true);

  const reloaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.reload");
  await reloaded;
  await waitFor('document.getElementById("app")?.textContent.includes("Pre-existing run")');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-desktop-overlay"))'), false);
  assert.deepEqual(consoleErrors, []);
});

test("unified landscape 4:3 card geometry: identical card & CTA bounds across Steps 1-5 on default (1280x840) and small (640x480) windows with internal body scroll", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex", "cursor", "antigravity"],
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
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const res = await origFetch(input, init);
          const urlStr = typeof input === "string" ? input : input.url;
          if (urlStr.includes("/api/devices") && (!init?.method || init.method === "GET")) {
            const data = await res.json();
            data.targets = [
              { id: "sim-1", device: "iPhone 17 Pro", platform: "ios", formFactor: "large-phone", kind: "simulator", os: "iOS 26.0", booted: true, available: true },
              { id: "sim-2", device: "iPhone 17 Pro Max", platform: "ios", formFactor: "large-phone", kind: "simulator", os: "iOS 26.0", booted: false, available: true },
              { id: "sim-3", device: "iPhone 16e", platform: "ios", formFactor: "small-phone", kind: "simulator", os: "iOS 26.0", booted: false, available: true },
              { id: "sim-4", device: "iPad Pro 13-inch (M4)", platform: "ios", formFactor: "tablet", kind: "simulator", os: "iPadOS 26.0", booted: false, available: true },
              { id: "emu-1", device: "Pixel 9 Pro", platform: "android", formFactor: "large-phone", kind: "avd", os: "Android 15", booted: true, available: true },
              { id: "emu-2", device: "Pixel Fold", platform: "android", formFactor: "tablet", kind: "avd", os: "Android 15", booted: false, available: true },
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
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_cli_status") {
                return { status: "not_installed", linkPath: "/tmp/bin/alibai", targetPath: null, bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "sudo ln -s /app/sidecar /tmp/bin/alibai", npmUninstallCommand: "npm uninstall -g alibai" };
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
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');

  const measureAllSteps = async (width, height) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
    const results = [];
    for (const step of [1, 2, 3, 4, 5]) {
      if (step === 1) {
        if (await evaluate('window.AlibaiDesktopUI.getState().obStep !== 1')) {
          await evaluate('document.querySelector("[data-step-jump=\\"1\\"]").click()');
        }
      } else if (step === 2 && (await evaluate('window.AlibaiDesktopUI.getState().obStep === 1'))) {
        await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
      } else if (step === 4 && (await evaluate('window.AlibaiDesktopUI.getState().obStep === 3 && document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'))) {
        // Shared skill must install cleanly before advancing past Step 3
        await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
      } else {
        await evaluate(`document.querySelector('[data-step-jump="${step}"]').click()`);
      }
      await waitFor(`document.querySelector('.ob-card[data-step="${step}"] h1')`);
      if (step === 4) {
        await waitFor('document.querySelector(".ob-card")?.textContent.includes("iPhone 17 Pro")');
      }
      const m = await evaluate(`(() => {
        const card = document.querySelector(".ob-card").getBoundingClientRect();
        const footer = document.querySelector(".ob-card-footer").getBoundingClientRect();
        const cta = document.querySelector(".ob-card-footer .ob-btn--primary").getBoundingClientRect();
        const content = document.querySelector(".ob-step-content").getBoundingClientRect();
        const stage = document.querySelector(".ob-stage");
        const stageStyle = getComputedStyle(stage);
        return {
          step: Number(document.querySelector(".ob-card").dataset.step),
          cardTop: Math.round(card.top),
          cardBottom: Math.round(card.bottom),
          cardLeft: Math.round(card.left),
          cardRight: Math.round(card.right),
          cardWidth: Math.round(card.width),
          cardHeight: Math.round(card.height),
          footerTop: Math.round(footer.top),
          footerBottom: Math.round(footer.bottom),
          ctaTop: Math.round(cta.top),
          ctaBottom: Math.round(cta.bottom),
          ctaInViewport: cta.top >= 0 && cta.bottom <= window.innerHeight && cta.left >= 0 && cta.right <= window.innerWidth,
          contentWidth: Math.round(content.width),
          stageOverflowY: stageStyle.overflowY,
          stageScrollable: stage.scrollHeight > stage.clientHeight,
        };
      })()`);
      results.push(m);
    }
    return results;
  };

  // 1. Default desktop window (1280x840): unified 720x540 (4:3) card, 0px drift across Steps 1-5, wider content on Steps 3-4!
  const desktopMetrics = await measureAllSteps(1280, 840);
  const baseDesktop = desktopMetrics[0];
  assert.equal(baseDesktop.cardWidth, 720);
  assert.equal(baseDesktop.cardHeight, 540);
  for (const m of desktopMetrics) {
    assert.equal(m.cardWidth, 720, `step ${m.step} width`);
    assert.equal(m.cardHeight, 540, `step ${m.step} height`);
    assert.equal(m.cardTop, baseDesktop.cardTop, `step ${m.step} cardTop`);
    assert.equal(m.cardBottom, baseDesktop.cardBottom, `step ${m.step} cardBottom`);
    assert.equal(m.cardLeft, baseDesktop.cardLeft, `step ${m.step} cardLeft`);
    assert.equal(m.cardRight, baseDesktop.cardRight, `step ${m.step} cardRight`);
    assert.equal(m.footerTop, baseDesktop.footerTop, `step ${m.step} footerTop`);
    assert.equal(m.footerBottom, baseDesktop.footerBottom, `step ${m.step} footerBottom`);
    assert.equal(m.ctaTop, baseDesktop.ctaTop, `step ${m.step} ctaTop`);
    assert.equal(m.ctaBottom, baseDesktop.ctaBottom, `step ${m.step} ctaBottom`);
    assert.equal(m.ctaInViewport, true, `step ${m.step} ctaInViewport`);
    assert.equal(m.stageOverflowY, "auto", `step ${m.step} stageOverflowY`);
  }
  assert.ok(desktopMetrics[2].contentWidth >= 560, `Step 3 agents should use wider card width, got ${desktopMetrics[2].contentWidth}`);
  assert.ok(desktopMetrics[3].contentWidth >= 600, `Step 4 devices should use wider card width, got ${desktopMetrics[3].contentWidth}`);

  // 2. Small minimum desktop window (640x480): identical card & CTA bounds across Steps 1-5, footer never clipped, dense Step 4 scrolls inside .ob-stage!
  const smallMetrics = await measureAllSteps(640, 480);
  const baseSmall = smallMetrics[0];
  assert.equal(baseSmall.cardWidth, 608);
  assert.equal(baseSmall.cardHeight, 392);
  for (const m of smallMetrics) {
    assert.equal(m.cardWidth, baseSmall.cardWidth, `small step ${m.step} width`);
    assert.equal(m.cardHeight, baseSmall.cardHeight, `small step ${m.step} height`);
    assert.equal(m.cardTop, baseSmall.cardTop, `small step ${m.step} cardTop`);
    assert.equal(m.cardBottom, baseSmall.cardBottom, `small step ${m.step} cardBottom`);
    assert.equal(m.footerTop, baseSmall.footerTop, `small step ${m.step} footerTop`);
    assert.equal(m.footerBottom, baseSmall.footerBottom, `small step ${m.step} footerBottom`);
    assert.equal(m.ctaTop, baseSmall.ctaTop, `small step ${m.step} ctaTop`);
    assert.equal(m.ctaBottom, baseSmall.ctaBottom, `small step ${m.step} ctaBottom`);
    assert.equal(m.ctaInViewport, true, `small step ${m.step} ctaInViewport`);
  }
  assert.equal(smallMetrics[3].stageScrollable, true, "dense Step 4 at 640x480 should scroll inside .ob-stage without clipping footer");
  assert.deepEqual(consoleErrors, []);
});

test("re-review ctx_0d324eec8c00: Step 3 preserves failed detected & manual-undetected agents and retry UI across Step 5 jump + re-entry without leaking across sessions", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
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
        window.__recheck = {
          holdInstall: false,
          releaseInstall: null,
          failAgents: [],
          installRequests: [],
          skillsGetCount: 0,
        };
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.url;
          const method = (init?.method || "GET").toUpperCase();
          if (method === "GET" && urlStr.includes("/api/skills")) {
            window.__recheck.skillsGetCount++;
            return origFetch(input, init);
          }
          if (method === "POST" && urlStr.includes("/api/skills/install")) {
            const body = JSON.parse(init?.body || "{}");
            window.__recheck.installRequests.push(body.agents || []);
            if (window.__recheck.holdInstall) {
              window.__recheck.holdInstall = false;
              await new Promise((resolve) => { window.__recheck.releaseInstall = resolve; });
            }
            const failSet = new Set(window.__recheck.failAgents || []);
            const requested = Array.isArray(body.agents) ? body.agents : [];
            const toFail = requested.filter((id) => failSet.has(id));
            const toInstall = requested.filter((id) => !failSet.has(id));
            let res;
            if (toInstall.length > 0) {
              res = await origFetch(input, {
                ...init,
                body: JSON.stringify({ ...body, agents: toInstall }),
              });
            } else {
              res = await origFetch("./api/skills", { cache: "no-store", headers: init?.headers });
            }
            const json = await res.json();
            const snapshot = json.snapshot || json;
            const installed = toInstall.length > 0 ? (json.installed || []) : [];
            const failed = [
              ...(toInstall.length > 0 ? (json.failed || []) : []),
              ...toFail.map((id) => ({ agent: id, error: "Simulated write error for " + id })),
            ];
            return new Response(JSON.stringify({ installed, failed, snapshot }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return origFetch(input, init);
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
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Go Step 1 -> Step 2 -> Step 3
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

  // Case A: ALL targets (mandatory shared + detected claude) fail while user jumps BACK Step 3 -> Step 2 (Step 4/5 forward segments blocked while shared is uninstalled/failed)!
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
  await evaluate('window.__recheck.failAgents = ["shared", "claude"]; window.__recheck.holdInstall = true; window.__recheck.installRequests = [];');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__recheck.releaseInstall === "function"');
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');

  // Resolve failed install while user is on Step 2 -> MUST remain on Step 2!
  await evaluate('window.__recheck.releaseInstall(); window.__recheck.releaseInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2);

  // Return to Step 3 -> re-entry GET /api/skills MUST NOT wipe selection or errors!
  // Because shared failed, NO Continue Anyway button is shown; footer CTA is Retry only!
  const beforeReentryGets = await evaluate('window.__recheck.skillsGetCount');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor(`window.__recheck.skillsGetCount > ${beforeReentryGets} && !document.querySelector("[data-ob-nav=\\"retry-shared\\"]")?.disabled`);
  const caseAState = await evaluate(`(() => ({
    hasContinueAnyway: Boolean(document.querySelector('[data-ob-nav="continue-anyway"]')),
    hasRetrySharedFooter: Boolean(document.querySelector('[data-ob-nav="retry-shared"]')),
    sharedChecked: document.querySelector('input[data-shared-skill="true"]')?.checked,
    sharedDisabled: document.querySelector('input[data-shared-skill="true"]')?.disabled,
    claudeChecked: document.querySelector('input[data-agent-id="claude"]')?.checked,
    sharedRetry: Boolean(document.querySelector('[data-retry-agent="shared"]')),
    claudeRetry: Boolean(document.querySelector('[data-retry-agent="claude"]')),
    errors: [...document.querySelectorAll(".ob-card .al-row__error")].map((el) => el.textContent),
  }))()`);
  assert.equal(caseAState.hasContinueAnyway, false, "shared failure MUST NOT allow Continue Anyway");
  assert.equal(caseAState.hasRetrySharedFooter, true);
  assert.equal(caseAState.sharedChecked, true);
  assert.equal(caseAState.sharedDisabled, true);
  assert.equal(caseAState.claudeChecked, true);
  assert.equal(caseAState.sharedRetry, true);
  assert.equal(caseAState.claudeRetry, true);
  assert.ok(caseAState.errors.some((e) => e.includes("Simulated write error for shared")));
  assert.ok(caseAState.errors.some((e) => e.includes("Simulated write error for claude")));

  // Retry ONLY claude -> claude succeeds, shared failure MUST still be preserved (still no Continue Anyway)!
  await evaluate('window.__recheck.failAgents = ["shared"]; window.__recheck.installRequests = [];');
  await evaluate('document.querySelector(\'[data-retry-agent="claude"]\').click()');
  await waitFor('!document.querySelector(\'[data-retry-agent="claude"]\') && Boolean(document.querySelector(\'[data-retry-agent="shared"]\'))');
  assert.deepEqual(await evaluate('window.__recheck.installRequests'), [["claude"]]);
  assert.equal(await evaluate('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\'))'), false);

  // Retry ONLY shared (inline row retry) -> sends ONLY ["shared"] and succeeds!
  await evaluate('window.__recheck.failAgents = []; window.__recheck.installRequests = [];');
  await evaluate('document.querySelector(\'[data-retry-agent="shared"]\').click()');
  await waitFor('!document.querySelector(\'[data-retry-agent="shared"]\') && Boolean(document.querySelector(\'[data-ob-nav="next"]\'))');
  assert.deepEqual(await evaluate('window.__recheck.installRequests'), [["shared"]]);

  // Case B: Undetected manually-selected agent ONLY (cursor) fails while jumping Step 3 -> Step 5!
  // Expand collapsible undetected section first (collapsed by default)
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "true");
  await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
  await evaluate('window.__recheck.failAgents = ["cursor"]; window.__recheck.holdInstall = true; window.__recheck.installRequests = [];');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__recheck.releaseInstall === "function"');
  await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');

  // Resolve failed undetected-agent install while on Step 5 -> stay on Step 5!
  await evaluate('window.__recheck.releaseInstall(); window.__recheck.releaseInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 5);

  // Return to Step 3 -> re-entry detection MUST preserve undetected cursor selection, error, and per-agent retry!
  // Also verifies shared succeeded + individual failure shows Continue Anyway + Retry Failed!
  const beforeUndetectedGets = await evaluate('window.__recheck.skillsGetCount');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor(`window.__recheck.skillsGetCount > ${beforeUndetectedGets} && !document.querySelector("[data-ob-nav=\\"retry-failed\\"]")?.disabled`);
  const caseBState = await evaluate(`(() => ({
    cursorChecked: document.querySelector('input[data-agent-id="cursor"]')?.checked,
    cursorRetry: Boolean(document.querySelector('[data-retry-agent="cursor"]')),
    claudeRetry: Boolean(document.querySelector('[data-retry-agent="claude"]')),
    hasContinueAnyway: Boolean(document.querySelector('[data-ob-nav="continue-anyway"]')),
    hasRetryFailed: Boolean(document.querySelector('[data-ob-nav="retry-failed"]')),
    errors: [...document.querySelectorAll(".ob-card .al-row__error")].map((el) => el.textContent),
  }))()`);
  assert.equal(caseBState.cursorChecked, true);
  assert.equal(caseBState.cursorRetry, true);
  assert.equal(caseBState.claudeRetry, false);
  assert.equal(caseBState.hasContinueAnyway, true);
  assert.equal(caseBState.hasRetryFailed, true);
  assert.ok(caseBState.errors.some((e) => e.includes("Simulated write error for cursor")));

  // Retry ONLY cursor -> sends ONLY ["cursor"] and succeeds!
  await evaluate('window.__recheck.failAgents = []; window.__recheck.installRequests = [];');
  await evaluate('document.querySelector(\'[data-retry-agent="cursor"]\').click()');
  await waitFor('!document.querySelector(\'[data-retry-agent="cursor"]\') && Boolean(document.querySelector(\'[data-ob-nav="next"]\'))');
  assert.deepEqual(await evaluate('window.__recheck.installRequests'), [["cursor"]]);

  // Case C: Staying on Step 3 when selecting undetected antigravity and clicking Next -> advances normally to Step 4!
  await evaluate('(() => { const cb = document.querySelector(\'input[data-agent-id="antigravity"]\'); if (cb && !cb.checked) cb.click(); })()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');

  // Case D: Closing & starting a NEW onboarding session while an old install fails MUST NOT leak old failure into the new session!
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  // Trigger a failing install via a forced reinstall on cursor by toggling back or mocking a direct failure on a new request
  // Use a fresh un-installed agent check? All 4 are installed now; verify fresh session isolation by triggering a held failed install from Step 3 via custom retry or fresh fixture?
  // Better: force a held failure via openOnboarding while an install is in-flight! Let's re-select antigravity after removing its skill dir cleanly:
  await rm(join(root, "home", ".gemini", "config", "skills", "alibai"), { recursive: true, force: true });
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('(() => { const cb = document.querySelector(\'input[data-agent-id="antigravity"]\'); if (cb && !cb.checked) cb.click(); })()');
  await evaluate('window.__recheck.failAgents = ["antigravity"]; window.__recheck.holdInstall = true;');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__recheck.releaseInstall === "function"');
  // End onboarding (Step 1 -> skip) and open a brand-new onboarding session
  await evaluate('document.querySelector("[data-step-jump=\\"1\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"skip\\"]").click()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  // Now resolve the previous session's failing install -> MUST NOT leak into the new session!
  await evaluate('window.__recheck.releaseInstall(); window.__recheck.releaseInstall = null;');
  await new Promise((resolve) => setTimeout(resolve, 120));
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-banner--fail"))'), false);
  assert.equal(await evaluate('Boolean(document.querySelector(\'[data-retry-agent="antigravity"]\'))'), false);
  assert.equal(await evaluate('document.querySelectorAll(".ob-card .al-row__error").length'), 0);
  assert.deepEqual(consoleErrors, []);
});

test("16 supported agents + mandatory shared skill row: 0-detected clean install, Select All isolation, zero duplicate writes, shared custom-conflict overwrite & 640x480 scroll", { skip: !chromium, timeout: 45000 }, async (t) => {
  // Part 1: Clean home with 0 detected agents (and NO ~/.agents dir) -> mandatory shared row installs ~/.agents/skills/alibai/SKILL.md cleanly!
  {
    const { root, homeDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: [] });
    assert.equal(existsSync(join(homeDir, ".agents")), false);
    const loadWaiters = [];
    const requestedUrls = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
      if (method === "Network.requestWillBeSent" && params?.request?.url) requestedUrls.push(params.request.url);
    });
    await send("Page.enable");
    await send("Network.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();`,
    });

    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: `${url}?lang=ko` });
    await loaded;
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-shared-skill=\\"true\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

    // Mandatory shared row is checked+disabled even when 0 agents are detected
    const sharedZero = await evaluate(`(() => {
      const cb = document.querySelector('[data-shared-skill="true"]');
      const row = document.querySelector('[data-shared-skill-row="true"]');
      return {
        checked: cb?.checked,
        disabled: cb?.disabled,
        text: row?.textContent,
      };
    })()`);
    assert.equal(sharedZero.checked, true);
    assert.equal(sharedZero.disabled, true);
    assert.match(sharedZero.text, /공용 경로에 스킬 설치/);
    assert.match(sharedZero.text, /~\/\.agents\/skills/);

    // Clicking Next with 0 detected & 0 individual selected STILL installs ~/.agents/skills/alibai/SKILL.md and advances to Step 4!
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');
    assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), true);
    const manifest = JSON.parse(await readFile(join(configDir, "skill-manifest.json"), "utf8"));
    assert.ok(manifest.entries[join(homeDir, ".agents", "skills", "alibai")]);

    // Review fix: installing shared skill in an empty HOME MUST NOT cause false-positive Codex detection!
    const origin = url.replace(/\/$/, "");
    const postSharedSnap = await (await fetch(`${url}api/skills`, {
      headers: { Origin: origin, "X-Alibai-Desktop-Token": desktopSessionToken },
    })).json();
    assert.equal(postSharedSnap.shared.status, "up_to_date");
    assert.equal(postSharedSnap.agents.find((a) => a.id === "codex")?.detected, false, "shared ~/.agents/skills install must NOT falsely detect Codex");
    assert.equal(postSharedSnap.agents.filter((a) => a.detected).length, 0);

    // API deduplication check: installing ["shared", "codex"] writes ~/.agents/skills/alibai strictly ONCE (no duplicate entry)
    const dedupRes = await fetch(`${url}api/skills/install`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin, "X-Alibai-Desktop-Token": desktopSessionToken },
      body: JSON.stringify({ agents: ["shared", "codex"], force: false }),
    });
    assert.equal(dedupRes.status, 200);
    const dedupBody = await dedupRes.json();
    assert.equal(dedupBody.installed.length, 1);
    assert.equal(dedupBody.installed[0].agent, "shared");
    assert.equal(dedupBody.failed.length, 0);

    const localOrigin = new URL(url).origin;
    assert.deepEqual(requestedUrls.filter((u) => !u.startsWith(localOrigin) && !u.startsWith("data:") && !u.startsWith("about:")), []);
  }

  // Part 2: Shared-path user-modified conflict + all 16 agents + Select All isolation + Settings Agents tab + 640x480 scroll
  {
    const { root, homeDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude", "cursor", "codex"] });
    // Also detect opencode, kiro, grok, muse (shared-capable) -> verify NONE are pre-selected by default (zero unnecessary duplicates!)
    await mkdir(join(homeDir, ".config", "opencode"), { recursive: true });
    await mkdir(join(homeDir, ".kiro"), { recursive: true });
    await mkdir(join(homeDir, ".grok"), { recursive: true });
    await mkdir(join(homeDir, ".config", "muse"), { recursive: true });
    // Seed user-modified copy at ~/.agents/skills/alibai/SKILL.md
    const sharedDir = join(homeDir, ".agents", "skills", "alibai");
    await mkdir(sharedDir, { recursive: true });
    await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nMy custom shared skill\n", "utf8");

    const loadWaiters = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    });
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();`,
    });

    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: `${url}?lang=ko` });
    await loaded;
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('document.querySelectorAll(".ob-card input[data-agent-id]").length === 16 && Boolean(document.querySelector("[data-ob-shared-conflict-hint=\\"true\\"]"))');
    await waitFor('Array.from(document.querySelectorAll(".ob-card img.al-agent-mark")).every((img) => img.complete && img.naturalWidth > 0)');

    // Shared conflict MUST disable Next and block advancing until resolved!
    // Check 16 individual rows + 1 mandatory shared row + pre-selection (ONLY claude pre-checked; codex locked checked+disabled; shared-capable agents unchecked!) + 640x480 scroll
    const layoutInfo = await evaluate(`(() => {
      const individual = [...document.querySelectorAll(".ob-card input[data-agent-id]")];
      const selectable = individual.filter((el) => !el.disabled);
      const codexCb = document.querySelector('.ob-card input[data-agent-id="codex"]');
      const sharedCb = document.querySelector('.ob-card input[data-shared-skill="true"]');
      const stage = document.querySelector(".ob-stage");
      const card = document.querySelector(".ob-card").getBoundingClientRect();
      const nextBtn = document.querySelector("[data-ob-nav=\\"next\\"]");
      const cta = nextBtn.getBoundingClientRect();
      return {
        individualCount: individual.length,
        checkedSelectableIds: selectable.filter((el) => el.checked).map((el) => el.dataset.agentId),
        codexChecked: codexCb?.checked,
        codexDisabled: codexCb?.disabled,
        sharedChecked: sharedCb?.checked,
        sharedDisabled: sharedCb?.disabled,
        nextDisabledOnSharedConflict: nextBtn.disabled,
        hasContinueAnyway: Boolean(document.querySelector('[data-ob-nav="continue-anyway"]')),
        stageScrollable: stage.scrollHeight > stage.clientHeight,
        cardW: Math.round(card.width),
        cardH: Math.round(card.height),
        ctaVisible: cta.top >= 0 && cta.bottom <= window.innerHeight,
      };
    })()`);
    assert.equal(layoutInfo.individualCount, 16);
    assert.deepEqual(layoutInfo.checkedSelectableIds, ["claude"]);
    assert.equal(layoutInfo.codexChecked, true);
    assert.equal(layoutInfo.codexDisabled, true);
    assert.equal(layoutInfo.sharedChecked, true);
    assert.equal(layoutInfo.sharedDisabled, true);
    assert.equal(layoutInfo.nextDisabledOnSharedConflict, true, "shared conflict must disable Next");
    assert.equal(layoutInfo.hasContinueAnyway, false, "shared conflict must not offer Continue Anyway");
    assert.equal(layoutInfo.stageScrollable, true);
    assert.equal(layoutInfo.cardW, 608);
    assert.equal(layoutInfo.cardH, 392);
    assert.equal(layoutInfo.ctaVisible, true);

    // Toggle Select All / Deselect All -> MUST NOT change mandatory shared checkbox or locked Codex checkbox!
    await evaluate('document.querySelector("[data-ob-select-all-agents=\\"true\\"]").click()');
    assert.equal(await evaluate('document.querySelector(\'[data-shared-skill="true"]\').checked'), true);
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="codex"]\').checked'), true);
    await evaluate('document.querySelector("[data-ob-select-all-agents=\\"true\\"]").click()');
    assert.equal(await evaluate('document.querySelector(\'[data-shared-skill="true"]\').checked'), true);
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="codex"]\').checked'), true);
    assert.equal(await evaluate('document.querySelectorAll(".ob-card input[data-agent-id]:not(:disabled):checked").length'), 0);

    // Re-check claude; user-modified shared copy still untouched before explicit conflict resolution!
    await evaluate('document.querySelector(\'input[data-agent-id="claude"]\').click()');
    assert.match(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /My custom shared skill/);
    assert.equal(await evaluate('Boolean(document.querySelector(\'[data-resolve-conflict="shared"]\'))'), true);

    // Explicitly resolve shared conflict via inline conflict sheet -> replaces ONLY shared, unlocks Next!
    await evaluate('document.querySelector(\'[data-resolve-conflict="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-conflict-replace="shared"]\'))');
    await evaluate('document.querySelector(\'[data-ob-conflict-replace="shared"]\').click()');
    await waitFor('!document.querySelector(\'[data-resolve-conflict="shared"]\') && !document.querySelector(\'[data-ob-nav="next"]\')?.disabled');
    assert.doesNotMatch(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /My custom shared skill/);

    // Click Next -> installs ONLY claude (zero unnecessary duplicate writes to shared-capable agents' dedicated dirs!)
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');
    assert.equal(existsSync(join(homeDir, ".claude", "skills", "alibai", "SKILL.md")), true);
    assert.equal(existsSync(join(homeDir, ".cursor", "skills", "alibai")), false);
    assert.equal(existsSync(join(homeDir, ".config", "opencode", "skills", "alibai")), false);
    assert.equal(existsSync(join(homeDir, ".kiro", "skills", "alibai")), false);
    assert.equal(existsSync(join(homeDir, ".grok", "skills", "alibai")), false);
    assert.equal(existsSync(join(homeDir, ".config", "muse", "skills", "alibai")), false);

    // Verify Settings -> Agents tab ALSO shows mandatory shared row + all 16 individual rows + all 16 local logos!
    await evaluate('window.AlibaiDesktopUI.openSettings("agents")');
    await waitFor('document.querySelectorAll(".al-settings-pane-body input[data-agent-id]").length === 16');
    await waitFor('Array.from(document.querySelectorAll(".al-settings-pane-body img.al-agent-mark")).every((img) => img.complete && img.naturalWidth > 0)');
    assert.equal(await evaluate('document.querySelector(\'.al-settings-pane-body input[data-shared-skill="true"]\')?.checked'), true);
    assert.equal(await evaluate('document.querySelector(\'.al-settings-pane-body input[data-shared-skill="true"]\')?.disabled'), true);
  }
});

test("Step 3 fixed header + list-only scroll, scroll & focus preservation across toggles, and keyboard-collapsible undetected agents", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude", "codex", "cursor"] });
  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__step3ScrollTest = { failNextAgent: null };
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input?.url || "";
        if (u.includes("/api/skills/install") && window.__step3ScrollTest.failNextAgent) {
          const target = window.__step3ScrollTest.failNextAgent;
          window.__step3ScrollTest.failNextAgent = null;
          const snapRes = await origFetch("./api/skills", { headers: init?.headers || {} });
          const snapshot = await snapRes.json();
          return new Response(JSON.stringify({
            installed: [],
            failed: [{ agent: target, error: "Simulated error for " + target }],
            snapshot,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return origFetch(input, init);
      };
      window.__TAURI__ = {
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
            if (cmd === "set_onboarding_state") return { ok: true };
            if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
            if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
            return {};
          },
        },
        event: { listen: async () => () => {} },
      };
    })();`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-fixed-header=\\"true\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

  // 1. Default state: detected agents & mandatory shared row visible; undetected section collapsed by default
  const initial = await evaluate(`(() => {
    const header = document.querySelector('[data-ob-fixed-header="true"]');
    const stage = document.querySelector(".ob-stage");
    const toggle = document.querySelector('[data-ob-undetected-toggle="true"]');
    const panel = document.querySelector('[data-ob-undetected-panel="true"]');
    const back = document.querySelector('[data-ob-nav="back"]').getBoundingClientRect();
    const next = document.querySelector('[data-ob-nav="next"]').getBoundingClientRect();
    const hRect = header.getBoundingClientRect();
    return {
      headerOutsideStage: !stage.contains(header),
      headerTitle: header.querySelector("h1")?.textContent,
      headerSub: header.querySelector("p")?.textContent,
      headerTop: Math.round(hRect.top),
      headerBottom: Math.round(hRect.bottom),
      sharedVisible: document.querySelector('[data-shared-skill-row="true"]').getBoundingClientRect().height > 0,
      detectedVisible: document.querySelector('input[data-agent-id="claude"]').getBoundingClientRect().height > 0,
      ariaExpanded: toggle?.getAttribute("aria-expanded"),
      panelHidden: panel?.hidden,
      panelHeight: Math.round(panel?.getBoundingClientRect().height ?? -1),
      footerVisible: back.top >= 0 && back.bottom <= window.innerHeight && next.top >= 0 && next.bottom <= window.innerHeight,
    };
  })()`);
  assert.equal(initial.headerOutsideStage, true);
  assert.equal(initial.headerTitle, "에이전트 연결");
  assert.ok(initial.headerSub.length > 0);
  assert.equal(initial.sharedVisible, true);
  assert.equal(initial.detectedVisible, true);
  assert.equal(initial.ariaExpanded, "false");
  assert.equal(initial.panelHidden, true);
  assert.equal(initial.panelHeight, 0);
  assert.equal(initial.footerVisible, true);

  // 2. Keyboard operability: focus toggle -> Enter expands, Space collapses, Enter expands again (preserving focus!)
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "true");
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-panel="true"]\')?.hidden'), false);
  assert.equal(await evaluate('document.activeElement?.dataset?.obUndetectedToggle'), "true");

  await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " ", unmodifiedText: " ", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-panel="true"]\')?.hidden'), true);
  assert.equal(await evaluate('document.activeElement?.dataset?.obUndetectedToggle'), "true");

  // Re-expand via Enter
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", unmodifiedText: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "true");

  // 3. Scroll near bottom -> fixed header NEVER moves, footer stays visible, toggling bottom checkbox preserves scrollTop & focus!
  const beforeBottomToggle = await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    const maxScroll = stage.scrollHeight - stage.clientHeight;
    stage.scrollTop = maxScroll;
    const hRect = document.querySelector('[data-ob-fixed-header="true"]').getBoundingClientRect();
    const fRect = document.querySelector(".ob-card-footer").getBoundingClientRect();
    return {
      maxScroll,
      scrollTop: stage.scrollTop,
      headerTop: Math.round(hRect.top),
      headerBottom: Math.round(hRect.bottom),
      footerTop: Math.round(fRect.top),
    };
  })()`);
  assert.ok(beforeBottomToggle.maxScroll > 100, "expanded 16-agent list must overflow .ob-stage");
  assert.equal(beforeBottomToggle.headerTop, initial.headerTop, "fixed header top must not shift when scrolling");
  assert.equal(beforeBottomToggle.headerBottom, initial.headerBottom, "fixed header bottom must not shift when scrolling");

  await evaluate('document.querySelector(\'input[data-agent-id="muse"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " ", unmodifiedText: " ", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  const afterBottomToggle = await evaluate(`(() => ({
    museChecked: document.querySelector('input[data-agent-id="muse"]')?.checked,
    scrollTop: document.querySelector(".ob-stage").scrollTop,
    activeAgentId: document.activeElement?.dataset?.agentId || null,
    ariaExpanded: document.querySelector('[data-ob-undetected-toggle="true"]')?.getAttribute("aria-expanded"),
  }))()`);
  assert.equal(afterBottomToggle.museChecked, true);
  assert.equal(afterBottomToggle.scrollTop, beforeBottomToggle.scrollTop, "toggling bottom checkbox must preserve exact scrollTop");
  assert.equal(afterBottomToggle.activeAgentId, "muse", "toggling bottom checkbox must preserve keyboard focus");
  assert.equal(afterBottomToggle.ariaExpanded, "true", "re-render must keep undetected section expanded");

  // 4. Bulk Select All / Deselect All at nonzero scrollTop preserves scrollTop, focus, expanded state & undetected selection!
  const beforeBulk = await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = 72;
    const cb = document.querySelector('[data-ob-select-all-agents="true"]');
    cb.focus({ preventScroll: true });
    stage.scrollTop = 72;
    return { scrollTop: stage.scrollTop };
  })()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " ", unmodifiedText: " ", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 });
  const afterBulk = await evaluate(`(() => ({
    scrollTop: document.querySelector(".ob-stage").scrollTop,
    activeIsSelectAll: document.activeElement?.dataset?.obSelectAllAgents === "true",
    museStillChecked: document.querySelector('input[data-agent-id="muse"]')?.checked,
    sharedStillChecked: document.querySelector('input[data-shared-skill="true"]')?.checked,
    ariaExpanded: document.querySelector('[data-ob-undetected-toggle="true"]')?.getAttribute("aria-expanded"),
  }))()`);
  assert.equal(afterBulk.scrollTop, beforeBulk.scrollTop, "Select All toggle must preserve nonzero scrollTop");
  assert.equal(afterBulk.activeIsSelectAll, true, "Select All toggle must preserve keyboard focus");
  assert.equal(afterBulk.museStillChecked, true, "Select All must not clear undetected agent selection");
  assert.equal(afterBulk.sharedStillChecked, true);
  assert.equal(afterBulk.ariaExpanded, "true");

  // 5. Collapse & re-expand preserves undetected selection, install error, and targeted retry!
  await evaluate('window.__step3ScrollTest.failNextAgent = "muse"');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-retry-agent="muse"]\'))');
  // Collapse while muse has error & retry
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-panel="true"]\')?.hidden'), true);
  // Re-expand -> muse still checked, error message & retry button preserved!
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  const afterReexpand = await evaluate(`(() => ({
    ariaExpanded: document.querySelector('[data-ob-undetected-toggle="true"]')?.getAttribute("aria-expanded"),
    museChecked: document.querySelector('input[data-agent-id="muse"]')?.checked,
    museRetry: Boolean(document.querySelector('[data-retry-agent="muse"]')),
    museError: [...document.querySelectorAll('[data-ob-undetected-panel="true"] .al-row__error')].map((el) => el.textContent),
  }))()`);
  assert.equal(afterReexpand.ariaExpanded, "true");
  assert.equal(afterReexpand.museChecked, true);
  assert.equal(afterReexpand.museRetry, true);
  assert.ok(afterReexpand.museError.some((e) => e.includes("Simulated error for muse")));

  // 6. Small window 640x480 & narrow container <=560px: fixed header stays outside scroll, 2-col collapses to 1-col, footer buttons remain unclipped!
  const colsAtDefault = await evaluate('getComputedStyle(document.querySelector("[data-ob-undetected-panel=\\"true\\"]")).gridTemplateColumns.split(" ").length');
  assert.equal(colsAtDefault, 2, "expanded undetected list should be 2 columns in normal card width");

  await send("Emulation.setDeviceMetricsOverride", { width: 560, height: 440, deviceScaleFactor: 2, mobile: false });
  const smallCheck = await evaluate(`(() => {
    const header = document.querySelector('[data-ob-fixed-header="true"]');
    const stage = document.querySelector(".ob-stage");
    const hBefore = header.getBoundingClientRect();
    stage.scrollTop = stage.scrollHeight;
    const hAfter = header.getBoundingClientRect();
    const primary = document.querySelector(".ob-card-footer .ob-btn--primary").getBoundingClientRect();
    const back = document.querySelector('[data-ob-nav="back"]').getBoundingClientRect();
    const card = document.querySelector(".ob-card").getBoundingClientRect();
    const colsNarrow = getComputedStyle(document.querySelector('[data-ob-undetected-panel="true"]')).gridTemplateColumns.split(" ").length;
    return {
      headerOutsideStage: !stage.contains(header),
      headerStable: Math.round(hBefore.top) === Math.round(hAfter.top) && Math.round(hBefore.bottom) === Math.round(hAfter.bottom),
      headerVisible: hAfter.top >= card.top && hAfter.bottom <= card.bottom,
      stageScrollable: stage.scrollHeight > stage.clientHeight,
      scrolledTop: stage.scrollTop,
      colsNarrow,
      footerVisible: back.top >= 0 && back.bottom <= window.innerHeight && primary.top >= 0 && primary.bottom <= window.innerHeight,
    };
  })()`);
  assert.equal(smallCheck.headerOutsideStage, true);
  assert.equal(smallCheck.headerStable, true);
  assert.equal(smallCheck.headerVisible, true);
  assert.equal(smallCheck.stageScrollable, true);
  assert.ok(smallCheck.scrolledTop > 0);
  assert.equal(smallCheck.colsNarrow, 1, "expanded undetected list should collapse to 1 column at <=560px");
  assert.equal(smallCheck.footerVisible, true);

  // 7. Same-session Step 3 -> Step 2 -> Step 3 preserves expanded state; fresh onboarding session resets to collapsed!
  await evaluate('document.querySelector("[data-step-jump=\\"2\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-undetected-toggle=\\"true\\"]") && !document.querySelector(".ob-card-footer .ob-btn--primary")?.disabled');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "true");

  // Start fresh onboarding session -> resets back to collapsed!
  await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-undetected-toggle=\\"true\\"]") && !document.querySelector(".ob-card-footer .ob-btn--primary")?.disabled');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded")'), "false");
  assert.equal(await evaluate('document.querySelector(\'[data-ob-undetected-panel="true"]\')?.hidden'), true);
  assert.deepEqual(consoleErrors, []);
});

test("cross-review msg_8133e930ed02: overlapping same-session installs preserve earlier target failure/retry, and Settings close + scoped overwrite consent protect user-modified copies", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, homeDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude", "cursor"] });
  // Seed TWO distinct user-modified copies: ~/.agents/skills/alibai AND ~/.cursor/skills/alibai
  const sharedDir = join(homeDir, ".agents", "skills", "alibai");
  const cursorDir = join(homeDir, ".cursor", "skills", "alibai");
  await mkdir(sharedDir, { recursive: true });
  await mkdir(cursorDir, { recursive: true });
  await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nCustom shared copy\n", "utf8");
  await writeFile(join(cursorDir, "SKILL.md"), "---\nname: alibai\n---\nCustom cursor copy\n", "utf8");

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__overlap = { holdReqA: false, releaseReqA: null, forceCalls: [] };
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input?.url || "";
        if (u.includes("/api/skills/install") && init?.method === "POST") {
          const body = JSON.parse(init.body || "{}");
          window.__overlap.forceCalls.push({ agents: body.agents, force: Boolean(body.force) });
          if (window.__overlap.holdReqA && (body.agents || []).includes("claude")) {
            window.__overlap.holdReqA = false;
            await new Promise((resolve) => { window.__overlap.releaseReqA = resolve; });
            const snapRes = await origFetch("./api/skills", { headers: init?.headers || {} });
            const snapshot = await snapRes.json();
            return new Response(JSON.stringify({
              installed: [],
              failed: [{ agent: "claude", error: "Overlapping EACCES for claude" }],
              snapshot,
            }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }
        return origFetch(input, init);
      };
      window.__TAURI__ = {
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
            if (cmd === "set_onboarding_state") return { ok: true };
            if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
            if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
            return {};
          },
        },
        event: { listen: async () => () => {} },
      };
    })();`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');

  // Part A: Settings overwrite consent resets on close AND is scoped strictly to consented targets!
  await evaluate('void window.AlibaiDesktopUI.openSettings("agents")');
  await waitFor('Boolean(document.querySelector(\'[data-ob-force-overwrite="true"]\'))');
  // At this moment ONLY shared is custom-in-scope (cursor is NOT selected yet). Check force overwrite consent:
  await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').click()');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').checked'), true);

  // Close Settings -> reopen Settings -> consent MUST be reset to unchecked!
  await evaluate('window.AlibaiDesktopUI.closeOverlay()');
  await waitFor('!document.querySelector(".al-desktop-overlay")');
  await evaluate('void window.AlibaiDesktopUI.openSettings("agents")');
  await waitFor('Boolean(document.querySelector(\'[data-ob-force-overwrite="true"]\'))');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').checked'), false, "closing Settings MUST reset overwrite consent");

  // Consent ONLY while shared is in scope -> then select cursor (unconsented custom copy!) -> checkbox MUST become unchecked,
  // and submitting installs shared (consented force:true) while PROTECTING cursor (unconsented force:false)!
  await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').click()');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').checked'), true);
  await evaluate('document.querySelector(\'.al-settings-pane-body input[data-agent-id="cursor"]\').click()');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').checked'), false, "adding unconsented custom target MUST uncheck overwrite consent");
  await evaluate('window.__overlap.forceCalls = [];');
  await evaluate('document.querySelector(".al-actions-end button").click()');
  await waitFor('Boolean(document.querySelector(\'[data-retry-agent="cursor"]\'))');
  // Shared (consented) was replaced; cursor (unconsented) stayed untouched!
  assert.doesNotMatch(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /Custom shared copy/);
  assert.match(await readFile(join(cursorDir, "SKILL.md"), "utf8"), /Custom cursor copy/);

  // Part B: Overlapping same-session onboarding installs preserve earlier target's failure & retry even when a later target succeeds first!
  await rm(cursorDir, { recursive: true, force: true });
  await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

  // Start Req A (claude, held) -> jump Step 3 -> Step 5 -> Step 3 -> uncheck claude, check cursor -> start Req B (cursor, succeeds immediately!)
  await evaluate('window.__overlap.holdReqA = true;');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('typeof window.__overlap.releaseReqA === "function"');
  await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] input[data-agent-id=\\"cursor\\"]")');
  await evaluate('document.querySelector(\'input[data-agent-id="claude"]\').click()');
  await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
  // Trigger Req B (cursor) while Req A (claude) is still held!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');
  // Now resolve held Req A (claude fails) while on Step 4 -> MUST NOT bounce away from Step 4,
  // AND returning to Step 3 MUST show claude's error + retry while keeping cursor installed!
  await evaluate('window.__overlap.releaseReqA(); window.__overlap.releaseReqA = null;');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 4);
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-retry-agent="claude"]\'))');
  const overlapCheck = await evaluate(`(() => ({
    claudeRetry: Boolean(document.querySelector('[data-retry-agent="claude"]')),
    claudeError: [...document.querySelectorAll(".ob-card .al-row__error")].map((el) => el.textContent),
    cursorInstalled: document.querySelector('input[data-agent-id="cursor"]')?.closest(".ob-agent-row")?.textContent?.includes("설치됨"),
    hasContinueAnyway: Boolean(document.querySelector('[data-ob-nav="continue-anyway"]')),
  }))()`);
  assert.equal(overlapCheck.claudeRetry, true, "overlapping later success MUST NOT drop earlier target failure/retry");
  assert.ok(overlapCheck.claudeError.some((e) => e.includes("Overlapping EACCES for claude")));
  assert.equal(overlapCheck.cursorInstalled, true);
  assert.equal(overlapCheck.hasContinueAnyway, true);
  assert.deepEqual(consoleErrors, []);
});

test("pr103-v2-8ccb426b cross-review: universal Step 3 shared gate, .bak backup outside discovery dir + companion assets + failure safety, Re-detect preservation, and row installing state", { skip: !chromium || process.platform === "win32", timeout: 60000 }, async (t) => {
  const { chmod, readdir } = await import("node:fs/promises");

  // Part 1: Universal Step 3 forward gate (shared write failure, shared conflict, and individual failure while shared not_installed) + valid paths (back, skip, post-shared-success)
  {
    const { root, homeDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["cursor"] });
    const agentsDir = join(homeDir, ".agents");
    const cursorSkillsDir = join(homeDir, ".cursor", "skills");
    await mkdir(agentsDir, { recursive: true });
    await mkdir(cursorSkillsDir, { recursive: true });
    await chmod(agentsDir, 0o500);
    await chmod(cursorSkillsDir, 0o500);
    try {

    const loadWaiters = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    });
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();`,
    });

    const loaded = new Promise((r) => loadWaiters.push(r));
    await send("Page.navigate", { url: `${url}?lang=ko` });
    await loaded;
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-shared-skill=\\"true\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');

    // 1a. Shared uninstalled -> Step 4/5 progress buttons disabled & clicking them stays on Step 3
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
    await evaluate('document.querySelector("[data-step-jump=\\"4\\"]").click(); document.querySelector("[data-step-jump=\\"5\\"]").click();');
    assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 3);

    // 1b. Shared write failure (EACCES) -> Retry only, NO Continue Anyway, Step 4/5 still blocked, SKILL.md absent
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-nav="retry-shared"]\'))');
    assert.equal(await evaluate('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\'))'), false);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
    assert.equal(existsSync(join(homeDir, ".agents", "skills", "alibai", "SKILL.md")), false);

    // 1c. Restore ~/.agents, seed user-modified shared SKILL.md -> conflict blocks Next AND blocks Step 4/5 progress buttons even after canceling conflict sheet
    await chmod(agentsDir, 0o700);
    const sharedDir = join(homeDir, ".agents", "skills", "alibai");
    await mkdir(sharedDir, { recursive: true });
    await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nUser custom conflict\n", "utf8");
    await evaluate('document.querySelector(\'[data-ob-agents-redetect="true"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-resolve-conflict="shared"]\'))');
    await evaluate('document.querySelector(\'[data-resolve-conflict="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-conflict-cancel="true"]\'))');
    await evaluate('document.querySelector(\'[data-ob-conflict-cancel="true"]\').click()');
    assert.equal(await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled'), true);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);

    // 1d. Remove ~/.agents/skills so shared is not_installed and ~/.agents is read-only; trigger shared + Cursor install -> BOTH fail, MUST NOT offer Continue Anyway!
    await rm(join(homeDir, ".agents", "skills"), { recursive: true, force: true });
    await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] input[data-agent-id=\\"cursor\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
    await chmod(agentsDir, 0o500);
    await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-retry-agent="cursor"]\'))');
    assert.equal(await evaluate('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\'))'), false);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
    // Also test clicking ONLY Cursor's inline Retry while shared is still uninstalled -> MUST STILL NOT offer Continue Anyway!
    await evaluate('document.querySelector(\'[data-retry-agent="cursor"]\').click()');
    await waitFor('!document.querySelector(\'[data-retry-agent="cursor"]\')?.disabled');
    assert.equal(await evaluate('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\'))'), false);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);

    // 1e. Valid paths: Back to Step 2 always works; once ~/.agents writable and shared succeeds (while Cursor still fails!), Continue Anyway & Step 4/5 unlock!
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await chmod(agentsDir, 0o700);
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-retry-agent="shared"]\'))');
    await evaluate('document.querySelector(\'[data-retry-agent="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-nav="continue-anyway"]\'))');
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), false);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), false);
    await evaluate('document.querySelector(\'[data-ob-nav="continue-anyway"]\').click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기"');
    // Re-entering Step 3 after shared succeeded allows advancing freely via Step 4/5 segments
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-step-jump=\\"5\\"]")?.disabled');
    await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
    } finally {
      await chmod(agentsDir, 0o700).catch(() => {});
      await chmod(cursorSkillsDir, 0o700).catch(() => {});
    }
  }

  // Part 2: .bak backup outside ~/.agents/skills preserving SKILL.md + companion assets, repeated overwrites, backup failure abort, Re-detect failure preservation & row installing spinner
  {
    const { root, homeDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["cursor"] });
    const sharedDir = join(homeDir, ".agents", "skills", "alibai");
    const companionDir = join(sharedDir, "scripts");
    await mkdir(companionDir, { recursive: true });
    await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nUser v1 custom skill\n", "utf8");
    await writeFile(join(sharedDir, "notes.md"), "My companion notes v1\n", "utf8");
    await writeFile(join(companionDir, "helper.sh"), "#!/bin/sh\necho hi\n", "utf8");

    const backupsRoot = join(configDir, "skill-backups");
    const cursorSkillsDir = join(homeDir, ".cursor", "skills");
    await mkdir(cursorSkillsDir, { recursive: true });
    try {

    const loadWaiters = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    });
    await send("Page.enable");
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__holdCursorInstall = false;
        window.__releaseCursorInstall = null;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const u = typeof input === "string" ? input : input?.url || "";
          if (u.includes("/api/skills/install") && window.__holdCursorInstall) {
            window.__holdCursorInstall = false;
            await new Promise((resolve) => { window.__releaseCursorInstall = resolve; });
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.1.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();`,
    });

    const loaded = new Promise((r) => loadWaiters.push(r));
    await send("Page.navigate", { url: `${url}?lang=ko` });
    await loaded;
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-resolve-conflict="shared"]\'))');

    // 2a. Explicit overwrite of shared conflict -> creates .bak OUTSIDE ~/.agents/skills preserving SKILL.md + companion files & shows UI notice!
    await evaluate('document.querySelector(\'[data-resolve-conflict="shared"]\').click()');
    await waitFor('document.querySelector(\'[data-ob-conflict-sheet="shared"]\')?.textContent.includes(".bak")');
    await evaluate('document.querySelector(\'[data-ob-conflict-replace="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-backup-notice="shared"]\'))');

    const backupPath1 = await evaluate('document.querySelector(\'[data-ob-backup-notice="shared"]\')?.dataset?.backupPath');
    assert.ok(backupPath1 && backupPath1.endsWith(".bak"), `Expected .bak path, got ${backupPath1}`);
    assert.ok(backupPath1.startsWith(backupsRoot), "Backup MUST live under Alibai configDir/skill-backups, outside ~/.agents/skills");
    assert.deepEqual(await readdir(join(homeDir, ".agents", "skills")), ["alibai"], "No .bak files may exist inside ~/.agents/skills");
    assert.match(await readFile(join(backupPath1, "SKILL.md"), "utf8"), /User v1 custom skill/);
    assert.equal(await readFile(join(backupPath1, "notes.md"), "utf8"), "My companion notes v1\n");
    assert.equal(await readFile(join(backupPath1, "scripts", "helper.sh"), "utf8"), "#!/bin/sh\necho hi\n");
    assert.doesNotMatch(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /User v1 custom skill/);

    // 2b. Repeated overwrite via Settings -> creates SECOND distinct .bak without clobbering first backup & shows notice in Settings!
    await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nUser v2 custom skill\n", "utf8");
    await evaluate('void window.AlibaiDesktopUI.openSettings("agents")');
    await waitFor('Boolean(document.querySelector(\'[data-ob-force-overwrite="true"]\'))');
    await evaluate('document.querySelector(\'[data-ob-force-overwrite="true"]\').click()');
    await evaluate('document.querySelector(".al-actions-end button").click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-backup-notice="shared"]\'))');
    const backupPath2 = await evaluate('document.querySelector(\'[data-ob-backup-notice="shared"]\')?.dataset?.backupPath');
    assert.ok(backupPath2 && backupPath2.endsWith(".bak") && backupPath2 !== backupPath1, "Second overwrite must create a distinct .bak backup");
    assert.match(await readFile(join(backupPath1, "SKILL.md"), "utf8"), /User v1 custom skill/, "First backup must remain intact");
    assert.match(await readFile(join(backupPath2, "SKILL.md"), "utf8"), /User v2 custom skill/, "Second backup must preserve v2");

    // 2c. Backup failure (backupsRoot chmod 0500) -> aborts overwrite, keeps 3rd custom original & both prior backups intact, reports failure!
    await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nUser v3 custom skill\n", "utf8");
    await chmod(backupsRoot, 0o500);
    await evaluate('window.AlibaiDesktopUI.closeOverlay()');
    await waitFor('!document.querySelector(".al-desktop-overlay")');
    await evaluate('void window.AlibaiDesktopUI.openOnboarding()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-resolve-conflict="shared"]\'))');
    await evaluate('document.querySelector(\'[data-resolve-conflict="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-conflict-replace="shared"]\'))');
    await evaluate('document.querySelector(\'[data-ob-conflict-replace="shared"]\').click()');
    await waitFor('!document.querySelector(\'[data-ob-conflict-sheet="shared"]\') && document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled === true');
    assert.match(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /User v3 custom skill/, "Original must stay untouched when backup fails");
    assert.match(await readFile(join(backupPath1, "SKILL.md"), "utf8"), /User v1 custom skill/);
    assert.match(await readFile(join(backupPath2, "SKILL.md"), "utf8"), /User v2 custom skill/);
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);

    // Restore backupsRoot & resolve conflict cleanly so shared is up_to_date for Part 2d (Re-detect preservation + row installing spinner)
    await chmod(backupsRoot, 0o700);
    await evaluate('document.querySelector(\'[data-resolve-conflict="shared"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-conflict-replace="shared"]\'))');
    await evaluate('document.querySelector(\'[data-ob-conflict-replace="shared"]\').click()');
    await waitFor('!document.querySelector(\'[data-resolve-conflict="shared"]\') && !document.querySelector("[data-step-jump=\\"4\\"]")?.disabled');

    // 2d. Cursor write failure + manual undetected selection -> row "설치 중" spinner while held -> fail -> Re-detect preserves error, selections, expanded state & retry!
    await chmod(cursorSkillsDir, 0o500);
    await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').click()');
    await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
    await evaluate('document.querySelector(\'input[data-agent-id="muse"]\').click()');
    await evaluate('window.__holdCursorInstall = true');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('typeof window.__releaseCursorInstall === "function"');
    // Recommended check: target row shows spinner + "설치 중" while request is held!
    assert.equal(await evaluate('document.querySelector(\'[data-installing-target="cursor"]\')?.textContent'), "설치 중");
    await evaluate('window.__releaseCursorInstall(); window.__releaseCursorInstall = null;');
    await waitFor('Boolean(document.querySelector(\'[data-retry-agent="cursor"]\'))');

    // Also manually select an undetected agent (qwen) after Cursor failed, then click "다시 감지" BEFORE fixing permissions ->
    // failure, error text, Cursor selection, manual undetected qwen selection, disclosure expanded, and retry MUST all stay intact!
    await evaluate('document.querySelector(\'input[data-agent-id="qwen"]\').click()');
    await evaluate('document.querySelector(\'[data-ob-agents-redetect="true"]\').click()');
    await waitFor('!document.querySelector(\'[data-ob-agents-redetect="true"]\')?.disabled');
    const afterRedetect = await evaluate(`(() => ({
      cursorChecked: document.querySelector('input[data-agent-id="cursor"]')?.checked,
      cursorRetry: Boolean(document.querySelector('[data-retry-agent="cursor"]')),
      cursorErrors: [...document.querySelectorAll(".ob-card .al-row__error")].map((el) => el.textContent),
      qwenChecked: document.querySelector('input[data-agent-id="qwen"]')?.checked,
      ariaExpanded: document.querySelector('[data-ob-undetected-toggle="true"]')?.getAttribute("aria-expanded"),
    }))()`);
    assert.equal(afterRedetect.cursorChecked, true);
    assert.equal(afterRedetect.cursorRetry, true);
    assert.ok(afterRedetect.cursorErrors.some((e) => /EACCES|permission/i.test(e)));
    assert.equal(afterRedetect.qwenChecked, true, "Re-detect must preserve manual undetected selection");
    assert.equal(afterRedetect.ariaExpanded, "true", "Re-detect must preserve expanded disclosure state");

    // Restore cursor permissions and click preserved targeted retry -> succeeds cleanly!
    await chmod(cursorSkillsDir, 0o700);
    await evaluate('document.querySelector(\'[data-retry-agent="cursor"]\').click()');
    await waitFor('!document.querySelector(\'[data-retry-agent="cursor"]\') && document.querySelector(\'input[data-agent-id="cursor"]\')?.closest(".ob-agent-row")?.textContent.includes("설치됨")');
    } finally {
      await chmod(backupsRoot, 0o700).catch(() => {});
      await chmod(cursorSkillsDir, 0o700).catch(() => {});
    }
  }
});

test("Step 3 polish: top spacing, child-group hierarchy, quiet circular i popover (hover/focus/click/Escape/zero-clipping) at 1280x840 & 640x480", { skip: !chromium, timeout: 40000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude", "codex", "cursor", "antigravity"] });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__TAURI__ = {
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
            if (cmd === "set_onboarding_state") return { ok: true };
            if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
            if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
            return {};
          },
        },
        event: { listen: async () => () => {} },
      };
    })();`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] .ob-agent-info-btn")');

  // 1. Top spacing between progress bar and heading, plus child-group hierarchy under toolbar (detected + undetected)
  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  await waitFor('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded") === "true"');

  const layout1280 = await evaluate(`(() => {
    const progress = document.querySelector(".ob-progress").getBoundingClientRect();
    const heading = document.querySelector(".ob-step-heading--fixed");
    const headingRect = heading.getBoundingClientRect();
    const toolbar = document.querySelector(".ob-agents-toolbar").getBoundingClientRect();
    const list = document.querySelector(".ob-agents-list");
    const listRect = list.getBoundingClientRect();
    const listRowRect = list.querySelector(".ob-agent-row").getBoundingClientRect();
    const more = document.querySelector(".ob-agents-more");
    const moreRowRect = more.querySelector(".ob-agent-row").getBoundingClientRect();
    const listStyle = getComputedStyle(list);
    const moreStyle = getComputedStyle(more);
    const infoIds = [...document.querySelectorAll(".ob-agent-info-btn")].map((b) => b.dataset.agentInfo);
    const inlineSubs = [...document.querySelectorAll(".ob-agent-row:not([data-shared-skill-row]) .ob-agent-row__sub")].map((el) => el.textContent);
    const sharedSub = document.querySelector("[data-shared-skill-row] .ob-agent-row__sub")?.textContent || "";
    return {
      headingGap: Math.round(headingRect.top - progress.bottom),
      listIndent: Math.round(listRowRect.left - toolbar.left),
      moreIndent: Math.round(moreRowRect.left - toolbar.left),
      listBorderLeftWidth: parseFloat(listStyle.borderLeftWidth),
      moreBorderLeftWidth: parseFloat(moreStyle.borderLeftWidth),
      infoIds,
      inlineSubs,
      sharedSub,
    };
  })()`);
  assert.ok(layout1280.headingGap >= 10 && layout1280.headingGap <= 20, `expected increased top gap 10-20px, got ${layout1280.headingGap}px`);
  assert.ok(layout1280.listIndent >= 12 && layout1280.listIndent <= 18, `expected detected child indent 12-18px, got ${layout1280.listIndent}px`);
  assert.ok(layout1280.moreIndent >= 12 && layout1280.moreIndent <= 18, `expected undetected child indent 12-18px, got ${layout1280.moreIndent}px`);
  assert.equal(layout1280.listIndent, layout1280.moreIndent, "detected & undetected child groups must share identical hierarchy indentation");
  assert.ok(layout1280.listBorderLeftWidth >= 1 && layout1280.moreBorderLeftWidth >= 1, "both groups must render a soft vertical hierarchy divider");
  assert.ok(layout1280.infoIds.includes("codex") && layout1280.infoIds.includes("cursor") && layout1280.infoIds.includes("kiro"), "rows with path guidance must render i button");
  assert.equal(layout1280.infoIds.includes("claude"), false, "Claude Code (no extra path guidance) must NOT render an empty i button");
  assert.equal(layout1280.infoIds.includes("antigravity"), false, "Antigravity must NOT render an empty i button");
  assert.equal(layout1280.infoIds.includes("cline"), false, "Cline must NOT render an empty i button");
  assert.equal(layout1280.infoIds.includes("hermes"), false, "Hermes Agent must NOT render an empty i button");
  assert.deepEqual(layout1280.inlineSubs, [], "repetitive inline path subtext must be removed from normal individual agent rows");
  assert.match(layout1280.sharedSub, /~\/\.agents\/skills/, "mandatory shared path subtext must stay directly visible");

  // 2. Scroll to bottom -> hover, keyboard focus, and click toggle on an undetected row's `i` button:
  // MUST NOT toggle checkbox, MUST NOT reset scrollTop, MUST NOT lose focus, and tooltip MUST stay 100% inside viewport!
  await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = stage.scrollHeight;
  })()`);
  const beforeScroll = await evaluate('document.querySelector(".ob-stage").scrollTop');
  assert.ok(beforeScroll > 80, `expected scrolled list before i-button test, got ${beforeScroll}`);

  const beforeCursorChecked = await evaluate('document.querySelector(\'input[data-agent-id="muse"]\').checked');
  // Hover test
  await evaluate(`(() => {
    const btn = document.querySelector('button[data-agent-info="muse"]');
    btn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
  })()`);
  const hoverState = await evaluate(`(() => {
    const tip = document.getElementById("al-ob-agent-tooltip");
    const rect = tip.getBoundingClientRect();
    return {
      hidden: tip.hidden,
      text: tip.textContent,
      scrollTop: document.querySelector(".ob-stage").scrollTop,
      inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight && rect.width > 40 && rect.height > 14,
      ariaExpanded: document.querySelector('button[data-agent-info="muse"]').getAttribute("aria-expanded"),
    };
  })()`);
  assert.equal(hoverState.hidden, false, "hover must open tooltip");
  assert.match(hoverState.text, /~\/\.config\/muse\/skills/);
  assert.equal(hoverState.scrollTop, beforeScroll, "hovering i button must NOT reset scrollTop");
  assert.equal(hoverState.inViewport, true, "tooltip at bottom scrolled row must stay completely inside viewport");
  assert.equal(hoverState.ariaExpanded, "true");

  // Keyboard focus + Escape dismiss + Click toggle open/closed (must NEVER toggle row checkbox or lose focus!)
  await evaluate(`(() => {
    const btn = document.querySelector('button[data-agent-info="muse"]');
    btn.focus({ preventScroll: true });
    btn.click();
  })()`);
  const afterClickOpen = await evaluate(`(() => ({
    checked: document.querySelector('input[data-agent-id="muse"]').checked,
    scrollTop: document.querySelector(".ob-stage").scrollTop,
    activeInfo: document.activeElement?.dataset?.agentInfo || null,
    tipHidden: document.getElementById("al-ob-agent-tooltip")?.hidden,
    ariaExpanded: document.querySelector('button[data-agent-info="muse"]').getAttribute("aria-expanded"),
  }))()`);
  assert.equal(afterClickOpen.checked, beforeCursorChecked, "clicking i button must NEVER toggle the row checkbox");
  assert.equal(afterClickOpen.scrollTop, beforeScroll, "clicking i button must NEVER reset scrollTop");
  assert.equal(afterClickOpen.activeInfo, "muse", "clicking i button must preserve keyboard focus on button");
  assert.equal(afterClickOpen.tipHidden, false);
  assert.equal(afterClickOpen.ariaExpanded, "true");

  // Escape dismisses tooltip cleanly while keeping focus on button
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
  assert.equal(await evaluate('document.getElementById("al-ob-agent-tooltip").hidden'), true, "Escape must dismiss tooltip");
  assert.equal(await evaluate('document.activeElement?.dataset?.agentInfo'), "muse", "Escape must keep focus on i button");

  // Click open then click again to toggle closed
  await evaluate('document.querySelector(\'button[data-agent-info="muse"]\').click()');
  assert.equal(await evaluate('document.getElementById("al-ob-agent-tooltip").hidden'), false);
  await evaluate('document.querySelector(\'button[data-agent-info="muse"]\').click()');
  assert.equal(await evaluate('document.getElementById("al-ob-agent-tooltip").hidden'), true, "second click on i button must toggle tooltip closed");
  assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="muse"]\').checked'), beforeCursorChecked);

  // 3. Small window (640x480): verify header & footer stay unclipped, indentation adapts cleanly, and top/bottom tooltips never clip!
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = 0;
    document.querySelector('button[data-agent-info="codex"]').click();
  })()`);
  const smallTop = await evaluate(`(() => {
    const tip = document.getElementById("al-ob-agent-tooltip").getBoundingClientRect();
    const head = document.querySelector(".ob-step-heading--fixed").getBoundingClientRect();
    const footer = document.querySelector(".ob-card-footer").getBoundingClientRect();
    const toolbar = document.querySelector(".ob-agents-toolbar").getBoundingClientRect();
    const row = document.querySelector(".ob-agents-list .ob-agent-row").getBoundingClientRect();
    return {
      tipInViewport: tip.left >= 0 && tip.top >= 0 && tip.right <= window.innerWidth && tip.bottom <= window.innerHeight && tip.width > 40,
      headVisible: head.top >= 0 && head.bottom <= footer.top,
      footerVisible: footer.bottom <= window.innerHeight + 1,
      smallIndent: Math.round(row.left - toolbar.left),
      tipText: document.getElementById("al-ob-agent-tooltip").textContent,
    };
  })()`);
  assert.equal(smallTop.tipInViewport, true, "640x480 tooltip must stay 100% inside viewport");
  assert.equal(smallTop.headVisible, true);
  assert.equal(smallTop.footerVisible, true);
  assert.ok(smallTop.smallIndent >= 10 && smallTop.smallIndent <= 18, `expected adapted small indent 10-18px, got ${smallTop.smallIndent}px`);
  assert.match(smallTop.tipText, /~\/\.agents\/skills/);

  // Bottom row on 640x480 also flips/clamps inside viewport with zero clipping
  await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = stage.scrollHeight;
    document.querySelector('button[data-agent-info="muse"]').click();
  })()`);
  const smallBottomInViewport = await evaluate(`(() => {
    const tip = document.getElementById("al-ob-agent-tooltip").getBoundingClientRect();
    return tip.left >= 0 && tip.top >= 0 && tip.right <= window.innerWidth && tip.bottom <= window.innerHeight && tip.width > 40;
  })()`);
  assert.equal(smallBottomInViewport, true, "640x480 scrolled-bottom tooltip must flip/clamp inside viewport");
});

test("b84c120 cross-review: universal shared gate on all screens + Step 3 re-entry reload lock, and atomic concurrent-save protection", { skip: !chromium, timeout: 40000 }, async (t) => {
  // Part A: Atomic concurrent-save protection in src/skill.ts (isolated HOME & config dir)
  {
    const isoRoot = await mkdtemp(join(tmpdir(), "alibai-concurrent-skill-"));
    const isoHome = join(isoRoot, "home");
    const isoConfig = join(isoRoot, "config");
    await mkdir(isoHome, { recursive: true });
    await mkdir(isoConfig, { recursive: true });
    const prevHome = process.env.HOME;
    const prevCfg = process.env.ALIBAI_CONFIG_DIR;
    process.env.HOME = isoHome;
    process.env.ALIBAI_CONFIG_DIR = isoConfig;
    try {
      const sharedDir = join(isoHome, ".agents", "skills", "alibai");
      const backupsRoot = join(isoConfig, "skill-backups");

      // 1) Explicit shared overwrite (.bak): user saves newer SKILL.md + companion file between backup copy and swap ->
      // MUST abort safely, keep user's latest files intact, NOT mark installed, preserve earlier backup, and succeed cleanly on retry!
      await mkdir(join(sharedDir, "refs"), { recursive: true });
      await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\n---\nUser v1\n", "utf8");
      await writeFile(join(sharedDir, "refs", "guide.txt"), "guide-v1", "utf8");

      // Seed an earlier .bak to prove aborted overwrite never touches earlier backups
      await mkdir(join(backupsRoot, "prior.bak"), { recursive: true });
      await writeFile(join(backupsRoot, "prior.bak", "KEEP.txt"), "prior-backup-intact", "utf8");

      const raceOverwrite = installSkill(undefined, ["shared"], true, {
        backupCustom: true,
        onBeforeSwap: (target) => {
          // Simulate user saving newer edits right between .bak copy and renameSync(target, previous)
          require("node:fs").writeFileSync(join(target, "SKILL.md"), "---\nname: alibai\n---\nUser v2 LATEST SAVE\n", "utf8");
          require("node:fs").writeFileSync(join(target, "refs", "latest-note.txt"), "brand-new-companion", "utf8");
        },
      });
      assert.equal(raceOverwrite.installed.length, 0, "aborted concurrent overwrite MUST NOT report installed");
      assert.equal(raceOverwrite.failed.length, 1, "aborted concurrent overwrite MUST report failure");
      assert.match(raceOverwrite.failed[0].error, /changed during installation/i);
      assert.match(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /User v2 LATEST SAVE/, "latest user SKILL.md must be preserved at target");
      assert.equal(await readFile(join(sharedDir, "refs", "latest-note.txt"), "utf8"), "brand-new-companion", "latest companion file must be preserved at target");
      assert.equal(await readFile(join(backupsRoot, "prior.bak", "KEEP.txt"), "utf8"), "prior-backup-intact", "prior backup must stay untouched");
      assert.equal(inspectSkills().shared.status, "custom", "aborted overwrite must NOT mark shared skill complete");

      // Retry when steady -> succeeds and backs up the LATEST v2 SKILL.md + brand-new companion into .bak!
      const retryOverwrite = installSkill(undefined, ["shared"], true, { backupCustom: true });
      assert.equal(retryOverwrite.failed.length, 0);
      assert.equal(retryOverwrite.installed.length, 1);
      const retryBk = retryOverwrite.installed[0].backupPath;
      assert.ok(retryBk && retryBk.endsWith(".bak"));
      assert.match(await readFile(join(retryBk, "SKILL.md"), "utf8"), /User v2 LATEST SAVE/);
      assert.equal(await readFile(join(retryBk, "refs", "latest-note.txt"), "utf8"), "brand-new-companion");
      assert.equal(inspectSkills().shared.status, "up_to_date");

      // 2) Normal official skill update (force: false on verified outdated official skill):
      // user saves a custom edit + companion file between provenance check and swap ->
      // MUST abort safely, keep user's latest files intact, reclassify as custom (NOT up_to_date), and succeed on explicit retry!
      await rm(sharedDir, { recursive: true, force: true });
      await mkdir(sharedDir, { recursive: true });
      await writeFile(join(sharedDir, "SKILL.md"), "---\nname: alibai\nversion: 0.9.4\n---\nOfficial old skill\n", "utf8");
      const oldOfficialHash = hashSkillDirectory(sharedDir);
      await writeFile(join(isoConfig, "skill-manifest.json"), JSON.stringify({
        entries: { [sharedDir]: { hash: oldOfficialHash, version: "0.9.4", updatedAt: "2026-01-01T00:00:00Z" } },
      }), "utf8");
      assert.equal(inspectSkills().shared.status, "outdated");

      const raceUpdate = installSkill(undefined, ["shared"], false, {
        backupCustom: true,
        onBeforeSwap: (target) => {
          require("node:fs").writeFileSync(join(target, "SKILL.md"), "---\nname: alibai\n---\nEdited during official update\n", "utf8");
          require("node:fs").writeFileSync(join(target, "extra-during-update.txt"), "keep-me", "utf8");
        },
      });
      assert.equal(raceUpdate.installed.length, 0, "aborted official update MUST NOT report installed");
      assert.equal(raceUpdate.failed.length, 1, "aborted official update MUST report failure");
      assert.match(await readFile(join(sharedDir, "SKILL.md"), "utf8"), /Edited during official update/);
      assert.equal(await readFile(join(sharedDir, "extra-during-update.txt"), "utf8"), "keep-me");
      assert.equal(inspectSkills().shared.status, "custom", "concurrently edited skill must now classify as custom, NOT up_to_date");

      // Explicit overwrite retry backs up the user's concurrent edit + companion and completes cleanly
      const retryAfterOfficialRace = installSkill(undefined, ["shared"], true, { backupCustom: true });
      assert.equal(retryAfterOfficialRace.failed.length, 0);
      assert.equal(retryAfterOfficialRace.installed.length, 1);
      assert.match(await readFile(join(retryAfterOfficialRace.installed[0].backupPath, "SKILL.md"), "utf8"), /Edited during official update/);
      assert.equal(await readFile(join(retryAfterOfficialRace.installed[0].backupPath, "extra-during-update.txt"), "utf8"), "keep-me");
      assert.equal(inspectSkills().shared.status, "up_to_date");
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevCfg === undefined) delete process.env.ALIBAI_CONFIG_DIR; else process.env.ALIBAI_CONFIG_DIR = prevCfg;
      await rm(isoRoot, { recursive: true, force: true });
    }
  }

  // Part B: Universal shared-skill forward gate across ALL screens (including Step 2) AND Step 3 re-entry reload lock
  {
    const { root, homeDir, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude"] });
    const loadWaiters = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    });
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__gate = { holdNextSkillsGet: false, releaseSkillsGet: null };
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const href = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (method === "GET" && href.includes("/api/skills") && window.__gate.holdNextSkillsGet) {
            window.__gate.holdNextSkillsGet = false;
            await new Promise((resolve) => { window.__gate.releaseSkillsGet = resolve; });
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
              if (cmd === "set_onboarding_state") return { ok: true };
              if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();`,
    });

    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: `${url}?lang=ko` });
    await loaded;

    // Step 1 -> Step 2: before shared skill is installed, Step 4 and Step 5 MUST be disabled & blocked even from Step 2!
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true, "Step 2 must disable Step 4 before shared install");
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true, "Step 2 must disable Step 5 before shared install");
    await evaluate('document.querySelector("[data-step-jump=\\"4\\"]").click(); document.querySelector("[data-step-jump=\\"5\\"]").click();');
    assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 2, "Step 2 must NOT jump to Step 4/5 before shared install");
    // Back to Step 1 still works!
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');

    // Step 2 -> Step 3 -> install shared -> enters Step 4!
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")');

    // Now delete shared SKILL.md externally AND hold the next GET /api/skills while re-entering Step 3 ->
    // DURING the reload, stale prior success MUST NOT unlock Step 4/5 or Next!
    await rm(join(homeDir, ".agents", "skills", "alibai"), { recursive: true, force: true });
    await evaluate('window.__gate.holdNextSkillsGet = true;');
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('typeof window.__gate.releaseSkillsGet === "function"');
    const duringReload = await evaluate(`(() => ({
      step: window.AlibaiDesktopUI.getState().obStep,
      seg4Disabled: document.querySelector('[data-step-jump="4"]')?.disabled,
      seg5Disabled: document.querySelector('[data-step-jump="5"]')?.disabled,
      nextDisabled: document.querySelector('[data-ob-nav="next"]')?.disabled,
    }))()`);
    assert.equal(duringReload.step, 3);
    assert.equal(duringReload.seg4Disabled, true, "Step 4 segment MUST stay disabled while Step 3 re-entry reload is in flight");
    assert.equal(duringReload.seg5Disabled, true, "Step 5 segment MUST stay disabled while Step 3 re-entry reload is in flight");
    assert.equal(duringReload.nextDisabled, true, "Next CTA MUST stay disabled while Step 3 re-entry reload is in flight");

    // Release reload -> now disk shows shared missing, so Step 4/5 STAY disabled until re-installed!
    await evaluate('window.__gate.releaseSkillsGet(); window.__gate.releaseSkillsGet = null;');
    await waitFor('!document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true, "deleted shared skill must keep Step 4 blocked after reload");
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true, "deleted shared skill must keep Step 5 blocked after reload");

    // Re-install via Next -> succeeds & advances to Step 4; re-enter Step 3 with shared intact -> reload completes -> unlocks Step 4/5!
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")');
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1") && !document.querySelector("[data-step-jump=\\"4\\"]")?.disabled');
    assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), false);
    await evaluate('document.querySelector("[data-step-jump=\\"5\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
    // Normal Back from Step 5 -> Step 4 still works!
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")');
  }
});

test("re-review Fix 1: delayed individual install response never overwrites newer shared conflict/not_installed/in-flight reload state", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, homeDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    desktop: true,
    onboardingCompleted: false,
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") {
      while (loadWaiters.length) loadWaiters.shift()();
    }
  });

  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__race = {
        failNextClaudeInstall: false,
        holdNextInstall: false,
        overrideHeldInstallResult: null,
        releaseHeldInstall: null,
        holdNextSkillsGet: false,
        releaseSkillsGet: null,
      };
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : (input && input.url) || "";
        const method = ((init && init.method) || "GET").toUpperCase();
        if (u.includes("/api/skills/install") && method === "POST") {
          const body = JSON.parse(String(init?.body || "{}"));
          if (window.__race.failNextClaudeInstall && Array.isArray(body.agents) && body.agents.includes("claude")) {
            window.__race.failNextClaudeInstall = false;
            const onlyShared = body.agents.filter((a) => a !== "claude");
            const res = await origFetch(input, { ...init, body: JSON.stringify({ ...body, agents: onlyShared }) });
            const data = await res.json();
            data.failed = [...(data.failed || []), { agent: "claude", error: "Simulated write failure" }];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (window.__race.holdNextInstall) {
            window.__race.holdNextInstall = false;
            let data;
            if (window.__race.overrideHeldInstallResult === "fail-claude") {
              window.__race.overrideHeldInstallResult = null;
              const snapRes = await origFetch("./api/skills", { cache: "no-store", headers: init?.headers });
              const snapshot = await snapRes.json();
              data = { installed: [], failed: [{ agent: "claude", error: "Delayed simulated failure" }], snapshot };
            } else {
              const res = await origFetch(input, init);
              data = await res.json();
            }
            await new Promise((resolve) => { window.__race.releaseHeldInstall = resolve; });
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
        }
        if (u.includes("/api/skills") && !u.includes("/install") && method === "GET" && window.__race.holdNextSkillsGet) {
          window.__race.holdNextSkillsGet = false;
          await new Promise((resolve) => { window.__race.releaseSkillsGet = resolve; });
        }
        return origFetch(input, init);
      };
      window.__TAURI__ = {
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
            if (cmd === "set_onboarding_state") return { ok: true };
            if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
            if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
            return {};
          },
        },
        event: { listen: async () => () => {} },
      };
    })();`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Enter Step 3 -> install shared cleanly while Claude fails so Claude has a targeted Retry button.
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('window.__race.failNextClaudeInstall = true; document.querySelector("[data-ob-nav=\\"next\\"]").click();');
  await waitFor('document.querySelector("[data-retry-agent=\\"claude\\"]")');

  // Scenario 1A: Start individual Claude retry (delayed response carries stale snapshot where shared=up_to_date).
  // While delayed, user modifies shared SKILL.md -> re-enters Step 3 -> fresh reload reports shared=custom (conflict)!
  // Then delayed Claude retry resolves -> MUST NOT overwrite shared conflict or unlock Steps 4/5, while Claude itself updates!
  await evaluate('window.__race.holdNextInstall = true; document.querySelector("[data-retry-agent=\\"claude\\"]").click();');
  await waitFor('typeof window.__race.releaseHeldInstall === "function"');

  await writeFile(join(homeDir, ".agents", "skills", "alibai", "SKILL.md"), "---\nname: alibai\n---\ncustom user edits\n", "utf8");
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-resolve-conflict=\\"shared\\"]")');

  // Release the older delayed individual Claude install response (which still has shared=up_to_date in its JSON snapshot!)
  await evaluate('window.__race.releaseHeldInstall(); window.__race.releaseHeldInstall = null;');
  await waitFor('!document.querySelector("[data-installing-target=\\"claude\\"]") && !document.querySelector("[data-retry-agent=\\"claude\\"]")');

  const after1A = await evaluate(`(() => ({
    hasSharedConflictBtn: Boolean(document.querySelector('[data-resolve-conflict="shared"]')),
    seg4Disabled: document.querySelector('[data-step-jump="4"]')?.disabled,
    seg5Disabled: document.querySelector('[data-step-jump="5"]')?.disabled,
    nextDisabled: document.querySelector('[data-ob-nav="next"]')?.disabled,
    claudeInstalled: Boolean(document.querySelector('input[data-agent-id="claude"]')?.closest('.ob-agent-row')?.querySelector('.ob-agent-state--pass')),
  }))()`);
  assert.equal(after1A.hasSharedConflictBtn, true, "delayed individual install MUST NOT overwrite newer shared conflict");
  assert.equal(after1A.seg4Disabled, true, "Step 4 segment MUST stay blocked while shared is conflicted");
  assert.equal(after1A.seg5Disabled, true, "Step 5 segment MUST stay blocked while shared is conflicted");
  assert.equal(after1A.nextDisabled, true, "Next CTA MUST stay disabled while shared is conflicted");
  assert.equal(after1A.claudeInstalled, true, "Claude's own install result MUST still be reflected");

  // Scenario 1B: Restore clean shared -> remove Claude skill -> start delayed individual Claude install (returning failure + stale shared=up_to_date)
  // -> delete shared externally & start held GET /api/skills -> release delayed Claude install WHILE reload is STILL in flight!
  await evaluate('document.querySelector("[data-resolve-conflict=\\"shared\\"]").click()');
  await waitFor('document.querySelector("[data-ob-conflict-replace=\\"shared\\"]")');
  await evaluate('document.querySelector("[data-ob-conflict-replace=\\"shared\\"]").click()');
  await waitFor('!document.querySelector("[data-resolve-conflict=\\"shared\\"]") && !document.querySelector("[data-step-jump=\\"4\\"]")?.disabled');

  await rm(join(homeDir, ".claude", "skills", "alibai"), { recursive: true, force: true });
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("input[data-agent-id=\\"claude\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  // Ensure Claude is selected, then click Next (shared is already up_to_date so pending = ["claude"] only!)
  await evaluate(`(() => {
    const cb = document.querySelector('input[data-agent-id="claude"]');
    if (!cb.checked) cb.click();
    window.__race.holdNextInstall = true;
    window.__race.overrideHeldInstallResult = "fail-claude";
    document.querySelector('[data-ob-nav="next"]').click();
  })()`);
  await waitFor('typeof window.__race.releaseHeldInstall === "function"');

  // Delete shared on disk & re-enter Step 3 with GET /api/skills held in flight
  await rm(join(homeDir, ".agents", "skills", "alibai"), { recursive: true, force: true });
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('window.__race.holdNextSkillsGet = true; document.querySelector("[data-ob-nav=\\"next\\"]").click();');
  await waitFor('typeof window.__race.releaseSkillsGet === "function"');

  // Resolve delayed individual Claude install WHILE GET /api/skills is STILL in flight!
  await evaluate('window.__race.releaseHeldInstall(); window.__race.releaseHeldInstall = null;');
  await waitFor('document.querySelector("[data-retry-agent=\\"claude\\"]")');

  const whileReloadInFlight = await evaluate(`(() => ({
    seg4Disabled: document.querySelector('[data-step-jump="4"]')?.disabled,
    seg5Disabled: document.querySelector('[data-step-jump="5"]')?.disabled,
    hasContinueAnyway: Boolean(document.querySelector('[data-ob-nav="continue-anyway"]')),
    retrySharedDisabled: document.querySelector('[data-ob-nav="retry-shared"]')?.disabled,
    hasClaudeRetry: Boolean(document.querySelector('[data-retry-agent="claude"]')),
  }))()`);
  assert.equal(whileReloadInFlight.seg4Disabled, true, "Step 4 MUST stay blocked when delayed individual install finishes during in-flight reload");
  assert.equal(whileReloadInFlight.seg5Disabled, true, "Step 5 MUST stay blocked when delayed individual install finishes during in-flight reload");
  assert.equal(whileReloadInFlight.hasContinueAnyway, false, "Continue Anyway MUST NOT appear while reload is in flight");
  assert.equal(whileReloadInFlight.retrySharedDisabled, true, "Footer CTA MUST stay disabled while reload is in flight");
  assert.equal(whileReloadInFlight.hasClaudeRetry, true, "Claude's individual failure & targeted retry MUST still be reflected");

  // Release reload (shared is now not_installed) -> Steps 4 & 5 stay blocked, Retry installs shared+Claude & advances to Step 4!
  await evaluate('window.__race.releaseSkillsGet(); window.__race.releaseSkillsGet = null;');
  await waitFor('Boolean(document.querySelector("[data-ob-nav=\\"retry-shared\\"]")) && !document.querySelector("[data-ob-nav=\\"retry-shared\\"]").disabled');
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"4\\"]")?.disabled'), true);
  assert.equal(await evaluate('document.querySelector("[data-step-jump=\\"5\\"]")?.disabled'), true);
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-nav=\\"continue-anyway\\"]"))'), false);
  await evaluate('document.querySelector("[data-ob-nav=\\"retry-shared\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")');
});

test("re-review Fix 2: open i help popover never blocks real pointer clicks on checkboxes across 1280x840, 640x480, and 2-col undetected grid", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex", "cursor", "antigravity"],
    desktop: true,
    onboardingCompleted: false,
  });

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") {
      while (loadWaiters.length) loadWaiters.shift()();
    }
  });

  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__TAURI__ = {
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_desktop_state") return { appVersion: "0.1.0", desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, onboardingCompleted: false, onboardingSkipped: false, shouldShowOnboarding: true, autoCheckUpdates: true, reduceTransparency: false, pendingSettings: null };
            if (cmd === "set_onboarding_state") return { ok: true };
            if (cmd === "get_cli_status") return { status: "installed_bundled", linkPath: "/tmp/bin/alibai", targetPath: "/app/sidecar", bundledPath: "/app/sidecar", bundledVersion: "0.10.0", pathConflict: false, canReplaceDirectly: true, isLegacyOutdated: false, manualInstallCommand: "", npmUninstallCommand: "npm uninstall -g alibai" };
            if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
            return {};
          },
        },
        event: { listen: async () => () => {} },
      };
    })();`,
  });

  const realClickSelector = async (selector) => {
    const pt = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x, y, hitIsTooltip: Boolean(hit && hit.closest('#al-ob-agent-tooltip')), hitTag: hit?.tagName || null };
    })()`);
    assert.ok(pt, `element not found for real click: ${selector}`);
    assert.equal(pt.hitIsTooltip, false, `tooltip MUST NOT intercept pointer hits on ${selector}`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  };

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-step-jump=\\"3\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] .ob-agent-info-btn")');

  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
    if (await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded") === "true"')) {
      await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
    }
    await evaluate('document.querySelector(".ob-stage").scrollTop = 0');

    // 1. 1280x840: Open Cursor's i help via real click -> Cursor checkbox stays unchecked -> real click on Antigravity checkbox toggles it!
    const cursorBefore = await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').checked');
    const antiBefore = await evaluate('document.querySelector(\'input[data-agent-id="antigravity"]\').checked');
    await realClickSelector('button[data-agent-info="cursor"]');
    await waitFor('!document.getElementById("al-ob-agent-tooltip").hidden');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').checked'), cursorBefore, "clicking Cursor i MUST NOT toggle Cursor checkbox");

    await realClickSelector('input[data-agent-id="antigravity"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="antigravity"]\').checked'), !antiBefore, `Antigravity checkbox MUST toggle on real click while Cursor tooltip is open (${theme})`);
    assert.equal(await evaluate('document.getElementById("al-ob-agent-tooltip").hidden'), true, "outside click on Antigravity dismisses tooltip");
    // Restore Antigravity state
    await realClickSelector('input[data-agent-id="antigravity"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="antigravity"]\').checked'), antiBefore);

    // Keyboard focus & Escape dismiss still work
    await evaluate('document.querySelector(\'button[data-agent-info="codex"]\').focus()');
    await waitFor('!document.getElementById("al-ob-agent-tooltip").hidden');
    await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await waitFor('document.getElementById("al-ob-agent-tooltip").hidden');

    // 2. 640x480: Open Codex's i help (visually over lower row) -> zero clipping + real click on Cursor checkbox toggles it!
    await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
    await evaluate('document.querySelector(".ob-stage").scrollTop = 0');
    await realClickSelector('button[data-agent-info="codex"]');
    await waitFor('!document.getElementById("al-ob-agent-tooltip").hidden');
    const tip640 = await evaluate(`(() => {
      const r = document.getElementById("al-ob-agent-tooltip").getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    assert.ok(tip640.left >= 0 && tip640.top >= 0 && tip640.right <= tip640.vw && tip640.bottom <= tip640.vh, "640x480 tooltip must stay within viewport");
    await realClickSelector('input[data-agent-id="cursor"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').checked'), !cursorBefore, `640x480 Cursor checkbox MUST toggle via real click while Codex tooltip is open (${theme})`);
    await realClickSelector('input[data-agent-id="cursor"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="cursor"]\').checked'), cursorBefore);

    // 3. Expanded 2-column undetected grid (1280x840): left & right column lower checkboxes remain clickable with scrollTop preserved!
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
    await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
    await waitFor('document.querySelector(\'[data-ob-undetected-toggle="true"]\')?.getAttribute("aria-expanded") === "true"');
    await evaluate('document.querySelector(".ob-stage").scrollTop = 180');
    const scrollBefore = await evaluate('document.querySelector(".ob-stage").scrollTop');

    // Left column: OpenCode i -> real click Gemini CLI checkbox below
    const geminiBefore = await evaluate('document.querySelector(\'input[data-agent-id="gemini"]\').checked');
    await realClickSelector('button[data-agent-info="opencode"]');
    await waitFor('!document.getElementById("al-ob-agent-tooltip").hidden');
    await realClickSelector('input[data-agent-id="gemini"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="gemini"]\').checked'), !geminiBefore, `2-col left column checkbox MUST toggle (${theme})`);
    assert.equal(await evaluate('document.querySelector(".ob-stage").scrollTop'), scrollBefore, "scrollTop MUST be preserved on left-col toggle");
    await realClickSelector('input[data-agent-id="gemini"]');

    // Right column: GitHub Copilot CLI i -> real click Cline checkbox below
    const clineBefore = await evaluate('document.querySelector(\'input[data-agent-id="cline"]\').checked');
    await realClickSelector('button[data-agent-info="copilot"]');
    await waitFor('!document.getElementById("al-ob-agent-tooltip").hidden');
    await realClickSelector('input[data-agent-id="cline"]');
    assert.equal(await evaluate('document.querySelector(\'input[data-agent-id="cline"]\').checked'), !clineBefore, `2-col right column checkbox MUST toggle (${theme})`);
    assert.equal(await evaluate('document.querySelector(".ob-stage").scrollTop'), scrollBefore, "scrollTop MUST be preserved on right-col toggle");
    await realClickSelector('input[data-agent-id="cline"]');
  }
});

test("Step 4 redesign: read-only reuse, mode switching, App/Web default isolation, collision cancel/overwrite, custom width, save error retry, and skip", { skip: !chromium, timeout: 60000 }, async (t) => {
  const originalConfig = {
    presets: {
      AppOnly: {
        targets: [{ id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2" }],
        web: { widths: [375] },
      },
      WebOnly: {
        targets: [],
        web: { widths: [1440] },
      },
      Secondary: {
        targets: [{ id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2" }],
        web: { widths: [768, 1280] },
      },
    },
    defaultPresets: { app: "AppOnly", web: "WebOnly" },
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: originalConfig,
  });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__putDeviceRequests = [];
        window.__failNextDevicePut = false;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (reqUrl.includes("/api/devices") && method === "GET") {
            const res = await origFetch(input, init);
            const data = await res.json();
            data.targets = [
              { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2", kind: "simulator", booted: true, available: true },
              { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android 15 (API 35)", kind: "android-emulator", booted: false, available: true },
              { id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
            ];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (reqUrl.includes("/api/devices") && method === "PUT") {
            const body = init?.body ? JSON.parse(init.body) : null;
            window.__putDeviceRequests.push(body);
            if (window.__failNextDevicePut) {
              window.__failNextDevicePut = false;
              return new Response("Simulated disk full error", { status: 500, headers: { "Content-Type": "text/plain" } });
            }
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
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

  // Enter Step 4 via Step 2 -> Step 3 -> Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="AppOnly"]\')?.checked === true');

  // 1. Reuse list: NO top <select>, accurate ordering/badges, mode round-trip + read-only continuation = ZERO PUT requests!
  const reuseInfo = await evaluate(`({
    hasSelect: Boolean(document.querySelector(".ob-card[data-step=\\"4\\"] select")),
    nextLabel: document.querySelector("[data-ob-nav=\\"next\\"]")?.textContent?.trim(),
    order: Array.from(document.querySelectorAll("[data-ob-preset-card]")).map((el) => el.dataset.obPresetCard),
    hasRoleRadioGroup: Boolean(document.querySelector('.ob-preset-list[role="radiogroup"]')),
  })`);
  assert.equal(reuseInfo.hasSelect, false);
  assert.equal(reuseInfo.nextLabel, "이 프리셋으로 계속");
  assert.deepEqual(reuseInfo.order, ["AppOnly", "WebOnly", "Secondary"]);
  assert.equal(reuseInfo.hasRoleRadioGroup, true);

  // Switch reuse -> create -> back to reuse -> pick Secondary -> continue to Step 5 (ZERO PUTs!)
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-back="true"]\'))');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\')?.getAttribute("aria-checked")'), "false");
  await evaluate('document.querySelector(\'[data-ob-preset-back="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="Secondary"]\')?.checked === true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  assert.equal(await evaluate('window.__putDeviceRequests.length'), 0, "Reuse flow MUST perform ZERO PUT /api/devices calls");
  assert.match(await evaluate('document.querySelector(".ob-prompt-text").textContent'), /Secondary/);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")), originalConfig);

  // 2. Safe collision protection on non-default "Secondary": decline preserves original; explicit confirm overwrites without mutating defaults!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "Secondary";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-overwrite-banner="true"]\'))');
  // Decline overwrite -> zero writes, original Secondary preserved
  await evaluate('document.querySelector(\'[data-ob-overwrite-cancel="true"]\').click()');
  await waitFor('!document.querySelector(\'[data-ob-overwrite-banner="true"]\')');
  assert.equal(await evaluate('window.__putDeviceRequests.length'), 0);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets.Secondary, originalConfig.presets.Secondary);

  // Confirm overwrite -> overwrites Secondary while keeping AppOnly/WebOnly defaults intact
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-overwrite-confirm="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-overwrite-confirm="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterOverwrite = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterOverwrite.presets.Secondary.web.widths, [375, 1440]);
  assert.equal(afterOverwrite.defaultPresets.app, "AppOnly");
  assert.equal(afterOverwrite.defaultPresets.web, "WebOnly");

  // 3. Default protection: new preset with switch OFF leaves App & Web defaults untouched!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  assert.equal(await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\')?.getAttribute("aria-checked")'), "false");
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "NoDefaultChange";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterNoDefault = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.ok(afterNoDefault.presets.NoDefaultChange);
  assert.equal(afterNoDefault.defaultPresets.app, "AppOnly");
  assert.equal(afterNoDefault.defaultPresets.web, "WebOnly");

  // 4. Separate App-only default opt-in: turn default switch ON, uncheck Web scope -> ONLY App default updates!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "NewAppDef";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked === false && document.querySelector(\'input[data-ob-default-scope="app"]\')?.checked === true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterAppDef = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(afterAppDef.defaultPresets.app, "NewAppDef");
  assert.equal(afterAppDef.defaultPresets.web, "WebOnly", "Opting into App default MUST NOT overwrite Web default");

  // 5. Web-only preset + custom width validation/Enter + Web-only default opt-in + Save error & clean Retry!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-device-key="ios:id:sim-ios-1"]\'))');
  // Uncheck iPhone so preset is web-only
  await evaluate('document.querySelector(\'[data-device-key="ios:id:sim-ios-1"]\').click()');
  await waitFor('document.querySelector(\'[data-device-key="ios:id:sim-ios-1"]\')?.checked === false');
  // Open "+ 직접 입력", try invalid width 100 -> error shown, then enter 900 + Enter -> 900px pill added & pressed!
  await evaluate('document.querySelector(\'[data-ob-custom-width-open="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-custom-width"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-custom-width");
    inp.value = "100";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('[data-ob-custom-width-add="true"]').click();
  })()`);
  await waitFor('document.querySelector(".ob-step4-error")?.textContent.includes("240")');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-custom-width");
    inp.value = "900";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await waitFor('document.querySelector(\'[data-web-width="900"]\')?.getAttribute("aria-pressed") === "true"');
  await evaluate(`(() => {
    const input = document.getElementById("al-ob-preset-name");
    input.value = "NewWebDef";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  // Turn default switch ON -> app scope MUST be disabled/unchecked (web-only preset!), ONLY web scope checked!
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="app"]\')?.disabled === true && document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked === true');

  // Inject save failure -> stay on Step 4 with error alert & preserved inputs/selections -> retry succeeds!
  await evaluate('window.__failNextDevicePut = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".al-banner--fail[role=\\"alert\\"]")?.textContent.includes("Simulated disk full error")');
  assert.equal(await evaluate('window.AlibaiDesktopUI.getState().obStep'), 4);
  assert.equal(await evaluate('document.getElementById("al-ob-preset-name")?.value'), "NewWebDef");
  assert.equal(await evaluate('document.querySelector(\'[data-web-width="900"]\')?.getAttribute("aria-pressed")'), "true");
  assert.equal(await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked'), true);

  // Retry cleanly!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterWebDef = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterWebDef.presets.NewWebDef, { targets: [], web: { widths: [375, 900, 1440] } });
  assert.equal(afterWebDef.defaultPresets.app, "NewAppDef", "Web-only default opt-in MUST NOT overwrite App default");
  assert.equal(afterWebDef.defaultPresets.web, "NewWebDef");

  // 6. Skip ("나중에 설정") from Step 4 reuse list -> advances to Step 5 without preset tag & zero extra PUTs!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-nav="skip"]\')) && !document.querySelector(\'[data-ob-nav="skip"]\').disabled');
  const putsBeforeSkip = await evaluate('window.__putDeviceRequests.length');
  await evaluate('document.querySelector("[data-ob-nav=\\"skip\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  assert.equal(await evaluate('window.__putDeviceRequests.length'), putsBeforeSkip);
  assert.equal(await evaluate('Boolean(document.querySelector(".ob-composer .al-tag"))'), false);
});

test("Step 4 redesign: keyboard accessibility (radiogroup Arrow, pills, custom Escape/Enter) and zero-clipping layout across 1280x840, 850x556, and 640x480 (Light & Dark)", { skip: !chromium, timeout: 50000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: {
      presets: {
        "기본 검수": {
          targets: [
            { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2" },
            { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android 15 (API 35)" },
          ],
          web: { widths: [375, 1440] },
        },
        "태블릿 확인": {
          targets: [
            { id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2" },
          ],
          web: { widths: [768, 1280] },
        },
      },
      defaultPreset: "기본 검수",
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
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          if (reqUrl.includes("/api/devices") && (!init?.method || init.method === "GET")) {
            const res = await origFetch(input, init);
            const data = await res.json();
            data.targets = [
              { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2", kind: "simulator", booted: true, available: true },
              { id: "sim-ios-se", platform: "ios", formFactor: "small-phone", device: "iPhone SE (3rd gen)", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
              { id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
              { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android 15 (API 35)", kind: "android-emulator", booted: false, available: true },
            ];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Reach Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="기본 검수"]\')?.checked === true');

  // 1. Keyboard ArrowDown in radiogroup moves selection & preserves focus
  await evaluate('document.querySelector(\'input[data-ob-reuse-preset="기본 검수"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="태블릿 확인"]\')?.checked === true');
  assert.equal(await evaluate('document.activeElement?.dataset?.obReusePreset'), "태블릿 확인", "ArrowDown MUST keep focus on newly selected radio");

  // 2. Keyboard Escape from "+ 직접 입력" returns focus to "+ 직접 입력" pill
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-custom-width-open="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-custom-width-open="true"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor('document.activeElement?.id === "al-ob-custom-width"');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor('document.activeElement?.dataset?.obCustomWidthOpen === "true"');

  // 3. Layout geometry & zero-clipping across 1280x840, 850x556, and 640x480 in Light & Dark for BOTH create and reuse modes
  const viewports = [
    { width: 1280, height: 840, expectTwoCol: true },
    { width: 850, height: 556, expectTwoCol: true },
    { width: 640, height: 480, expectTwoCol: false },
  ];
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const vp of viewports) {
      await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: false });
      for (const mode of ["create", "reuse"]) {
        if (mode === "reuse") {
          await evaluate('document.querySelector(\'[data-ob-preset-back="true"]\')?.click()');
          await waitFor('document.querySelector(".ob-stage")?.dataset?.obStep4Mode === "reuse"');
        } else {
          await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\')?.click()');
          await waitFor('document.querySelector(".ob-stage")?.dataset?.obStep4Mode === "create"');
        }
        const m = await evaluate(`(() => {
          const card = document.querySelector(".ob-card[data-step=\\"4\\"]");
          const stage = card.querySelector(".ob-stage");
          const head = card.querySelector("[data-ob-fixed-header=\\"true\\"]");
          const foot = card.querySelector(".ob-card-footer");
          const next = card.querySelector("[data-ob-nav=\\"next\\"]");
          const split = card.querySelector(".ob-step4-split");
          const groups = split ? Array.from(split.children).map((g) => g.getBoundingClientRect()) : [];
          const cr = card.getBoundingClientRect();
          const hr = head.getBoundingClientRect();
          const fr = foot.getBoundingClientRect();
          const nr = next.getBoundingClientRect();
          return {
            vw: window.innerWidth, vh: window.innerHeight,
            cardInView: cr.left >= 0 && cr.top >= 0 && cr.right <= window.innerWidth + 1 && cr.bottom <= window.innerHeight + 1,
            headAboveFoot: hr.bottom <= fr.top,
            ctaVisible: nr.right <= cr.right + 1 && nr.bottom <= cr.bottom + 1 && nr.width > 40 && nr.height >= 34,
            horizOverflow: stage.scrollWidth > stage.clientWidth + 1,
            twoCol: groups.length === 2 ? Math.abs(groups[0].top - groups[1].top) < 8 && groups[1].left > groups[0].right - 2 : null,
          };
        })()`);
        assert.equal(m.cardInView, true, `card in view (${theme} ${vp.width}x${vp.height} ${mode})`);
        assert.equal(m.headAboveFoot, true, `fixed header above footer (${theme} ${vp.width}x${vp.height} ${mode})`);
        assert.equal(m.ctaVisible, true, `primary CTA visible (${theme} ${vp.width}x${vp.height} ${mode})`);
        assert.equal(m.horizOverflow, false, `zero horizontal overflow (${theme} ${vp.width}x${vp.height} ${mode})`);
        if (mode === "create") {
          assert.equal(m.twoCol, vp.expectTwoCol, `split columns match breakpoint (${theme} ${vp.width}x${vp.height})`);
        }
      }
    }
  }
});

test("PR #105 Fix #1 & #2: partial-success retry sends 0 preset writes (and detects external modify/delete), and out-of-scope collisions are blocked in both directions", { skip: !chromium, timeout: 60000 }, async (t) => {
  const initialConfig = {
    presets: {
      AppOnly: {
        targets: [{ id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2" }],
        web: { widths: [375] },
      },
      WebOnly: {
        targets: [],
        web: { widths: [1440] },
      },
    },
    defaultPresets: { app: "AppOnly", web: "WebOnly" },
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: initialConfig,
  });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__putLog = [];
        window.__failNextSetDefault = false;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (reqUrl.includes("/api/devices") && method === "GET") {
            const res = await origFetch(input, init);
            const data = await res.json();
            data.targets = [
              { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2", kind: "simulator", booted: true, available: true },
              { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android API 35", kind: "android-emulator", booted: false, available: true },
            ];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (reqUrl.includes("/api/devices") && method === "PUT") {
            const body = init?.body ? JSON.parse(init.body) : null;
            window.__putLog.push(body);
            if (body?.action === "set-default" && window.__failNextSetDefault) {
              window.__failNextSetDefault = false;
              return new Response("Simulated set-default failure", { status: 500, headers: { "Content-Type": "text/plain" } });
            }
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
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

  // Reach Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');

  // ── Fix #2: Bidirectional out-of-scope collision protection ──
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');

  // Direction A (App-only -> WebOnly): uncheck 375px & 1440px (mobile-only), enter "WebOnly" -> BLOCKED, 0 PUTs!
  await evaluate('document.querySelector(\'[data-web-width="375"]\').click()');
  await evaluate('document.querySelector(\'[data-web-width="1440"]\').click()');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "WebOnly";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-overwrite-blocked]")?.dataset?.obOverwriteBlocked === "web"');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false);
  assert.equal(await evaluate('window.__putLog.length'), 0);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")), initialConfig);

  // Direction B (Web-only -> AppOnly): re-check 375px & uncheck iPhone (web-only), enter "AppOnly" -> BLOCKED, 0 PUTs!
  await evaluate('document.querySelector(\'[data-web-width="375"]\').click()');
  await evaluate('document.querySelector(\'[data-device-key="ios:id:sim-ios-1"]\').click()');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "AppOnly";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-overwrite-blocked]")?.dataset?.obOverwriteBlocked === "app"');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false);
  assert.equal(await evaluate('window.__putLog.length'), 0);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")), initialConfig);

  // Clicking "기존 프리셋 사용" returns to reuse list with AppOnly selected & continues with 0 writes!
  await evaluate('document.querySelector(\'[data-ob-overwrite-use-existing="true"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-reuse-preset="AppOnly"]\')?.checked === true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  assert.equal(await evaluate('window.__putLog.length'), 0);

  // ── Fix #1A: Partial-success retry sends 0 preset writes and ONLY retries failed set-default ──
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "PartialApp";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked === false');

  // Fail ONLY the set-default call; save succeeds!
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');
  const firstAttemptPuts = await evaluate('window.__putLog');
  assert.deepEqual(firstAttemptPuts.map((p) => p.action), ["save", "set-default"]);

  // Retry WITHOUT editing draft -> MUST send 0 "save" PUTs and ONLY "set-default"!
  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const retryPuts = await evaluate('window.__putLog');
  assert.deepEqual(retryPuts.map((p) => p.action), ["set-default"], "Partial-success retry MUST NOT re-save preset");
  assert.equal(retryPuts[0].screen, "app");
  const afterPartialRetry = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(afterPartialRetry.defaultPresets.app, "PartialApp");
  assert.equal(afterPartialRetry.defaultPresets.web, "WebOnly");

  // ── Fix #1B: Partial-success retry detects external MODIFY and external DELETE without reverting/recreating! ──
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "ExtModPreset";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  // External process modifies ExtModPreset on disk!
  const cfgBeforeMod = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  cfgBeforeMod.presets.ExtModPreset.web.widths = [1024];
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgBeforeMod, null, 2));

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("다른 곳에서 변경")');
  assert.equal(await evaluate('window.__putLog.length'), 0, "External modification MUST abort retry with 0 PUTs");
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets.ExtModPreset.web.widths, [1024], "External modification MUST NOT be reverted");

  // External DELETE case
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "ExtDelPreset";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  // External process deletes ExtDelPreset from disk!
  const cfgBeforeDel = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  delete cfgBeforeDel.presets.ExtDelPreset;
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgBeforeDel, null, 2));

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("다른 곳에서 삭제")');
  assert.equal(await evaluate('window.__putLog.length'), 0, "External deletion MUST abort retry with 0 PUTs");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "ExtDelPreset"), false, "External deletion MUST NOT be recreated");
});

test("PR #105 Fix #3 & #4: preserves initial auto-selected draft across save failure, Step 3 round-trip, and rescan with accurate offline status; 640x480 scrolled save error stays directly above Save CTA (Light & Dark)", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
  });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__devicePhase = "initial";
        window.__failNextPut = false;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (reqUrl.includes("/api/devices") && method === "GET") {
            const res = await origFetch(input, init);
            const data = await res.json();
            if (window.__devicePhase === "initial") {
              data.targets = [
                { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2", kind: "simulator", booted: true, available: true },
                { id: "sim-ios-se", platform: "ios", formFactor: "small-phone", device: "iPhone SE (3rd gen)", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
                { id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
              ];
            } else {
              // Original iPhone 17 Pro disconnected; Pixel 9 (booted) appeared!
              data.targets = [
                { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android API 35", kind: "android-emulator", booted: true, available: true },
                { id: "sim-ios-se", platform: "ios", formFactor: "small-phone", device: "iPhone SE (3rd gen)", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
                { id: "sim-ipad-1", platform: "ios", formFactor: "tablet", device: "iPad Air 11-inch", os: "iOS 27.2", kind: "simulator", booted: false, available: true },
              ];
            }
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (reqUrl.includes("/api/devices") && method === "PUT" && window.__failNextPut) {
            window.__failNextPut = false;
            return new Response("Simulated network/disk error", { status: 500, headers: { "Content-Type": "text/plain" } });
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  // Reach Step 4 (0 presets -> initial auto-selected draft: iPhone 17 Pro + 375/1440px + "기본 검수")
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(\'input[data-device-key="ios:id:sim-ios-1"]\')?.checked === true');

  // ── Fix #4: 640x480 scrolled-to-bottom save error appears directly above bottom Save CTA in BOTH Light & Dark! ──
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    await evaluate('(() => { const s = document.querySelector(".ob-stage"); s.scrollTop = s.scrollHeight; })()');
    await evaluate('window.__failNextPut = true');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated network/disk error")');
    const geom = await evaluate(`(() => {
      const stage = document.querySelector(".ob-stage");
      const slot = document.querySelector("[data-ob-step4-footer-alerts=\\"true\\"]");
      const alert = document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]");
      const nextBtn = document.querySelector("[data-ob-nav=\\"next\\"]");
      const card = document.querySelector(".ob-card[data-step=\\"4\\"]");
      const ar = alert.getBoundingClientRect();
      const nr = nextBtn.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      return {
        outsideStage: !stage.contains(alert) && Boolean(slot && slot.contains(alert)),
        alertTop: ar.top,
        alertBottom: ar.bottom,
        nextTop: nr.top,
        nextBottom: nr.bottom,
        cardBottom: cr.bottom,
        vh: window.innerHeight,
        nameVal: document.getElementById("al-ob-preset-name")?.value,
        iosChecked: document.querySelector('input[data-device-key="ios:id:sim-ios-1"]')?.checked,
      };
    })()`);
    assert.equal(geom.outsideStage, true, `Error alert MUST live outside scrolling .ob-stage (${theme})`);
    assert.ok(geom.alertTop >= 0, `Error alert top must be visible in 640x480 viewport (${theme})`);
    assert.ok(geom.alertBottom <= geom.nextTop + 2, `Error alert must sit directly above bottom Save CTA with zero overlap (${theme})`);
    assert.ok(geom.nextBottom <= geom.vh + 1 && geom.nextBottom <= geom.cardBottom + 1, `Save CTA must remain unclipped in 640x480 (${theme})`);
    assert.equal(geom.nameVal, "기본 검수");
    assert.equal(geom.iosChecked, true);
  }

  // ── Fix #3: Preserve untouched initial auto-selected draft across Step 3 round-trip & rescan with accurate offline status! ──
  // Go back to Step 3 while iPhone 17 Pro disconnects & Pixel 9 (booted) appears
  await evaluate('window.__devicePhase = "disconnected"');
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"4\\"] h1")?.textContent === "테스트 기기" && !document.querySelector("[data-ob-nav=\\"skip\\"]")?.disabled');

  // Also trigger "다시 검색" (rescan)
  await evaluate('document.querySelector(\'[data-ob-devices-rescan="true"]\').click()');
  await waitFor('!document.querySelector(\'[data-ob-devices-rescan="true"]\')?.disabled');

  const preserved = await evaluate(`({
    name: document.getElementById("al-ob-preset-name")?.value,
    iosChecked: document.querySelector('input[data-device-key="ios:id:sim-ios-1"]')?.checked,
    pixelChecked: document.querySelector('input[data-device-key="android:id:avd-android-1"]')?.checked,
    offlineRowText: document.querySelector('[data-device-offline="true"]')?.textContent ?? "",
    hasOfflineBadge: Boolean(document.querySelector('[data-device-offline="true"] .ob-step4-offline-badge')),
    w375: document.querySelector('[data-web-width="375"]')?.getAttribute("aria-pressed"),
    w1440: document.querySelector('[data-web-width="1440"]')?.getAttribute("aria-pressed"),
  })`);
  assert.equal(preserved.name, "기본 검수");
  assert.equal(preserved.iosChecked, true, "Initial auto-selected iPhone 17 Pro MUST stay selected across Step 3 round-trip and rescan");
  assert.equal(preserved.pixelChecked, false, "Newly discovered Pixel 9 MUST NOT silently replace initial selection");
  assert.equal(preserved.hasOfflineBadge, true, "Disconnected selected device MUST show offline status badge");
  assert.match(preserved.offlineRowText, /iPhone 17 Pro/);
  assert.match(preserved.offlineRowText, /연결 안 됨/);
  assert.equal(preserved.w375, "true");
  assert.equal(preserved.w1440, "true");

  // Clean keyboard retry via Enter on bottom Save CTA succeeds and persists exact iPhone 17 Pro target!
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const savedCfg = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(savedCfg.presets["기본 검수"].targets.map((d) => d.id), ["sim-ios-1"]);
  assert.deepEqual(savedCfg.presets["기본 검수"].web.widths, [375, 1440]);
});

test("PR #105 Re-Review Fix #1 & #2: persistent external-delete guard across repeated Save clicks and single-scope differing opposite-scope overwrite protection in both directions", { skip: !chromium, timeout: 60000 }, async (t) => {
  const iphone = { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2" };
  const initialConfig = {
    presets: {
      BothApp: {
        targets: [iphone],
        web: { widths: [375, 1280] },
      },
      BothWeb: {
        targets: [iphone],
        web: { widths: [375, 1440] },
      },
    },
    defaultPresets: { app: "BothApp", web: "BothWeb" },
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: initialConfig,
  });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__putLog = [];
        window.__failNextSetDefault = false;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (reqUrl.includes("/api/devices") && method === "GET") {
            const res = await origFetch(input, init);
            const data = await res.json();
            data.targets = [
              { id: "sim-ios-1", platform: "ios", formFactor: "large-phone", device: "iPhone 17 Pro", os: "iOS 27.2", kind: "simulator", booted: true, available: true },
              { id: "avd-android-1", platform: "android", formFactor: "large-phone", device: "Pixel 9", os: "Android API 35", kind: "android-emulator", booted: false, available: true },
            ];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (reqUrl.includes("/api/devices") && method === "PUT") {
            const body = init?.body ? JSON.parse(init.body) : null;
            window.__putLog.push(body);
            if (body?.action === "set-default" && window.__failNextSetDefault) {
              window.__failNextSetDefault = false;
              return new Response("Simulated set-default failure", { status: 500, headers: { "Content-Type": "text/plain" } });
            }
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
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

  // Reach Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');

  // ── Re-Review Fix #1: Persistent external-delete guard across 3 repeated Save clicks -> 0 writes! ──
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "GuardDelPreset";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked === false');

  // Save succeeds, set-default fails
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  // External process deletes GuardDelPreset
  const cfgDel1 = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  delete cfgDel1.presets.GuardDelPreset;
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgDel1, null, 2));

  // Click "저장하고 다음" 3 times with unchanged draft -> MUST be 0 PUTs across all 3 clicks and alert stays visible!
  await evaluate('window.__putLog = []');
  for (let clickIdx = 1; clickIdx <= 3; clickIdx++) {
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]")) && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
    assert.equal(await evaluate('window.__putLog.length'), 0, `Click #${clickIdx} after external delete MUST perform 0 PUTs`);
    assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "GuardDelPreset"), false, `Click #${clickIdx} MUST NOT recreate deleted preset`);
  }

  // Clicking "다른 이름 입력" without changing the name still keeps the guard active (0 PUTs on next click)!
  await evaluate('document.querySelector(\'[data-ob-external-delete-rename="true"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0, "Rename button without changing name MUST still block with 0 PUTs");

  // Explicitly clicking "새 프리셋으로 다시 저장" opts into a fresh save cleanly!
  await evaluate('document.querySelector(\'[data-ob-external-delete-recreate="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const recreatePuts = await evaluate('window.__putLog');
  assert.deepEqual(recreatePuts.map((p) => p.action), ["save", "set-default"]);
  const afterRecreate = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(Object.hasOwn(afterRecreate.presets, "GuardDelPreset"), true);
  assert.equal(afterRecreate.defaultPresets.app, "GuardDelPreset");
  assert.equal(afterRecreate.defaultPresets.web, "BothWeb");

  // Also verify renaming to a DIFFERENT name after external delete clears guard & saves cleanly under the new name!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "GuardRenameDel";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  const cfgDel2 = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  delete cfgDel2.presets.GuardRenameDel;
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgDel2, null, 2));

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0);

  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "RenamedFresh";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor('!document.querySelector("[data-ob-external-deleted=\\"true\\"]")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterRenameSave = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(Object.hasOwn(afterRenameSave.presets, "GuardRenameDel"), false);
  assert.equal(Object.hasOwn(afterRenameSave.presets, "RenamedFresh"), true);

  // Restore initial App default = BothApp, Web default = BothWeb for Fix #2 checks
  afterRenameSave.defaultPresets = { app: "BothApp", web: "BothWeb" };
  await writeFile(join(configDir, "config.json"), JSON.stringify(afterRenameSave, null, 2));

  // ── Re-Review Fix #2: Single-scope default overwrite protects differing opposite-scope values in BOTH directions ──
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');

  // Direction A (App-only default selected, BOTH sides have mobile + web):
  // Existing BothApp has [iPhone 17 Pro] + [375, 1280]. Draft has [iPhone 17 Pro, Pixel 9] + [375, 1440] (differing web widths!).
  await evaluate('document.querySelector(\'input[data-device-key="android:id:avd-android-1"]\').click()');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "BothApp";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="web"]\')?.checked === false');

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-overwrite-blocked]")?.dataset?.obOverwriteBlocked === "web"');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false, "App-only default with differing web widths MUST block overwrite");
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-rename]")) && Boolean(document.querySelector("[data-ob-overwrite-use-existing]"))'), true);
  assert.equal(await evaluate('window.__putLog.length'), 0);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets.BothApp.web.widths, [375, 1280]);

  // Now align web widths to [375, 1280] (identical!) -> explicit overwrite MUST pass safely!
  await evaluate('document.querySelector(\'[data-web-width="1440"]\').click()');
  await evaluate('document.querySelector(\'[data-web-width="1280"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-overwrite-confirm="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-overwrite-confirm="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterDirA = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterDirA.presets.BothApp.targets.map((d) => d.id).sort(), ["avd-android-1", "sim-ios-1"]);
  assert.deepEqual(afterDirA.presets.BothApp.web.widths, [375, 1280]);
  assert.equal(afterDirA.defaultPresets.app, "BothApp");
  assert.equal(afterDirA.defaultPresets.web, "BothWeb");

  // Direction B (Web-only default selected, BOTH sides have mobile + web):
  // Existing BothWeb has [iPhone 17 Pro] + [375, 1440]. Draft has [Pixel 9] + [375, 1280, 1440] (differing mobile targets!).
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate('document.querySelector(\'input[data-device-key="ios:id:sim-ios-1"]\').click()');
  await evaluate('document.querySelector(\'input[data-device-key="android:id:avd-android-1"]\').click()');
  await evaluate('document.querySelector(\'[data-web-width="1280"]\').click()');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "BothWeb";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="app"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="app"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="app"]\')?.checked === false');

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-overwrite-blocked]")?.dataset?.obOverwriteBlocked === "app"');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false, "Web-only default with differing mobile targets MUST block overwrite");
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-rename]")) && Boolean(document.querySelector("[data-ob-overwrite-use-existing]"))'), true);
  assert.equal(await evaluate('window.__putLog.length'), 0);
  assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets.BothWeb.targets.map((d) => d.id), ["sim-ios-1"]);

  // Now align mobile targets to [iPhone 17 Pro] (identical!) -> explicit overwrite MUST pass safely!
  await evaluate('document.querySelector(\'input[data-device-key="android:id:avd-android-1"]\').click()');
  await evaluate('document.querySelector(\'input[data-device-key="ios:id:sim-ios-1"]\').click()');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-overwrite-confirm="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-overwrite-confirm="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterDirB = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(afterDirB.presets.BothWeb.targets.map((d) => d.id), ["sim-ios-1"]);
  assert.deepEqual(afterDirB.presets.BothWeb.web.widths, [375, 1280, 1440]);
  assert.equal(afterDirB.defaultPresets.app, "BothApp");
  assert.equal(afterDirB.defaultPresets.web, "BothWeb");
});

test("PR #105 Boundary Fixes #1 & #2: durable external-delete block survives edit-revert and reuse/Step3 round-trips, and Web-only collision checks full persisted mobile fields (os, device, formFactor)", { skip: !chromium, timeout: 60000 }, async (t) => {
  const existingMobile = {
    id: "sim-ios-1",
    platform: "ios",
    formFactor: "large-phone",
    device: "iPhone 17 Pro",
    os: "iOS 26.4",
  };
  const initialConfig = {
    presets: {
      AppDefault: {
        targets: [existingMobile],
        web: { widths: [375] },
      },
      WebDefaultSameId: {
        targets: [existingMobile],
        web: { widths: [375, 1440] },
      },
    },
    defaultPresets: { app: "AppDefault", web: "WebDefaultSameId" },
  };
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedPresets: initialConfig,
  });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__putLog = [];
        window.__failNextSetDefault = false;
        window.__discoveredMobile = {
          id: "sim-ios-1",
          platform: "ios",
          formFactor: "large-phone",
          device: "iPhone 17 Pro",
          os: "iOS 27.2",
          kind: "simulator",
          booted: true,
          available: true,
        };
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const reqUrl = typeof input === "string" ? input : input?.url || "";
          const method = (init?.method || "GET").toUpperCase();
          if (reqUrl.includes("/api/devices") && method === "GET") {
            const res = await origFetch(input, init);
            const data = await res.json();
            data.targets = [window.__discoveredMobile];
            return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          if (reqUrl.includes("/api/devices") && method === "PUT") {
            const body = init?.body ? JSON.parse(init.body) : null;
            window.__putLog.push(body);
            if (body?.action === "set-default" && window.__failNextSetDefault) {
              window.__failNextSetDefault = false;
              return new Response("Simulated set-default failure", { status: 500, headers: { "Content-Type": "text/plain" } });
            }
          }
          return origFetch(input, init);
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return { appVersion: "0.10.0", shouldShowOnboarding: true, onboardingCompleted: false, onboardingSkipped: false, reduceTransparency: false, desktopSessionToken: ${JSON.stringify(desktopSessionToken)}, pendingSettings: null };
              }
              if (cmd === "get_cli_status") {
                return { status: "installed_bundled", linkPath: "/usr/local/bin/alibai", bundledVersion: "0.10.0", canReplaceDirectly: true, pathConflict: false };
              }
              if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.10.0", autoCheckEnabled: true };
              if (cmd === "set_onboarding_state") return { ok: true };
              return {};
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

  // Reach Step 4
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');

  // ── Boundary Fix #1: Durable external-delete write block (zero bypass paths!) ──
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "DurableDel";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  // External delete of DurableDel
  const cfgDel = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  delete cfgDel.presets.DurableDel;
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgDel, null, 2));

  // First retry detects external delete (0 PUTs)
  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0);

  // Bypass A: Edit name DurableDel -> DurableDel2 (banner hides) -> revert to DurableDel -> click Save -> STILL 0 PUTs & alert reappears!
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "DurableDel2";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await waitFor('!document.querySelector("[data-ob-external-deleted=\\"true\\"]")');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "DurableDel";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0, "Edit-and-revert MUST NOT bypass durable external-delete block");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "DurableDel"), false);

  // Bypass B: Switch to reuse list -> switch back to create -> click Save with DurableDel -> STILL 0 PUTs & alert reappears!
  await evaluate('document.querySelector(\'[data-ob-preset-back="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('document.getElementById("al-ob-preset-name")?.value === "DurableDel"');
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))'), false);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0, "Reuse<->Create round-trip MUST NOT bypass durable external-delete block");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "DurableDel"), false);

  // Bypass C: Step 3 <-> Step 4 round-trip -> click Save -> STILL 0 PUTs & alert reappears!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] [data-ob-nav=\\"next\\"]") && !document.querySelector("[data-ob-nav=\\"next\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.getElementById("al-ob-preset-name")?.value === "DurableDel" && !document.querySelector("[data-ob-nav=\\"skip\\"]")?.disabled');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  assert.equal(await evaluate('window.__putLog.length'), 0, "Step 3<->Step 4 round-trip MUST NOT bypass durable external-delete block");

  // Normal path 1: Explicit affirmative recreate button succeeds cleanly!
  await evaluate('document.querySelector(\'[data-ob-external-delete-recreate="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  assert.deepEqual((await evaluate('window.__putLog')).map((p) => p.action), ["save", "set-default"]);
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "DurableDel"), true);

  // Normal path 2: External delete on DurableDelB -> saving genuinely different name succeeds cleanly!
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "DurableDelB";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="web"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="web"]\').click()');
  await evaluate('window.__putLog = []; window.__failNextSetDefault = true');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-step4-footer-alert=\\"error\\"]")?.textContent.includes("Simulated set-default failure")');

  const cfgDelB = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  delete cfgDelB.presets.DurableDelB;
  await writeFile(join(configDir, "config.json"), JSON.stringify(cfgDelB, null, 2));

  await evaluate('window.__putLog = []');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector("[data-ob-external-deleted=\\"true\\"]"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "GenuinelyDifferent";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const afterDiffName = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.equal(Object.hasOwn(afterDiffName.presets, "DurableDelB"), false);
  assert.equal(Object.hasOwn(afterDiffName.presets, "GenuinelyDifferent"), true);

  // Restore defaults for Boundary Fix #2 checks
  afterDiffName.defaultPresets = { app: "AppDefault", web: "WebDefaultSameId" };
  await writeFile(join(configDir, "config.json"), JSON.stringify(afterDiffName, null, 2));

  // ── Boundary Fix #2: Full persisted mobile target comparison when Web-only default collides with same platform+id ──
  const testWebOnlySameIdCollision = async (discoveredOverride, label) => {
    await evaluate(`window.__discoveredMobile = ${JSON.stringify({ ...existingMobile, kind: "simulator", booted: true, available: true, ...discoveredOverride })}`);
    await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
    await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
    await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
    // Pick WebDefaultSameId, add 1280px, select Web default ONLY (App default OFF)
    await evaluate('document.querySelector(\'[data-web-width="1280"]\').click()');
    await evaluate(`(() => {
      const inp = document.getElementById("al-ob-preset-name");
      inp.value = "WebDefaultSameId";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
    await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="app"]\'))');
    await evaluate('document.querySelector(\'input[data-ob-default-scope="app"]\').click()');
    await waitFor('document.querySelector(\'input[data-ob-default-scope="app"]\')?.checked === false');

    await evaluate('window.__putLog = []');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector("[data-ob-overwrite-blocked]")?.dataset?.obOverwriteBlocked === "app"');
    assert.equal(await evaluate('Boolean(document.querySelector("[data-ob-overwrite-confirm]"))'), false, `${label}: MUST block with NO overwrite button`);
    assert.equal(await evaluate('window.__putLog.length'), 0, `${label}: MUST send 0 PUT writes`);
    assert.deepEqual(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets.WebDefaultSameId.targets, [existingMobile]);
    // Return to reuse so next iteration starts fresh on Step 5/4
    await evaluate('document.querySelector(\'[data-ob-preset-back="true"]\').click()');
    await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\'))');
    await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
    await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  };

  // Case 2A: Same platform+id, different os ("iOS 26.4" -> "iOS 27.2") -> BLOCKED ("app", 0 writes)
  await testWebOnlySameIdCollision({ os: "iOS 27.2" }, "os mismatch");
  // Case 2B: Same platform+id+os, different device name -> BLOCKED ("app", 0 writes)
  await testWebOnlySameIdCollision({ device: "iPhone 17 Pro Max" }, "device name mismatch");
  // Case 2C: Same platform+id+os+device, different formFactor -> BLOCKED ("app", 0 writes)
  await testWebOnlySameIdCollision({ formFactor: "small-phone" }, "formFactor mismatch");

  // Case 2D: ALL persisted mobile fields truly identical -> explicit overwrite confirmation succeeds cleanly!
  await evaluate(`window.__discoveredMobile = ${JSON.stringify({ ...existingMobile, kind: "simulator", booted: true, available: true })}`);
  await evaluate('document.querySelector("[data-ob-nav=\\"back\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-preset-new="true"]\')) && !document.querySelector(\'[data-ob-preset-new="true"]\').disabled');
  await evaluate('document.querySelector(\'[data-ob-preset-new="true"]\').click()');
  await waitFor('Boolean(document.getElementById("al-ob-preset-name"))');
  await evaluate('document.querySelector(\'[data-web-width="1280"]\').click()');
  await evaluate(`(() => {
    const inp = document.getElementById("al-ob-preset-name");
    inp.value = "WebDefaultSameId";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await evaluate('document.querySelector(\'[data-ob-default-switch="true"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-ob-default-scope="app"]\'))');
  await evaluate('document.querySelector(\'input[data-ob-default-scope="app"]\').click()');
  await waitFor('document.querySelector(\'input[data-ob-default-scope="app"]\')?.checked === false');

  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-overwrite-confirm="true"]\'))');
  await evaluate('document.querySelector(\'[data-ob-overwrite-confirm="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"5\\"] h1")?.textContent === "시작하기"');
  const finalCfg = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(finalCfg.presets.WebDefaultSameId.targets, [existingMobile]);
  assert.deepEqual(finalCfg.presets.WebDefaultSameId.web.widths, [375, 1280, 1440]);
  assert.equal(finalCfg.defaultPresets.app, "AppDefault");
  assert.equal(finalCfg.defaultPresets.web, "WebDefaultSameId");
});

test("Item #564 Req 1: CLI privilege UX (neutral notice, single admin button, auth cancel, real failure retry, collapsed terminal disclosure, non-admin, PATH-gated user scope, WCAG AA)", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude"] });
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
  });
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        window.__cli564 = {
          status: "not_installed",
          requiresAdmin: true,
          isAdminUser: true,
          userScopeAvailable: false,
          userScopeLinkPath: null,
          nextOutcome: "auth_canceled",
          calls: [],
        };
        const buildStatus = () => ({
          status: window.__cli564.status,
          linkPath: window.__cli564.status === "installed_bundled" && window.__cli564.installedPath
            ? window.__cli564.installedPath
            : "/usr/local/bin/alibai",
          targetPath: window.__cli564.status === "installed_bundled" ? "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar" : null,
          bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
          bundledVersion: "0.10.0",
          existingPath: null,
          existingVersion: null,
          existingKind: null,
          shadowedPath: null,
          pathConflict: false,
          canReplaceDirectly: true,
          isLegacyOutdated: false,
          requiresAdmin: window.__cli564.requiresAdmin,
          isAdminUser: window.__cli564.isAdminUser,
          userScopeAvailable: window.__cli564.userScopeAvailable,
          userScopeLinkPath: window.__cli564.userScopeLinkPath,
          manualInstallCommand: "sudo mkdir -p '/usr/local/bin' && sudo ln -s '/Applications/Alibai.app/Contents/MacOS/alibai-sidecar' '/usr/local/bin/alibai'",
          npmUninstallCommand: "npm uninstall -g alibai",
          error: null,
        });
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__cli564.calls.push({ cmd, args: args ?? null });
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.2.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  language: null,
                  runsTableColumns: null,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_cli_status") return buildStatus();
              if (cmd === "install_cli_command") {
                if (args?.scope === "user") {
                  window.__cli564.status = "installed_bundled";
                  window.__cli564.installedPath = window.__cli564.userScopeLinkPath;
                  return { outcome: "installed", status: buildStatus(), manualCommand: null, message: null };
                }
                const next = window.__cli564.nextOutcome;
                if (next === "auth_canceled") {
                  return { outcome: "auth_canceled", status: buildStatus(), manualCommand: null, message: null };
                }
                if (next === "failed") {
                  return {
                    outcome: "failed",
                    status: buildStatus(),
                    manualCommand: buildStatus().manualInstallCommand,
                    message: "Read-only file system at /usr/local/bin",
                  };
                }
                window.__cli564.status = "installed_bundled";
                window.__cli564.installedPath = "/usr/local/bin/alibai";
                return { outcome: "installed", status: buildStatus(), manualCommand: null, message: null };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.2.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              return { ok: true };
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

  // Step 1 -> Step 2
  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector("[data-ob-nav=\\"next\\"]").click()');
  await waitFor('document.querySelector("[data-ob-cli-action=\\"elevate-install\\"]")?.textContent === "관리자 권한으로 설치"');

  // 1. Neutral notice (NOT red fail banner!), single primary button, collapsed terminal disclosure, "나중에 설정" present.
  const initialUi = await evaluate(`(() => ({
    hasNeutralNotice: Boolean(document.querySelector(".al-banner--neutral[data-cli-privilege-notice=\\"true\\"]")),
    hasFailBanner: Boolean(document.querySelector(".al-banner--fail")),
    adminButtons: document.querySelectorAll('[data-ob-cli-action="elevate-install"]').length,
    userButtons: document.querySelectorAll('[data-ob-cli-action="user-install"]').length,
    retryButtons: document.querySelectorAll('[data-ob-cli-action="retry"]').length,
    manualExpanded: document.querySelector('[data-cli-manual-toggle="true"]')?.getAttribute("aria-expanded"),
    manualHidden: document.querySelector('[data-cli-manual-panel="true"]')?.hidden,
    manualLabel: document.querySelector('[data-cli-manual-toggle="true"]')?.textContent?.trim(),
    laterLabel: document.querySelector('[data-ob-cli-later="true"]')?.textContent?.trim(),
  }))()`);
  assert.deepEqual(initialUi, {
    hasNeutralNotice: true,
    hasFailBanner: false,
    adminButtons: 1,
    userButtons: 0,
    retryButtons: 0,
    manualExpanded: "false",
    manualHidden: true,
    manualLabel: "터미널에서 직접 설치",
    laterLabel: "나중에 설정",
  });

  // 2. WCAG AA contrast check in Light & Dark for primary CTA & neutral notice text.
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}";`);
    const contrasts = await evaluate(`(() => {
      const parseRgb = (c) => (c.match(/[\\d.]+/g) || [0,0,0]).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => {
        const toLin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
      };
      const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
      const btn = getComputedStyle(document.querySelector('[data-ob-cli-action="elevate-install"]'));
      const notice = getComputedStyle(document.querySelector('[data-cli-privilege-notice="true"]'));
      const title = getComputedStyle(document.querySelector('[data-cli-privilege-notice="true"] .al-banner__title'));
      return {
        ctaRatio: ratio(parseRgb(btn.color), parseRgb(btn.backgroundColor)),
        noticeTitleRatio: ratio(parseRgb(title.color), parseRgb(notice.backgroundColor)),
      };
    })()`);
    assert.ok(contrasts.ctaRatio >= 4.5, `${theme} admin CTA contrast ${contrasts.ctaRatio}`);
    assert.ok(contrasts.noticeTitleRatio >= 4.5, `${theme} notice title contrast ${contrasts.noticeTitleRatio}`);
  }
  await evaluate('document.documentElement.dataset.theme = "light";');

  // 3. Keyboard Enter toggles collapsed "터미널에서 직접 설치" disclosure revealing command + Copy + "연결 확인".
  await evaluate('document.querySelector(\'[data-cli-manual-toggle="true"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor('document.querySelector(\'[data-cli-manual-toggle="true"]\')?.getAttribute("aria-expanded") === "true"');
  const manualPanel = await evaluate(`(() => ({
    visible: !document.querySelector('[data-cli-manual-panel="true"]').hidden,
    hasSudoCmd: document.querySelector('[data-cli-manual-panel="true"] code')?.textContent?.includes("sudo ln -s"),
    checkLabel: document.querySelector('[data-cli-check-connection="true"]')?.textContent?.trim(),
  }))()`);
  assert.deepEqual(manualPanel, { visible: true, hasSudoCmd: true, checkLabel: "연결 확인" });

  // 4. Auth canceled -> returns cleanly to normal neutral state (ZERO error banner!).
  await evaluate('window.__cli564.nextOutcome = "auth_canceled"; document.querySelector(\'[data-ob-cli-action="elevate-install"]\').click();');
  await waitFor('window.__cli564.calls.some((c) => c.cmd === "install_cli_command" && c.args?.elevate === true) && !document.querySelector(\'[data-ob-cli-action="elevate-install"]\')?.disabled');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-banner--fail"))'), false, "auth cancel must not show error banner");
  assert.equal(await evaluate('Boolean(document.querySelector(".al-banner--neutral[data-cli-privilege-notice=\\"true\\"]"))'), true);

  // 5. Real failure -> displays exact reason + strictly ONE Retry button -> clicking Retry succeeds!
  await evaluate('window.__cli564.nextOutcome = "failed"; document.querySelector(\'[data-ob-cli-action="elevate-install"]\').click();');
  await waitFor('document.querySelectorAll(\'[data-ob-cli-action="retry"]\').length === 1');
  const failUi = await evaluate(`(() => ({
    retryCount: document.querySelectorAll('[data-ob-cli-action="retry"]').length,
    desc: document.querySelector(".al-banner--fail .al-banner__desc")?.textContent,
  }))()`);
  assert.deepEqual(failUi, { retryCount: 1, desc: "Read-only file system at /usr/local/bin" });

  await evaluate('window.__cli564.nextOutcome = "installed"; document.querySelector(\'[data-ob-cli-action="retry"]\').click();');
  await waitFor('document.querySelector(\'[data-ob-cli-action="installed"]\')?.disabled === true');

  // 6. Non-admin standard account (without ~/.local/bin on PATH) -> clean guidance, NO admin button, NO user button, "나중에 설정" advances to Step 3!
  await evaluate('window.__cli564.status = "not_installed"; window.__cli564.isAdminUser = false; window.__cli564.userScopeAvailable = false;');
  await evaluate('document.querySelector(\'[data-step-jump="2"]\').click()');
  await waitFor('document.querySelector(\'[data-cli-privilege-notice="true"] .al-banner__title\')?.textContent === "표준 계정에서는 관리자 권한 설치를 사용할 수 없습니다"');
  assert.equal(await evaluate('document.querySelectorAll(\'[data-ob-cli-action="elevate-install"]\').length'), 0);
  assert.equal(await evaluate('document.querySelectorAll(\'[data-ob-cli-action="user-install"]\').length'), 0);
  await evaluate('document.querySelector(\'[data-ob-cli-later="true"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] h1")?.textContent === "에이전트 연결"');

  // 7. Non-admin account WITH ~/.local/bin confirmed on PATH -> offers user-scope install & invokes scope: "user"!
  await evaluate('window.__cli564.userScopeAvailable = true; window.__cli564.userScopeLinkPath = "/Users/tester/.local/bin/alibai";');
  await evaluate('document.querySelector(\'[data-step-jump="2"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-ob-cli-action="user-install"]\'))');
  await evaluate('document.querySelector(\'[data-ob-cli-action="user-install"]\').click()');
  await waitFor('document.querySelector(\'[data-ob-cli-action="installed"]\')?.disabled === true');
  assert.equal(
    await evaluate('window.__cli564.calls.some((c) => c.cmd === "install_cli_command" && c.args?.scope === "user")'),
    true,
  );
});

test("Item #564 Req 3: Welcome card language switcher (en/ko/ja), system fallback to en, immediate multi-step & Settings sync, and port-independent desktop persistence", { skip: !chromium, timeout: 45000 }, async (t) => {
  const first = await isolatedFixture(t, { agents: ["claude"] });
  const persisted = { language: null, onboardingCompleted: false };

  const runSession = async (url, token, browserLangs) => {
    const loadWaiters = [];
    const client = await connectChromium(t, first.root, (method) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    });
    await client.send("Page.enable");
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        (() => {
          Object.defineProperty(navigator, "languages", { configurable: true, get: () => ${JSON.stringify(browserLangs)} });
          window.__langPersisted = ${JSON.stringify(persisted)};
          window.__langCalls = [];
          window.__TAURI__ = {
            core: {
              invoke: async (cmd, args) => {
                window.__langCalls.push({ cmd, args: args ?? null });
                if (cmd === "get_autostart_enabled") return false;
                if (cmd === "get_desktop_state") {
                  return {
                    appVersion: "0.2.0",
                    desktopSessionToken: ${JSON.stringify(token)},
                    onboardingCompleted: window.__langPersisted.onboardingCompleted,
                    onboardingSkipped: false,
                    shouldShowOnboarding: !window.__langPersisted.onboardingCompleted,
                    autoCheckUpdates: true,
                    language: window.__langPersisted.language,
                    runsTableColumns: null,
                    reduceTransparency: false,
                    pendingSettings: null,
                  };
                }
                if (cmd === "set_desktop_language") {
                  window.__langPersisted.language = args.language;
                  return { language: args.language };
                }
                if (cmd === "get_cli_status") {
                  return {
                    status: "not_installed",
                    linkPath: "/usr/local/bin/alibai",
                    targetPath: null,
                    bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                    bundledVersion: "0.10.0",
                    existingPath: null,
                    existingVersion: null,
                    existingKind: null,
                    shadowedPath: null,
                    pathConflict: false,
                    canReplaceDirectly: true,
                    isLegacyOutdated: false,
                    requiresAdmin: false,
                    isAdminUser: true,
                    userScopeAvailable: false,
                    userScopeLinkPath: null,
                    manualInstallCommand: "sudo ln -s /app/sidecar /usr/local/bin/alibai",
                    npmUninstallCommand: "npm uninstall -g alibai",
                    error: null,
                  };
                }
                if (cmd === "get_updater_status") {
                  return { phase: "idle", currentVersion: "0.2.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
                }
                return { ok: true };
              },
            },
            event: { listen: async () => () => {} },
          };
        })();
      `,
    });
    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await client.send("Page.navigate", { url });
    await loaded;
    return client;
  };

  // 1. First launch with unsupported browser locale ("fr-FR") -> defaults to English ("en").
  const s1 = await runSession(first.url, first.desktopSessionToken, ["fr-FR", "de-DE"]);
  await s1.waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] .ob-welcome-lang")');
  const initialLang = await s1.evaluate(`(() => ({
    h1: document.querySelector(".ob-card[data-step=\\"1\\"] h1")?.textContent,
    labels: [...document.querySelectorAll("[data-ob-lang]")].map((b) => b.textContent),
    enPressed: document.querySelector('[data-ob-lang="en"]')?.getAttribute("aria-pressed"),
    docLang: document.documentElement.lang,
  }))()`);
  assert.deepEqual(initialLang, {
    h1: "Welcome to Alibai",
    labels: ["English", "한국어", "日本語"],
    enPressed: "true",
    docLang: "en",
  });

  // 2. Switch to 한국어 on Welcome card -> updates Welcome, Step 2, main viewer, and persists via set_desktop_language!
  await s1.evaluate('document.querySelector(\'[data-ob-lang="ko"]\').click()');
  await s1.waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")?.textContent === "Alibai에 오신 것을 환영합니다"');
  assert.equal(await s1.evaluate('document.getElementById("case-files")?.textContent'), "사건 기록");
  await s1.evaluate('document.querySelector(\'[data-ob-nav="next"]\').click()');
  await s1.waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")?.textContent === "CLI 설치"');
  await s1.evaluate('document.querySelector(\'[data-ob-nav="back"]\').click()');
  await s1.waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] [data-ob-lang=\\"ja\\"]")');

  // 3. Switch to 日本語 -> updates Welcome, wraps naturally at 640x480 and default window (no orphan "AI" line), and records desktop preference "ja".
  await s1.evaluate('document.querySelector(\'[data-ob-lang="ja"]\').click()');
  await s1.waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")?.textContent === "Alibai へようこそ"');
  const measureWelcomeSub = () => s1.evaluate(`(() => {
    const p = document.querySelector(".ob-card[data-step=\\"1\\"] .ob-step-heading p");
    const card = document.querySelector(".ob-card[data-step=\\"1\\"]");
    const textNode = p.firstChild;
    const text = p.textContent || "";
    const range = document.createRange();
    let firstLineTop = null;
    let firstLineEnd = 0;
    for (let i = 0; i < text.length; i++) {
      range.setStart(textNode, i);
      range.setEnd(textNode, i + 1);
      const rect = range.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      if (firstLineTop === null) firstLineTop = rect.top;
      if (Math.abs(rect.top - firstLineTop) <= 4) {
        firstLineEnd = i + 1;
      } else {
        break;
      }
    }
    const pRect = p.getBoundingClientRect();
    const cardRect = card.getBoundingClientRect();
    return {
      lang: document.documentElement.lang,
      wordBreak: getComputedStyle(p).wordBreak,
      firstLine: text.slice(0, firstLineEnd),
      fullText: text,
      fullyVisible: pRect.left >= cardRect.left - 1 && pRect.right <= cardRect.right + 1 && p.scrollHeight <= p.clientHeight + 2,
    };
  })()`);
  for (const vp of [{ width: 640, height: 480 }, { width: 1024, height: 700 }]) {
    await s1.send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: false });
    await s1.evaluate('document.querySelector(\'[data-ob-lang="ja"]\').click()');
    await s1.waitFor('document.documentElement.lang === "ja"');
    const jaLayout = await measureWelcomeSub();
    assert.equal(jaLayout.wordBreak, "normal", `ja wordBreak at ${vp.width}x${vp.height}`);
    assert.ok(jaLayout.firstLine.startsWith("AIコーディング"), `ja line 1 should not orphan AI at ${vp.width}x${vp.height}, got: ${jaLayout.firstLine}`);
    assert.equal(jaLayout.fullyVisible, true, `ja welcome subtext visible at ${vp.width}x${vp.height}`);

    await s1.evaluate('document.querySelector(\'[data-ob-lang="ko"]\').click()');
    await s1.waitFor('document.documentElement.lang === "ko"');
    const koLayout = await measureWelcomeSub();
    assert.equal(koLayout.wordBreak, "keep-all", `ko wordBreak remains keep-all at ${vp.width}x${vp.height}`);
    assert.equal(koLayout.fullyVisible, true, `ko welcome subtext visible at ${vp.width}x${vp.height}`);

    await s1.evaluate('document.querySelector(\'[data-ob-lang="en"]\').click()');
    await s1.waitFor('document.documentElement.lang === "en"');
    const enLayout = await measureWelcomeSub();
    assert.equal(enLayout.fullyVisible, true, `en welcome subtext visible at ${vp.width}x${vp.height}`);
  }
  await s1.evaluate('document.querySelector(\'[data-ob-lang="ja"]\').click()');
  await s1.waitFor('document.documentElement.lang === "ja"');
  persisted.language = await s1.evaluate('window.__langPersisted.language');
  assert.equal(persisted.language, "ja");

  // 4. Simulate desktop app restart on a BRAND-NEW loopback sidecar port (empty localStorage, system locale en-US) -> hydrates to saved "ja"!
  const second = await isolatedFixture(t, { agents: ["claude"] });
  assert.notEqual(new URL(second.url).port, new URL(first.url).port);
  const s2 = await runSession(second.url, second.desktopSessionToken, ["en-US"]);
  await s2.waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")?.textContent === "Alibai へようこそ"');
  assert.equal(await s2.evaluate('document.querySelector(\'[data-ob-lang="ja"]\')?.getAttribute("aria-pressed")'), "true");
  assert.equal(await s2.evaluate('document.getElementById("case-files")?.textContent'), "事件記録");

  // 5. Completed user restarts on a new port -> enters main screen directly in saved "ja" without onboarding!
  persisted.onboardingCompleted = true;
  const third = await isolatedFixture(t, { agents: ["claude"], seedRun: true });
  const s3 = await runSession(third.url, third.desktopSessionToken, ["en-US"]);
  await s3.waitFor('document.getElementById("case-files")?.textContent === "事件記録" && document.querySelectorAll("tbody tr").length === 1');
  assert.equal(await s3.evaluate('Boolean(document.querySelector(".ob-card"))'), false);
});

test("Item #564 Req 4: Step 3 agent i icon visual circle is ~half diameter with unchanged hit area, and 640x480 bottom scroll reveals full last row + bottom margin", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, { agents: ["claude", "codex", "cursor", "antigravity"] });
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
                  appVersion: "0.2.0",
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  language: "ko",
                  runsTableColumns: null,
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_cli_status") {
                return {
                  status: "installed_bundled",
                  linkPath: "/usr/local/bin/alibai",
                  targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  shadowedPath: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  requiresAdmin: false,
                  isAdminUser: true,
                  userScopeAvailable: false,
                  userScopeLinkPath: null,
                  manualInstallCommand: "sudo ln -s /app/sidecar /usr/local/bin/alibai",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  error: null,
                };
              }
              if (cmd === "get_updater_status") {
                return { phase: "idle", currentVersion: "0.2.0", autoCheckEnabled: true, configured: true, downloadedBytes: 0, totalBytes: null };
              }
              return { ok: true };
            },
          },
          event: { listen: async () => () => {} },
        };
      })();
    `,
  });

  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;

  await waitFor('document.querySelector(".ob-card[data-step=\\"1\\"] h1")');
  await evaluate('document.querySelector(\'[data-ob-nav="next"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"2\\"] h1")');
  await evaluate('document.querySelector(\'[data-ob-nav="next"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\\"3\\"] .ob-agent-info-btn")');

  // 1. Visual glyph diameter is ~half of previous 18px (9-10px), while outer button hit area stays >= 18px x 18px!
  const iconMetrics = await evaluate(`(() => {
    const btn = document.querySelector(".ob-agent-info-btn");
    const glyph = btn.querySelector(".ob-agent-info-btn__glyph");
    const br = btn.getBoundingClientRect();
    const gr = glyph.getBoundingClientRect();
    return {
      btnW: Math.round(br.width),
      btnH: Math.round(br.height),
      glyphW: Math.round(gr.width),
      glyphH: Math.round(gr.height),
    };
  })()`);
  assert.ok(iconMetrics.btnW >= 18 && iconMetrics.btnH >= 18, `outer hit area shrunk: ${JSON.stringify(iconMetrics)}`);
  assert.ok(iconMetrics.glyphW >= 8 && iconMetrics.glyphW <= 11 && iconMetrics.glyphH >= 8 && iconMetrics.glyphH <= 11,
    `visual circle not ~half of 18px: ${JSON.stringify(iconMetrics)}`);

  // 2. At 640x480, scrolling to bottom reveals entire last row + comfortable bottom margin (collapsed AND expanded)!
  const collapsedScroll = await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = stage.scrollHeight;
    const stageRect = stage.getBoundingClientRect();
    const disc = document.querySelector('[data-ob-undetected-toggle="true"]');
    const lastRect = disc.getBoundingClientRect();
    return {
      bottomGap: Math.round(stageRect.bottom - lastRect.bottom),
      fullyVisible: lastRect.bottom <= stageRect.bottom - 16,
    };
  })()`);
  assert.equal(collapsedScroll.fullyVisible, true, `640x480 collapsed bottom gap too small: ${JSON.stringify(collapsedScroll)}`);

  await evaluate('document.querySelector(\'[data-ob-undetected-toggle="true"]\').click()');
  await waitFor('document.querySelector(\'[data-ob-undetected-panel="true"]\') && !document.querySelector(\'[data-ob-undetected-panel="true"]\').hidden');
  const expandedScroll = await evaluate(`(() => {
    const stage = document.querySelector(".ob-stage");
    stage.scrollTop = stage.scrollHeight;
    const stageRect = stage.getBoundingClientRect();
    const rows = [...document.querySelectorAll('[data-ob-undetected-panel="true"] .ob-agent-row')];
    const lastRect = rows.at(-1).getBoundingClientRect();
    return {
      bottomGap: Math.round(stageRect.bottom - lastRect.bottom),
      fullyVisible: lastRect.bottom <= stageRect.bottom - 16,
    };
  })()`);
  assert.equal(expandedScroll.fullyVisible, true, `640x480 expanded last row clipped: ${JSON.stringify(expandedScroll)}`);
});

test("Desktop Settings renewal: row-centric layout, General tab prefs, mouse & keyboard close + focus return, Agents disclosure, narrow Japanese zero-overflow, Light/Dark WCAG AA contrast, and CSP compliance", { skip: !chromium, timeout: 45000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex", "cursor"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1060, height: 780, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__stRenewal = { autostart: false, langCalls: [], cliUninstallCalls: 0, cleanupCalls: 0 };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return window.__stRenewal.autostart;
            if (cmd === "set_autostart_enabled") {
              window.__stRenewal.autostart = Boolean(args?.enabled);
              return window.__stRenewal.autostart;
            }
            if (cmd === "set_desktop_language") {
              window.__stRenewal.langCalls.push(args?.language);
              return null;
            }
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "uninstall_cli_command") { window.__stRenewal.cliUninstallCalls++; return { removed: [], skipped: [], failed: [] }; }
            if (cmd === "run_desktop_cleanup_command") { window.__stRenewal.cleanupCalls++; return {}; }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await loaded;
  await waitFor("window.AlibaiDesktopUI && window.AlibaiDesktopUI.isActive()");

  // 1. Open via gear button -> opens General tab by default, flat row-centric structure, zero inline styles!
  await evaluate('document.getElementById("settings-toggle").focus(); document.getElementById("settings-toggle").click();');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  const structure = await evaluate(`(() => {
    const win = document.querySelector(".al-mac-window--settings");
    const overlay = document.querySelector(".al-desktop-overlay");
    const tabs = [...win.querySelectorAll(".al-settings-nav [data-settings-tab]")].map((b) => b.dataset.settingsTab);
    const groups = [...win.querySelectorAll(".al-settings-nav [data-settings-nav-group]")].map((g) => g.dataset.settingsNavGroup);
    const winRect = win.getBoundingClientRect();
    return {
      tabs,
      groups,
      isInAppPage: Boolean(overlay?.classList.contains("al-desktop-overlay--settings-page")),
      fillsViewport: Math.abs(winRect.width - window.innerWidth) <= 1 && Math.abs(winRect.height - window.innerHeight) <= 1,
      hasFakeTrafficLights: Boolean(win.querySelector(".lights, .al-traffic-lights")),
      hasFloatingGlassHeader: Boolean(win.querySelector(".al-settings-pane-header.al-glass")),
      hasSidebarGlass: Boolean(win.querySelector(".al-settings-sidebar.al-glass")),
      groupCards: win.querySelectorAll(".al-group").length,
      pillBadges: win.querySelectorAll(".al-badge").length,
      inlineStyleEls: win.querySelectorAll("[style]").length,
      verText: win.querySelector(".al-settings-sidebar__ver")?.textContent?.trim(),
    };
  })()`);
  assert.deepEqual(structure.tabs, ["general", "updates", "cli", "agents", "devices"]);
  assert.deepEqual(structure.groups, ["app", "conn", "check"]);
  assert.equal(structure.isInAppPage, true);
  assert.equal(structure.fillsViewport, true);
  assert.equal(structure.hasFakeTrafficLights, false);
  assert.equal(structure.hasFloatingGlassHeader, false);
  assert.equal(structure.hasSidebarGlass, false);
  assert.equal(structure.groupCards, 0);
  assert.equal(structure.pillBadges, 0);
  assert.equal(structure.inlineStyleEls, 0, "Settings DOM must not use inline styles blocked by CSP");
  assert.equal(structure.verText, "Alibai v0.2.1");

  // 2. General tab controls persist Language, Theme, and Launch at login (via v2 popup menus)
  await evaluate('document.querySelector(\'button[data-st-theme-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-theme-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate('document.querySelector(\'button[data-st-theme="Dark"]\').click()');
  assert.equal(await evaluate('document.documentElement.dataset.theme'), "dark");
  await evaluate('document.querySelector(\'button[data-st-autostart="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-autostart="true"]\')?.getAttribute("aria-checked") === "true"');
  assert.equal(await evaluate('window.__stRenewal.autostart'), true);

  await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate('document.querySelector(\'button[data-st-lang="en"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "General"');
  assert.ok((await evaluate('window.__stRenewal.langCalls')).includes("en"));
  await evaluate('document.querySelector(\'button[data-st-lang="ko"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // 3. Keyboard Tab trap + Escape close restores focus to trigger; Back button & Cmd+[ also return cleanly!
  await evaluate(`(() => {
    const win = document.querySelector(".al-mac-window--settings");
    const focusables = [...win.querySelectorAll('button:not([disabled]), input:not([disabled])')].filter((el) => el.offsetParent !== null);
    focusables.at(-1).focus();
    win.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  })()`);
  assert.equal(await evaluate('document.activeElement?.dataset?.settingsBack'), "true", "Tab from last Settings control must wrap to first (Back button)");

  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(".al-mac-window--settings")');
  assert.equal(await evaluate('document.activeElement?.id'), "settings-toggle", "Escape close must restore focus to trigger");

  // Reopen & return via Back button (돌아가기)
  await evaluate('document.getElementById("settings-toggle").click()');
  await waitFor('Boolean(document.querySelector(\'button[data-settings-back="true"]\'))');
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-mac-window--settings")');
  assert.equal(await evaluate('document.activeElement?.id'), "settings-toggle", "Back button must restore focus to trigger");

  // Reopen & return via Cmd+[
  await evaluate('document.getElementById("settings-toggle").click()');
  await waitFor('Boolean(document.querySelector(".al-mac-window--settings"))');
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "[", metaKey: true, bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(".al-mac-window--settings")');
  assert.equal(await evaluate('document.activeElement?.id'), "settings-toggle", "Cmd+[ must restore focus to trigger");

  // 4. Agents tab: undetected disclosure collapses 13 agents by default, expands on click, sticky footer shows selection count
  await evaluate('void window.AlibaiDesktopUI.openSettings("agents")');
  await waitFor('Boolean(document.querySelector(\'button[data-st-undetected-toggle="true"]\'))');
  assert.equal(await evaluate('document.querySelector(\'button[data-st-undetected-toggle="true"]\').getAttribute("aria-expanded")'), "false");
  assert.equal(await evaluate('document.getElementById("al-st-undetected-panel").hidden'), true);
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-pane-footer"))'), true);

  await evaluate('document.querySelector(\'button[data-st-undetected-toggle="true"]\').click()');
  await waitFor('document.getElementById("al-st-undetected-panel")?.hidden === false');
  assert.equal(await evaluate('document.querySelectorAll(".al-settings-pane-body input[data-agent-id]").length'), 16);

  // 5. CLI tab: verify WCAG AA contrast in both Light and Dark themes + zero-write cleanup modal cancel
  await evaluate('document.querySelector(\'[data-settings-tab="cli"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-cleanup-trigger="all"]\'))');
  await evaluate('document.querySelector(\'button[data-cleanup-trigger="all"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-cleanup-dialog="true"]\'))');
  await evaluate('document.querySelector(\'button[data-cleanup-cancel="true"]\').click()');
  await waitFor('!document.querySelector(\'[data-cleanup-dialog="true"]\')');
  assert.equal(await evaluate('window.__stRenewal.cliUninstallCalls'), 0);
  assert.equal(await evaluate('window.__stRenewal.cleanupCalls'), 0);

  for (const theme of ["Light", "Dark"]) {
    await evaluate(`document.querySelector('#settings button[data-theme="${theme}"]').click()`);
    const contrast = await evaluate(`(() => {
      const parse = (rgb) => rgb.match(/\\d+(\\.\\d+)?/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
      const ratio = (c1, c2) => {
        const l1 = lum(parse(c1)), l2 = lum(parse(c2));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const activeNav = getComputedStyle(document.querySelector('.al-settings-nav__item[aria-current="page"]'));
      const dangerBtn = getComputedStyle(document.querySelector('button[data-cleanup-trigger="all"]'));
      const winBg = getComputedStyle(document.querySelector('.al-mac-window--settings')).backgroundColor;
      const bodySub = getComputedStyle(document.querySelector('.al-st-row__sub'));
      return {
        navRatio: Number(ratio(activeNav.color, activeNav.backgroundColor).toFixed(2)),
        dangerRatio: Number(ratio(dangerBtn.color, dangerBtn.backgroundColor).toFixed(2)),
        subRatio: Number(ratio(bodySub.color, winBg).toFixed(2)),
      };
    })()`);
    assert.ok(contrast.navRatio >= 4.5, `${theme} active nav contrast < 4.5: ${JSON.stringify(contrast)}`);
    assert.ok(contrast.dangerRatio >= 4.5, `${theme} danger button contrast < 4.5: ${JSON.stringify(contrast)}`);
    assert.ok(contrast.subRatio >= 4.5, `${theme} secondary text contrast < 4.5: ${JSON.stringify(contrast)}`);
  }

  // 6. Narrow Japanese viewports (640x480 Light and 480x860 Dark): sidebar hides, compact top bar + page-selector menu show, zero overflow or overlapping buttons
  await evaluate('document.querySelector(\'#settings button[data-lang="ja"]\').click()');
  await waitFor('document.querySelector(\'button[data-cleanup-trigger="all"]\')?.textContent.includes("CLI・スキル・データを削除")');

  for (const vp of [
    { width: 640, height: 480, theme: "Light" },
    { width: 480, height: 860, theme: "Dark" },
  ]) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: false });
    await evaluate(`document.querySelector('#settings button[data-theme="${vp.theme}"]').click()`);
    const metrics = await evaluate(`(() => {
      const win = document.querySelector(".al-mac-window--settings");
      const side = document.querySelector(".al-settings-sidebar");
      const topbar = document.querySelector(".al-settings-topbar");
      const trigger = document.querySelector('button[data-settings-page-trigger="true"]');
      const body = document.querySelector(".al-settings-pane-body");
      const btns = [...body.querySelectorAll("button")].filter((b) => b.offsetParent !== null).map((b) => {
        const r = b.getBoundingClientRect();
        return { text: b.textContent.trim(), left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
      const winRect = win.getBoundingClientRect();
      let overlap = false;
      for (let i = 0; i < btns.length; i++) {
        for (let j = i + 1; j < btns.length; j++) {
          const a = btns[i], b = btns[j];
          if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) overlap = true;
        }
      }
      const clipped = btns.some((b) => b.right > winRect.right + 1 || b.left < winRect.left - 1);
      return {
        sideHidden: getComputedStyle(side).display === "none",
        topbarVisible: getComputedStyle(topbar).display === "flex",
        triggerVisible: trigger && trigger.offsetParent !== null,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        winOverflow: win.scrollWidth - win.clientWidth,
        bodyOverflow: body.scrollWidth - body.clientWidth,
        overlap,
        clipped,
      };
    })()`);
    assert.equal(metrics.sideHidden, true, `${vp.width}x${vp.height} sidebar must hide: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.topbarVisible, true, `${vp.width}x${vp.height} compact top bar must appear: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.triggerVisible, true, `${vp.width}x${vp.height} page-selector trigger must be visible: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.docOverflow, 0, `${vp.width}x${vp.height} doc horizontal overflow: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.winOverflow, 0, `${vp.width}x${vp.height} window horizontal overflow: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.bodyOverflow, 0, `${vp.width}x${vp.height} body horizontal overflow: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.overlap, false, `${vp.width}x${vp.height} buttons overlap: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.clipped, false, `${vp.width}x${vp.height} buttons clipped: ${JSON.stringify(metrics)}`);
  }

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("PR #114 cross-review 5 must-fixes: tray re-entry & cleanupBusy guard, focus preservation (incl. Auto-check Updates), atomic preset rename+edit failure, language save failure consistency, preset delete confirm (0 writes pre-confirm), and macOS 12.0 @container fallback at 640x480 Japanese", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
    seedRun: true,
    seedPresets: {
      presets: {
        alpha: { targets: [], web: { widths: [390, 1280] } },
        existing: { targets: [], web: { widths: [768] } },
      },
      defaultPresets: { web: "alpha" },
    },
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1060, height: 780, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const listeners = new Map();
      window.__fx = {
        diskLang: "ko",
        failNextLangSave: false,
        autoCheck: true,
        putLog: [],
        failNextPresetPut: null,
        holdCleanup: false,
        releaseCleanup: null,
        cleanupStarted: 0,
        emit: (name, payload) => {
          for (const cb of (listeners.get(name) || [])) cb({ payload });
        },
      };

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const reqUrl = typeof input === "string" ? input : input?.url || "";
        if (reqUrl.includes("/api/devices") && (init?.method || "GET").toUpperCase() === "PUT") {
          const parsedBody = init?.body ? JSON.parse(init.body) : null;
          window.__fx.putLog.push(parsedBody);
          if (window.__fx.failNextPresetPut) {
            const mode = window.__fx.failNextPresetPut;
            window.__fx.failNextPresetPut = null;
            if (mode === 500) {
              return new Response("Injected preset save failure", { status: 500, headers: { "Content-Type": "text/plain" } });
            }
          }
        }
        return origFetch(input, init);
      };

      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(cb);
            return () => {};
          },
        },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: window.__fx.autoCheck,
                language: window.__fx.diskLang,
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "set_autostart_enabled") return Boolean(args?.enabled);
            if (cmd === "set_desktop_language") {
              if (window.__fx.failNextLangSave) {
                window.__fx.failNextLangSave = false;
                throw new Error("EACCES: desktop.json read-only");
              }
              window.__fx.diskLang = args?.language ?? window.__fx.diskLang;
              return { language: window.__fx.diskLang };
            }
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: window.__fx.autoCheck,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "set_auto_check_updates") {
              window.__fx.autoCheck = Boolean(args?.enabled);
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: window.__fx.autoCheck,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "uninstall_cli_command") {
              window.__fx.cleanupStarted++;
              if (window.__fx.holdCleanup) {
                await new Promise((resolve) => { window.__fx.releaseCleanup = resolve; });
                window.__fx.holdCleanup = false;
              }
              return { removed: [], skipped: [], failed: [], alreadyAbsent: true, status: null };
            }
            if (cmd === "run_desktop_cleanup_command") {
              return { skills: { removed: [], skipped: [], failed: [] }, runs: null, presets: null, pendingLeftovers: [] };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor("window.AlibaiDesktopUI && window.AlibaiDesktopUI.isActive()");

  // ── Must-Fix #3B: Desktop language save failure keeps disk, localStorage, and UI in sync ──
  await evaluate('document.getElementById("settings-toggle").click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ko");

  await evaluate('window.__fx.failNextLangSave = true; document.querySelector(\'button[data-st-lang-trigger="true"]\').click();');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate('document.querySelector(\'button[data-st-lang="ja"]\').click();');
  await waitFor('Boolean(document.querySelector(\'[data-st-lang-error="true"]\'))');
  const langFailState = await evaluate(`({
    diskLang: window.__fx.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    paneTitle: document.querySelector(".al-settings-pane-title")?.textContent,
    koPressed: document.querySelector('button[data-st-lang="ko"]')?.getAttribute("aria-pressed"),
    jaPressed: document.querySelector('button[data-st-lang="ja"]')?.getAttribute("aria-pressed"),
    errorText: document.querySelector('[data-st-lang-error="true"]')?.textContent?.trim(),
    activeIsLangTrigger: document.activeElement?.dataset?.stLangTrigger === "true",
    activeIsBody: document.activeElement === document.body,
  })`);
  assert.equal(langFailState.diskLang, "ko");
  assert.equal(langFailState.storageLang, "ko", "localStorage must not diverge from disk on language save failure");
  assert.equal(langFailState.paneTitle, "일반", "UI must stay in previous disk language on save failure");
  assert.equal(langFailState.koPressed, "true");
  assert.equal(langFailState.jaPressed, "false");
  assert.ok(langFailState.errorText.includes("EACCES"), `expected surfaced error, got: ${langFailState.errorText}`);
  assert.equal(langFailState.activeIsLangTrigger, true, "focus must restore to language trigger button after re-render");
  assert.equal(langFailState.activeIsBody, false);

  // ── Must-Fix #2: Focus preservation across tab switches AND Auto-check Updates switch re-render ──
  for (const tab of ["cli", "agents", "devices", "updates", "general"]) {
    await evaluate(`document.querySelector('.al-settings-nav button[data-settings-tab="${tab}"]').click()`);
    await waitFor(`document.querySelector('.al-settings-nav button[data-settings-tab="${tab}"]')?.getAttribute("aria-current") === "page"`);
    const focused = await evaluate('({ tab: document.activeElement?.dataset?.settingsTab, isBody: document.activeElement === document.body })');
    assert.equal(focused.isBody, false, `tab switch to ${tab} must not drop focus to document.body`);
    assert.equal(focused.tab, tab, `tab switch to ${tab} must preserve focus on active tab button`);
  }

  // Explicitly test Auto-check Updates switch focus preservation across async IPC + re-render
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="updates"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-st-auto-check-updates="true"]\'))');
  await evaluate('const sw = document.querySelector(\'button[data-st-auto-check-updates="true"]\'); sw.focus(); sw.click();');
  await waitFor('document.querySelector(\'button[data-st-auto-check-updates="true"]\')?.getAttribute("aria-checked") === "false"');
  const autoSwitchFocus = await evaluate('({ attr: document.activeElement?.dataset?.stAutoCheckUpdates, isBody: document.activeElement === document.body })');
  assert.equal(autoSwitchFocus.isBody, false, "Auto-check Updates toggle must not drop focus to document.body");
  assert.equal(autoSwitchFocus.attr, "true", "Focus must remain on Auto-check Updates switch after re-render");

  // ── Must-Fix #1A: Repeated tray re-entry preserves Devices preset edit draft ──
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="devices"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-focus-key="st-preset-edit:alpha"]\'))');
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:alpha"]\').click()');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await evaluate(`(() => {
    const inp = document.getElementById("al-st-preset-name");
    inp.value = "alpha-draft";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    document.querySelector('button[data-focus-key="st-edit-web-width:768"]').click();
  })()`);
  await waitFor('document.querySelector(\'button[data-focus-key="st-edit-web-width:768"]\')?.getAttribute("aria-pressed") === "true"');

  // Repeated tray re-entry to devices tab must NOT wipe the unsaved edit draft!
  await evaluate('window.__fx.emit("alibai://open-settings", { tab: "devices", checkUpdates: false })');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await evaluate('document.getElementById("al-st-preset-name")?.value'), "alpha-draft", "tray re-entry to devices must preserve preset editor draft");
  assert.equal(await evaluate('document.querySelector(\'button[data-focus-key="st-edit-web-width:768"]\')?.getAttribute("aria-pressed")'), "true");

  // Tray re-entry to another tab then returning to devices also preserves the edit draft!
  await evaluate('window.__fx.emit("alibai://open-settings", { tab: "general", checkUpdates: false })');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="devices"]\').click()');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  assert.equal(await evaluate('document.getElementById("al-st-preset-name")?.value'), "alpha-draft", "switching tabs after tray re-entry must preserve preset editor draft");

  // ── Must-Fix #3A: Preset rename + content edit failure preserves original preset on disk & UI ──
  await evaluate('window.__fx.putLog = []; window.__fx.failNextPresetPut = 500; document.querySelector(\'button[data-focus-key="st-edit-save"]\').click();');
  await waitFor('Boolean(document.querySelector(".al-st-row__err"))');
  assert.equal(await evaluate('window.__fx.putLog.length'), 1, "rename+edit must send a single atomic PUT");
  assert.equal(await evaluate('window.__fx.putLog[0]?.action'), "rename");
  assert.equal(await evaluate('window.__fx.putLog[0]?.newName'), "alpha-draft");
  assert.deepEqual(await evaluate('window.__fx.putLog[0]?.preset?.web?.widths'), [390, 768, 1280]);

  const diskAfterSaveFail = JSON.parse(await readFile(join(configDir, "config.json"), "utf8"));
  assert.deepEqual(diskAfterSaveFail.presets.alpha, { targets: [], web: { widths: [390, 1280] } }, "original preset alpha must remain intact on disk after failed rename+edit");
  assert.equal(Object.hasOwn(diskAfterSaveFail.presets, "alpha-draft"), false, "failed rename+edit must not create partial new preset on disk");
  assert.deepEqual(diskAfterSaveFail.defaultPresets, { web: "alpha" });
  assert.equal(await evaluate('document.getElementById("al-st-preset-name")?.value'), "alpha-draft", "editor draft must stay open after save failure");

  // Cancel editor -> returns to list with original alpha intact in UI too
  await evaluate('document.querySelector(\'button[data-focus-key="st-edit-cancel"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-preset-row="alpha"]\'))');

  // ── Must-Fix #4: Device preset deletion requires explicit confirmation (0 writes before confirm) ──
  await evaluate('window.__fx.putLog = []; document.querySelector(\'button[data-preset-delete-trigger="existing"]\').click();');
  await waitFor('Boolean(document.querySelector(\'[data-preset-delete-dialog="true"]\'))');
  assert.equal(await evaluate('window.__fx.putLog.length'), 0, "clicking Delete must perform 0 writes before confirm");
  assert.equal(await evaluate('document.activeElement?.dataset?.presetDeleteCancel'), "true", "Delete confirm dialog must focus Cancel");

  // Tray re-entry while preset delete confirm is open must preserve confirmation dialog!
  await evaluate('window.__fx.emit("alibai://open-settings", { tab: "general", checkUpdates: false })');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await evaluate('Boolean(document.querySelector(\'[data-preset-delete-dialog="true"]\'))'), true, "tray re-entry must not dismiss open preset delete confirmation");

  // Cancel via Escape -> 0 writes, preset still on disk, focus returns to Delete trigger
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(\'[data-preset-delete-dialog="true"]\')');
  assert.equal(await evaluate('window.__fx.putLog.length'), 0, "cancelling preset delete must perform 0 writes");
  assert.equal(await evaluate('document.activeElement?.dataset?.presetDeleteTrigger'), "existing", "cancelling preset delete must restore focus to Delete button");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "existing"), true);

  // Confirm deletion -> deletes preset on disk & UI
  await evaluate('document.querySelector(\'button[data-preset-delete-trigger="existing"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-preset-delete-confirm="existing"]\'))');
  await evaluate('document.querySelector(\'button[data-preset-delete-confirm="existing"]\').click()');
  await waitFor('!document.querySelector(\'[data-preset-row="existing"]\')');
  assert.equal(await evaluate('window.__fx.putLog.length'), 1);
  assert.equal(await evaluate('window.__fx.putLog[0]?.action'), "delete");
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "existing"), false);

  // ── Must-Fix #1B: Preserve cleanup confirm dialog on tray re-entry & protect in-flight cleanupBusy IPC ──
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="cli"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-cleanup-trigger="cli_and_skills"]\'))');
  await evaluate('document.querySelector(\'button[data-cleanup-trigger="cli_and_skills"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-cleanup-dialog="true"]\'))');

  // Tray re-entry while cleanup confirm is open must preserve it
  await evaluate('window.__fx.emit("alibai://open-settings", { tab: "updates", checkUpdates: false })');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await evaluate('Boolean(document.querySelector(\'[data-cleanup-dialog="true"]\'))'), true, "tray re-entry must preserve open cleanup confirmation dialog");

  // Hold cleanup IPC in flight -> tray re-entry, Escape, Cmd+,, backdrop click, Close must ALL be blocked!
  await evaluate('window.__fx.holdCleanup = true; document.querySelector(\'button[data-cleanup-confirm="cli_and_skills"]\').click();');
  await waitFor('typeof window.__fx.releaseCleanup === "function"');
  await evaluate(`(() => {
    window.__fx.emit("alibai://open-settings", { tab: "general", checkUpdates: false });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }));
    document.querySelector(".al-desktop-overlay--modal")?.click();
    document.querySelector('button[data-settings-close="true"]')?.click();
  })()`);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(await evaluate('Boolean(document.querySelector(".al-mac-window--settings"))'), true, "Settings must not close while cleanupBusy is true");
  assert.equal(await evaluate('Boolean(document.querySelector(\'[data-cleanup-dialog="true"]\'))'), true, "Cleanup confirmation must not disappear while cleanupBusy is true");
  assert.equal(await evaluate('document.querySelector(\'button[data-settings-close="true"]\')?.disabled'), true);

  // Release held cleanup IPC -> settles cleanly
  await evaluate('window.__fx.releaseCleanup();');
  await waitFor('!document.querySelector(\'[data-cleanup-dialog="true"]\') && !document.querySelector(\'button[data-settings-close="true"]\')?.disabled');

  // ── Must-Fix #5: macOS 12.0 CSS Container Queries fallback at 640x480 Japanese ──
  // Switch cleanly to Japanese (disk + localStorage + UI all sync)
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="general"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-st-lang="ja"]\'))');
  await evaluate('document.querySelector(\'button[data-st-lang="ja"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "一般"');
  assert.equal(await evaluate('window.__fx.diskLang'), "ja");
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ja");

  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });

  const checkJapanese640 = async (label) => {
    for (const tab of ["general", "updates", "cli", "agents", "devices"]) {
      await evaluate('document.querySelector(\'button[data-settings-page-trigger="true"]\').click()');
      await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
      await evaluate(`document.querySelector('button[data-settings-tab-menu="${tab}"]').click()`);
      await waitFor(`document.querySelector('button[data-settings-tab-menu="${tab}"]')?.getAttribute("aria-current") === "page"`);
      const m = await evaluate(`(() => {
        const win = document.querySelector(".al-mac-window--settings");
        const side = document.querySelector(".al-settings-sidebar");
        const topbar = document.querySelector(".al-settings-topbar");
        const backBtn = document.querySelector('button[data-settings-back-compact="true"]');
        const pageTrigger = document.querySelector('button[data-settings-page-trigger="true"]');
        const title = document.querySelector(".al-settings-pane-title");
        const body = document.querySelector(".al-settings-pane-body");
        const winR = win.getBoundingClientRect();
        const topR = topbar.getBoundingClientRect();
        const backR = backBtn.getBoundingClientRect();
        const trigR = pageTrigger.getBoundingClientRect();
        const titleR = title.getBoundingClientRect();
        const topOverlap = backR.left < trigR.right - 1 && backR.right > trigR.left + 1 && backR.top < trigR.bottom - 1 && backR.bottom > trigR.top + 1;
        return {
          sideHidden: getComputedStyle(side).display === "none",
          topbarVisible: getComputedStyle(topbar).display === "flex",
          titleVisible: titleR.width > 10 && titleR.height > 10 && titleR.left >= winR.left - 1 && titleR.right <= winR.right + 1,
          backVisible: backR.width > 20 && backR.height > 16 && backR.left >= topR.left - 1 && backR.right <= topR.right + 1,
          triggerVisible: trigR.width > 20 && trigR.height > 16 && trigR.left >= topR.left - 1 && trigR.right <= winR.right + 1,
          backText: backBtn.textContent.trim(),
          topOverlap,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          winOverflow: win.scrollWidth - win.clientWidth,
          bodyOverflow: body.scrollWidth - body.clientWidth,
          focusedTrigger: document.activeElement?.dataset?.settingsPageTrigger === "true",
        };
      })()`);
      assert.equal(m.sideHidden, true, `[${label} ${tab}] sidebar must hide: ${JSON.stringify(m)}`);
      assert.equal(m.topbarVisible, true, `[${label} ${tab}] compact top bar must show: ${JSON.stringify(m)}`);
      assert.equal(m.titleVisible, true, `[${label} ${tab}] Settings title must be visible & unclipped: ${JSON.stringify(m)}`);
      assert.equal(m.backVisible, true, `[${label} ${tab}] Back button must be visible & unclipped: ${JSON.stringify(m)}`);
      assert.equal(m.triggerVisible, true, `[${label} ${tab}] Page selector trigger must be visible & unclipped: ${JSON.stringify(m)}`);
      assert.equal(m.backText, "戻る");
      assert.equal(m.topOverlap, false, `[${label} ${tab}] Back and Page selector must not overlap: ${JSON.stringify(m)}`);
      assert.equal(m.docOverflow, 0, `[${label} ${tab}] doc overflow: ${JSON.stringify(m)}`);
      assert.equal(m.winOverflow, 0, `[${label} ${tab}] window overflow: ${JSON.stringify(m)}`);
      assert.equal(m.bodyOverflow, 0, `[${label} ${tab}] body overflow: ${JSON.stringify(m)}`);
      assert.equal(m.focusedTrigger, true, `[${label} ${tab}] page-selector switch must restore focus to page-selector trigger`);
    }
  };

  // Standard mode (with @container)
  await checkJapanese640("standard-container");

  // Simulate macOS 12.0 WKWebView (no @container support): extract inner rules of @supports not (container-type: inline-size) and disable @container rules
  const fallbackCheck = await evaluate(`(() => {
    const sheets = [...document.styleSheets];
    const desktopSheet = sheets.find((s) => s.href && s.href.includes("desktop-ui.css"));
    if (!desktopSheet) return { ok: false, reason: "no desktop-ui.css" };
    const fallbackCss = [];
    for (let i = desktopSheet.cssRules.length - 1; i >= 0; i--) {
      const rule = desktopSheet.cssRules[i];
      if (typeof CSSContainerRule !== "undefined" && rule instanceof CSSContainerRule) {
        desktopSheet.deleteRule(i);
      } else if (typeof CSSSupportsRule !== "undefined" && rule instanceof CSSSupportsRule && /not\\s*\\(\\s*container-type:\\s*inline-size\\s*\\)/.test(rule.conditionText)) {
        for (const inner of rule.cssRules) fallbackCss.push(inner.cssText);
      }
    }
    if (fallbackCss.length === 0) return { ok: false, reason: "no @supports not (container-type: inline-size) rules found" };
    const styleEl = document.createElement("style");
    styleEl.dataset.qaFallbackTest = "true";
    styleEl.textContent = fallbackCss.join("\\n");
    document.head.append(styleEl);
    return { ok: true, ruleCount: fallbackCss.length };
  })()`);
  assert.equal(fallbackCheck.ok, true, `macOS 12.0 CSS fallback extraction failed: ${JSON.stringify(fallbackCheck)}`);

  // Re-verify all 5 tabs at 640x480 Japanese under simulated macOS 12.0 fallback mode (0 @container rules active!)
  await checkJapanese640("macos12-fallback");

  // Also verify 780x640 in fallback mode stacks controls cleanly under sidebar
  await send("Emulation.setDeviceMetricsOverride", { width: 780, height: 640, deviceScaleFactor: 2, mobile: false });
  await evaluate('document.querySelector(\'.al-settings-nav button[data-settings-tab="cli"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-cleanup-trigger="cli_and_skills"]\'))');
  const mid780 = await evaluate(`(() => {
    const side = document.querySelector(".al-settings-sidebar");
    const row = document.querySelector('button[data-cleanup-trigger="cli_and_skills"]').closest(".al-st-row");
    const cols = getComputedStyle(row).gridTemplateColumns.trim().split(/\\s+/);
    return {
      sideVisible: getComputedStyle(side).display !== "none",
      stackedSingleColumn: cols.length === 1,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  })()`);
  assert.equal(mid780.sideVisible, true);
  assert.equal(mid780.stackedSingleColumn, true, `780px fallback must stack row controls into 1 column: ${JSON.stringify(mid780)}`);
  assert.equal(mid780.docOverflow, 0);

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("PR #114 single-flight language save: blocks concurrent IPC across all paths and mid-save re-renders, keeps disk/localStorage/UI consistent on follow-up failure, and preserves plain browser mode", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  // ── Part 1: Desktop mode single-flight race & follow-up failure coverage ──
  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1060, height: 780, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const listeners = new Map();
      window.__langRace = {
        diskLang: "ko",
        calls: [],
        holdNextSave: false,
        failNextSave: false,
        pendingSave: null,
        emit: (name, payload) => {
          for (const cb of (listeners.get(name) || [])) cb({ payload });
        },
        resolvePendingSave: () => {
          const p = window.__langRace.pendingSave;
          window.__langRace.pendingSave = null;
          p?.resolve?.();
        },
        rejectPendingSave: (msg) => {
          const p = window.__langRace.pendingSave;
          window.__langRace.pendingSave = null;
          p?.reject?.(new Error(msg || "EIO: simulated failure"));
        },
      };

      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(cb);
            return () => {};
          },
        },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: window.__langRace.diskLang,
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "set_autostart_enabled") return Boolean(args?.enabled);
            if (cmd === "set_desktop_language") {
              const lang = args?.language;
              window.__langRace.calls.push(lang);
              if (window.__langRace.holdNextSave) {
                window.__langRace.holdNextSave = false;
                await new Promise((resolve, reject) => {
                  window.__langRace.pendingSave = { lang, resolve, reject };
                });
              }
              if (window.__langRace.failNextSave) {
                window.__langRace.failNextSave = false;
                throw new Error("EACCES: desktop.json read-only");
              }
              window.__langRace.diskLang = lang ?? window.__langRace.diskLang;
              return { language: window.__langRace.diskLang };
            }
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor("window.AlibaiDesktopUI && window.AlibaiDesktopUI.isActive()");

  // Open Settings -> General (starts at ko)
  await evaluate('document.getElementById("settings-toggle").click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ko");

  // 1. Rapid consecutive click race: ko -> click ja (held in flight) -> click en + mid-save re-renders + direct second save attempts
  await evaluate(`(() => {
    window.__langRace.holdNextSave = true;
    document.querySelector('button[data-st-lang-trigger="true"]').click();
  })()`);
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate(`(() => {
    const jaBtn = document.querySelector('button[data-st-lang="ja"]');
    jaBtn.focus();
    jaBtn.click();
  })()`);
  await waitFor('Boolean(window.__langRace.pendingSave)');

  const midSaveBeforeRerender = await evaluate(`(() => {
    const stBtns = [...document.querySelectorAll('button[data-st-lang]')];
    const stTrigger = document.querySelector('button[data-st-lang-trigger="true"]');
    const viewerBtns = [...document.querySelectorAll('#settings button[data-lang]')];
    return {
      calls: [...window.__langRace.calls],
      stAllDisabled: Boolean(stTrigger?.disabled && stTrigger.getAttribute("aria-busy") === "true") && stBtns.length === 3 && stBtns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true"),
      viewerAllDisabled: viewerBtns.length === 3 && viewerBtns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true"),
      activeIsBody: document.activeElement === document.body,
      overlayHasFocus: Boolean(document.querySelector('.al-desktop-overlay')?.contains(document.activeElement)),
    };
  })()`);
  assert.deepEqual(midSaveBeforeRerender.calls, ["ja"]);
  assert.equal(midSaveBeforeRerender.stAllDisabled, true, "Settings language buttons must be disabled & aria-busy while saving");
  assert.equal(midSaveBeforeRerender.viewerAllDisabled, true, "Viewer popover language buttons must also be disabled & aria-busy while saving");
  assert.equal(midSaveBeforeRerender.activeIsBody, false, "focus must not drop to document.body while language buttons are disabled");
  assert.equal(midSaveBeforeRerender.overlayHasFocus, true, "focus must remain inside Settings overlay while saving");

  // Trigger mid-save Settings re-renders AND attempt concurrent clicks & direct second save calls across all paths
  await evaluate(`(() => {
    // Attempt normal click on disabled en button
    document.querySelector('button[data-st-lang="en"]').click();
    // Trigger mid-save Settings re-renders via updater event and syncExternal
    window.__langRace.emit("alibai://updater-status", {
      phase: "checking",
      currentVersion: "0.2.1",
      autoCheckEnabled: true,
      configured: true,
      lastCheckedAt: null,
      downloadedBytes: 0,
      totalBytes: null,
    });
    window.AlibaiDesktopUI.syncExternal();
  })()`);

  const midSaveAfterRerender = await evaluate(`(() => {
    const stBtns = [...document.querySelectorAll('button[data-st-lang]')];
    const stillDisabled = stBtns.length === 3 && stBtns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true");
    // Now force-enable and programmatically invoke BOTH Settings and viewer popover click handlers while save is still in flight
    const enStBtn = document.querySelector('button[data-st-lang="en"]');
    enStBtn.disabled = false;
    enStBtn.click();
    const enViewerBtn = document.querySelector('#settings button[data-lang="en"]');
    enViewerBtn.disabled = false;
    enViewerBtn.click();
    return {
      stillDisabled,
      callsAfterForcedClicks: [...window.__langRace.calls],
      activeIsBody: document.activeElement === document.body,
    };
  })()`);
  assert.equal(midSaveAfterRerender.stillDisabled, true, "mid-save re-render must NOT re-enable language buttons");
  assert.deepEqual(midSaveAfterRerender.callsAfterForcedClicks, ["ja"], "single-flight lock must block concurrent set_desktop_language calls across all entry points");
  assert.equal(midSaveAfterRerender.activeIsBody, false, "focus must stay off document.body across mid-save re-renders");

  // Resolve in-flight ja save -> disk, localStorage, and UI must ALL equal ja, controls unlock, focus restores to ja button
  await evaluate('window.__langRace.resolvePendingSave()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "一般" && !document.querySelector(\'button[data-st-lang="ja"]\')?.disabled');

  const afterJaResolve = await evaluate(`(() => {
    const stBtns = [...document.querySelectorAll('button[data-st-lang]')];
    const viewerBtns = [...document.querySelectorAll('#settings button[data-lang]')];
    return {
      calls: [...window.__langRace.calls],
      diskLang: window.__langRace.diskLang,
      storageLang: localStorage.getItem("alibai-lang"),
      docLang: document.documentElement.lang,
      paneTitle: document.querySelector(".al-settings-pane-title")?.textContent,
      jaPressed: document.querySelector('button[data-st-lang="ja"]')?.getAttribute("aria-pressed"),
      stAllUnlocked: stBtns.length === 3 && stBtns.every((b) => !b.disabled && !b.hasAttribute("aria-busy")),
      viewerAllUnlocked: viewerBtns.length === 3 && viewerBtns.every((b) => !b.disabled && !b.hasAttribute("aria-busy")),
      errorVisible: Boolean(document.querySelector('[data-st-lang-error="true"]')),
      activeIsLangTrigger: document.activeElement?.dataset?.stLangTrigger === "true",
      activeIsBody: document.activeElement === document.body,
    };
  })()`);
  assert.deepEqual(afterJaResolve.calls, ["ja"]);
  assert.equal(afterJaResolve.diskLang, "ja");
  assert.equal(afterJaResolve.storageLang, "ja");
  assert.equal(afterJaResolve.docLang, "ja");
  assert.equal(afterJaResolve.paneTitle, "一般");
  assert.equal(afterJaResolve.jaPressed, "true");
  assert.equal(afterJaResolve.stAllUnlocked, true);
  assert.equal(afterJaResolve.viewerAllUnlocked, true);
  assert.equal(afterJaResolve.errorVisible, false);
  assert.equal(afterJaResolve.activeIsLangTrigger, true, "focus must restore cleanly to the language selector trigger");
  assert.equal(afterJaResolve.activeIsBody, false);

  // 2. Follow-up failure after initial success: ja (disk/UI/localStorage) -> click en (fails) -> stays ja everywhere, error shown, controls unlock, retry works
  await evaluate(`(() => {
    window.__langRace.failNextSave = true;
    document.querySelector('button[data-st-lang-trigger="true"]').click();
  })()`);
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate(`(() => {
    const enBtn = document.querySelector('button[data-st-lang="en"]');
    enBtn.focus();
    enBtn.click();
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-st-lang-error="true"]\'))');

  const afterEnFail = await evaluate(`(() => {
    const stBtns = [...document.querySelectorAll('button[data-st-lang]')];
    return {
      calls: [...window.__langRace.calls],
      diskLang: window.__langRace.diskLang,
      storageLang: localStorage.getItem("alibai-lang"),
      docLang: document.documentElement.lang,
      paneTitle: document.querySelector(".al-settings-pane-title")?.textContent,
      jaPressed: document.querySelector('button[data-st-lang="ja"]')?.getAttribute("aria-pressed"),
      enPressed: document.querySelector('button[data-st-lang="en"]')?.getAttribute("aria-pressed"),
      stAllUnlocked: stBtns.length === 3 && stBtns.every((b) => !b.disabled && !b.hasAttribute("aria-busy")),
      errorText: document.querySelector('[data-st-lang-error="true"]')?.textContent?.trim() ?? "",
      activeIsLangTrigger: document.activeElement?.dataset?.stLangTrigger === "true",
      activeIsBody: document.activeElement === document.body,
    };
  })()`);
  assert.deepEqual(afterEnFail.calls, ["ja", "en"]);
  assert.equal(afterEnFail.diskLang, "ja", "disk must stay ja after en fails");
  assert.equal(afterEnFail.storageLang, "ja", "localStorage must stay ja after en fails");
  assert.equal(afterEnFail.docLang, "ja", "document lang must stay ja after en fails");
  assert.equal(afterEnFail.paneTitle, "一般", "Settings UI must stay in Japanese after en fails");
  assert.equal(afterEnFail.jaPressed, "true");
  assert.equal(afterEnFail.enPressed, "false");
  assert.equal(afterEnFail.stAllUnlocked, true, "controls must unlock after failure so user can retry");
  assert.ok(afterEnFail.errorText.includes("EACCES"), `expected error message, got: ${afterEnFail.errorText}`);
  assert.equal(afterEnFail.activeIsLangTrigger, true, "focus must restore to language trigger after failure");
  assert.equal(afterEnFail.activeIsBody, false);

  // Retry en (now succeeding) -> clears error and switches disk/localStorage/UI to en
  await evaluate('document.querySelector(\'button[data-st-lang="en"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "General"');
  const afterRetryEn = await evaluate(`({
    diskLang: window.__langRace.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    errorVisible: Boolean(document.querySelector('[data-st-lang-error="true"]')),
  })`);
  assert.deepEqual(afterRetryEn, {
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    errorVisible: false,
  });

  // 2b. Cross-path lock: initiating save from viewer popover (#settings button[data-lang]) also locks Settings General controls
  await evaluate(`(() => {
    window.__langRace.holdNextSave = true;
    document.querySelector('#settings button[data-lang="ja"]').click();
  })()`);
  await waitFor('Boolean(window.__langRace.pendingSave)');
  const crossPathBusy = await evaluate(`(() => {
    const stBtns = [...document.querySelectorAll('button[data-st-lang]')];
    const allStDisabled = stBtns.length === 3 && stBtns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true");
    const koStBtn = document.querySelector('button[data-st-lang="ko"]');
    koStBtn.disabled = false;
    koStBtn.click();
    return {
      allStDisabled,
      calls: [...window.__langRace.calls],
    };
  })()`);
  assert.equal(crossPathBusy.allStDisabled, true, "save initiated from #settings popover must lock Settings General language buttons");
  assert.deepEqual(crossPathBusy.calls, ["ja", "en", "en", "ja"], "Settings General click during popover save must not fire concurrent IPC");
  await evaluate('window.__langRace.resolvePendingSave()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "一般" && !document.querySelector(\'button[data-st-lang="ja"]\')?.disabled');
  assert.equal(await evaluate('window.__langRace.diskLang'), "ja");
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ja");

  // 3. Onboarding Welcome switcher shares the exact same single-flight lock + busy/disabled state across re-renders
  await evaluate('window.AlibaiDesktopUI.openOnboarding()');
  await waitFor('Boolean(document.querySelector(\'button[data-ob-lang="ko"]\'))');
  await evaluate(`(() => {
    window.__langRace.holdNextSave = true;
    const koBtn = document.querySelector('button[data-ob-lang="ko"]');
    koBtn.focus();
    koBtn.click();
  })()`);
  await waitFor('Boolean(window.__langRace.pendingSave)');

  const obMidSave = await evaluate(`(() => {
    window.__langRace.emit("alibai://updater-status", { phase: "up_to_date", currentVersion: "0.2.1", autoCheckEnabled: true, configured: true, lastCheckedAt: null, downloadedBytes: 0, totalBytes: null });
    const obBtns = [...document.querySelectorAll('button[data-ob-lang]')];
    const allDisabled = obBtns.length === 3 && obBtns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true");
    const jaObBtn = document.querySelector('button[data-ob-lang="ja"]');
    jaObBtn.disabled = false;
    jaObBtn.click();
    return {
      allDisabled,
      calls: [...window.__langRace.calls],
      activeIsBody: document.activeElement === document.body,
    };
  })()`);
  assert.equal(obMidSave.allDisabled, true, "Onboarding Welcome language buttons must stay disabled & busy across mid-save re-renders");
  assert.deepEqual(obMidSave.calls, ["ja", "en", "en", "ja", "ko"], "Onboarding concurrent click must not trigger a second IPC call");
  assert.equal(obMidSave.activeIsBody, false, "Onboarding focus must not drop to document.body while saving");

  await evaluate('window.__langRace.resolvePendingSave()');
  await waitFor('document.documentElement.lang === "ko" && !document.querySelector(\'button[data-ob-lang="ko"]\')?.disabled');
  const obResolved = await evaluate(`({
    diskLang: window.__langRace.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    activeObLang: document.activeElement?.dataset?.obLang ?? null,
    activeIsBody: document.activeElement === document.body,
  })`);
  assert.deepEqual(obResolved, {
    diskLang: "ko",
    storageLang: "ko",
    docLang: "ko",
    activeObLang: "ko",
    activeIsBody: false,
  });
  assert.deepEqual(consoleErrors, [], `unexpected desktop runtime errors: ${consoleErrors.join("; ")}`);

  // ── Part 2: Plain non-desktop browser mode (no Tauri IPC) updates localStorage and UI immediately ──
  const browserLoadWaiters = [];
  const browserErrors = [];
  const browser = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (browserLoadWaiters.length) browserLoadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") browserErrors.push(params.exceptionDetails?.text || "exception");
  });
  await browser.send("Page.enable");
  await browser.send("Runtime.enable");
  const browserLoaded = new Promise((resolve) => browserLoadWaiters.push(resolve));
  await browser.send("Page.navigate", { url: `${url}?lang=en` });
  await browserLoaded;
  await browser.waitFor('document.documentElement.lang === "en"');

  await browser.evaluate(`(() => {
    document.querySelector('#settings button[data-lang="ko"]').click();
    document.querySelector('#settings button[data-lang="ja"]').click();
  })()`);
  await browser.waitFor('document.documentElement.lang === "ja"');
  const browserState = await browser.evaluate(`(() => {
    const btns = [...document.querySelectorAll('#settings button[data-lang]')];
    return {
      hasDesktopUI: Boolean(window.AlibaiDesktopUI?.isActive?.()),
      docLang: document.documentElement.lang,
      storageLang: localStorage.getItem("alibai-lang"),
      urlLang: new URL(location.href).searchParams.get("lang"),
      jaPressed: document.querySelector('#settings button[data-lang="ja"]')?.getAttribute("aria-pressed"),
      anyDisabled: btns.some((b) => b.disabled || b.hasAttribute("aria-busy")),
    };
  })()`);
  assert.deepEqual(browserState, {
    hasDesktopUI: false,
    docLang: "ja",
    storageLang: "ja",
    urlLang: "ja",
    jaPressed: "true",
    anyDisabled: false,
  });
  assert.deepEqual(browserErrors, [], `unexpected browser runtime errors: ${browserErrors.join("; ")}`);
});

test("PR #114 startup-pending & URL desktop language races: blocks browser fallback while get_desktop_state is pending, preserves init-failure fallback, persists explicit URL-match re-select, syncs stale ?lang= across reload, and preserves URL on failed saves", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  // ── Part 1: Startup get_desktop_state pending vs resolution ──
  const pendingLoadWaiters = [];
  const pendingErrors = [];
  const pending = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (pendingLoadWaiters.length) pendingLoadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") pendingErrors.push(params.exceptionDetails?.text || "exception");
  });
  await pending.send("Page.enable");
  await pending.send("Runtime.enable");
  await pending.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
      window.__initRace = {
        diskLang: "ko",
        calls: [],
        resolveInit: null,
        rejectInit: null,
      };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return await new Promise((resolve, reject) => {
                window.__initRace.resolveInit = () => resolve({
                  appVersion: "0.2.1",
                  onboardingCompleted: true,
                  onboardingSkipped: false,
                  shouldShowOnboarding: false,
                  autoCheckUpdates: true,
                  language: window.__initRace.diskLang,
                  runsTableColumns: null,
                  reduceTransparency: false,
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  pendingSettings: null,
                });
                window.__initRace.rejectInit = (msg) => reject(new Error(msg || "desktop bridge unavailable"));
              });
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "set_desktop_language") {
              window.__initRace.calls.push(args?.language);
              window.__initRace.diskLang = args?.language ?? window.__initRace.diskLang;
              return { language: window.__initRace.diskLang };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const p1Loaded = new Promise((resolve) => pendingLoadWaiters.push(resolve));
  await pending.send("Page.navigate", { url });
  await p1Loaded;
  await pending.waitFor('typeof window.__initRace?.resolveInit === "function"');

  // Open topbar gear popover while get_desktop_state is still in flight and click ja (both normal & forced)
  const whilePending = await pending.evaluate(`(() => {
    document.getElementById("settings-toggle").click();
    const btns = [...document.querySelectorAll('#settings button[data-lang]')];
    const allLockedBefore = btns.length === 3 && btns.every((b) => b.disabled && b.getAttribute("aria-busy") === "true");
    const jaBtn = document.querySelector('#settings button[data-lang="ja"]');
    jaBtn.click();
    jaBtn.disabled = false;
    jaBtn.click();
    return {
      isActive: Boolean(window.AlibaiDesktopUI?.isActive?.()),
      isInitializing: Boolean(window.AlibaiDesktopUI?.isInitializing?.()),
      popoverOpen: document.getElementById("settings").matches(":popover-open"),
      allLockedBefore,
      calls: [...window.__initRace.calls],
      urlLang: new URL(location.href).searchParams.get("lang"),
      storageLang: localStorage.getItem("alibai-lang"),
      docLang: document.documentElement.lang,
    };
  })()`);
  assert.deepEqual(whilePending, {
    isActive: false,
    isInitializing: true,
    popoverOpen: true,
    allLockedBefore: true,
    calls: [],
    urlLang: null,
    storageLang: null,
    docLang: "en",
  });

  // Resolve get_desktop_state -> disk/UI/localStorage become ko with ZERO ?lang=ja URL drift, and controls unlock
  await pending.evaluate('window.__initRace.resolveInit()');
  await pending.waitFor('window.AlibaiDesktopUI?.isActive?.() && !window.AlibaiDesktopUI?.isInitializing?.() && document.documentElement.lang === "ko"');
  const afterInitResolve = await pending.evaluate(`(() => {
    const btns = [...document.querySelectorAll('#settings button[data-lang]')];
    return {
      diskLang: window.__initRace.diskLang,
      docLang: document.documentElement.lang,
      storageLang: localStorage.getItem("alibai-lang"),
      urlLang: new URL(location.href).searchParams.get("lang"),
      calls: [...window.__initRace.calls],
      allUnlocked: btns.length === 3 && btns.every((b) => !b.disabled && !b.hasAttribute("aria-busy")),
    };
  })()`);
  assert.deepEqual(afterInitResolve, {
    diskLang: "ko",
    docLang: "ko",
    storageLang: "ko",
    urlLang: null,
    calls: [],
    allUnlocked: true,
  });

  // Now clicking ja in #settings popover uses desktop IPC cleanly
  await pending.evaluate('document.querySelector(\'#settings button[data-lang="ja"]\').click()');
  await pending.waitFor('document.documentElement.lang === "ja" && window.__initRace.diskLang === "ja"');
  assert.deepEqual(await pending.evaluate('({ calls: [...window.__initRace.calls], storage: localStorage.getItem("alibai-lang"), urlLang: new URL(location.href).searchParams.get("lang") })'), {
    calls: ["ja"],
    storage: "ja",
    urlLang: "ja",
  });
  assert.deepEqual(pendingErrors, [], `unexpected startup-pending errors: ${pendingErrors.join("; ")}`);

  // ── Part 2: Desktop init failure cleanly unlocks and falls back to plain-browser mode ──
  const failInitWaiters = [];
  const failInitErrors = [];
  const failInit = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (failInitWaiters.length) failInitWaiters.shift()();
    if (method === "Runtime.exceptionThrown") failInitErrors.push(params.exceptionDetails?.text || "exception");
  });
  await failInit.send("Page.enable");
  await failInit.send("Runtime.enable");
  await failInit.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      Object.defineProperty(navigator, "languages", { value: ["en-US"], configurable: true });
      window.__initFail = { calls: [], rejectInit: null };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return await new Promise((_, reject) => {
                window.__initFail.rejectInit = () => reject(new Error("bridge unavailable"));
              });
            }
            if (cmd === "set_desktop_language") {
              window.__initFail.calls.push(args?.language);
              return { language: args?.language };
            }
            throw new Error("unsupported: " + cmd);
          },
        },
      };
    })()`,
  });
  const fLoaded = new Promise((resolve) => failInitWaiters.push(resolve));
  await failInit.send("Page.navigate", { url });
  await fLoaded;
  await failInit.waitFor('typeof window.__initFail?.rejectInit === "function"');
  // While pending, forced ja click must not mutate URL or localStorage
  assert.deepEqual(await failInit.evaluate(`(() => {
    const jaBtn = document.querySelector('#settings button[data-lang="ja"]');
    const wasDisabled = jaBtn.disabled && jaBtn.getAttribute("aria-busy") === "true";
    jaBtn.disabled = false;
    jaBtn.click();
    return {
      wasDisabled,
      urlLang: new URL(location.href).searchParams.get("lang"),
      storageLang: localStorage.getItem("alibai-lang"),
      docLang: document.documentElement.lang,
    };
  })()`), {
    wasDisabled: true,
    urlLang: null,
    storageLang: null,
    docLang: "en",
  });
  // Reject desktop init -> falls back to plain browser mode
  await failInit.evaluate('window.__initFail.rejectInit()');
  await failInit.waitFor('!window.AlibaiDesktopUI?.isInitializing?.() && !document.querySelector(\'#settings button[data-lang="ja"]\').disabled');
  await failInit.evaluate('document.querySelector(\'#settings button[data-lang="ja"]\').click()');
  await failInit.waitFor('document.documentElement.lang === "ja"');
  assert.deepEqual(await failInit.evaluate(`({
    isActive: Boolean(window.AlibaiDesktopUI?.isActive?.()),
    calls: [...window.__initFail.calls],
    docLang: document.documentElement.lang,
    storageLang: localStorage.getItem("alibai-lang"),
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    isActive: false,
    calls: [],
    docLang: "ja",
    storageLang: "ja",
    urlLang: "ja",
  });
  assert.deepEqual(failInitErrors, [], `unexpected init-failure fallback errors: ${failInitErrors.join("; ")}`);

  // ── Part 3: Disk ko + URL ?lang=ja mismatch, explicit ja re-select, explicit en save + reload, and post-failure URL consistency ──
  const urlWaiters = [];
  const urlErrors = [];
  const urlRace = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (urlWaiters.length) urlWaiters.shift()();
    if (method === "Runtime.exceptionThrown") urlErrors.push(params.exceptionDetails?.text || "exception");
  });
  await urlRace.send("Page.enable");
  await urlRace.send("Runtime.enable");
  await urlRace.send("Emulation.setDeviceMetricsOverride", { width: 1060, height: 780, deviceScaleFactor: 2, mobile: false });
  await urlRace.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      if (!sessionStorage.getItem("__qaDiskLang")) sessionStorage.setItem("__qaDiskLang", "ko");
      window.__urlLang = {
        get diskLang() { return sessionStorage.getItem("__qaDiskLang"); },
        set diskLang(v) { sessionStorage.setItem("__qaDiskLang", v); },
        calls: [],
        failNextSave: false,
      };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: window.__urlLang.diskLang,
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "set_desktop_language") {
              window.__urlLang.calls.push(args?.language);
              if (window.__urlLang.failNextSave) {
                window.__urlLang.failNextSave = false;
                throw new Error("EACCES: desktop.json read-only");
              }
              window.__urlLang.diskLang = args?.language ?? window.__urlLang.diskLang;
              return { language: window.__urlLang.diskLang };
            }
            return null;
          },
        },
      };
    })()`,
  });

  // 3a. Disk ko + URL ?lang=ja -> pre-save displays ja without writing disk -> explicit ja popover click persists ja via IPC
  const u1Loaded = new Promise((resolve) => urlWaiters.push(resolve));
  await urlRace.send("Page.navigate", { url: `${url}?lang=ja` });
  await u1Loaded;
  await urlRace.waitFor('window.AlibaiDesktopUI?.isActive?.()');

  assert.deepEqual(await urlRace.evaluate(`({
    docLang: document.documentElement.lang,
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    urlLang: new URL(location.href).searchParams.get("lang"),
    calls: [...window.__urlLang.calls],
  })`), {
    docLang: "ja",
    diskLang: "ko",
    storageLang: null,
    urlLang: "ja",
    calls: [],
  });

  await urlRace.evaluate('document.querySelector(\'#settings button[data-lang="ja"]\').click()');
  await urlRace.waitFor('window.__urlLang.diskLang === "ja"');
  assert.deepEqual(await urlRace.evaluate(`({
    docLang: document.documentElement.lang,
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    urlLang: new URL(location.href).searchParams.get("lang"),
    calls: [...window.__urlLang.calls],
  })`), {
    docLang: "ja",
    diskLang: "ja",
    storageLang: "ja",
    urlLang: "ja",
    calls: ["ja"],
  });

  // 3b. Same mismatch via Settings General: disk ko + URL ?lang=ja -> explicit ja click in Settings persists ja via IPC
  await urlRace.evaluate('sessionStorage.setItem("__qaDiskLang", "ko"); localStorage.removeItem("alibai-lang");');
  const u2Loaded = new Promise((resolve) => urlWaiters.push(resolve));
  await urlRace.send("Page.navigate", { url: `${url}?lang=ja` });
  await u2Loaded;
  await urlRace.waitFor('window.AlibaiDesktopUI?.isActive?.()');
  await urlRace.evaluate('document.getElementById("settings-toggle").click()');
  await urlRace.waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "一般"');
  assert.equal(await urlRace.evaluate('window.__urlLang.diskLang'), "ko");

  await urlRace.evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await urlRace.waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await urlRace.evaluate('const b = document.querySelector(\'button[data-st-lang="ja"]\'); b.focus(); b.click();');
  await urlRace.waitFor('window.__urlLang.diskLang === "ja" && !document.querySelector(\'button[data-st-lang-trigger="true"]\').disabled');
  assert.deepEqual(await urlRace.evaluate(`({
    calls: [...window.__urlLang.calls],
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    urlLang: new URL(location.href).searchParams.get("lang"),
    activeIsLangTrigger: document.activeElement?.dataset?.stLangTrigger === "true",
  })`), {
    calls: ["ja"],
    diskLang: "ja",
    storageLang: "ja",
    docLang: "ja",
    urlLang: "ja",
    activeIsLangTrigger: true,
  });

  // 3c. Disk ko + URL ?lang=ja -> explicit en save updates disk/localStorage/UI/URL -> reload preserves en -> subsequent failed ko save keeps all 4 at en
  await urlRace.evaluate('sessionStorage.setItem("__qaDiskLang", "ko"); localStorage.removeItem("alibai-lang");');
  const u3Loaded = new Promise((resolve) => urlWaiters.push(resolve));
  await urlRace.send("Page.navigate", { url: `${url}?lang=ja` });
  await u3Loaded;
  await urlRace.waitFor('window.AlibaiDesktopUI?.isActive?.()');
  await urlRace.evaluate('document.getElementById("settings-toggle").click()');
  await urlRace.waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "一般"');

  await urlRace.evaluate('document.querySelector(\'button[data-st-lang="en"]\').click()');
  await urlRace.waitFor('document.documentElement.lang === "en" && document.querySelector(".al-settings-pane-title")?.textContent === "General"');
  assert.deepEqual(await urlRace.evaluate(`({
    calls: [...window.__urlLang.calls],
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    calls: ["en"],
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    urlLang: "en",
  });

  // Reload page -> stale ?lang=ja must NOT override saved en
  const u3Reloaded = new Promise((resolve) => urlWaiters.push(resolve));
  await urlRace.send("Page.reload", { ignoreCache: true });
  await u3Reloaded;
  await urlRace.waitFor('window.AlibaiDesktopUI?.isActive?.()');
  assert.deepEqual(await urlRace.evaluate(`({
    calls: [...window.__urlLang.calls],
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    calls: [],
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    urlLang: "en",
  });

  // Subsequent failed ko save from Settings General AND #settings popover must keep UI, disk, localStorage, AND URL all at en
  await urlRace.evaluate('document.getElementById("settings-toggle").click()');
  await urlRace.waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "General"');
  await urlRace.evaluate('window.__urlLang.failNextSave = true; document.querySelector(\'button[data-st-lang="ko"]\').click();');
  await urlRace.waitFor('Boolean(document.querySelector(\'[data-st-lang-error="true"]\'))');
  assert.deepEqual(await urlRace.evaluate(`({
    calls: [...window.__urlLang.calls],
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    paneTitle: document.querySelector(".al-settings-pane-title")?.textContent,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    calls: ["ko"],
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    paneTitle: "General",
    urlLang: "en",
  });

  await urlRace.evaluate('window.__urlLang.failNextSave = true; document.querySelector(\'#settings button[data-lang="ko"]\').click();');
  await urlRace.waitFor('window.__urlLang.calls.length === 2 && !document.querySelector(\'#settings button[data-lang="ko"]\').disabled');
  assert.deepEqual(await urlRace.evaluate(`({
    calls: [...window.__urlLang.calls],
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    paneTitle: document.querySelector(".al-settings-pane-title")?.textContent,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    calls: ["ko", "ko"],
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    paneTitle: "General",
    urlLang: "en",
  });

  // Onboarding Welcome switcher also preserves URL on failure and syncs URL on success
  await urlRace.evaluate('window.AlibaiDesktopUI.openOnboarding()');
  await urlRace.waitFor('Boolean(document.querySelector(\'button[data-ob-lang="ko"]\'))');
  await urlRace.evaluate('window.__urlLang.failNextSave = true; document.querySelector(\'button[data-ob-lang="ko"]\').click();');
  await urlRace.waitFor('Boolean(document.querySelector(\'[data-st-lang-error="true"]\'))');
  assert.deepEqual(await urlRace.evaluate(`({
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    diskLang: "en",
    storageLang: "en",
    docLang: "en",
    urlLang: "en",
  });
  await urlRace.evaluate('document.querySelector(\'button[data-ob-lang="ja"]\').click()');
  await urlRace.waitFor('document.documentElement.lang === "ja" && window.__urlLang.diskLang === "ja"');
  assert.deepEqual(await urlRace.evaluate(`({
    diskLang: window.__urlLang.diskLang,
    storageLang: localStorage.getItem("alibai-lang"),
    docLang: document.documentElement.lang,
    urlLang: new URL(location.href).searchParams.get("lang"),
  })`), {
    diskLang: "ja",
    storageLang: "ja",
    docLang: "ja",
    urlLang: "ja",
  });
  assert.deepEqual(urlErrors, [], `unexpected URL-race errors: ${urlErrors.join("; ")}`);
});

test("Settings v2 in-app page: neutral grouped sidebar, Back restores run selection/scroll/focus, layered Escape peels one layer at a time, 640x480 keyboard page-selector menu, and Cancel default focus with 0 writes", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, dataDir, configDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
    seedRun: true,
    seedPresets: {
      presets: {
        mobile: { targets: [], web: { widths: [390, 1280] } },
      },
      defaultPresets: { web: "mobile" },
    },
  });

  // Seed enough completed runs so the main runs list scrolls cleanly!
  const store = new RunStore(dataDir);
  const seededIds = [];
  for (let i = 0; i < 24; i++) {
    const id = randomUUID();
    seededIds.push(id);
    const createdAt = new Date(Date.now() - (i + 1) * 60_000).toISOString();
    await store.start({
      formatVersion: 2,
      id,
      title: `Scrollable case #${String(i + 1).padStart(2, "0")}`,
      summary: "Seeded for scroll & selection restoration check",
      platform: "web",
      createdAt,
      endedAt: createdAt,
      verdict: "pass",
      git: { branch: "feat/v2-check", baseSha: "a".repeat(40), headSha: "b".repeat(40), dirty: false },
      project: { name: "existing-repo", commonDir: join(root, "existing/.git"), worktree: join(root, "existing") },
      steps: [],
      checks: [],
    });
  }

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") consoleErrors.push(params.exceptionDetails?.text || "exception");
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__v2 = { uninstallCalls: 0, cleanupCalls: 0, putCalls: 0 };
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const u = typeof input === "string" ? input : input?.url || "";
        if (u.includes("/api/devices") && (init?.method || "GET").toUpperCase() === "PUT") {
          window.__v2.putCalls++;
        }
        return origFetch(input, init);
      };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "uninstall_cli_command") { window.__v2.uninstallCalls++; return { removed: [], skipped: [], failed: [] }; }
            if (cmd === "run_desktop_cleanup_command") { window.__v2.cleanupCalls++; return {}; }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.() && document.querySelectorAll("tbody tr").length >= 20');

  // 1. Enter selection mode, select a specific run, scroll down, then open Settings via gear button
  const targetRunId = seededIds[5];
  await evaluate(`(() => {
    const toggleSel = document.querySelector('.run-cleanup-toggle');
    if (toggleSel) toggleSel.click();
  })()`);
  await waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select'))`);
  await evaluate(`(() => {
    const cb = document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select');
    cb.click();
    window.scrollTo(0, 260);
  })()`);
  await waitFor('window.scrollY >= 200');
  const scrollBefore = await evaluate('window.scrollY');
  assert.ok(scrollBefore >= 200, `Expected scrolled runs list before opening Settings, got scrollY=${scrollBefore}`);

  await evaluate('document.getElementById("settings-toggle").focus(); document.getElementById("settings-toggle").click();');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // 2. Verify neutral active sidebar styling (uses --al-fill, NOT coral --al-accent) & grouped labels
  const sidebarCheck = await evaluate(`(() => {
    const active = document.querySelector('.al-settings-nav__item[aria-current="page"]');
    const rootStyle = getComputedStyle(document.documentElement);
    const activeBg = getComputedStyle(active).backgroundColor;
    const probe = (v) => {
      const d = document.createElement("div");
      d.style.color = v;
      document.body.append(d);
      const rgb = getComputedStyle(d).color;
      d.remove();
      return rgb;
    };
    return {
      activeBg,
      fillRgb: probe(rootStyle.getPropertyValue("--al-fill").trim()),
      accentRgb: probe(rootStyle.getPropertyValue("--al-accent").trim()),
      groupTexts: [...document.querySelectorAll(".al-settings-sidebar .al-settings-nav__group")].map((el) => el.textContent.trim()),
      hasModalClass: Boolean(document.querySelector(".al-desktop-overlay--modal")),
      hasPageClass: Boolean(document.querySelector(".al-desktop-overlay--settings-page")),
    };
  })()`);
  assert.equal(sidebarCheck.activeBg, sidebarCheck.fillRgb, "Active sidebar item must use neutral --al-fill background");
  assert.notEqual(sidebarCheck.activeBg, sidebarCheck.accentRgb, "Active sidebar item must not use coral accent");
  assert.deepEqual(sidebarCheck.groupTexts, ["Alibai", "연결", "검사"]);
  assert.equal(sidebarCheck.hasModalClass, false);
  assert.equal(sidebarCheck.hasPageClass, true);

  // 3. Layered Escape: Layer 2 (General Language popup) -> closes only popup, stays in Settings
  await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "false"');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "1st Escape must only close Language popup, staying in Settings");
  assert.equal(await evaluate('document.activeElement?.dataset?.stLangTrigger'), "true");

  // 4. Layered Escape: Layer 1 (CLI cleanup sheet — Cancel focused by default, 0 writes) -> closes only sheet, stays in Settings
  await evaluate('document.querySelector(\'button[data-settings-tab="cli"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-cleanup-trigger="all"]\'))');
  await evaluate('document.querySelector(\'button[data-cleanup-trigger="all"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-cleanup-dialog="true"]\'))');
  assert.equal(await evaluate('document.activeElement?.dataset?.cleanupCancel'), "true", "Cleanup confirmation sheet must default focus to Cancel");
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(\'[data-cleanup-dialog="true"]\')');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "Escape on cleanup sheet must keep Settings open");
  assert.equal(await evaluate('document.activeElement?.dataset?.cleanupTrigger'), "all");
  assert.equal(await evaluate('window.__v2.uninstallCalls + window.__v2.cleanupCalls'), 0);

  // 5. Layered Escape: Devices preset delete sheet (Cancel default focus, 0 writes) + Devices preset editor text input (blur -> exit editor -> exit Settings)
  await evaluate('document.querySelector(\'button[data-settings-tab="devices"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-preset-delete-trigger="mobile"]\'))');
  await evaluate('document.querySelector(\'button[data-preset-delete-trigger="mobile"]\').click()');
  await waitFor('Boolean(document.querySelector(\'[data-preset-delete-dialog="true"]\'))');
  assert.equal(await evaluate('document.activeElement?.dataset?.presetDeleteCancel'), "true", "Preset delete sheet must default focus to Cancel");
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(\'[data-preset-delete-dialog="true"]\')');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true);
  assert.equal(await evaluate('window.__v2.putCalls'), 0);

  // Open preset editor -> focus name input -> 1st Escape blurs input (stays in editor) -> 2nd Escape exits editor (stays in Settings)
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:mobile"]\').click()');
  await waitFor('Boolean(document.getElementById("al-st-preset-name"))');
  await evaluate('document.getElementById("al-st-preset-name").focus()');
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  assert.equal(await evaluate('document.activeElement?.id !== "al-st-preset-name" && Boolean(document.getElementById("al-st-preset-name"))'), true, "1st Escape blurs text input while staying in preset editor");
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.getElementById("al-st-preset-name")');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "2nd Escape exits preset editor while staying in Settings");

  // 6. Narrow 640x480 keyboard page-selector menu + Escape layer
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  await evaluate('const tr = document.querySelector(\'button[data-settings-page-trigger="true"]\'); tr.focus(); tr.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));');
  await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  assert.equal(await evaluate('document.activeElement?.dataset?.settingsTabMenu'), "devices", "ArrowDown on trigger opens menu focused on current page");
  // Escape closes ONLY page-selector menu and restores focus to trigger
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "false"');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "Escape on page-selector menu must stay in Settings");
  assert.equal(await evaluate('document.activeElement?.dataset?.settingsPageTrigger'), "true");

  // 7. Return via compact Back (앱으로) restores runs selection, scrollY, and focus to #settings-toggle!
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-settings-page")');
  const restored = await evaluate(`({
    scrollY: window.scrollY,
    checked: Boolean(document.querySelector('tbody tr[data-run-id="${targetRunId}"] input[type="checkbox"]')?.checked),
    activeId: document.activeElement?.id ?? null,
    appAriaHidden: document.getElementById("app")?.getAttribute("aria-hidden"),
  })`);
  assert.equal(restored.scrollY, scrollBefore, "Returning via Back must restore previous scroll position");
  assert.equal(restored.checked, true, "Returning via Back must preserve selected run checkbox");
  assert.equal(restored.activeId, "settings-toggle", "Returning via Back must restore focus to trigger");
  assert.equal(restored.appAriaHidden, null, "Main app must not remain aria-hidden after returning");

  // Disk config untouched by all canceled dangerous actions
  assert.equal(Object.hasOwn(JSON.parse(await readFile(join(configDir, "config.json"), "utf8")).presets, "mobile"), true);
  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Popover API compatibility: unsupported :popover-open SyntaxError and missing hidePopover never break Settings, tray CLI/Updates, or Onboarding", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      // Simulate an older WebView where :popover-open throws DOMException('SyntaxError') and hidePopover is unavailable.
      const origMatches = Element.prototype.matches;
      Element.prototype.matches = function(selector) {
        if (String(selector).includes(":popover-open")) {
          throw new DOMException("Failed to execute 'matches' on 'Element': ':popover-open' is not a valid selector.", "SyntaxError");
        }
        return origMatches.call(this, selector);
      };
      Object.defineProperty(HTMLElement.prototype, "hidePopover", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      const listeners = new Map();
      window.__emitTauri = (name, payload) => {
        for (const fn of listeners.get(name) ?? []) fn({ payload });
      };
      window.__popCompat = { checkUpdatesCalls: 0 };
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            const list = listeners.get(name) ?? [];
            list.push(cb);
            listeners.set(name, list);
            return () => {};
          },
        },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "check_for_updates") {
              window.__popCompat.checkUpdatesCalls++;
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: new Date().toISOString(),
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.() && document.querySelectorAll("tbody tr").length >= 1');

  // 1. Gear button opens Settings cleanly
  await evaluate('document.getElementById("settings-toggle").click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // 2. Return to main app, then open Settings -> CLI via tray event
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-settings-page")');
  await evaluate('window.__emitTauri("alibai://open-settings", { tab: "cli" })');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "CLI"');

  // 3. Return to main app, then open Settings -> Updates with checkUpdates via tray event
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-settings-page")');
  await evaluate('window.__emitTauri("alibai://open-settings", { tab: "updates", checkUpdates: true })');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "업데이트" && window.__popCompat.checkUpdatesCalls === 1');

  // 4. Open Onboarding from Settings General cleanly
  await evaluate('document.querySelector(\'button[data-settings-tab="general"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-st-reopen-onboarding="true"]\'))');
  await evaluate('document.querySelector(\'button[data-st-reopen-onboarding="true"]\').click()');
  await waitFor('document.querySelector(".ob-card")?.dataset.step === "1"');

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors under legacy Popover API fallback: ${consoleErrors.join("; ")}`);
});

test("Settings language save re-render restores runs-list focus/scroll/selection AND detail metadata details open + summary focus on return", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const store = new RunStore(dataDir);
  const seededIds = [];
  for (let i = 0; i < 24; i++) {
    const id = randomUUID();
    seededIds.push(id);
    const createdAt = new Date(Date.now() - (i + 1) * 60_000).toISOString();
    await store.start({
      formatVersion: 2,
      id,
      title: `Restore target #${String(i + 1).padStart(2, "0")}`,
      summary: "Seeded for post-language-save restoration check",
      platform: "web",
      createdAt,
      endedAt: createdAt,
      verdict: "pass",
      git: { branch: "feat/restore-focus", baseSha: "a".repeat(40), headSha: "b".repeat(40), dirty: false },
      project: { name: "existing-repo", commonDir: join(root, "existing/.git"), worktree: join(root, "existing") },
      steps: [],
      checks: [],
    });
  }

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__langState = { saved: [], current: "ko" };
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: window.__langState.current,
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "set_desktop_language") {
              window.__langState.current = args.language;
              window.__langState.saved.push(args.language);
              return args.language;
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.() && document.querySelectorAll("tbody tr").length >= 20');

  // Part A: Runs list selection + checkbox focus + scroll offset -> Settings -> Language save (ko -> en) -> Return via Back
  const targetRunId = seededIds[6];
  await evaluate('document.querySelector(".run-cleanup-toggle").click()');
  await waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select'))`);
  await evaluate(`(() => {
    const cb = document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select');
    cb.click();
    window.scrollTo(0, 260);
    cb.focus({ preventScroll: true });
    window.__prevCheckboxNode = cb;
  })()`);
  await waitFor('window.scrollY >= 200');
  const listScrollBefore = await evaluate('window.scrollY');

  // Open Settings via Cmd+, while focus is on the runs-list checkbox
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }))');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // Change & save language ko -> en inside Settings (triggers viewer.js render() replacing #app DOM!)
  await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-lang="en"]\') !== null');
  await evaluate('document.querySelector(\'button[data-st-lang="en"]\').click()');
  await waitFor('document.documentElement.lang === "en" && document.querySelector(".al-settings-pane-title")?.textContent === "General"');

  // Return via Back button
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-settings-page")');

  const restoredList = await evaluate(`({
    hash: location.hash,
    scrollY: window.scrollY,
    prevDetached: !window.__prevCheckboxNode.isConnected,
    checkboxChecked: Boolean(document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select')?.checked),
    activeIsTargetCheckbox: document.activeElement === document.querySelector('tbody tr[data-run-id="${targetRunId}"] input.run-select'),
    activeId: document.activeElement?.id ?? null,
    activeTag: document.activeElement?.tagName ?? null,
  })`);
  assert.equal(restoredList.prevDetached, true, "Language save must have re-rendered #app DOM");
  assert.equal(restoredList.hash, "");
  assert.equal(restoredList.scrollY, listScrollBefore, "Runs list scroll position must be restored after language save");
  assert.equal(restoredList.checkboxChecked, true, "Runs list selection must survive language save re-render");
  assert.equal(restoredList.activeIsTargetCheckbox, true, `Runs list semantic focus must be restored after DOM replacement (got ${restoredList.activeTag}#${restoredList.activeId})`);

  // Also exit cleanup mode, focus a row link, change language en -> ja, and return via top-level Escape
  await evaluate('document.querySelector(".run-cleanup-cancel").click()');
  await waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${targetRunId}"] .case-title a'))`);
  await evaluate(`(() => {
    const linkEl = document.querySelector('tbody tr[data-run-id="${targetRunId}"] .case-title a');
    window.scrollTo(0, 240);
    linkEl.focus({ preventScroll: true });
  })()`);
  const linkScrollBefore = await evaluate('window.scrollY');
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }))');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "General"');
  await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-lang="ja"]\') !== null');
  await evaluate('document.querySelector(\'button[data-st-lang="ja"]\').click()');
  await waitFor('document.documentElement.lang === "ja"');
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(".al-settings-page")');
  const restoredLink = await evaluate(`({
    scrollY: window.scrollY,
    activeIsRowLink: document.activeElement === document.querySelector('tbody tr[data-run-id="${targetRunId}"] .case-title a'),
    activeHref: document.activeElement?.getAttribute?.("href") ?? null,
  })`);
  assert.equal(restoredLink.scrollY, linkScrollBefore, "Runs list link scroll must be restored on Escape return");
  assert.equal(restoredLink.activeIsRowLink, true, `Runs list row link focus must be restored on Escape return (got href=${restoredLink.activeHref})`);

  // Part B: Detail view with metadata <details> expanded & <summary> focused -> Settings -> Language save (ja -> ko) -> Return via Escape
  await evaluate(`document.querySelector('tbody tr[data-run-id="${targetRunId}"] .case-title a').click()`);
  await waitFor('Boolean(document.querySelector(".case-detail details.case-metadata > summary"))');
  await evaluate(`(() => {
    const summary = document.querySelector(".case-detail details.case-metadata > summary");
    summary.click();
    summary.focus({ preventScroll: true });
    window.__prevSummaryNode = summary;
  })()`);
  await waitFor('document.querySelector(".case-detail details.case-metadata")?.open === true');
  assert.equal(await evaluate('document.activeElement === document.querySelector(".case-detail details.case-metadata > summary")'), true);

  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: ",", metaKey: true, bubbles: true, cancelable: true }))');
  await waitFor('Boolean(document.querySelector(".al-settings-page"))');
  await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-lang="ko"]\') !== null');
  await evaluate('document.querySelector(\'button[data-st-lang="ko"]\').click()');
  await waitFor('document.documentElement.lang === "ko" && document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // Return via top-level Escape
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await waitFor('!document.querySelector(".al-settings-page")');

  const restoredDetail = await evaluate(`({
    hash: location.hash,
    prevDetached: !window.__prevSummaryNode.isConnected,
    detailsOpen: Boolean(document.querySelector(".case-detail details.case-metadata")?.open),
    activeIsSummary: document.activeElement === document.querySelector(".case-detail details.case-metadata > summary"),
    summaryText: document.querySelector(".case-detail details.case-metadata > summary")?.textContent?.trim() ?? null,
    activeTag: document.activeElement?.tagName ?? null,
    activeId: document.activeElement?.id ?? null,
  })`);
  assert.equal(restoredDetail.prevDetached, true, "Language save must have re-rendered detail DOM");
  assert.equal(restoredDetail.hash, `#case/${targetRunId}`);
  assert.equal(restoredDetail.detailsOpen, true, "Detail metadata <details> must remain expanded after language save re-render");
  assert.equal(restoredDetail.activeIsSummary, true, `Detail metadata <summary> focus must be restored after language save re-render (got ${restoredDetail.activeTag}#${restoredDetail.activeId})`);
  assert.match(restoredDetail.summaryText, /^자세히.*브랜치/);

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("First-click activation when Language, Theme, or 640x480 Page-Selector menu is open, while inert outside click only dismisses", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const realClick = async (selector) => {
    const pt = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, `Expected element to click: ${selector}`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  };

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  // Open Settings at 1080x640
  await realClick("#settings-toggle");
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  // 1. Open Theme popup -> 1st real click on Language trigger switches directly to Language popup!
  await realClick('button[data-st-theme-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-theme-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await realClick('button[data-st-lang-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  assert.equal(await evaluate('document.querySelector(\'button[data-st-theme-trigger="true"]\')?.getAttribute("aria-expanded")'), "false");

  // 2. Inert outside click (pane heading) closes Language popup and STAYS in Settings!
  await realClick(".al-settings-pane-title");
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "false"');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "Inert outside click must stay in Settings");

  // 3. Language popup open -> 1st real click on Back (돌아가기) exits Settings immediately!
  await realClick('button[data-st-lang-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await realClick('button[data-settings-back="true"]');
  await waitFor('!document.querySelector(".al-settings-page")');

  // 4. Theme popup open -> 1st real click on Back (돌아가기) exits Settings immediately!
  await realClick("#settings-toggle");
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await realClick('button[data-st-theme-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-theme-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await realClick('button[data-settings-back="true"]');
  await waitFor('!document.querySelector(".al-settings-page")');

  // 5. Narrow 640x480: Language popup open -> 1st real click on Page-Selector trigger opens Page-Selector immediately!
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  await realClick("#settings-toggle");
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await realClick('button[data-st-lang-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await realClick('button[data-settings-page-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  assert.equal(await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded")'), "false");

  // 6. Narrow 640x480: Inert outside click closes Page-Selector menu and STAYS in Settings!
  await realClick(".al-settings-pane-title");
  await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "false"');
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page"))'), true, "Inert outside click must stay in Settings");

  // 7. Narrow 640x480: Page-Selector menu open -> 1st real click on compact Back exits Settings immediately!
  await realClick('button[data-settings-page-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-settings-page-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await realClick('button[data-settings-back-compact="true"]');
  await waitFor('!document.querySelector(".al-settings-page")');

  // 8. Language popup open -> 1st click on Theme trigger (and 1st real click on sidebar CLI tab) activates immediately!
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });
  await realClick("#settings-toggle");
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await realClick('button[data-st-lang-trigger="true"]');
  await waitFor('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  await evaluate('document.querySelector(\'button[data-st-theme-trigger="true"]\').click()');
  await waitFor('document.querySelector(\'button[data-st-theme-trigger="true"]\')?.getAttribute("aria-expanded") === "true"');
  assert.equal(await evaluate('document.querySelector(\'button[data-st-lang-trigger="true"]\')?.getAttribute("aria-expanded")'), "false");
  await realClick('button[data-settings-tab="cli"]');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "CLI"');

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Devices preset name input 1st Escape keeps draft and focuses inside Settings without Tab escape, 2nd Escape closes editor and returns trigger focus", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
    seedPresets: {
      presets: {
        mobile: { targets: [], web: { widths: [390, 1280] } },
      },
      defaultPresets: { web: "mobile" },
    },
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const pressKey = async (key, code, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  await evaluate('void window.AlibaiDesktopUI.openSettings("devices")');
  await waitFor('Boolean(document.querySelector(\'button[data-focus-key="st-preset-edit:mobile"]\'))');

  // Sequence 1: Edit existing preset ("편집" trigger)
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:mobile"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  await evaluate(`(() => {
    const inp = document.getElementById("al-st-preset-name");
    inp.value = "mobile-unsaved-draft";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.focus();
  })()`);

  // 1st Escape: keeps draft + moves focus inside Settings (NOT document.body)
  await pressKey("Escape", "Escape", 27);
  const afterFirstEsc = await evaluate(`({
    stillInEditor: Boolean(document.getElementById("al-st-preset-name")),
    draftValue: document.getElementById("al-st-preset-name")?.value ?? null,
    activeIsBody: document.activeElement === document.body,
    activeIsInput: document.activeElement?.id === "al-st-preset-name",
    insideSettings: Boolean(document.querySelector(".al-settings-page")?.contains(document.activeElement)),
    activeTag: document.activeElement?.tagName ?? null,
  })`);
  assert.equal(afterFirstEsc.stillInEditor, true, "1st Escape must keep preset editor open");
  assert.equal(afterFirstEsc.draftValue, "mobile-unsaved-draft", "1st Escape must preserve unsaved draft");
  assert.equal(afterFirstEsc.activeIsInput, false, "1st Escape must leave text input");
  assert.equal(afterFirstEsc.activeIsBody, false, "1st Escape must NOT drop focus to document.body");
  assert.equal(afterFirstEsc.insideSettings, true, `1st Escape must keep focus inside Settings (got ${afterFirstEsc.activeTag})`);

  // Tab right after 1st Escape: MUST stay inside Settings (never escape to app/chrome)
  await pressKey("Tab", "Tab", 9);
  const afterTab = await evaluate(`({
    activeIsBody: document.activeElement === document.body,
    insideSettings: Boolean(document.querySelector(".al-settings-page")?.contains(document.activeElement)),
    activeFocusKey: document.activeElement?.dataset?.focusKey ?? null,
    activeTag: document.activeElement?.tagName ?? null,
  })`);
  assert.equal(afterTab.activeIsBody, false, "Tab after 1st Escape must not land on body");
  assert.equal(afterTab.insideSettings, true, `Tab after 1st Escape must stay inside Settings (got ${afterTab.activeTag} ${afterTab.activeFocusKey})`);

  // 2nd Escape: closes editor and returns focus to opener trigger ("편집") while staying on Devices page
  await pressKey("Escape", "Escape", 27);
  await waitFor('!document.getElementById("al-st-preset-name")');
  const afterSecondEsc = await evaluate(`({
    inSettings: Boolean(document.querySelector(".al-settings-page")),
    tab: window.AlibaiDesktopUI.getState().settingsTab,
    activeFocusKey: document.activeElement?.dataset?.focusKey ?? null,
  })`);
  assert.equal(afterSecondEsc.inSettings, true, "2nd Escape must stay in Settings");
  assert.equal(afterSecondEsc.tab, "devices");
  assert.equal(afterSecondEsc.activeFocusKey, "st-preset-edit:mobile", "2nd Escape must restore focus to preset edit trigger");

  // Sequence 2: New preset ("새 프리셋" trigger)
  await evaluate('document.querySelector(\'button[data-focus-key="st-devices-new"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  await evaluate(`(() => {
    const inp = document.getElementById("al-st-preset-name");
    inp.value = "new-draft-preset";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    inp.focus();
  })()`);
  await pressKey("Escape", "Escape", 27);
  assert.equal(await evaluate('document.getElementById("al-st-preset-name")?.value'), "new-draft-preset");
  assert.equal(await evaluate('document.activeElement !== document.body && Boolean(document.querySelector(".al-settings-page")?.contains(document.activeElement))'), true);
  await pressKey("Tab", "Tab", 9);
  assert.equal(await evaluate('Boolean(document.querySelector(".al-settings-page")?.contains(document.activeElement))'), true);
  await pressKey("Escape", "Escape", 27);
  await waitFor('!document.getElementById("al-st-preset-name")');
  assert.equal(await evaluate('document.activeElement?.dataset?.focusKey'), "st-devices-new", "2nd Escape from new preset editor must return focus to 새 프리셋 trigger");

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Settings scroll isolation: root document stays locked on wheel/PageDown across tabs/chrome/sheets, keyboard scrolls pane without hijacking controls, and exit restores exact app scroll & focus", { skip: !chromium, timeout: 60000 }, async (t) => {
  const presets = {};
  for (let i = 1; i <= 14; i++) {
    const label = `Preset ${String(i).padStart(2, "0")}`;
    presets[label] = { targets: [], web: { widths: [375, 768, 1280, 1440] } };
  }
  const { root, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex", "cursor", "antigravity"],
    seedPresets: { presets, defaultPresets: { web: "Preset 01" } },
  });

  // Seed 30 synthetic runs so the main runs table overflows vertically behind Settings.
  const store = new RunStore(dataDir);
  const runIds = [];
  for (let i = 1; i <= 30; i++) {
    const id = randomUUID();
    runIds.push(id);
    await store.start({
      formatVersion: 2,
      id,
      title: `Synthetic QA Run ${String(i).padStart(2, "0")}`,
      platform: "web",
      createdAt: new Date(Date.now() - i * 60_000).toISOString(),
      endedAt: new Date(Date.now() - i * 60_000 + 5_000).toISOString(),
      verdict: "pass",
      summary: `Summary for synthetic run ${i}`,
      git: { baseSha: "a".repeat(40), branch: `feat/run-${i}`, headSha: "b".repeat(40), dirty: false },
      project: { name: "qa-repo", commonDir: join(root, "qa/.git"), worktree: join(root, "qa") },
      steps: [],
      checks: [],
    });
  }

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      let autoCheck = true;
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: autoCheck,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: autoCheck,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "set_auto_check_updates") {
              autoCheck = Boolean(args?.enabled);
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: autoCheck,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const dispatchWheel = async (x, y, deltaY = 300) => {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
    await new Promise((r) => setTimeout(r, 80));
  };

  const pressKey = async (key, code, windowsVirtualKeyCode, modifiers = 0, text = undefined) => {
    const down = { type: "keyDown", key, code, windowsVirtualKeyCode, modifiers };
    if (text !== undefined) down.text = text;
    await send("Input.dispatchKeyEvent", down);
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers });
    await new Promise((r) => setTimeout(r, 40));
  };

  const realClickAt = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');
  await waitFor('document.querySelectorAll("tr[data-run-id]").length >= 30');

  // Scroll the main runs list down and focus a specific run link before opening Settings.
  const preOpen = await evaluate(`(() => {
    window.scrollTo(0, 420);
    const rows = [...document.querySelectorAll("tr[data-run-id]")];
    const targetRow = rows[12];
    const link = targetRow?.querySelector(".case-title a");
    link?.focus({ preventScroll: true });
    return {
      scrollY: Math.round(window.scrollY),
      docOverflows: document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight,
      runId: targetRow?.dataset?.runId ?? null,
    };
  })()`);
  assert.equal(preOpen.docOverflows, true, "main runs list must overflow vertically");
  assert.ok(preOpen.scrollY >= 350, `expected scrolled main app, got scrollY=${preOpen.scrollY}`);
  assert.ok(preOpen.runId, "expected target runId");

  // Open Settings -> General (short non-overflowing tab)
  await evaluate('void window.AlibaiDesktopUI.openSettings("general")');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');

  const lockState = await evaluate(`({
    hasClass: document.documentElement.classList.contains("al-overlay-open"),
    docOverflows: document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight,
    scrollY: Math.round(window.scrollY),
  })`);
  assert.equal(lockState.hasClass, true, "html must have al-overlay-open while Settings is visible");
  assert.equal(lockState.docOverflows, false, "root document must not overflow while Settings is open");
  assert.equal(lockState.scrollY, 0, "root scrollY must stay locked at 0 while Settings is open");

  // Wheel over General center & left sidebar -> root scrollY must stay 0.
  await dispatchWheel(640, 320, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on General must not scroll hidden root");
  await dispatchWheel(100, 320, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on sidebar must not scroll hidden root");

  // Wheel over Updates (short tab) -> root scrollY must stay 0.
  await evaluate('document.querySelector(\'button[data-settings-tab="updates"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "업데이트"');
  await dispatchWheel(640, 320, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on Updates must not scroll hidden root");

  // Agents expanded: wheel over sticky bottom footer -> root scrollY must stay 0.
  await evaluate('document.querySelector(\'button[data-settings-tab="agents"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-st-undetected-toggle="true"]\'))');
  await evaluate('document.querySelector(\'button[data-st-undetected-toggle="true"]\').click()');
  const footerPt = await evaluate(`(() => {
    const r = document.querySelector(".al-settings-pane-footer").getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await dispatchWheel(footerPt.x, footerPt.y, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on sticky footer must not scroll hidden root");

  // CLI tab: open confirmation sheet -> wheel over backdrop & dialog -> root scrollY must stay 0.
  await evaluate('document.querySelector(\'button[data-settings-tab="cli"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-cleanup-trigger="cli_and_skills"]\'))');
  await evaluate('document.querySelector(\'button[data-cleanup-trigger="cli_and_skills"]\').click()');
  await waitFor('Boolean(document.querySelector("[data-cleanup-dialog=\'true\']"))');
  await dispatchWheel(80, 320, 400);
  await dispatchWheel(540, 260, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on confirm backdrop/dialog must not scroll hidden root");
  await pressKey("Escape", "Escape", 27);
  await waitFor('!document.querySelector("[data-cleanup-dialog=\'true\']")');

  // Narrow 640x480: wheel over topbar & General pane -> root scrollY must stay 0.
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  await evaluate('void window.AlibaiDesktopUI.openSettings("general")');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await dispatchWheel(320, 22, 400);
  await dispatchWheel(320, 240, 400);
  assert.equal(await evaluate("Math.round(window.scrollY)"), 0, "wheel on narrow topbar/pane must not scroll hidden root");

  // Keyboard scrolling on long Devices pane (1080x640)
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });
  await evaluate('void window.AlibaiDesktopUI.openSettings("devices")');
  await waitFor('document.querySelectorAll("[data-preset-row]").length === 14');

  // Focus starts on sidebar Devices button -> PageDown must scroll .al-settings-pane-body, NOT hidden root!
  assert.equal(await evaluate('document.activeElement?.dataset?.settingsTab'), "devices");
  await pressKey("PageDown", "PageDown", 34);
  const afterPageDown = await evaluate(`({
    paneScroll: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    rootScroll: Math.round(window.scrollY),
  })`);
  assert.ok(afterPageDown.paneScroll > 200, `PageDown must scroll long pane (got ${afterPageDown.paneScroll})`);
  assert.equal(afterPageDown.rootScroll, 0, "PageDown must never scroll hidden root");

  await pressKey("PageUp", "PageUp", 33);
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), 0, "PageUp must scroll back to top");

  // Click inert heading inside pane -> paneBody gets focus -> ArrowDown / ArrowUp / Space / Shift+Space scroll pane.
  const headingPt = await evaluate(`(() => {
    const r = document.querySelector(".al-settings-pane-title").getBoundingClientRect();
    return { x: r.left + 10, y: r.top + r.height / 2 };
  })()`);
  await realClickAt(headingPt.x, headingPt.y);
  assert.equal(await evaluate('document.activeElement?.classList?.contains("al-settings-pane-body")'), true, "clicking pane inert area focuses pane body");
  await pressKey("ArrowDown", "ArrowDown", 40);
  const afterArrowDown = await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)');
  assert.ok(afterArrowDown > 0, `ArrowDown on focused pane must scroll down (got ${afterArrowDown})`);
  await pressKey("ArrowUp", "ArrowUp", 38);
  const afterArrowUp = await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)');
  assert.ok(afterArrowUp < afterArrowDown, `ArrowUp on focused pane must scroll up (${afterArrowUp} < ${afterArrowDown})`);
  await pressKey(" ", "Space", 32, 0, " ");
  const afterSpace = await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)');
  assert.ok(afterSpace > 200, `Space on focused pane must scroll down (got ${afterSpace})`);
  await pressKey(" ", "Space", 32, 8, " ");
  assert.ok(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)') < afterSpace, "Shift+Space must scroll back up");

  // Native control keyboard behavior must NOT be hijacked:
  // 1) Text input in Devices editor: Space types a space without scrolling pane.
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:Preset 01"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  await evaluate(`(() => {
    const inp = document.getElementById("al-st-preset-name");
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
  })()`);
  await pressKey(" ", "Space", 32, 0, " ");
  assert.equal(await evaluate('document.getElementById("al-st-preset-name").value'), "Preset 01 ", "Space inside text input must type a space");
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), 0, "Space inside text input must not scroll pane");
  await evaluate('document.querySelector(\'button[data-focus-key="st-edit-cancel"]\').click()');
  await waitFor('!document.getElementById("al-st-preset-name")');

  // 2) Switch on Updates tab: Space toggles role="switch".
  await evaluate('document.querySelector(\'button[data-settings-tab="updates"]\').click()');
  await waitFor('Boolean(document.querySelector(\'button[data-st-auto-check-updates="true"]\'))');
  await evaluate('document.querySelector(\'button[data-st-auto-check-updates="true"]\').focus()');
  await pressKey(" ", "Space", 32, 0, " ");
  await waitFor('document.querySelector(\'button[data-st-auto-check-updates="true"]\')?.getAttribute("aria-checked") === "false"');

  // 3) Checkbox on Agents tab: Space toggles checkbox without Space-scrolling pane.
  await evaluate('document.querySelector(\'button[data-settings-tab="agents"]\').click()');
  await waitFor('Boolean(document.querySelector(\'input[data-agent-id="claude"]\'))');
  await evaluate('document.querySelector(\'button[data-st-undetected-toggle="true"]\').click()');
  const beforeCb = await evaluate(`(() => {
    const cb = document.querySelector('input[data-agent-id="claude"]');
    cb.focus({ preventScroll: true });
    return { checked: cb.checked, scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop) };
  })()`);
  await pressKey(" ", "Space", 32, 0, " ");
  await waitFor(`document.querySelector('input[data-agent-id="claude"]')?.checked === ${!beforeCb.checked}`);
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), beforeCb.scrollTop, "Space on checkbox must not scroll pane");

  // 4) Exit Settings via Back button -> unlocks root scroll and restores exact scrollY & semantic focus.
  await evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await waitFor('!document.querySelector(".al-settings-page")');
  const postClose = await evaluate(`({
    hasClass: document.documentElement.classList.contains("al-overlay-open"),
    scrollY: Math.round(window.scrollY),
    docOverflows: document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight,
    focusedRunId: document.activeElement?.closest?.("tr[data-run-id]")?.dataset?.runId ?? null,
    focusedTag: document.activeElement?.tagName ?? null,
  })`);
  assert.equal(postClose.hasClass, false, "exiting Settings must remove al-overlay-open");
  assert.equal(postClose.docOverflows, true, "exiting Settings must unlock root document scroll");
  assert.equal(postClose.scrollY, preOpen.scrollY, `exiting Settings must restore exact scrollY (${preOpen.scrollY})`);
  assert.equal(postClose.focusedRunId, preOpen.runId, "exiting Settings must restore semantic focus on the previously focused run");

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Test Devices list <-> Preset Editor scroll handling: editor always starts at 0 with heading visible, Cancel/Escape/Save restore prior list scrollTop, and tab leave resets cache", { skip: !chromium, timeout: 60000 }, async (t) => {
  const presets = {};
  for (let i = 1; i <= 14; i++) {
    const label = `Preset ${String(i).padStart(2, "0")}`;
    presets[label] = { targets: [], web: { widths: [375, 768, 1280, 1440] } };
  }
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
    seedPresets: { presets, defaultPresets: { web: "Preset 01" } },
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__TAURI__ = {
        event: { listen: async () => () => {} },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const pressKey = async (key, code, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  await evaluate('void window.AlibaiDesktopUI.openSettings("devices")');
  await waitFor('document.querySelectorAll("[data-preset-row]").length === 14');

  // Scroll preset list all the way to the bottom.
  const listBottom = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    pane.scrollTop = pane.scrollHeight;
    return Math.round(pane.scrollTop);
  })()`);
  assert.ok(listBottom > 250, `expected scrolled Devices list, got ${listBottom}`);

  // 1) Click Edit on bottom preset -> editor MUST start at scrollTop === 0 with heading visible.
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:Preset 14"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  const editorInitial = await evaluate(`({
    scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    headingTop: Math.round(document.querySelector(".al-settings-pane-title").getBoundingClientRect().top),
    headingText: document.querySelector(".al-settings-pane-title").textContent,
  })`);
  assert.equal(editorInitial.scrollTop, 0, "Preset Editor must open at scrollTop === 0");
  assert.ok(editorInitial.headingTop >= 0, `heading must be cleanly visible at top (got top=${editorInitial.headingTop})`);
  assert.equal(editorInitial.headingText, "테스트 기기");

  // Scroll editor down, then click Cancel -> must restore listBottom (NOT editor's scrollTop!).
  await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    pane.scrollTop = 120;
  })()`);
  await evaluate('document.querySelector(\'button[data-focus-key="st-edit-cancel"]\').click()');
  await waitFor('!document.getElementById("al-st-preset-name")');
  const afterCancel = await evaluate(`({
    scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    activeFocusKey: document.activeElement?.dataset?.focusKey ?? null,
  })`);
  assert.equal(afterCancel.scrollTop, listBottom, `Cancel must restore prior list scrollTop (${listBottom}), got ${afterCancel.scrollTop}`);
  assert.equal(afterCancel.activeFocusKey, "st-preset-edit:Preset 14");

  // 2) Re-enter Edit -> scrollTop === 0 -> scroll editor -> 2x Escape restores listBottom.
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:Preset 14"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), 0);
  await evaluate('document.querySelector(".al-settings-pane-body").scrollTop = 95');
  await pressKey("Escape", "Escape", 27);
  await pressKey("Escape", "Escape", 27);
  await waitFor('!document.getElementById("al-st-preset-name")');
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), listBottom, "Escape from editor must restore prior list scrollTop");

  // 3) Re-enter Edit -> scrollTop === 0 -> scroll editor -> Save restores listBottom.
  await evaluate('document.querySelector(\'button[data-focus-key="st-preset-edit:Preset 14"]\').click()');
  await waitFor('document.activeElement?.id === "al-st-preset-name"');
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), 0);
  await evaluate('document.querySelector(".al-settings-pane-body").scrollTop = 110');
  await evaluate('document.querySelector(\'button[data-focus-key="st-edit-save"]\').click()');
  await waitFor('!document.getElementById("al-st-preset-name")');
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), listBottom, "Save from editor must restore prior list scrollTop");

  // 4) Leaving Devices tab resets cached list scroll cleanly.
  await evaluate('document.querySelector(\'button[data-settings-tab="general"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "일반"');
  await evaluate('document.querySelector(\'button[data-settings-tab="devices"]\').click()');
  await waitFor('document.querySelectorAll("[data-preset-row]").length === 14');
  assert.equal(await evaluate('Math.round(document.querySelector(".al-settings-pane-body").scrollTop)'), 0, "re-entering Devices tab must start at scrollTop 0");

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Background async loaders & unchanged updates preserve live .al-settings-pane-body DOM identity, while same-tab re-renders preserve both pane and sidebar scrollTop", { skip: !chromium, timeout: 60000 }, async (t) => {
  const presets = {};
  for (let i = 1; i <= 14; i++) {
    const label = `Preset ${String(i).padStart(2, "0")}`;
    presets[label] = { targets: [], web: { widths: [375, 768, 1280, 1440] } };
  }
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
    seedPresets: { presets, defaultPresets: { web: "Preset 01" } },
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__deferredCli = null;
      window.__deferredUpdater = null;
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return new Promise((resolve) => { window.__deferredCli = resolve; });
            }
            if (cmd === "get_updater_status") {
              return new Promise((resolve) => { window.__deferredUpdater = resolve; });
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  // Open Devices tab; CLI & Updater loaders stay pending in the background.
  await evaluate('void window.AlibaiDesktopUI.openSettings("devices")');
  await waitFor('document.querySelectorAll("[data-preset-row]").length === 14 && typeof window.__deferredCli === "function" && typeof window.__deferredUpdater === "function"');

  // Scroll Devices pane and capture exact live DOM node identity.
  await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    pane.scrollTop = 240;
    window.__devicesPaneRef = pane;
  })()`);

  // Complete background loaders for NON-ACTIVE tabs (CLI broken_symlink + Updater available -> both add sidebar alert dots!)
  await evaluate(`(() => {
    window.__deferredCli({
      status: "broken_symlink",
      linkPath: "/usr/local/bin/alibai",
      targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
      bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
      bundledVersion: "0.10.0",
      canReplaceDirectly: true,
      requiresPrivilege: false,
      isAdminUser: true,
    });
    window.__deferredUpdater({
      phase: "available",
      currentVersion: "0.2.1",
      availableVersion: "0.3.0",
      autoCheckEnabled: true,
      configured: true,
      lastCheckedAt: null,
      downloadedBytes: 0,
      totalBytes: null,
    });
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-alert-dot="cli"]\')) && Boolean(document.querySelector(\'[data-alert-dot="updates"]\'))');

  const afterBgLoaders = await evaluate(`({
    samePaneNode: document.querySelector(".al-settings-pane-body") === window.__devicesPaneRef,
    scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
  })`);
  assert.equal(afterBgLoaders.samePaneNode, true, "background loaders for non-active tabs must NOT replace .al-settings-pane-body DOM node");
  assert.equal(afterBgLoaders.scrollTop, 240, "scrollTop must remain untouched while background loaders finish");

  // Also verify unchanged active-tab event (alibai://updater-status with identical payload) skips DOM replacement.
  await evaluate('document.querySelector(\'button[data-settings-tab="updates"]\').click()');
  await waitFor('document.querySelector(".al-settings-pane-title")?.textContent === "업데이트"');
  await evaluate('window.__updatesPaneRef = document.querySelector(".al-settings-pane-body")');
  await evaluate(`window.__eventHandlers["alibai://updater-status"]({
    payload: {
      phase: "available",
      currentVersion: "0.2.1",
      availableVersion: "0.3.0",
      autoCheckEnabled: true,
      configured: true,
      lastCheckedAt: null,
      downloadedBytes: 0,
      totalBytes: null,
    },
  })`);
  assert.equal(
    await evaluate('document.querySelector(".al-settings-pane-body") === window.__updatesPaneRef'),
    true,
    "unchanged active-tab updater-status event must NOT replace .al-settings-pane-body DOM node",
  );

  // Short window where BOTH .al-settings-sidebar and .al-settings-pane-body overflow:
  // a necessary same-tab re-render must preserve BOTH scroll positions!
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 260, deviceScaleFactor: 2, mobile: false });
  await evaluate('document.querySelector(\'button[data-settings-tab="devices"]\').click()');
  await waitFor('document.querySelectorAll("[data-preset-row]").length === 14');

  const beforeRerender = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    const sidebar = document.querySelector(".al-settings-sidebar");
    pane.scrollTop = 180;
    sidebar.scrollTop = 60;
    return {
      paneScroll: Math.round(pane.scrollTop),
      sidebarScroll: Math.round(sidebar.scrollTop),
      sidebarOverflows: sidebar.scrollHeight > sidebar.clientHeight,
    };
  })()`);
  assert.equal(beforeRerender.sidebarOverflows, true, "sidebar must overflow at 1080x260");
  assert.ok(beforeRerender.sidebarScroll > 0, `sidebar must be scrolled (got ${beforeRerender.sidebarScroll})`);
  assert.equal(beforeRerender.paneScroll, 180);

  // Trigger a necessary same-tab re-render (selecting a different preset row changes .al-st-row--selected).
  await evaluate('document.querySelector(\'[data-preset-row="Preset 05"]\').click()');
  await waitFor('document.querySelector(\'[data-preset-row="Preset 05"]\')?.classList?.contains("al-st-row--selected")');

  const afterRerender = await evaluate(`({
    paneScroll: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    sidebarScroll: Math.round(document.querySelector(".al-settings-sidebar").scrollTop),
  })`);
  assert.equal(afterRerender.paneScroll, beforeRerender.paneScroll, "same-tab re-render must preserve .al-settings-pane-body scrollTop");
  assert.equal(afterRerender.sidebarScroll, beforeRerender.sidebarScroll, "same-tab re-render must preserve .al-settings-sidebar scrollTop");

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Overlay return snapshot: preserves app scroll, semantic focus, and detail <details> across Settings <-> Onboarding transitions, tray entry, and first-run Onboarding", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, dataDir, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude", "codex"],
  });

  // Seed 30 synthetic runs so the main runs list overflows vertically.
  const store = new RunStore(dataDir);
  const runIds = [];
  for (let i = 1; i <= 30; i++) {
    const id = randomUUID();
    runIds.push(id);
    await store.start({
      formatVersion: 2,
      id,
      title: `Return Snapshot Run ${String(i).padStart(2, "0")}`,
      platform: "web",
      createdAt: new Date(Date.now() - i * 60_000).toISOString(),
      endedAt: new Date(Date.now() - i * 60_000 + 5_000).toISOString(),
      verdict: "pass",
      summary: `Summary for return snapshot run ${i}`,
      git: { baseSha: "a".repeat(40), branch: `feat/return-${i}`, headSha: "b".repeat(40), dirty: false },
      project: { name: "qa-repo", commonDir: join(root, "qa/.git"), worktree: join(root, "qa") },
      steps: [],
      checks: [],
    });
  }

  const createSession = async ({ shouldShowOnboarding }) => {
    const loadWaiters = [];
    const consoleErrors = [];
    const client = await connectChromium(t, root, (method, params) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
      if (method === "Runtime.exceptionThrown") {
        consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
      }
    });
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 640, deviceScaleFactor: 2, mobile: false });
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__eventHandlers = {};
        window.__onboardingSaves = [];
        window.__TAURI__ = {
          event: {
            listen: async (name, cb) => {
              window.__eventHandlers[name] = cb;
              return () => {};
            },
          },
          core: {
            invoke: async (cmd, args) => {
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.2.1",
                  onboardingCompleted: ${!shouldShowOnboarding},
                  onboardingSkipped: false,
                  shouldShowOnboarding: ${Boolean(shouldShowOnboarding)},
                  autoCheckUpdates: true,
                  language: "ko",
                  runsTableColumns: null,
                  reduceTransparency: false,
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  pendingSettings: null,
                };
              }
              if (cmd === "set_onboarding_state") {
                window.__onboardingSaves.push(args ?? {});
                return { ok: true };
              }
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_cli_status") {
                return {
                  status: "installed_bundled",
                  linkPath: "/usr/local/bin/alibai",
                  targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  canReplaceDirectly: true,
                  requiresPrivilege: false,
                  isAdminUser: true,
                };
              }
              if (cmd === "get_updater_status") {
                return {
                  phase: "up_to_date",
                  currentVersion: "0.2.1",
                  autoCheckEnabled: true,
                  configured: true,
                  lastCheckedAt: null,
                  downloadedBytes: 0,
                  totalBytes: null,
                };
              }
              return null;
            },
          },
        };
      })()`,
    });
    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await client.send("Page.navigate", { url });
    await loaded;
    await client.waitFor('window.AlibaiDesktopUI?.isActive?.()');
    return { ...client, consoleErrors };
  };

  // Session 1: Main app -> Settings <-> Onboarding transitions, plain Settings, tray entry, case detail <details>.
  const s1 = await createSession({ shouldShowOnboarding: false });
  await s1.waitFor('document.querySelectorAll("tr[data-run-id]").length >= 30');

  const scrollAndFocusRun = async (y = 420) => s1.evaluate(`(() => {
    window.scrollTo(0, ${y});
    const rows = [...document.querySelectorAll("tr[data-run-id]")];
    const row = rows[12];
    const link = row?.querySelector(".case-title a");
    link?.focus({ preventScroll: true });
    return {
      scrollY: Math.round(window.scrollY),
      runId: row?.dataset?.runId ?? null,
    };
  })()`);

  // 1) Bug A: Scroll to 420px -> Settings -> "초기 설정 다시 열기..." (Onboarding) -> "나중에 하기" (Later)
  const preA = await scrollAndFocusRun(420);
  assert.equal(preA.scrollY, 420);
  assert.ok(preA.runId);
  await s1.evaluate('void window.AlibaiDesktopUI.openSettings("general")');
  await s1.waitFor('Boolean(document.querySelector(\'button[data-st-reopen-onboarding="true"]\'))');
  await s1.evaluate('document.querySelector(\'button[data-st-reopen-onboarding="true"]\').click()');
  await s1.waitFor('Boolean(document.querySelector(".ob-card[data-step=\\"1\\"]"))');
  assert.equal(await s1.evaluate('document.documentElement.classList.contains("al-overlay-open")'), true);
  assert.equal(await s1.evaluate('Math.round(window.scrollY)'), 0, "root scroll stays locked while Onboarding is open");
  await s1.evaluate('document.querySelector(\'button[data-ob-nav="skip"]\').click()');
  await s1.waitFor('!document.querySelector(".al-desktop-overlay")');

  const postA = await s1.evaluate(`({
    hasOverlayClass: document.documentElement.classList.contains("al-overlay-open"),
    scrollY: Math.round(window.scrollY),
    activeTag: document.activeElement?.tagName ?? null,
    isBody: document.activeElement === document.body,
    focusedRunId: document.activeElement?.closest?.("tr[data-run-id]")?.dataset?.runId ?? null,
  })`);
  assert.equal(postA.hasOverlayClass, false, "Later must remove al-overlay-open before restoring scroll");
  assert.equal(postA.scrollY, 420, `Settings -> Onboarding -> Later must restore 420px scroll (got ${postA.scrollY})`);
  assert.equal(postA.isBody, false, "Settings -> Onboarding -> Later must not leave focus on document.body");
  assert.equal(postA.focusedRunId, preA.runId, "Settings -> Onboarding -> Later must restore focus to original run link");

  // 2) Bug B: Scroll to 420px -> Settings -> Onboarding -> re-open Settings (Cmd+, / tray) -> Close Settings
  const preB = await scrollAndFocusRun(420);
  assert.equal(preB.scrollY, 420);
  await s1.evaluate('void window.AlibaiDesktopUI.openSettings("general")');
  await s1.waitFor('Boolean(document.querySelector(\'button[data-st-reopen-onboarding="true"]\'))');
  await s1.evaluate('document.querySelector(\'button[data-st-reopen-onboarding="true"]\').click()');
  await s1.waitFor('Boolean(document.querySelector(".ob-card[data-step=\\"1\\"]"))');
  await s1.evaluate('window.__eventHandlers["alibai://open-settings"]({ payload: { tab: "general" } })');
  await s1.waitFor('Boolean(document.querySelector(\'button[data-settings-back="true"]\'))');
  await s1.evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await s1.waitFor('!document.querySelector(".al-desktop-overlay")');

  const postB = await s1.evaluate(`({
    hasOverlayClass: document.documentElement.classList.contains("al-overlay-open"),
    scrollY: Math.round(window.scrollY),
    isBody: document.activeElement === document.body,
    focusedRunId: document.activeElement?.closest?.("tr[data-run-id]")?.dataset?.runId ?? null,
  })`);
  assert.equal(postB.hasOverlayClass, false);
  assert.equal(postB.scrollY, 420, `Settings -> Onboarding -> Settings -> Close must restore 420px scroll (got ${postB.scrollY})`);
  assert.equal(postB.isBody, false, "Settings -> Onboarding -> Settings -> Close must not leave focus on document.body");
  assert.equal(postB.focusedRunId, preB.runId, "Settings -> Onboarding -> Settings -> Close must preserve original return focus");

  // 3) Plain Settings open/close via gear button & Escape
  await s1.evaluate(`(() => {
    window.scrollTo(0, 420);
    const gear = document.getElementById("settings-toggle");
    gear.focus({ preventScroll: true });
    gear.click();
  })()`);
  await s1.waitFor('Boolean(document.querySelector(".al-settings-page"))');
  await s1.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))');
  await s1.waitFor('!document.querySelector(".al-desktop-overlay")');
  const postPlain = await s1.evaluate(`({
    scrollY: Math.round(window.scrollY),
    activeId: document.activeElement?.id ?? null,
  })`);
  assert.equal(postPlain.scrollY, 420, "plain Settings close must restore 420px scroll");
  assert.equal(postPlain.activeId, "settings-toggle", "plain Settings close must restore focus to #settings-toggle");

  // 4) Tray entry while scrolled with focus on body -> close restores scroll & valid focus (#settings-toggle)
  await s1.evaluate(`(() => {
    window.scrollTo(0, 420);
    document.activeElement?.blur?.();
    window.__eventHandlers["alibai://open-settings"]({ payload: { tab: "general" } });
  })()`);
  await s1.waitFor('Boolean(document.querySelector(\'button[data-settings-back="true"]\'))');
  await s1.evaluate('document.querySelector(\'button[data-settings-back="true"]\').click()');
  await s1.waitFor('!document.querySelector(".al-desktop-overlay")');
  const postTray = await s1.evaluate(`({
    scrollY: Math.round(window.scrollY),
    activeId: document.activeElement?.id ?? null,
    isBody: document.activeElement === document.body,
  })`);
  assert.equal(postTray.scrollY, 420, "tray Settings close must restore 420px scroll");
  assert.equal(postTray.isBody, false, "tray Settings close must not leave focus on document.body");
  assert.equal(postTray.activeId, "settings-toggle");

  // 5) Case detail <details> open state & summary focus preserved across Settings -> Onboarding -> Later
  await s1.evaluate(`location.hash = ${JSON.stringify(`#case/${runIds[0]}`)}`);
  await s1.waitFor('Boolean(document.querySelector("#app .case-detail details.case-metadata > summary"))');
  await s1.evaluate(`(() => {
    const det = document.querySelector("#app .case-detail details.case-metadata");
    det.open = true;
    det.querySelector("summary").focus({ preventScroll: true });
  })()`);
  await s1.evaluate('void window.AlibaiDesktopUI.openSettings("general")');
  await s1.waitFor('Boolean(document.querySelector(\'button[data-st-reopen-onboarding="true"]\'))');
  await s1.evaluate('document.querySelector(\'button[data-st-reopen-onboarding="true"]\').click()');
  await s1.waitFor('Boolean(document.querySelector(".ob-card[data-step=\\"1\\"]"))');
  await s1.evaluate('document.querySelector(\'button[data-ob-nav="skip"]\').click()');
  await s1.waitFor('!document.querySelector(".al-desktop-overlay")');
  const postDetail = await s1.evaluate(`({
    detailsOpen: Boolean(document.querySelector("#app .case-detail details.case-metadata")?.open),
    activeTag: document.activeElement?.tagName ?? null,
    isBody: document.activeElement === document.body,
  })`);
  assert.equal(postDetail.detailsOpen, true, "case detail <details> open state must be preserved across Settings -> Onboarding -> Later");
  assert.equal(postDetail.isBody, false);
  assert.equal(postDetail.activeTag, "SUMMARY");
  assert.deepEqual(s1.consoleErrors, [], `unexpected runtime errors (s1): ${s1.consoleErrors.join("; ")}`);

  // Session 2: First-run Onboarding entry -> Later restores unlocked root scroll and valid focus (not body)
  const s2 = await createSession({ shouldShowOnboarding: true });
  await s2.waitFor('Boolean(document.querySelector(".ob-card[data-step=\\"1\\"]"))');
  assert.equal(await s2.evaluate('document.documentElement.classList.contains("al-overlay-open")'), true);
  await s2.evaluate('document.querySelector(\'button[data-ob-nav="skip"]\').click()');
  await s2.waitFor('!document.querySelector(".al-desktop-overlay")');
  const postFirstRun = await s2.evaluate(`({
    hasOverlayClass: document.documentElement.classList.contains("al-overlay-open"),
    scrollY: Math.round(window.scrollY),
    activeId: document.activeElement?.id ?? null,
    isBody: document.activeElement === document.body,
  })`);
  assert.equal(postFirstRun.hasOverlayClass, false);
  assert.equal(postFirstRun.scrollY, 0);
  assert.equal(postFirstRun.isBody, false, "first-run Onboarding Later must not leave focus on document.body");
  assert.equal(postFirstRun.activeId, "settings-toggle");
  assert.deepEqual(s2.consoleErrors, [], `unexpected runtime errors (s2): ${s2.consoleErrors.join("; ")}`);
});

test("Updates tab repeated identical manual check failure re-announces fresh role=alert DOM update while preserving focus, scrollTop, and background stability", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  // Short viewport so the Updates pane overflows vertically and scrollTop can be verified.
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 280, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__checkCalls = 0;
      window.__emitCheckingBeforeError = false;
      const identicalErrorStatus = {
        phase: "error",
        currentVersion: "0.2.1",
        autoCheckEnabled: true,
        configured: true,
        lastCheckedAt: null,
        downloadedBytes: 0,
        totalBytes: null,
        error: "Network unreachable: updates.alibai.dev",
      };
      window.__identicalErrorStatus = identicalErrorStatus;
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
              };
            }
            if (cmd === "check_for_updates") {
              window.__checkCalls++;
              if (window.__emitCheckingBeforeError) {
                const checkingStatus = {
                  phase: "checking",
                  currentVersion: "0.2.1",
                  autoCheckEnabled: true,
                  configured: true,
                  lastCheckedAt: null,
                  downloadedBytes: 0,
                  totalBytes: null,
                  error: null,
                };
                setTimeout(() => {
                  window.__eventHandlers["alibai://updater-status"]?.({
                    payload: { ...identicalErrorStatus },
                  });
                }, 25);
                return checkingStatus;
              }
              return { ...identicalErrorStatus };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  await evaluate('void window.AlibaiDesktopUI.openSettings("updates")');
  await waitFor('Boolean(document.querySelector(\'button[data-focus-key="st-updates-check"]\'))');

  // Scroll the Updates pane and trigger Failure #1 via the Check button.
  const initialScroll = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    pane.scrollTop = 72;
    const btn = document.querySelector('button[data-focus-key="st-updates-check"]');
    btn.focus({ preventScroll: true });
    btn.click();
    return Math.round(pane.scrollTop);
  })()`);
  assert.ok(initialScroll > 0, `expected scrolled Updates pane at 1080x280 (got ${initialScroll})`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "1"');

  const afterFirst = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    const alert = document.querySelector('[data-updater-alert="true"][role="alert"]');
    window.__paneRef = pane;
    window.__alertRef1 = alert;
    window.__alertMutations = [];
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        for (const added of rec.addedNodes) {
          if (added instanceof Element && (added.matches('[role="alert"]') || added.querySelector('[role="alert"]'))) {
            window.__alertMutations.push({
              seq: added.dataset?.updaterErrorSeq ?? added.querySelector('[role="alert"]')?.dataset?.updaterErrorSeq ?? null,
              text: added.textContent?.trim() ?? "",
            });
          }
        }
      }
    });
    obs.observe(pane, { childList: true, subtree: true });
    window.__obs = obs;
    return {
      text: alert?.textContent ?? "",
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      scrollTop: Math.round(pane.scrollTop),
    };
  })()`);
  assert.ok(afterFirst.text.includes("Network unreachable: updates.alibai.dev"));
  assert.equal(afterFirst.focusKey, "st-updates-check");
  assert.equal(afterFirst.scrollTop, initialScroll);

  // Trigger Failure #2 via Check button with the EXACT SAME error payload.
  await evaluate(`(() => {
    const btn = document.querySelector('button[data-focus-key="st-updates-check"]');
    btn.focus({ preventScroll: true });
    btn.click();
  })()`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "2"');

  const afterSecond = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    const alert = document.querySelector('[data-updater-alert="true"][role="alert"]');
    window.__alertRef2 = alert;
    return {
      samePaneNode: pane === window.__paneRef,
      freshAlertNode: alert !== window.__alertRef1,
      mutations: window.__alertMutations.slice(),
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      scrollTop: Math.round(pane.scrollTop),
    };
  })()`);
  assert.equal(afterSecond.freshAlertNode, true, "second identical manual failure must insert a fresh role=alert DOM node");
  assert.equal(afterSecond.mutations.length, 1, "MutationObserver on pane must observe the fresh alert node insertion");
  assert.equal(afterSecond.mutations[0].seq, "2");
  assert.equal(afterSecond.focusKey, "st-updates-check", "Check button must keep focus across repeated manual failure");
  assert.equal(afterSecond.scrollTop, initialScroll, "Updates pane scrollTop must stay preserved across repeated manual failure");
  assert.equal(afterSecond.samePaneNode, true, "live .al-settings-pane-body DOM node must remain preserved");

  // Trigger Failure #3 via Retry button (inside role="alert") with the EXACT SAME error payload.
  await evaluate(`(() => {
    window.__alertMutations = [];
    const retry = document.querySelector('button[data-focus-key="st-updates-retry"]');
    retry.focus({ preventScroll: true });
    retry.click();
  })()`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "3"');

  const afterThird = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    const alert = document.querySelector('[data-updater-alert="true"][role="alert"]');
    window.__alertRef3 = alert;
    return {
      samePaneNode: pane === window.__paneRef,
      freshAlertNode: alert !== window.__alertRef2,
      mutations: window.__alertMutations.slice(),
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      scrollTop: Math.round(pane.scrollTop),
    };
  })()`);
  assert.equal(afterThird.freshAlertNode, true, "Retry button identical manual failure must insert a fresh role=alert DOM node");
  assert.equal(afterThird.mutations.length, 1, "MutationObserver must observe the fresh alert node on Retry");
  assert.equal(afterThird.mutations[0].seq, "3");
  assert.equal(afterThird.focusKey, "st-updates-retry", "Retry button focus must be preserved after in-place alert replacement");
  assert.equal(afterThird.scrollTop, initialScroll, "Updates pane scrollTop must stay preserved on Retry");
  assert.equal(afterThird.samePaneNode, true, "live .al-settings-pane-body DOM node must remain preserved on Retry");

  // Unchanged background alibai://updater-status event with identical error payload must NOT mutate DOM or re-announce.
  await evaluate(`(() => {
    window.__alertMutations = [];
    window.__eventHandlers["alibai://updater-status"]({ payload: { ...window.__identicalErrorStatus } });
  })()`);
  const afterBg = await evaluate(`({
    samePaneNode: document.querySelector(".al-settings-pane-body") === window.__paneRef,
    sameAlertNode: document.querySelector('[data-updater-alert="true"][role="alert"]') === window.__alertRef3,
    seq: document.querySelector('[data-updater-alert="true"][role="alert"]')?.dataset?.updaterErrorSeq ?? null,
    mutationCount: window.__alertMutations.length,
    scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
  })`);
  assert.equal(afterBg.samePaneNode, true, "unchanged background updater-status must NOT replace pane");
  assert.equal(afterBg.sameAlertNode, true, "unchanged background updater-status must NOT re-trigger alert");
  assert.equal(afterBg.seq, "3");
  assert.equal(afterBg.mutationCount, 0);
  assert.equal(afterBg.scrollTop, initialScroll);

  // Failure #4 with intermediate "checking" event (mirrors real Rust updater IPC):
  // Retry button focus and pane scrollTop must STILL be restored cleanly once error settles!
  await evaluate(`(() => {
    window.__emitCheckingBeforeError = true;
    const retry = document.querySelector('button[data-focus-key="st-updates-retry"]');
    retry.focus({ preventScroll: true });
    retry.click();
  })()`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "4"');
  const afterCheckingFlow = await evaluate(`({
    focusKey: document.activeElement?.dataset?.focusKey ?? null,
    scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
  })`);
  assert.equal(afterCheckingFlow.focusKey, "st-updates-retry", "Retry button focus must be restored after checking -> error cycle");
  assert.equal(afterCheckingFlow.scrollTop, initialScroll, "Updates pane scrollTop must be restored after checking -> error cycle");

  await evaluate('window.__obs?.disconnect?.()');
  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});
test("Updates tab ignores late checking IPC resolution when terminal updater-status event settles first", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 280, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__checkCalls = 0;
      window.__holdCheckIpc = false;
      window.__pendingCheckResolvers = [];
      const checkingStatus = {
        phase: "checking",
        currentVersion: "0.2.1",
        autoCheckEnabled: true,
        configured: true,
        lastCheckedAt: null,
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
      };
      const errorStatus = {
        phase: "error",
        currentVersion: "0.2.1",
        autoCheckEnabled: true,
        configured: true,
        lastCheckedAt: null,
        downloadedBytes: 0,
        totalBytes: null,
        error: "Network unreachable: updates.alibai.dev",
      };
      const upToDateStatus = {
        phase: "up_to_date",
        currentVersion: "0.2.1",
        autoCheckEnabled: true,
        configured: true,
        lastCheckedAt: "2026-12-15T00:00:00Z",
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
      };
      const availableStatus = {
        phase: "available",
        currentVersion: "0.2.1",
        availableVersion: "0.2.2",
        autoCheckEnabled: true,
        configured: true,
        lastCheckedAt: "2026-12-15T00:01:00Z",
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
      };
      window.__statuses = { checkingStatus, errorStatus, upToDateStatus, availableStatus };
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") {
              return {
                status: "installed_bundled",
                linkPath: "/usr/local/bin/alibai",
                targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
                bundledVersion: "0.10.0",
                canReplaceDirectly: true,
                requiresPrivilege: false,
                isAdminUser: true,
              };
            }
            if (cmd === "get_updater_status") {
              return { ...upToDateStatus, lastCheckedAt: null };
            }
            if (cmd === "check_for_updates") {
              window.__checkCalls++;
              if (window.__holdCheckIpc) {
                return await new Promise((resolve) => {
                  window.__pendingCheckResolvers.push(resolve);
                });
              }
              return { ...errorStatus };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('window.AlibaiDesktopUI?.isActive?.()');

  await evaluate('void window.AlibaiDesktopUI.openSettings("updates")');
  await waitFor('Boolean(document.querySelector(\'button[data-focus-key="st-updates-check"]\'))');

  // Scroll the Updates pane and establish Failure #1 via Check button.
  const initialScroll = await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    pane.scrollTop = 72;
    const btn = document.querySelector('button[data-focus-key="st-updates-check"]');
    btn.focus({ preventScroll: true });
    btn.click();
    return Math.round(pane.scrollTop);
  })()`);
  assert.ok(initialScroll > 0, `expected scrolled Updates pane at 1080x280 (got ${initialScroll})`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "1"');

  // Case 1: 2nd consecutive identical failure via Retry button where terminal error event arrives
  // BEFORE the held check_for_updates IPC Promise resolves with { phase: "checking" }.
  await evaluate(`(() => {
    const pane = document.querySelector(".al-settings-pane-body");
    window.__paneRef = pane;
    window.__alertRef1 = document.querySelector('[data-updater-alert="true"][role="alert"]');
    window.__alertMutations = [];
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        for (const added of rec.addedNodes) {
          if (added instanceof Element && (added.matches('[role="alert"]') || added.querySelector('[role="alert"]'))) {
            window.__alertMutations.push({
              seq: added.dataset?.updaterErrorSeq ?? added.querySelector('[role="alert"]')?.dataset?.updaterErrorSeq ?? null,
            });
          }
        }
      }
    });
    obs.observe(pane, { childList: true, subtree: true });
    window.__obs = obs;
    window.__holdCheckIpc = true;
    const retry = document.querySelector('button[data-focus-key="st-updates-retry"]');
    retry.focus({ preventScroll: true });
    retry.click();
  })()`);
  await waitFor('window.__pendingCheckResolvers.length === 1');

  // Dispatch terminal error event FIRST while check_for_updates IPC is still pending.
  await evaluate(`(() => {
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.errorStatus },
    });
  })()`);
  await waitFor('document.querySelector(\'[data-updater-alert="true"][role="alert"]\')?.dataset?.updaterErrorSeq === "2"');

  const afterEarlyErrorEvent = await evaluate(`(() => {
    window.__alertRef2 = document.querySelector('[data-updater-alert="true"][role="alert"]');
    return {
      freshAlertNode: window.__alertRef2 !== window.__alertRef1,
      mutations: window.__alertMutations.slice(),
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      retryDisabled: document.querySelector('button[data-focus-key="st-updates-retry"]')?.disabled ?? null,
      checkDisabled: document.querySelector('button[data-focus-key="st-updates-check"]')?.disabled ?? null,
      scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    };
  })()`);
  assert.equal(afterEarlyErrorEvent.freshAlertNode, true);
  assert.equal(afterEarlyErrorEvent.mutations.length, 1);
  assert.equal(afterEarlyErrorEvent.mutations[0].seq, "2");
  assert.equal(afterEarlyErrorEvent.focusKey, "st-updates-retry");
  assert.equal(afterEarlyErrorEvent.retryDisabled, false);
  assert.equal(afterEarlyErrorEvent.checkDisabled, false);
  assert.equal(afterEarlyErrorEvent.scrollTop, initialScroll);

  // NOW resolve the held check_for_updates IPC Promise with stale { phase: "checking" }.
  const afterLateCheckingOnError = await evaluate(`(async () => {
    const resolveCheck = window.__pendingCheckResolvers.shift();
    resolveCheck({ ...window.__statuses.checkingStatus });
    await new Promise((r) => setTimeout(r, 0));
    const pane = document.querySelector(".al-settings-pane-body");
    const alert = document.querySelector('[data-updater-alert="true"][role="alert"]');
    const retry = document.querySelector('button[data-focus-key="st-updates-retry"]');
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    return {
      alertPresent: Boolean(alert),
      sameAlertNode: alert === window.__alertRef2,
      alertSeq: alert?.dataset?.updaterErrorSeq ?? null,
      samePaneNode: pane === window.__paneRef,
      retryPresent: Boolean(retry),
      retryDisabled: retry?.disabled ?? null,
      checkDisabled: check?.disabled ?? null,
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      focusTab: document.activeElement?.dataset?.settingsTab ?? null,
      scrollTop: Math.round(pane.scrollTop),
    };
  })()`);
  assert.equal(afterLateCheckingOnError.alertPresent, true, "late checking IPC must NOT wipe out role=alert");
  assert.equal(afterLateCheckingOnError.sameAlertNode, true, "late checking IPC must keep the freshly inserted alert node");
  assert.equal(afterLateCheckingOnError.alertSeq, "2");
  assert.equal(afterLateCheckingOnError.samePaneNode, true, "live .al-settings-pane-body DOM node must stay preserved");
  assert.equal(afterLateCheckingOnError.retryPresent, true, "Retry button must remain visible");
  assert.equal(afterLateCheckingOnError.retryDisabled, false, "Retry button must stay enabled");
  assert.equal(afterLateCheckingOnError.checkDisabled, false, "Check button must stay enabled (not reverted to checking)");
  assert.equal(afterLateCheckingOnError.focusKey, "st-updates-retry", "Retry button focus must NOT be lost or moved to tab");
  assert.equal(afterLateCheckingOnError.focusTab, null, "focus must NOT move to the Updates tab");
  assert.equal(afterLateCheckingOnError.scrollTop, initialScroll, "Updates pane scrollTop must stay preserved");

  // Case 1b: Full Rust-style event order (checking event -> terminal error event) arriving
  // BEFORE the held check_for_updates IPC Promise resolves with { phase: "checking" }.
  await evaluate(`(() => {
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    check.focus({ preventScroll: true });
    check.click();
  })()`);
  await waitFor('window.__pendingCheckResolvers.length === 1');

  const afterCheckingThenErrorBeforeIpc = await evaluate(`(async () => {
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.checkingStatus },
    });
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.errorStatus },
    });
    const resolveCheck = window.__pendingCheckResolvers.shift();
    resolveCheck({ ...window.__statuses.checkingStatus });
    await new Promise((r) => setTimeout(r, 0));
    const pane = document.querySelector(".al-settings-pane-body");
    const alert = document.querySelector('[data-updater-alert="true"][role="alert"]');
    const retry = document.querySelector('button[data-focus-key="st-updates-retry"]');
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    return {
      alertPresent: Boolean(alert),
      alertSeq: alert?.dataset?.updaterErrorSeq ?? null,
      retryDisabled: retry?.disabled ?? null,
      checkDisabled: check?.disabled ?? null,
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      focusTab: document.activeElement?.dataset?.settingsTab ?? null,
      scrollTop: Math.round(pane.scrollTop),
    };
  })()`);
  assert.equal(afterCheckingThenErrorBeforeIpc.alertPresent, true, "role=alert must stay visible after checking+error events before late checking IPC");
  assert.equal(afterCheckingThenErrorBeforeIpc.alertSeq, "3");
  assert.equal(afterCheckingThenErrorBeforeIpc.retryDisabled, false);
  assert.equal(afterCheckingThenErrorBeforeIpc.checkDisabled, false);
  assert.equal(afterCheckingThenErrorBeforeIpc.focusKey, "st-updates-check", "Check button focus must be preserved");
  assert.equal(afterCheckingThenErrorBeforeIpc.focusTab, null);
  assert.equal(afterCheckingThenErrorBeforeIpc.scrollTop, initialScroll);

  // Case 2: Subsequent manual check works normally, AND normal completion (up_to_date) arriving
  // BEFORE late checking IPC resolution stays settled (not reverted to checking).
  await evaluate(`(() => {
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    check.focus({ preventScroll: true });
    check.click();
  })()`);
  await waitFor('window.__pendingCheckResolvers.length === 1');
  assert.equal(await evaluate('window.__checkCalls'), 4, "subsequent manual check must invoke check_for_updates normally");

  const afterLateCheckingOnUpToDate = await evaluate(`(async () => {
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.upToDateStatus },
    });
    const resolveCheck = window.__pendingCheckResolvers.shift();
    resolveCheck({ ...window.__statuses.checkingStatus });
    await new Promise((r) => setTimeout(r, 0));
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    return {
      alertPresent: Boolean(document.querySelector('[data-updater-alert="true"][role="alert"]')),
      hasOkBadge: Boolean(document.querySelector('.al-st-status--ok')),
      checkDisabled: check?.disabled ?? null,
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
      scrollTop: Math.round(document.querySelector(".al-settings-pane-body").scrollTop),
    };
  })()`);
  assert.equal(afterLateCheckingOnUpToDate.alertPresent, false, "up_to_date event must clear prior error alert");
  assert.equal(afterLateCheckingOnUpToDate.hasOkBadge, true, "settled up_to_date badge must remain rendered after late checking IPC");
  assert.equal(afterLateCheckingOnUpToDate.checkDisabled, false, "Check button must remain enabled after late checking IPC");
  assert.equal(afterLateCheckingOnUpToDate.focusKey, "st-updates-check", "Check button focus must remain preserved");
  assert.equal(afterLateCheckingOnUpToDate.scrollTop, initialScroll);

  // Case 3: Normal completion (available) arriving BEFORE late checking IPC resolution also stays settled,
  // and a following normal-order check (checking IPC -> terminal event) still completes cleanly.
  await evaluate(`(() => {
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    check.focus({ preventScroll: true });
    check.click();
  })()`);
  await waitFor('window.__pendingCheckResolvers.length === 1');

  const afterLateCheckingOnAvailable = await evaluate(`(async () => {
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.availableStatus },
    });
    const resolveCheck = window.__pendingCheckResolvers.shift();
    resolveCheck({ ...window.__statuses.checkingStatus });
    await new Promise((r) => setTimeout(r, 0));
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    const install = document.querySelector('button[data-focus-key="st-updates-install"]');
    return {
      hasNewBadge: Boolean(document.querySelector('.al-st-status--new')),
      hasVersionText: document.body.textContent.includes("0.2.2"),
      installPresent: Boolean(install),
      installDisabled: install?.disabled ?? null,
      checkDisabled: check?.disabled ?? null,
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
    };
  })()`);
  assert.equal(afterLateCheckingOnAvailable.hasNewBadge, true, "settled available badge must stay rendered after late checking IPC");
  assert.equal(afterLateCheckingOnAvailable.hasVersionText, true, "available version must stay rendered after late checking IPC");
  assert.equal(afterLateCheckingOnAvailable.installPresent, true);
  assert.equal(afterLateCheckingOnAvailable.installDisabled, false);
  assert.equal(afterLateCheckingOnAvailable.checkDisabled, false, "Check button must remain enabled after available + late checking IPC");
  assert.equal(afterLateCheckingOnAvailable.focusKey, "st-updates-check");

  // Case 4: Following normal ordering (IPC resolves with checking first -> terminal up_to_date event second) works normally.
  await evaluate(`(() => {
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    check.focus({ preventScroll: true });
    check.click();
  })()`);
  await waitFor('window.__pendingCheckResolvers.length === 1');
  const duringNormalChecking = await evaluate(`(async () => {
    const resolveCheck = window.__pendingCheckResolvers.shift();
    resolveCheck({ ...window.__statuses.checkingStatus });
    await new Promise((r) => setTimeout(r, 0));
    return {
      checkDisabled: document.querySelector('button[data-focus-key="st-updates-check"]')?.disabled ?? null,
    };
  })()`);
  assert.equal(duringNormalChecking.checkDisabled, true, "normal checking IPC before terminal event must enter checking state");

  const afterNormalTerminal = await evaluate(`(() => {
    window.__eventHandlers["alibai://updater-status"]({
      payload: { ...window.__statuses.upToDateStatus },
    });
    const check = document.querySelector('button[data-focus-key="st-updates-check"]');
    return {
      hasOkBadge: Boolean(document.querySelector('.al-st-status--ok')),
      checkDisabled: check?.disabled ?? null,
      focusKey: document.activeElement?.dataset?.focusKey ?? null,
    };
  })()`);
  assert.equal(afterNormalTerminal.hasOkBadge, true);
  assert.equal(afterNormalTerminal.checkDisabled, false);
  assert.equal(afterNormalTerminal.focusKey, "st-updates-check");

  await evaluate('window.__obs?.disconnect?.()');
  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Settings CLI tab supports manual standalone CLI check, update, busy guard, failure/incompatible/third-party states, focus preservation, and narrow 640x480 Japanese light/dark layout", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 760, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__cliCheckCalls = 0;
      window.__cliInstallCalls = 0;
      window.__holdCliCheck = false;
      window.__pendingCliCheckResolvers = [];
      window.__mockCliStatus = {
        status: "installed_bundled",
        linkPath: "/Users/test/.local/bin/alibai",
        targetPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
        bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
        bundledVersion: "0.10.0",
        activeVersion: "0.10.0",
        cliSource: "bundled",
        cliScope: "user",
        managedCliPath: null,
        managedCliVersion: null,
        existingPath: null,
        existingVersion: null,
        existingKind: null,
        shadowedPath: null,
        pathConflict: false,
        canReplaceDirectly: true,
        isLegacyOutdated: false,
        requiresAdmin: false,
        isAdminUser: true,
        userScopeAvailable: false,
        userScopeLinkPath: null,
        manualInstallCommand: "",
        npmUninstallCommand: "npm uninstall -g alibai",
        error: null,
      };
      window.__mockCliUpdater = {
        phase: "idle",
        currentCliVersion: "0.10.0",
        currentCliSource: "bundled",
        cliScope: "user",
        bundledCliVersion: "0.10.0",
        currentAppVersion: "0.2.1",
        availableVersion: null,
        minAppVersion: null,
        maxAppVersion: null,
        releaseNotes: null,
        downloadedBytes: 0,
        totalBytes: null,
        lastCheckedAt: null,
        configured: true,
        canUpdateCli: true,
        requiresAdmin: false,
        manualCommand: null,
        error: null,
        errorCode: null,
      };
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd, args) => {
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ja",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: { tab: "cli", checkUpdates: false },
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") return { ...window.__mockCliStatus };
            if (cmd === "get_cli_updater_status") return { ...window.__mockCliUpdater };
            if (cmd === "check_for_cli_updates") {
              window.__cliCheckCalls++;
              if (window.__holdCliCheck) {
                return await new Promise((resolve) => {
                  window.__pendingCliCheckResolvers.push(resolve);
                });
              }
              return { ...window.__mockCliUpdater, phase: "checking" };
            }
            if (cmd === "install_available_cli_update") {
              window.__cliInstallCalls++;
              window.__lastInstallArgs = args ?? null;
              return { ...window.__mockCliUpdater, phase: "downloading", downloadedBytes: 1024, totalBytes: 2048 };
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
                error: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('Boolean(document.querySelector("[data-cli-updater-section=\\"true\\"]"))');

  // 1. Verify initial CLI version & bundled source row + zero inline style (CSP)
  const initialState = await evaluate(`(() => {
    const activeRow = document.querySelector('[data-st-cli-active-version="true"]');
    const inlineStyles = [...document.querySelectorAll('[data-cli-updater-section="true"] [style]')].length;
    return {
      activeText: activeRow?.textContent?.trim() || "",
      inlineStyles,
      checkDisabled: document.querySelector('button[data-st-cli-update-check="true"]')?.disabled ?? null,
    };
  })()`);
  assert.match(initialState.activeText, /0\.10\.0/);
  assert.equal(initialState.inlineStyles, 0, "CLI updater UI must have zero inline style attributes for CSP");
  assert.equal(initialState.checkDisabled, false);

  // 2. Duplicate/busy guard on manual check + focus preservation after available result
  await evaluate(`(() => {
    window.__holdCliCheck = true;
    const btn = document.querySelector('button[data-st-cli-update-check="true"]');
    btn.focus({ preventScroll: true });
    btn.click();
    btn.click(); // duplicate click while in-flight must be ignored
  })()`);
  await waitFor('window.__pendingCliCheckResolvers.length === 1');
  assert.equal(await evaluate('window.__cliCheckCalls'), 1, "duplicate check clicks must be ignored while in-flight");
  assert.equal(
    await evaluate('document.querySelector(\'button[data-st-cli-update-check="true"]\')?.disabled'),
    true,
    "check button must be disabled while checking",
  );

  await evaluate(`(() => {
    const resolveCheck = window.__pendingCliCheckResolvers.shift();
    resolveCheck({ ...window.__mockCliUpdater, phase: "checking" });
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "available",
        availableVersion: "0.11.0",
        minAppVersion: "0.2.1",
        releaseNotes: "Standalone CLI 0.11.0 improvements",
        lastCheckedAt: "2026-12-15T00:05:00Z",
      },
    });
  })()`);
  await waitFor('Boolean(document.querySelector(\'button[data-st-cli-update-install="true"]\'))');

  const afterAvail = await evaluate(`(() => ({
    focusKey: document.activeElement?.dataset?.focusKey ?? null,
    hasVersion: document.querySelector('[data-cli-updater-section="true"]').textContent.includes("0.11.0"),
    installDisabled: document.querySelector('button[data-st-cli-update-install="true"]')?.disabled ?? null,
  }))()`);
  assert.equal(afterAvail.focusKey, "st-cli-update-check", "focus must stay on Check button after check settles");
  assert.equal(afterAvail.hasVersion, true);
  assert.equal(afterAvail.installDisabled, false);

  // 3. User-scope Update CLI click -> NO elevation args -> downloading progress -> updated
  await evaluate(`(() => {
    const btn = document.querySelector('button[data-st-cli-update-install="true"]');
    btn.click();
    btn.click(); // duplicate update click must be ignored
  })()`);
  await waitFor('window.__cliInstallCalls === 1');
  assert.equal(await evaluate('window.__cliInstallCalls'), 1, "duplicate update clicks must be blocked");
  assert.deepEqual(await evaluate('window.__lastInstallArgs'), {}, "user-scope update must not pass elevate=true");
  assert.equal(
    await evaluate('Boolean(document.querySelector(\'[data-cli-updater-section="true"] progress.al-progress\'))'),
    true,
    "downloading progress bar must render",
  );

  await evaluate(`(() => {
    window.__mockCliStatus = {
      ...window.__mockCliStatus,
      status: "installed_standalone",
      targetPath: "/Users/test/Library/Application Support/dev.alibai.desktop/cli/current",
      activeVersion: "0.11.0",
      cliSource: "standalone",
      cliScope: "user",
      managedCliPath: "/Users/test/Library/Application Support/dev.alibai.desktop/cli/current",
      managedCliVersion: "0.11.0",
    };
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "updated",
        currentCliVersion: "0.11.0",
        currentCliSource: "standalone",
        cliScope: "user",
        requiresAdmin: false,
        availableVersion: null,
        lastCheckedAt: "2026-12-15T00:06:00Z",
      },
    });
  })()`);
  await waitFor('document.querySelector(\'[data-st-cli-active-version="true"]\')?.textContent?.includes("0.11.0")');
  const afterUpdated = await evaluate(`(() => ({
    activeText: document.querySelector('[data-st-cli-active-version="true"]')?.textContent?.trim() || "",
    hasOkBadge: Boolean(document.querySelector('[data-cli-updater-section="true"] .al-st-status--ok')),
  }))()`);
  assert.match(afterUpdated.activeText, /0\.11\.0/);
  assert.equal(afterUpdated.hasOkBadge, true);

  // 3b. Global-scope standalone update requires admin elevation on EVERY update and shows clear auth_canceled notice
  await evaluate(`(() => {
    window.__mockCliStatus = {
      ...window.__mockCliStatus,
      status: "installed_standalone",
      linkPath: "/usr/local/bin/alibai",
      targetPath: "/Library/Application Support/dev.alibai.desktop/cli/current",
      activeVersion: "0.11.0",
      cliSource: "standalone",
      cliScope: "global",
      requiresAdmin: true,
      managedCliPath: "/Library/Application Support/dev.alibai.desktop/cli/current",
      managedCliVersion: "0.11.0",
    };
    window.__mockCliUpdater = {
      ...window.__mockCliUpdater,
      phase: "available",
      currentCliVersion: "0.11.0",
      currentCliSource: "standalone",
      cliScope: "global",
      requiresAdmin: true,
      availableVersion: "0.12.0",
      minAppVersion: "0.2.1",
      canUpdateCli: true,
    };
    document.querySelector('button[data-st-cli-recheck="true"]').click();
    window.__eventHandlers["alibai://cli-updater-status"]({ payload: { ...window.__mockCliUpdater } });
  })()`);
  await waitFor('document.querySelector(\'button[data-st-cli-update-install="true"]\')?.textContent?.includes("管理者")');
  await evaluate(`document.querySelector('button[data-st-cli-update-install="true"]').click()`);
  await waitFor('window.__cliInstallCalls === 2');
  assert.deepEqual(
    await evaluate('window.__lastInstallArgs'),
    { elevate: true },
    "global standalone update must ALWAYS pass elevate=true",
  );
  await evaluate(`(() => {
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "auth_canceled",
        error: "Administrator authorization was canceled. Your existing global CLI was left unchanged.",
        errorCode: "auth_canceled",
      },
    });
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-cli-updater-auth-canceled="true"]\'))');

  // 4. Incompatible minAppVersion displays alert + jump to Updates tab button
  await evaluate(`(() => {
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "incompatible",
        availableVersion: "0.15.0",
        minAppVersion: "0.3.0",
        error: "Alibai CLI v0.15.0 requires Alibai Desktop v0.3.0 or newer.",
        errorCode: "incompatible_app_version",
      },
    });
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-cli-updater-incompatible="true"][role="alert"]\'))');
  assert.equal(
    await evaluate('Boolean(document.querySelector(\'button[data-st-cli-open-app-updates="true"]\'))'),
    true,
  );

  // 5. Error state renders role="alert" with Retry button
  await evaluate(`(() => {
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "error",
        error: "Cryptographic signature verification failed.",
        errorCode: "signature_invalid",
      },
    });
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-cli-updater-alert="true"][role="alert"]\'))');

  // 6. Third-party npm CLI disables Update CLI button cleanly
  await evaluate(`(() => {
    window.__mockCliStatus = {
      ...window.__mockCliStatus,
      status: "existing_npm",
      existingPath: "/opt/homebrew/bin/alibai",
      existingVersion: "0.9.5",
      existingKind: "npm",
      activeVersion: "0.9.5",
      cliSource: null,
    };
    window.__eventHandlers["alibai://cli-updater-status"]({
      payload: {
        ...window.__mockCliUpdater,
        phase: "available",
        availableVersion: "0.12.0",
        canUpdateCli: false,
      },
    });
    document.querySelector('button[data-st-cli-recheck="true"]').click();
  })()`);
  await waitFor('document.querySelector(\'button[data-st-cli-update-install="true"]\')?.disabled === true');

  // 7. Narrow 640x480 Japanese layout in Light AND Dark themes: zero horizontal overflow, zero inline styles
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    const layout = await evaluate(`(() => {
      const pane = document.querySelector(".al-settings-pane-body");
      const sec = document.querySelector('[data-cli-updater-section="true"]');
      return {
        overflowX: pane.scrollWidth - pane.clientWidth,
        inlineStyles: sec ? sec.querySelectorAll("[style]").length : -1,
        sectionVisible: Boolean(sec && sec.getBoundingClientRect().height > 40),
      };
    })()`);
    assert.ok(layout.overflowX <= 1, `640x480 ${theme} Japanese CLI tab should not horizontally overflow (got ${layout.overflowX}px)`);
    assert.equal(layout.inlineStyles, 0, `640x480 ${theme} must have zero inline style attributes`);
    assert.equal(layout.sectionVisible, true);
  }

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Settings CLI tab exposes global mirror-missing admin recovery wired to repair_only across offline and same-version feeds without confusing bundled reinstall", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 760, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__cliInvokes = [];
      window.__feedMode = "offline";
      window.__mockCliStatus = {
        status: "installed_standalone",
        linkPath: "/usr/local/bin/alibai",
        targetPath: "/Library/Application Support/dev.alibai.desktop/cli/current",
        bundledPath: "/Applications/Alibai.app/Contents/MacOS/alibai-sidecar",
        bundledVersion: "0.10.0",
        activeVersion: "0.11.0",
        cliSource: "standalone",
        cliScope: "global",
        managedCliPath: "/Library/Application Support/dev.alibai.desktop/cli/current",
        managedCliVersion: "0.11.0",
        metadataNeedsRecovery: true,
        existingPath: null,
        existingVersion: null,
        existingKind: null,
        shadowedPath: null,
        pathConflict: false,
        canReplaceDirectly: true,
        isLegacyOutdated: false,
        requiresAdmin: true,
        isAdminUser: true,
        userScopeAvailable: false,
        userScopeLinkPath: null,
        manualInstallCommand: "sudo ln -sf /Applications/Alibai.app/Contents/MacOS/alibai-sidecar /usr/local/bin/alibai",
        npmUninstallCommand: "npm uninstall -g alibai",
        error: null,
      };
      window.__mockCliUpdater = {
        phase: "error",
        currentCliVersion: "0.11.0",
        currentCliSource: "standalone",
        cliScope: "global",
        bundledCliVersion: "0.10.0",
        currentAppVersion: "0.2.1",
        availableVersion: null,
        minAppVersion: null,
        maxAppVersion: null,
        releaseNotes: null,
        downloadedBytes: 0,
        totalBytes: null,
        lastCheckedAt: null,
        configured: true,
        canUpdateCli: true,
        metadataNeedsRecovery: true,
        requiresAdmin: true,
        manualCommand: null,
        error: "Remote feed unreachable (offline).",
        errorCode: "network_error",
      };
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd, args) => {
            window.__cliInvokes.push({ cmd, args: args ?? null });
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.1",
                onboardingCompleted: true,
                onboardingSkipped: false,
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "ko",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                pendingSettings: { tab: "cli", checkUpdates: false },
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") return { ...window.__mockCliStatus };
            if (cmd === "get_cli_updater_status") return { ...window.__mockCliUpdater };
            if (cmd === "check_for_cli_updates") {
              if (window.__feedMode === "same_version") {
                window.__mockCliUpdater = {
                  ...window.__mockCliUpdater,
                  phase: "up_to_date",
                  availableVersion: null,
                  error: null,
                  errorCode: null,
                  metadataNeedsRecovery: window.__mockCliStatus.metadataNeedsRecovery,
                };
              } else {
                window.__mockCliUpdater = {
                  ...window.__mockCliUpdater,
                  phase: "error",
                  availableVersion: null,
                  error: "Remote feed unreachable (offline).",
                  errorCode: "network_error",
                  metadataNeedsRecovery: window.__mockCliStatus.metadataNeedsRecovery,
                };
              }
              return { ...window.__mockCliUpdater };
            }
            if (cmd === "repair_cli_command") {
              if (!args?.metadataRecoveryOnly) {
                throw new Error("Settings metadata recovery MUST pass explicit metadataRecoveryOnly: true");
              }
              if (!window.__mockCliStatus.metadataNeedsRecovery) {
                return {
                  outcome: "already_installed",
                  status: { ...window.__mockCliStatus },
                  manualCommand: null,
                  message: null,
                };
              }
              if (!args?.elevate) {
                return {
                  outcome: "permission_denied",
                  status: { ...window.__mockCliStatus },
                  manualCommand: null,
                  message: "Administrator permission is required to recover global standalone CLI metadata.",
                };
              }
              window.__mockCliStatus = {
                ...window.__mockCliStatus,
                metadataNeedsRecovery: false,
              };
              window.__mockCliUpdater = {
                ...window.__mockCliUpdater,
                metadataNeedsRecovery: false,
              };
              return {
                outcome: "repaired",
                status: { ...window.__mockCliStatus },
                manualCommand: null,
                message: null,
              };
            }
            if (cmd === "install_cli_command") {
              if (!window.__allowExplicitBundledReinstall) {
                throw new Error("install_cli_command must NEVER be called by standalone metadata recovery");
              }
              window.__mockCliStatus = {
                ...window.__mockCliStatus,
                status: "installed_bundled",
                targetPath: window.__mockCliStatus.bundledPath,
                activeVersion: window.__mockCliStatus.bundledVersion,
                cliSource: "bundled",
                metadataNeedsRecovery: false,
              };
              return {
                outcome: "installed",
                status: { ...window.__mockCliStatus },
                manualCommand: null,
                message: null,
              };
            }
            if (cmd === "install_available_cli_update") {
              throw new Error("install_available_cli_update must NEVER be called by local metadata recovery");
            }
            if (cmd === "get_updater_status") {
              return {
                phase: "up_to_date",
                currentVersion: "0.2.1",
                autoCheckEnabled: true,
                configured: true,
                lastCheckedAt: null,
                downloadedBytes: 0,
                totalBytes: null,
                error: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('Boolean(document.querySelector(\'button[data-st-cli-recover-metadata="true"]\'))');

  // 1. Offline / unreachable remote feed: recovery state & button MUST still be visible and
  //    clearly distinguished from forced bundled reinstall!
  const offlineUi = await evaluate(`(() => {
    const recoverBtn = document.querySelector('button[data-st-cli-recover-metadata="true"]');
    const notice = document.querySelector('[data-st-cli-metadata-recovery-notice="true"]');
    const reinstallBtn = document.querySelector('button[data-st-cli-manage-reinstall-bundled="true"]');
    const activeVer = document.querySelector('[data-st-cli-active-version="true"]');
    const updateInstallBtn = document.querySelector('button[data-st-cli-update-install="true"]');
    return {
      recoverLabel: recoverBtn?.textContent?.trim() || "",
      recoverDisabled: recoverBtn?.disabled ?? null,
      noticeText: notice?.textContent?.trim() || "",
      reinstallLabel: reinstallBtn?.textContent?.trim() || "",
      activeText: activeVer?.textContent?.trim() || "",
      hasUpdateInstallBtn: Boolean(updateInstallBtn),
      inlineStyles: document.querySelectorAll('.al-settings-pane-body [style]').length,
    };
  })()`);
  assert.equal(offlineUi.recoverLabel, "CLI 메타데이터 복구 (관리자)");
  assert.equal(offlineUi.recoverDisabled, false);
  assert.match(offlineUi.noticeText, /0\.11\.0/);
  assert.match(offlineUi.noticeText, /앱 내장 CLI로 되돌리지 않습니다/);
  assert.equal(offlineUi.reinstallLabel, "앱 내장 CLI로 재설치");
  assert.notEqual(offlineUi.recoverLabel, offlineUi.reinstallLabel);
  assert.match(offlineUi.activeText, /0\.11\.0/);
  assert.equal(offlineUi.hasUpdateInstallBtn, false);
  assert.equal(offlineUi.inlineStyles, 0);

  // Click the Settings -> CLI admin recovery button (feed unreachable / offline).
  await evaluate('document.querySelector(\'button[data-st-cli-recover-metadata="true"]\').click()');
  await waitFor('!document.querySelector(\'button[data-st-cli-recover-metadata="true"]\')');

  const afterOfflineRecovery = await evaluate(`(() => ({
    repairCalls: window.__cliInvokes.filter((c) => c.cmd === "repair_cli_command"),
    installCalls: window.__cliInvokes.filter((c) => c.cmd === "install_cli_command" || c.cmd === "install_available_cli_update"),
    activeText: document.querySelector('[data-st-cli-active-version="true"]')?.textContent?.trim() || "",
    linkText: document.querySelector('.al-st-row__val--mono')?.title || "",
  }))()`);
  assert.deepEqual(afterOfflineRecovery.repairCalls, [
    { cmd: "repair_cli_command", args: { elevate: true, metadataRecoveryOnly: true } },
  ]);
  assert.deepEqual(afterOfflineRecovery.installCalls, []);
  assert.match(afterOfflineRecovery.activeText, /0\.11\.0/);
  assert.equal(afterOfflineRecovery.linkText, "/usr/local/bin/alibai");

  // 2. Same-version remote feed (`UpToDate`): updater has NO update-install CTA, yet Settings -> CLI
  //    STILL surfaces admin metadata recovery wired directly to
  //    `repair_cli_command({ elevate: true, metadataRecoveryOnly: true })`!
  await evaluate(`(() => {
    window.__cliInvokes = [];
    window.__feedMode = "same_version";
    window.__mockCliStatus = { ...window.__mockCliStatus, metadataNeedsRecovery: true };
    window.__mockCliUpdater = { ...window.__mockCliUpdater, phase: "up_to_date", error: null, errorCode: null, metadataNeedsRecovery: true };
    document.querySelector('button[data-st-cli-recheck="true"]').click();
  })()`);
  await waitFor('Boolean(document.querySelector(\'button[data-st-cli-recover-metadata="true"]\'))');
  await evaluate('document.querySelector(\'button[data-st-cli-update-check="true"]\').click()');
  await waitFor('document.querySelector(\'[data-cli-updater-section="true"]\')?.textContent?.includes("최신")');

  const sameVerBefore = await evaluate(`(() => ({
    hasUpdateInstallBtn: Boolean(document.querySelector('button[data-st-cli-update-install="true"]')),
    hasRecoverBtn: Boolean(document.querySelector('button[data-st-cli-recover-metadata="true"]')),
  }))()`);
  assert.equal(sameVerBefore.hasUpdateInstallBtn, false, "same-version feed shows UpToDate with no update-install button");
  assert.equal(sameVerBefore.hasRecoverBtn, true, "admin metadata recovery button MUST remain reachable on same-version feed");

  // Simulate stale UI: backend ALREADY recovered (`metadataNeedsRecovery: false`) before the user clicks
  // the stale recovery button -> backend returns idempotent `already_installed`, keeping standalone 0.11.0 intact!
  await evaluate(`(() => {
    window.__mockCliStatus = { ...window.__mockCliStatus, metadataNeedsRecovery: false };
    window.__mockCliUpdater = { ...window.__mockCliUpdater, metadataNeedsRecovery: false };
    document.querySelector('button[data-st-cli-recover-metadata="true"]').click();
  })()`);
  await waitFor('!document.querySelector(\'button[data-st-cli-recover-metadata="true"]\')');

  const afterSameVerRecovery = await evaluate(`(() => ({
    repairCalls: window.__cliInvokes.filter((c) => c.cmd === "repair_cli_command"),
    installCalls: window.__cliInvokes.filter((c) => c.cmd === "install_cli_command" || c.cmd === "install_available_cli_update"),
    activeText: document.querySelector('[data-st-cli-active-version="true"]')?.textContent?.trim() || "",
    linkText: document.querySelector('.al-st-row__val--mono')?.title || "",
  }))()`);
  assert.deepEqual(afterSameVerRecovery.repairCalls, [
    { cmd: "repair_cli_command", args: { elevate: true, metadataRecoveryOnly: true } },
  ]);
  assert.deepEqual(afterSameVerRecovery.installCalls, []);
  assert.match(afterSameVerRecovery.activeText, /0\.11\.0/);
  assert.equal(afterSameVerRecovery.linkText, "/usr/local/bin/alibai");

  // 3. Non-admin global user: admin recovery CTA is hidden and clear non-admin notice is shown.
  await evaluate(`(() => {
    window.__mockCliStatus = { ...window.__mockCliStatus, metadataNeedsRecovery: true, isAdminUser: false };
    window.__mockCliUpdater = { ...window.__mockCliUpdater, metadataNeedsRecovery: true };
    document.querySelector('button[data-st-cli-recheck="true"]').click();
  })()`);
  await waitFor('Boolean(document.querySelector(\'[data-st-cli-metadata-recovery-notice="true"]\'))');
  const nonAdminUi = await evaluate(`(() => ({
    hasRecoverBtn: Boolean(document.querySelector('button[data-st-cli-recover-metadata="true"]')),
    privNotice: document.querySelector('[data-cli-privilege-notice="true"]')?.textContent?.trim() || "",
    activeText: document.querySelector('[data-st-cli-active-version="true"]')?.textContent?.trim() || "",
  }))()`);
  assert.equal(nonAdminUi.hasRecoverBtn, false);
  assert.match(nonAdminUi.privNotice, /관리자 권한이 없습니다/);
  assert.match(nonAdminUi.activeText, /0\.11\.0/);

  // 4. Explicit bundled reinstall button (`data-st-cli-manage-reinstall-bundled="true"`) still
  //    works cleanly when intentionally clicked by the user!
  await evaluate(`(() => {
    window.__cliInvokes = [];
    window.__allowExplicitBundledReinstall = true;
    document.querySelector('button[data-st-cli-manage-reinstall-bundled="true"]').click();
  })()`);
  await waitFor('!document.querySelector(\'button[data-st-cli-manage-reinstall-bundled="true"]\')');
  const afterExplicitBundled = await evaluate(`(() => ({
    installCalls: window.__cliInvokes.filter((c) => c.cmd === "install_cli_command"),
    repairCalls: window.__cliInvokes.filter((c) => c.cmd === "repair_cli_command"),
    activeText: document.querySelector('[data-st-cli-active-version="true"]')?.textContent?.trim() || "",
  }))()`);
  assert.deepEqual(afterExplicitBundled.installCalls, [
    { cmd: "install_cli_command", args: { replaceExisting: true } },
  ]);
  assert.deepEqual(afterExplicitBundled.repairCalls, []);
  assert.match(afterExplicitBundled.activeText, /0\.10\.0/);

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Linux user-scope CLI onboarding and Settings install cleanly without elevation and display ~/.local/bin/alibai", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const loadWaiters = [];
  const consoleErrors = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
    if (method === "Runtime.exceptionThrown") {
      consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 760, deviceScaleFactor: 2, mobile: false });

  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__eventHandlers = {};
      window.__cliInvokes = [];
      window.__linuxCliMode = "not_installed";
      window.__buildLinuxCliStatus = () => {
        if (window.__linuxCliMode === "installed" || window.__linuxCliMode === "installed_in_path") {
          return {
            status: "installed_bundled",
            linkPath: "/home/ubuntu/.local/bin/alibai",
            targetPath: "/usr/bin/alibai-sidecar",
            bundledPath: "/usr/bin/alibai-sidecar",
            bundledVersion: "0.10.0",
            activeVersion: "0.10.0",
            cliSource: "bundled",
            cliScope: "user",
            managedCliPath: null,
            managedCliVersion: null,
            metadataNeedsRecovery: false,
            existingPath: null,
            existingVersion: null,
            existingKind: null,
            shadowedPath: null,
            pathConflict: false,
            canReplaceDirectly: true,
            isLegacyOutdated: false,
            requiresAdmin: false,
            isAdminUser: false,
            userScopeAvailable: false,
            userScopeLinkPath: null,
            inPath: window.__linuxCliMode === "installed_in_path",
            usesDefaultUserBin: true,
            manualInstallCommand: "mkdir -p '/home/ubuntu/.local/bin' && ln -sf '/usr/bin/alibai-sidecar' '/home/ubuntu/.local/bin/alibai'",
            npmUninstallCommand: "npm uninstall -g alibai",
            error: null,
          };
        }
        if (window.__linuxCliMode === "path_conflict") {
          return {
            status: "existing_other",
            linkPath: "/usr/local/bin/alibai",
            targetPath: null,
            bundledPath: "/usr/bin/alibai-sidecar",
            bundledVersion: "0.10.0",
            activeVersion: null,
            cliSource: null,
            cliScope: "global",
            managedCliPath: null,
            managedCliVersion: null,
            metadataNeedsRecovery: false,
            existingPath: "/usr/local/bin/alibai",
            existingVersion: null,
            existingKind: "other",
            shadowedPath: null,
            pathConflict: true,
            canReplaceDirectly: false,
            isLegacyOutdated: false,
            requiresAdmin: true,
            isAdminUser: false,
            userScopeAvailable: false,
            userScopeLinkPath: null,
            inPath: true,
            usesDefaultUserBin: false,
            manualInstallCommand: "mkdir -p '/home/ubuntu/.local/bin' && ln -sf '/usr/bin/alibai-sidecar' '/home/ubuntu/.local/bin/alibai'",
            npmUninstallCommand: "npm uninstall -g alibai",
            error: null,
          };
        }
        return {
          status: "not_installed",
          linkPath: "/home/ubuntu/.local/bin/alibai",
          targetPath: null,
          bundledPath: "/usr/bin/alibai-sidecar",
          bundledVersion: "0.10.0",
          activeVersion: null,
          cliSource: null,
          cliScope: null,
          managedCliPath: null,
          managedCliVersion: null,
          metadataNeedsRecovery: false,
          existingPath: null,
          existingVersion: null,
          existingKind: null,
          shadowedPath: null,
          pathConflict: false,
          canReplaceDirectly: true,
          isLegacyOutdated: false,
          requiresAdmin: false,
          isAdminUser: false,
          userScopeAvailable: false,
          userScopeLinkPath: null,
          inPath: false,
          usesDefaultUserBin: true,
          manualInstallCommand: "mkdir -p '/home/ubuntu/.local/bin' && ln -s '/usr/bin/alibai-sidecar' '/home/ubuntu/.local/bin/alibai'",
          npmUninstallCommand: "npm uninstall -g alibai",
          error: null,
        };
      };
      window.__TAURI__ = {
        event: {
          listen: async (name, cb) => {
            window.__eventHandlers[name] = cb;
            return () => {};
          },
        },
        core: {
          invoke: async (cmd, args) => {
            window.__cliInvokes.push({ cmd, args: args ?? null });
            if (cmd === "get_desktop_state") {
              return {
                appVersion: "0.2.3",
                platform: "linux",
                onboardingCompleted: false,
                onboardingSkipped: false,
                shouldShowOnboarding: true,
                autoCheckUpdates: true,
                language: "en",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                cliLinkPath: "/home/ubuntu/.local/bin/alibai",
                pendingSettings: null,
              };
            }
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "get_cli_status") return window.__buildLinuxCliStatus();
            if (cmd === "install_cli_command") {
              window.__linuxCliMode = "installed";
              return {
                outcome: "installed",
                status: window.__buildLinuxCliStatus(),
                manualCommand: null,
                message: null,
              };
            }
            if (cmd === "get_cli_updater_status") {
              return {
                phase: "unconfigured",
                currentCliVersion: window.__linuxCliMode === "installed" ? "0.10.0" : null,
                currentCliSource: window.__linuxCliMode === "installed" ? "bundled" : null,
                cliScope: window.__linuxCliMode === "installed" ? "user" : null,
                bundledCliVersion: "0.10.0",
                currentAppVersion: "0.2.3",
                availableVersion: null,
                minAppVersion: null,
                maxAppVersion: null,
                releaseNotes: null,
                downloadedBytes: 0,
                totalBytes: null,
                lastCheckedAt: null,
                configured: false,
                canUpdateCli: false,
                metadataNeedsRecovery: false,
                requiresAdmin: false,
                manualCommand: null,
                error: null,
                errorCode: "unsupported_platform",
              };
            }
            if (cmd === "get_updater_status") {
              return { phase: "unconfigured", currentVersion: "0.2.3", configured: false, autoCheck: true };
            }
            if (cmd === "set_onboarding_state") {
              return {
                appVersion: "0.2.3",
                platform: "linux",
                onboardingCompleted: Boolean(args?.completed),
                onboardingSkipped: Boolean(args?.skipped),
                shouldShowOnboarding: false,
                autoCheckUpdates: true,
                language: "en",
                runsTableColumns: null,
                reduceTransparency: false,
                desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                cliLinkPath: "/home/ubuntu/.local/bin/alibai",
                pendingSettings: null,
              };
            }
            return null;
          },
        },
      };
    })()`,
  });

  const loaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.navigate", { url });
  await loaded;
  await waitFor('document.querySelector(".ob-card[data-step=\'1\']") !== null');

  // Advance to Step 2 (CLI setup)
  await evaluate('document.querySelector(\'button[data-ob-nav="next"]\').click()');
  await waitFor('document.querySelector(".ob-card[data-step=\'2\']") !== null');
  await waitFor('document.querySelector(\'button[data-ob-cli-action="install"]\') !== null');

  const step2Before = await evaluate(`(() => ({
    cardText: document.querySelector(".ob-card")?.textContent || "",
    hasAdminBtn: Boolean(document.querySelector('button[data-ob-cli-action="elevate-install"]')),
    hasInstallBtn: Boolean(document.querySelector('button[data-ob-cli-action="install"]')),
    hasPrivNotice: Boolean(document.querySelector('[data-cli-privilege-notice="true"]')),
  }))()`);
  assert.equal(step2Before.hasInstallBtn, true, "Linux user-scope CLI must render normal Install CLI CTA");
  assert.equal(step2Before.hasAdminBtn, false, "Linux user-scope CLI must NEVER render Install with Administrator Permission");
  assert.equal(step2Before.hasPrivNotice, false);
  assert.match(step2Before.cardText, /\/home\/ubuntu\/\.local\/bin\/alibai/);
  assert.doesNotMatch(step2Before.cardText, /\/usr\/local\/bin\/alibai/);
  assert.doesNotMatch(step2Before.cardText, /Install with Administrator Permission/);

  // Click Install CLI -> calls install_cli_command without elevate -> because inPath=false on Linux,
  // shows Installed + re-login guidance instead of Connected and keeps Next enabled!
  await evaluate('document.querySelector(\'button[data-ob-cli-action="install"]\').click()');
  await waitFor('document.querySelector(\'[data-cli-relogin-notice="true"]\') !== null');

  const step2After = await evaluate(`(() => ({
    installCalls: window.__cliInvokes.filter((c) => c.cmd === "install_cli_command"),
    cardText: document.querySelector(".ob-card")?.textContent || "",
    hasReloginBadge: Boolean(document.querySelector('[data-ob-cli-status="relogin-needed"]')),
    hasReloginNotice: Boolean(document.querySelector('[data-cli-relogin-notice="true"]')),
    hasConnectedBtn: Boolean(document.querySelector('button[data-ob-cli-action="installed"]')),
    hasPassBadge: Boolean(document.querySelector(".ob-card .al-badge--pass")),
    hasFailBadge: Boolean(document.querySelector(".ob-card .al-badge--fail")),
    nextDisabled: Boolean(document.querySelector('button[data-ob-nav="next"]')?.disabled),
  }))()`);
  assert.deepEqual(step2After.installCalls, [
    { cmd: "install_cli_command", args: { replaceExisting: false } },
  ]);
  assert.equal(step2After.hasReloginBadge, true);
  assert.equal(step2After.hasReloginNotice, true);
  assert.equal(step2After.hasConnectedBtn, false, "Linux inPath=false must not render Connected button");
  assert.equal(step2After.hasPassBadge, false, "Linux inPath=false must not render green pass badge");
  assert.equal(step2After.hasFailBadge, false, "Linux inPath=false must not render Failed badge");
  assert.equal(step2After.nextDisabled, false, "Onboarding Next must remain enabled");
  assert.match(step2After.cardText, /Installed · Re-login needed/);
  assert.match(step2After.cardText, /Sign out and back in/);
  assert.match(step2After.cardText, /\/home\/ubuntu\/\.local\/bin\/alibai/);
  assert.doesNotMatch(step2After.cardText, /\bConnected\b/);

  // Open Settings -> CLI while inPath=false -> shows Installed · Re-login needed + guidance (NOT Connected)
  await evaluate(`window.__eventHandlers["alibai://open-settings"]?.({ payload: { tab: "cli", checkUpdates: false } })`);
  await waitFor('document.querySelector(".al-settings-pane-body") !== null');
  await waitFor('document.querySelector(".al-st-row__val--mono")?.title === "/home/ubuntu/.local/bin/alibai"');

  const settingsRelogin = await evaluate(`(() => ({
    paneText: document.querySelector(".al-settings-pane-body")?.textContent || "",
    linkTitle: document.querySelector(".al-st-row__val--mono")?.title || "",
    hasReloginStatus: Boolean(document.querySelector('[data-st-cli-relogin-status="true"]')),
    hasReloginNotice: Boolean(document.querySelector('[data-cli-relogin-notice="true"]')),
    hasOkStatus: Boolean(document.querySelector(".al-st-status--ok")),
    hasBadStatus: Boolean(document.querySelector(".al-st-status--bad")),
  }))()`);
  assert.equal(settingsRelogin.linkTitle, "/home/ubuntu/.local/bin/alibai");
  assert.equal(settingsRelogin.hasReloginStatus, true);
  assert.equal(settingsRelogin.hasReloginNotice, true);
  assert.equal(settingsRelogin.hasOkStatus, false, "Linux Settings inPath=false must not show green Connected dot");
  assert.equal(settingsRelogin.hasBadStatus, false, "Linux Settings inPath=false must not show error status");
  assert.match(settingsRelogin.paneText, /Installed · Re-login needed/);
  assert.match(settingsRelogin.paneText, /sign out and sign back in/i);
  assert.match(settingsRelogin.paneText, /User/);
  assert.doesNotMatch(settingsRelogin.paneText, /\bConnected\b/);
  assert.doesNotMatch(settingsRelogin.paneText, /Alibai\.app\/Contents/);

  // After re-login (inPath=true) -> Check Status transitions Settings -> CLI cleanly to Connected with no re-login warning!
  await evaluate(`(() => {
    window.__linuxCliMode = "installed_in_path";
    document.querySelector('button[data-st-cli-recheck="true"]').click();
  })()`);
  await waitFor('document.querySelector(".al-st-status--ok") !== null');

  const settingsConnected = await evaluate(`(() => ({
    paneText: document.querySelector(".al-settings-pane-body")?.textContent || "",
    okStatusText: document.querySelector(".al-st-status--ok")?.textContent || "",
    hasReloginStatus: Boolean(document.querySelector('[data-st-cli-relogin-status="true"]')),
    hasReloginNotice: Boolean(document.querySelector('[data-cli-relogin-notice="true"]')),
  }))()`);
  assert.equal(settingsConnected.okStatusText, "Connected");
  assert.equal(settingsConnected.hasReloginStatus, false);
  assert.equal(settingsConnected.hasReloginNotice, false);
  assert.doesNotMatch(settingsConnected.paneText, /Re-login needed/);

  // Path conflict with /usr/local/bin/alibai accurately mentions BOTH /usr/local/bin/alibai AND /home/ubuntu/.local/bin/alibai
  await evaluate(`(() => {
    window.__linuxCliMode = "path_conflict";
    document.querySelector('button[data-st-cli-recheck="true"]').click();
  })()`);
  await waitFor('document.querySelector(".al-settings-pane-body")?.textContent?.includes("earlier on your PATH")');

  const settingsConflict = await evaluate(`(() => ({
    paneText: document.querySelector(".al-settings-pane-body")?.textContent || "",
    hasAdminBtn: Boolean(document.querySelector('button[data-ob-cli-action="elevate-install"]')),
  }))()`);
  assert.equal(settingsConflict.hasAdminBtn, false);
  assert.match(settingsConflict.paneText, /\/usr\/local\/bin\/alibai/);
  assert.match(settingsConflict.paneText, /\/home\/ubuntu\/\.local\/bin\/alibai/);

  assert.deepEqual(consoleErrors, [], `unexpected runtime errors: ${consoleErrors.join("; ")}`);
});

test("Linux CLI re-login guidance covers en/ko/ja, onboarding inPath=true, and leaves macOS/Windows unchanged", { skip: !chromium, timeout: 60000 }, async (t) => {
  const { root, url, desktopSessionToken } = await isolatedFixture(t, {
    agents: ["claude"],
    seedRun: true,
  });

  const runScenario = async ({ platform, lang, inPath, linkPath, usesDefaultUserBin = false }) => {
    const loadWaiters = [];
    const consoleErrors = [];
    const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
      if (method === "Page.loadEventFired") while (loadWaiters.length) loadWaiters.shift()();
      if (method === "Runtime.exceptionThrown") {
        consoleErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
      }
    });
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1080, height: 760, deviceScaleFactor: 2, mobile: false });
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__eventHandlers = {};
        window.__mockInPath = ${JSON.stringify(inPath)};
        window.__mockPlatform = ${JSON.stringify(platform)};
        window.__mockLang = ${JSON.stringify(lang)};
        window.__mockLinkPath = ${JSON.stringify(linkPath)};
        window.__mockUsesDefaultUserBin = ${JSON.stringify(usesDefaultUserBin)};
        window.__TAURI__ = {
          event: {
            listen: async (name, cb) => {
              window.__eventHandlers[name] = cb;
              return () => {};
            },
          },
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.2.3",
                  platform: window.__mockPlatform,
                  onboardingCompleted: false,
                  onboardingSkipped: false,
                  shouldShowOnboarding: true,
                  autoCheckUpdates: true,
                  language: window.__mockLang,
                  runsTableColumns: null,
                  reduceTransparency: false,
                  desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
                  cliLinkPath: window.__mockLinkPath,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "get_cli_status") {
                return {
                  status: "installed_bundled",
                  linkPath: window.__mockLinkPath,
                  targetPath: "/usr/bin/alibai-sidecar",
                  bundledPath: "/usr/bin/alibai-sidecar",
                  bundledVersion: "0.10.0",
                  activeVersion: "0.10.0",
                  cliSource: "bundled",
                  cliScope: "user",
                  managedCliPath: null,
                  managedCliVersion: null,
                  metadataNeedsRecovery: false,
                  existingPath: null,
                  existingVersion: null,
                  existingKind: null,
                  shadowedPath: null,
                  pathConflict: false,
                  canReplaceDirectly: true,
                  isLegacyOutdated: false,
                  requiresAdmin: false,
                  isAdminUser: window.__mockPlatform !== "linux",
                  userScopeAvailable: false,
                  userScopeLinkPath: null,
                  inPath: window.__mockInPath,
                  usesDefaultUserBin: window.__mockUsesDefaultUserBin,
                  manualInstallCommand: "",
                  npmUninstallCommand: "npm uninstall -g alibai",
                  error: null,
                };
              }
              if (cmd === "get_cli_updater_status") {
                return {
                  phase: "unconfigured",
                  currentCliVersion: "0.10.0",
                  currentCliSource: "bundled",
                  cliScope: "user",
                  bundledCliVersion: "0.10.0",
                  currentAppVersion: "0.2.3",
                  availableVersion: null,
                  minAppVersion: null,
                  maxAppVersion: null,
                  releaseNotes: null,
                  downloadedBytes: 0,
                  totalBytes: null,
                  lastCheckedAt: null,
                  configured: false,
                  canUpdateCli: false,
                  metadataNeedsRecovery: false,
                  requiresAdmin: false,
                  manualCommand: null,
                  error: null,
                  errorCode: "unsupported_platform",
                };
              }
              if (cmd === "get_updater_status") {
                return { phase: "unconfigured", currentVersion: "0.2.3", configured: false, autoCheck: true };
              }
              return null;
            },
          },
        };
      })()`,
    });

    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url });
    await loaded;
    await waitFor('document.querySelector(".ob-card[data-step=\'1\']") !== null');
    await evaluate('document.querySelector(\'button[data-ob-nav="next"]\').click()');
    await waitFor('document.querySelector(".ob-card[data-step=\'2\']") !== null');

    const ob = await evaluate(`(() => ({
      cardText: document.querySelector(".ob-card")?.textContent || "",
      hasReloginBadge: Boolean(document.querySelector('[data-ob-cli-status="relogin-needed"]')),
      hasPathNeededBadge: Boolean(document.querySelector('[data-ob-cli-status="path-needed"]')),
      hasReloginNotice: Boolean(document.querySelector('[data-cli-relogin-notice="true"]')),
      pathNoticeKind: document.querySelector('[data-cli-path-notice]')?.dataset?.cliPathNotice || "",
      hasInstalledBtn: Boolean(document.querySelector('button[data-ob-cli-action="installed"]')),
      hasFailBadge: Boolean(document.querySelector(".ob-card .al-badge--fail")),
      nextDisabled: Boolean(document.querySelector('button[data-ob-nav="next"]')?.disabled),
    }))()`);

    // Confirm onboarding can advance cleanly to Step 3 (never deadlocked).
    await evaluate('document.querySelector(\'button[data-ob-nav="next"]\').click()');
    await waitFor('document.querySelector(".ob-card[data-step=\'3\']") !== null');

    // Open Settings -> CLI and inspect status.
    await evaluate(`window.__eventHandlers["alibai://open-settings"]?.({ payload: { tab: "cli", checkUpdates: false } })`);
    await waitFor('document.querySelector(".al-settings-pane-body") !== null');
    const st = await evaluate(`(() => ({
      paneText: document.querySelector(".al-settings-pane-body")?.textContent || "",
      okStatusText: document.querySelector(".al-st-status--ok")?.textContent || "",
      reloginStatusText: document.querySelector('[data-st-cli-relogin-status="true"]')?.textContent || "",
      pathStatusText: document.querySelector('[data-st-cli-path-status]')?.textContent || "",
      pathStatusKind: document.querySelector('[data-st-cli-path-status]')?.dataset?.stCliPathStatus || "",
      hasReloginNotice: Boolean(document.querySelector('[data-cli-relogin-notice="true"]')),
      pathNoticeKind: document.querySelector('[data-cli-path-notice]')?.dataset?.cliPathNotice || "",
      hasBadStatus: Boolean(document.querySelector(".al-st-status--bad")),
    }))()`);

    assert.deepEqual(consoleErrors, [], `unexpected runtime errors (${platform}/${lang}): ${consoleErrors.join("; ")}`);
    return { ob, st };
  };

  // 1. Linux installed + inPath=false with Rust usesDefaultUserBin=true under non-standard /tmp HOME
  //    across en, ko, ja -> shows re-login guidance referencing the ACTUAL parent dir (/tmp/qa-home/.local/bin)!
  const tmpDefaultLink = "/tmp/qa-home/.local/bin/alibai";
  const linuxEn = await runScenario({
    platform: "linux",
    lang: "en",
    inPath: false,
    linkPath: tmpDefaultLink,
    usesDefaultUserBin: true,
  });
  assert.equal(linuxEn.ob.hasReloginBadge, true);
  assert.equal(linuxEn.ob.hasPathNeededBadge, false);
  assert.equal(linuxEn.ob.hasReloginNotice, true);
  assert.equal(linuxEn.ob.pathNoticeKind, "relogin");
  assert.equal(linuxEn.ob.hasInstalledBtn, false);
  assert.equal(linuxEn.ob.hasFailBadge, false);
  assert.equal(linuxEn.ob.nextDisabled, false);
  assert.match(linuxEn.ob.cardText, /Installed · Re-login needed/);
  assert.match(linuxEn.ob.cardText, /Sign out and back in/);
  assert.match(linuxEn.ob.cardText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.doesNotMatch(linuxEn.ob.cardText, /\bConnected\b/);
  assert.equal(linuxEn.st.okStatusText, "");
  assert.equal(linuxEn.st.reloginStatusText, "Installed · Re-login needed");
  assert.equal(linuxEn.st.hasReloginNotice, true);
  assert.match(linuxEn.st.paneText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.equal(linuxEn.st.hasBadStatus, false);

  const linuxKo = await runScenario({
    platform: "linux",
    lang: "ko",
    inPath: false,
    linkPath: tmpDefaultLink,
    usesDefaultUserBin: true,
  });
  assert.equal(linuxKo.ob.hasReloginBadge, true);
  assert.equal(linuxKo.ob.hasReloginNotice, true);
  assert.match(linuxKo.ob.cardText, /설치됨 · 재로그인 필요/);
  assert.match(linuxKo.ob.cardText, /로그아웃 후 다시 로그인/);
  assert.match(linuxKo.ob.cardText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.doesNotMatch(linuxKo.ob.cardText, /연결됨|연결 완료/);
  assert.equal(linuxKo.st.reloginStatusText, "설치됨 · 재로그인 필요");
  assert.match(linuxKo.st.paneText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.equal(linuxKo.st.okStatusText, "");

  const linuxJa = await runScenario({
    platform: "linux",
    lang: "ja",
    inPath: false,
    linkPath: tmpDefaultLink,
    usesDefaultUserBin: true,
  });
  assert.equal(linuxJa.ob.hasReloginBadge, true);
  assert.equal(linuxJa.ob.hasReloginNotice, true);
  assert.match(linuxJa.ob.cardText, /インストール済み・再ログインが必要/);
  assert.match(linuxJa.ob.cardText, /サインアウトして再ログイン/);
  assert.match(linuxJa.ob.cardText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.doesNotMatch(linuxJa.ob.cardText, /接続済み|接続完了/);
  assert.equal(linuxJa.st.reloginStatusText, "インストール済み・再ログインが必要");
  assert.match(linuxJa.st.paneText, /\/tmp\/qa-home\/\.local\/bin/);
  assert.equal(linuxJa.st.okStatusText, "");

  // 2. Linux installed + inPath=false with usesDefaultUserBin=false EVEN when path looks like another user's
  //    home (/home/otheruser/.local/bin/alibai) across en, ko, ja:
  //    must show actual parent directory + Add to PATH guidance and NEVER claim re-login!
  const otherUserLookalike = "/home/otheruser/.local/bin/alibai";
  const customEn = await runScenario({
    platform: "linux",
    lang: "en",
    inPath: false,
    linkPath: otherUserLookalike,
    usesDefaultUserBin: false,
  });
  assert.equal(customEn.ob.hasPathNeededBadge, true);
  assert.equal(customEn.ob.hasReloginBadge, false);
  assert.equal(customEn.ob.hasReloginNotice, false);
  assert.equal(customEn.ob.pathNoticeKind, "add_to_path");
  assert.equal(customEn.ob.hasInstalledBtn, false);
  assert.equal(customEn.ob.hasFailBadge, false);
  assert.equal(customEn.ob.nextDisabled, false);
  assert.match(customEn.ob.cardText, /Installed · Add to PATH/);
  assert.match(customEn.ob.cardText, /Add \/home\/otheruser\/\.local\/bin to PATH/);
  assert.match(customEn.ob.cardText, /\/home\/otheruser\/\.local\/bin\/alibai/);
  assert.doesNotMatch(customEn.ob.cardText, /~\/\.local\/bin/);
  assert.doesNotMatch(customEn.ob.cardText, /Re-login|Sign out|sign out|\bConnected\b/);
  assert.equal(customEn.st.okStatusText, "");
  assert.equal(customEn.st.pathStatusKind, "add_to_path");
  assert.equal(customEn.st.pathStatusText, "Installed · Add to PATH");
  assert.equal(customEn.st.hasReloginNotice, false);
  assert.equal(customEn.st.pathNoticeKind, "add_to_path");
  assert.match(customEn.st.paneText, /Add \/home\/otheruser\/\.local\/bin to your shell PATH/);
  assert.doesNotMatch(customEn.st.paneText, /~\/\.local\/bin|Re-login|sign out|\bConnected\b/);

  const customKo = await runScenario({
    platform: "linux",
    lang: "ko",
    inPath: false,
    linkPath: otherUserLookalike,
    usesDefaultUserBin: false,
  });
  assert.equal(customKo.ob.hasPathNeededBadge, true);
  assert.equal(customKo.ob.pathNoticeKind, "add_to_path");
  assert.match(customKo.ob.cardText, /설치됨 · PATH 추가 필요/);
  assert.match(customKo.ob.cardText, /\/home\/otheruser\/\.local\/bin/);
  assert.doesNotMatch(customKo.ob.cardText, /~\/\.local\/bin|재로그인|로그아웃|연결됨|연결 완료/);
  assert.equal(customKo.st.pathStatusText, "설치됨 · PATH 추가 필요");
  assert.match(customKo.st.paneText, /\/home\/otheruser\/\.local\/bin/);
  assert.doesNotMatch(customKo.st.paneText, /~\/\.local\/bin|재로그인|로그아웃|연결됨/);

  const customJa = await runScenario({
    platform: "linux",
    lang: "ja",
    inPath: false,
    linkPath: otherUserLookalike,
    usesDefaultUserBin: false,
  });
  assert.equal(customJa.ob.hasPathNeededBadge, true);
  assert.equal(customJa.ob.pathNoticeKind, "add_to_path");
  assert.match(customJa.ob.cardText, /インストール済み・PATH 追加が必要/);
  assert.match(customJa.ob.cardText, /\/home\/otheruser\/\.local\/bin/);
  assert.doesNotMatch(customJa.ob.cardText, /~\/\.local\/bin|再ログイン|サインアウト|接続済み|接続完了/);
  assert.equal(customJa.st.pathStatusText, "インストール済み・PATH 追加が必要");
  assert.match(customJa.st.paneText, /\/home\/otheruser\/\.local\/bin/);
  assert.doesNotMatch(customJa.st.paneText, /~\/\.local\/bin|再ログイン|サインアウト|接続済み/);

  // 3. Linux installed + inPath=true -> normal Connected state in BOTH Onboarding & Settings (default AND custom path)
  for (const [linkPath, usesDefault] of [
    ["/home/ubuntu/.local/bin/alibai", true],
    ["/opt/custom/bin/alibai", false],
  ]) {
    const linuxReady = await runScenario({
      platform: "linux",
      lang: "en",
      inPath: true,
      linkPath,
      usesDefaultUserBin: usesDefault,
    });
    assert.equal(linuxReady.ob.hasInstalledBtn, true);
    assert.equal(linuxReady.ob.hasReloginBadge, false);
    assert.equal(linuxReady.ob.hasPathNeededBadge, false);
    assert.equal(linuxReady.ob.pathNoticeKind, "");
    assert.match(linuxReady.ob.cardText, /\bConnected\b/);
    assert.equal(linuxReady.st.okStatusText, "Connected");
    assert.equal(linuxReady.st.pathStatusText, "");
    assert.equal(linuxReady.st.pathNoticeKind, "");
  }

  // 4. macOS & Windows non-regression -> even if inPath=false, Linux PATH/re-login warning MUST NOT appear
  for (const [platform, linkPath] of [
    ["macos", "/usr/local/bin/alibai"],
    ["windows", "C:\\Users\\tester\\AppData\\Local\\Alibai\\bin\\alibai.cmd"],
  ]) {
    const res = await runScenario({
      platform,
      lang: "en",
      inPath: false,
      linkPath,
      usesDefaultUserBin: false,
    });
    assert.equal(res.ob.hasInstalledBtn, true, `${platform} must keep normal Connected button`);
    assert.equal(res.ob.hasReloginBadge, false, `${platform} must not show Linux re-login badge`);
    assert.equal(res.ob.hasPathNeededBadge, false, `${platform} must not show Linux PATH badge`);
    assert.equal(res.ob.pathNoticeKind, "", `${platform} must not show Linux PATH notice`);
    assert.equal(res.st.okStatusText, "Connected", `${platform} Settings must keep green Connected`);
    assert.equal(res.st.pathNoticeKind, "", `${platform} Settings must not show Linux PATH notice`);
  }
});
