const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomBytes } = require("node:crypto");
const { existsSync, readFileSync } = require("node:fs");
const fsp = require("node:fs/promises");
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = fsp;
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { test } = require("node:test");

const REAL_HOME = process.env.HOME;
const CHROMIUM_CANDIDATES = [
  process.env.ALIBAI_TEST_CHROMIUM,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean);
const chromium = CHROMIUM_CANDIDATES.find((p) => existsSync(p));

const REPO_ROOT = resolve(__dirname, "..");

/**
 * Writes a small child-process viewer runner script that boots a real `startViewer` HTTP server
 * + `DashboardService` backed by a JSON state file so tests can genuinely terminate and restart
 * the viewer process against the same `<dataDir>/dashboard/overrides.json`.
 */
async function writeChildViewerScript(root) {
  const scriptPath = join(root, "child-viewer.cjs");
  const code = `
const { readFileSync } = require("node:fs");
const { startViewer } = require(${JSON.stringify(join(REPO_ROOT, "dist", "viewer.js"))});
const { DashboardService } = require(${JSON.stringify(join(REPO_ROOT, "dist", "dashboard", "service.js"))});

const stateFile = process.env.TEST_STATE_FILE;
const token = process.env.TEST_DESKTOP_TOKEN;
const dataDir = process.env.ALIBAI_DATA_DIR;

function readState() {
  return JSON.parse(readFileSync(stateFile, "utf8"));
}

const dashboardService = new DashboardService({
  env: { ...process.env, ALIBAI_DATA_DIR: dataDir },
  cacheTtlMs: 0,
  collectors: [
    async () => {
      const st = readState();
      return {
        app: "orca",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        orcaItems: st.orcaItems || [],
        orcaDispatches: st.orcaDispatches || [],
        sessions: st.orcaSessions || [],
      };
    },
    async () => {
      const st = readState();
      return {
        app: "codex",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: st.codexSessions || [],
      };
    },
    async () => {
      const st = readState();
      return {
        app: "claude",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: st.claudeSessions || [],
      };
    },
  ],
});

(async () => {
  const { server, url } = await startViewer(undefined, {
    desktopSessionToken: token,
    dashboardService,
  });
  process.stdout.write("READY " + url + "\\n");
  const shutdown = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
})();
`;
  await writeFile(scriptPath, code, "utf8");
  return scriptPath;
}

async function spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token }) {
  const child = spawn(process.execPath, [scriptPath], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ALIBAI_DATA_DIR: dataDir,
      ALIBAI_CONFIG_DIR: configDir,
      TEST_STATE_FILE: stateFile,
      TEST_DESKTOP_TOKEN: token,
    },
  });

  let stderrBuf = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk;
  });

  const url = await new Promise((resolveReady, rejectReady) => {
    let stdoutBuf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectReady(new Error(`Timed out waiting for child viewer: ${stderrBuf}`));
    }, 10000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk;
      const line = stdoutBuf.split("\n").find((l) => l.startsWith("READY "));
      if (line) {
        clearTimeout(timer);
        resolveReady(line.slice("READY ".length).trim());
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Child viewer exited prematurely (${code}): ${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (child.exitCode !== null) return;
    const closed = new Promise((r) => child.once("close", r));
    child.kill("SIGTERM");
    await Promise.race([
      closed,
      new Promise((r) =>
        setTimeout(() => {
          child.kill("SIGKILL");
          r();
        }, 2000),
      ),
    ]);
  };

  return { child, url, stop };
}

async function connectChromium(t, root, token) {
  const profile = await mkdtemp(`${root}-cdp-`);
  const browser = spawn(
    chromium,
    ["--headless", "--no-first-run", "--remote-debugging-pipe", `--user-data-dir=${profile}`],
    {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env: { ...process.env, ...(REAL_HOME ? { HOME: REAL_HOME } : {}) },
    },
  );
  const closed = new Promise((resolveClose) => browser.once("close", resolveClose));
  t.after(async () => {
    browser.kill("SIGKILL");
    await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  });

  const input = browser.stdio[3];
  const output = browser.stdio[4];
  let nextId = 1;
  const pending = new Map();
  let buf = "";

  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    buf += chunk;
    let nul;
    while ((nul = buf.indexOf("\0")) !== -1) {
      const msg = JSON.parse(buf.slice(0, nul));
      buf = buf.slice(nul + 1);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    }
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      input.write(`${JSON.stringify(payload)}\0`);
    });

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false }, sessionId);

  await send(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: `
        window.__TAURI__ = {
          core: {
            invoke: async (cmd) => {
              if (cmd === "get_desktop_state") {
                return {
                  appVersion: "0.2.2",
                  desktopSessionToken: ${JSON.stringify(token)},
                  onboardingCompleted: true,
                  onboardingSkipped: false,
                  shouldShowOnboarding: false,
                  autoCheckUpdates: true,
                  defaultStartView: "dashboard",
                  dashboardNotifications: { enabled: true, onDecision: true, onCompleted: true, onFailureOrStalled: true, stalledMinutes: 10 },
                  reduceTransparency: false,
                  pendingSettings: null,
                };
              }
              if (cmd === "get_autostart_enabled") return false;
              return {};
            },
          },
          event: { listen: async () => () => {} },
        };
      `,
    },
    sessionId,
  );

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  return { send, sessionId, evaluate };
}

test("real child viewer restart: target wrapper loss & both-wrapper loss keep standalone merge intact, isolate unrelated requests, and clean up on reset (Node + Bun)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-restart-tgt-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T06:00:00.000Z";

  // Seed unrelated other-session overrides
  const ovPath = join(dataDir, "dashboard", "overrides.json");
  await writeFile(
    ovPath,
    JSON.stringify({
      version: 1,
      merges: { "other:keep_merge": "req-other-keep" },
      detaches: ["other:keep_detach"],
      customSubtasks: {},
    }),
  );

  const writeScenarioState = async ({ srcWrapped, tgtWrapped }) => {
    await writeFile(
      stateFile,
      JSON.stringify({
        orcaItems: [
          {
            uid: "item_rst_1",
            id: "item_rst_1",
            title: "Orca Item Restart Target",
            status: "working",
            repo: "repo-item",
            branch: "feat/item-target",
            createdAt: nowIso,
            updatedAt: nowIso,
            dispatchIds: [],
            linkedSessions: [],
          },
        ],
        orcaSessions: [
          ...(srcWrapped
            ? [
                {
                  id: "orca:w_src",
                  app: "codex",
                  surface: "orca",
                  nativeId: "c_src",
                  orcaSessionId: "w_src",
                  providerHandles: [{ provider: "codex", nativeId: "c_src" }],
                  title: "Source Standalone Task",
                  role: "검증봇",
                  nowWork: "Checking source",
                  detailSummary: "Checking source",
                  status: "running",
                  repo: "repo-src",
                  repoKey: "org/repo-src",
                  branch: "feat/src",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "orca:w_src",
                },
                {
                  id: "orca:w_item_src",
                  app: "codex",
                  surface: "orca",
                  nativeId: "c_item_src",
                  orcaSessionId: "w_item_src",
                  providerHandles: [{ provider: "codex", nativeId: "c_item_src" }],
                  title: "Source For Item Target",
                  role: "분석봇",
                  nowWork: "Checking item target",
                  detailSummary: "Checking item target",
                  status: "running",
                  repo: "repo-item-src",
                  repoKey: "org/repo-item-src",
                  branch: "feat/item-src",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "orca:w_item_src",
                },
              ]
            : []),
          ...(tgtWrapped
            ? [
                {
                  id: "orca:w_tgt",
                  app: "codex",
                  surface: "orca",
                  nativeId: "c_tgt",
                  orcaSessionId: "w_tgt",
                  providerHandles: [{ provider: "codex", nativeId: "c_tgt" }],
                  title: "Target Standalone Task",
                  role: "개발봇",
                  nowWork: "Building target",
                  detailSummary: "Building target",
                  status: "running",
                  repo: "repo-tgt",
                  repoKey: "org/repo-tgt",
                  branch: "feat/tgt",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "orca:w_tgt",
                },
              ]
            : []),
        ],
        codexSessions: [
          {
            id: "codex:c_src",
            app: "codex",
            surface: "cli",
            nativeId: "c_src",
            title: "Source Standalone Task",
            role: "Codex",
            nowWork: "Checking source",
            detailSummary: "Checking source",
            status: "running",
            repo: "repo-src",
            repoKey: "org/repo-src",
            branch: "feat/src",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:c_src",
          },
          {
            id: "codex:c_item_src",
            app: "codex",
            surface: "cli",
            nativeId: "c_item_src",
            title: "Source For Item Target",
            role: "Codex",
            nowWork: "Checking item target",
            detailSummary: "Checking item target",
            status: "running",
            repo: "repo-item-src",
            repoKey: "org/repo-item-src",
            branch: "feat/item-src",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:c_item_src",
          },
          {
            id: "codex:c_tgt",
            app: "codex",
            surface: "cli",
            nativeId: "c_tgt",
            title: "Target Standalone Task",
            role: "Codex",
            nowWork: "Building target",
            detailSummary: "Building target",
            status: "running",
            repo: "repo-tgt",
            repoKey: "org/repo-tgt",
            branch: "feat/tgt",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:c_tgt",
          },
        ],
        claudeSessions: [
          {
            id: "claude:unrelated_3",
            app: "claude",
            surface: "cli",
            nativeId: "unrelated_3",
            title: "Unrelated Third Request",
            role: "Claude Code",
            nowWork: "Independent task",
            detailSummary: "Independent task",
            status: "running",
            repo: "repo-third",
            repoKey: "org/repo-third",
            branch: "feat/third",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "claude:unrelated_3",
          },
        ],
      }),
    );
  };

  // Process 1: Both source & target wrapped -> merge source into standalone target AND another wrapped source into Orca Item target
  await writeScenarioState({ srcWrapped: true, tgtWrapped: true });
  let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());

  const initSnap = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(initSnap.requests.length, 5);
  const tgtReq = initSnap.requests.find((r) => r.title === "Target Standalone Task");
  const itemReq = initSnap.requests.find((r) => r.id === "req-item-item_rst_1");
  assert.equal(tgtReq.id, "req-orca-w_tgt");
  assert.ok(itemReq);

  const mergeRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "merge", sessionKey: "orca:w_src", targetRequestId: tgtReq.id }),
  });
  assert.equal(mergeRes.status, 200);
  const itemMergeRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "merge", sessionKey: "orca:w_item_src", targetRequestId: itemReq.id }),
  });
  assert.equal(itemMergeRes.status, 200);
  const mergedSnap = await itemMergeRes.json();
  assert.equal(mergedSnap.requests.length, 3);
  await proc.stop();

  // Process 2: TARGET wrapper disappears (only codex:c_tgt remains) -> REAL PROCESS RESTART!
  await writeScenarioState({ srcWrapped: true, tgtWrapped: false });
  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const afterTgtLoss = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(afterTgtLoss.requests.length, 3, "Target wrapper loss + restart MUST NOT split merged card");
  const combinedCard1 = afterTgtLoss.requests.find((r) => r.title === "Target Standalone Task");
  assert.ok(combinedCard1);
  assert.deepEqual(
    combinedCard1.activeSessions.map((s) => s.id).sort(),
    ["codex:c_tgt", "orca:w_src"],
  );
  // Unrelated 3rd request stays completely isolated
  const unrelatedCard1 = afterTgtLoss.requests.find((r) => r.title === "Unrelated Third Request");
  assert.equal(unrelatedCard1.activeSessions.length, 1);
  await proc.stop();

  // Process 3: BOTH source wrapper AND target wrapper disappear -> REAL PROCESS RESTART!
  await writeScenarioState({ srcWrapped: false, tgtWrapped: false });
  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const afterBothLoss = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(afterBothLoss.requests.length, 3, "Simultaneous source + target wrapper loss must stay merged for both standalone and Orca Item targets");
  const combinedCard2 = afterBothLoss.requests.find((r) => r.title === "Target Standalone Task");
  assert.deepEqual(
    combinedCard2.activeSessions.map((s) => s.id).sort(),
    ["codex:c_src", "codex:c_tgt"],
  );
  assert.equal(combinedCard2.activeSessions.find((s) => s.id === "codex:c_src").linkConfidence, "manual");
  const itemCard2 = afterBothLoss.requests.find((r) => r.id === "req-item-item_rst_1");
  assert.ok(itemCard2.activeSessions.some((s) => s.id === "codex:c_item_src" && s.linkConfidence === "manual"));

  // Reset both standalone and Orca Item merged sources via original IDs while wrappers are absent -> HTTP 200, changed:true
  const resetRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset", sessionKey: "codex:c_src" }),
  });
  assert.equal(resetRes.status, 200);
  const resetJson = await resetRes.json();
  assert.equal(resetJson.ok, true);
  assert.equal(resetJson.changed, true);

  const itemResetRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset", sessionKey: "codex:c_item_src" }),
  });
  assert.equal(itemResetRes.status, 200);
  const itemResetJson = await itemResetRes.json();
  assert.equal(itemResetJson.ok, true);
  assert.equal(itemResetJson.changed, true);
  assert.equal(itemResetJson.requests.length, 5);
  await proc.stop();

  // Verify requestAliasGroups & aliasGroups pruned and other-session overrides preserved!
  const finalOv = JSON.parse(await readFile(ovPath, "utf8"));
  assert.equal(finalOv.requestAliasGroups, undefined);
  assert.equal(finalOv.aliasGroups, undefined);
  assert.equal(finalOv.merges["other:keep_merge"], "req-other-keep");
  assert.deepEqual(finalOv.detaches, ["other:keep_detach"]);
});

test("real child viewer restart: legacy v1 overrides auto-backfill confirmed aliases on observation, survive wrapper loss + reset, and reject unobserved reset with honest 404 (Node + Bun)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-restart-legacy-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T06:10:00.000Z";
  const ovPath = join(dataDir, "dashboard", "overrides.json");

  // 1. Seed pure legacy v1 overrides.json (NO aliasGroups, NO requestAliasGroups):
  //    - `orca:legacy_w` merged into `req-orca-legacy_tgt` (will be observed together!)
  //    - `orca:never_seen_w` merged into `req-never-seen-tgt` (will NEVER be observed with `codex:unlinked_orig`!)
  //    - `other:keep_m` / `other:keep_d` unrelated overrides (must stay 100% preserved!)
  await writeFile(
    ovPath,
    JSON.stringify(
      {
        version: 1,
        merges: {
          "orca:legacy_w": "req-orca-legacy_tgt",
          "orca:never_seen_w": "req-never-seen-tgt",
          "other:keep_m": "req-other-keep",
        },
        detaches: ["other:keep_d"],
        customSubtasks: {},
      },
      null,
      2,
    ),
  );

  const writeLegacyState = async ({ wrappersVisible }) => {
    await writeFile(
      stateFile,
      JSON.stringify({
        orcaSessions: wrappersVisible
          ? [
              {
                id: "orca:legacy_w",
                app: "codex",
                surface: "orca",
                nativeId: "legacy_c",
                orcaSessionId: "legacy_w",
                providerHandles: [{ provider: "codex", nativeId: "legacy_c" }],
                title: "Legacy Wrapped Source",
                role: "검증봇",
                nowWork: "Legacy source work",
                detailSummary: "Legacy source work",
                status: "running",
                repo: "repo-leg-a",
                repoKey: "org/repo-leg-a",
                branch: "feat/leg-a",
                createdAt: nowIso,
                updatedAt: nowIso,
                evidence: "orca:legacy_w",
              },
              {
                id: "orca:legacy_tgt",
                app: "codex",
                surface: "orca",
                nativeId: "legacy_tgt_c",
                orcaSessionId: "legacy_tgt",
                providerHandles: [{ provider: "codex", nativeId: "legacy_tgt_c" }],
                title: "Legacy Wrapped Target",
                role: "개발봇",
                nowWork: "Legacy target work",
                detailSummary: "Legacy target work",
                status: "running",
                repo: "repo-leg-b",
                repoKey: "org/repo-leg-b",
                branch: "feat/leg-b",
                createdAt: nowIso,
                updatedAt: nowIso,
                evidence: "orca:legacy_tgt",
              },
            ]
          : [],
        codexSessions: [
          {
            id: "codex:legacy_c",
            app: "codex",
            surface: "cli",
            nativeId: "legacy_c",
            title: "Legacy Wrapped Source",
            role: "Codex",
            nowWork: "Legacy source work",
            detailSummary: "Legacy source work",
            status: "running",
            repo: "repo-leg-a",
            repoKey: "org/repo-leg-a",
            branch: "feat/leg-a",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:legacy_c",
          },
          {
            id: "codex:legacy_tgt_c",
            app: "codex",
            surface: "cli",
            nativeId: "legacy_tgt_c",
            title: "Legacy Wrapped Target",
            role: "Codex",
            nowWork: "Legacy target work",
            detailSummary: "Legacy target work",
            status: "running",
            repo: "repo-leg-b",
            repoKey: "org/repo-leg-b",
            branch: "feat/leg-b",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:legacy_tgt_c",
          },
          {
            id: "codex:unlinked_orig",
            app: "codex",
            surface: "cli",
            nativeId: "unlinked_orig",
            title: "Never Observed Together",
            role: "Codex",
            nowWork: "Unobserved work",
            detailSummary: "Unobserved work",
            status: "running",
            repo: "repo-unobs",
            repoKey: "org/repo-unobs",
            branch: "feat/unobs",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:unlinked_orig",
          },
        ],
        claudeSessions: [],
      }),
    );
  };

  // Process 1: Both IDs observed together -> snapshot auto-backfills confirmed aliases into overrides.json!
  await writeLegacyState({ wrappersVisible: true });
  let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());

  const snap1 = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(snap1.requests.length, 2); // merged legacy pair + unlinked_orig
  const ovBackfilled = JSON.parse(await readFile(ovPath, "utf8"));
  assert.ok(
    ovBackfilled.aliasGroups?.some((g) => g.includes("orca:legacy_w") && g.includes("codex:legacy_c")),
    "Confirmed session aliases for existing legacy override must be backfilled",
  );
  assert.ok(
    ovBackfilled.requestAliasGroups?.some(
      (g) => g.includes("req-orca-legacy_tgt") && g.includes("req-codex-legacy_tgt_c"),
    ),
    "Confirmed target request aliases for existing legacy override must be backfilled",
  );

  // Unobserved original ID reset MUST return honest HTTP 404 without deleting `orca:never_seen_w`!
  const unobsReset = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset", sessionKey: "codex:unlinked_orig" }),
  });
  assert.equal(unobsReset.status, 404);
  const unobsJson = await unobsReset.json();
  assert.equal(unobsJson.ok, false);
  assert.equal(unobsJson.changed, false);
  assert.equal(unobsJson.code, "no_matching_override");
  const ovAfterUnobs = JSON.parse(await readFile(ovPath, "utf8"));
  assert.equal(ovAfterUnobs.merges["orca:never_seen_w"], "req-never-seen-tgt");
  await proc.stop();

  // Process 2: Wrappers vanish -> REAL PROCESS RESTART -> legacy merge stays active!
  await writeLegacyState({ wrappersVisible: false });
  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const snap2 = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(snap2.requests.length, 2, "Legacy backfilled merge must stay merged after wrapper loss + restart");
  const legacyCard = snap2.requests.find((r) => r.title === "Legacy Wrapped Target");
  assert.equal(legacyCard.activeSessions.find((s) => s.id === "codex:legacy_c").linkConfidence, "manual");

  // Reset via original ID `codex:legacy_c` while wrapper is gone -> HTTP 200, changed:true!
  const legReset = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset", sessionKey: "codex:legacy_c" }),
  });
  assert.equal(legReset.status, 200);
  const legResetJson = await legReset.json();
  assert.equal(legResetJson.ok, true);
  assert.equal(legResetJson.changed, true);
  assert.equal(legResetJson.requests.length, 3);
  await proc.stop();

  // Process 3: Wrappers return -> SECOND REAL PROCESS RESTART -> connection NEVER resurrects!
  await writeLegacyState({ wrappersVisible: true });
  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const snap3 = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  assert.equal(snap3.requests.length, 3, "Reset legacy override must NOT resurrect after wrapper return + 2nd restart");
  await proc.stop();

  // Verify unrelated overrides and unobserved wrapper key are 100% preserved
  const ovFinal = JSON.parse(await readFile(ovPath, "utf8"));
  assert.equal(ovFinal.merges["orca:legacy_w"], undefined);
  assert.equal(ovFinal.merges["codex:legacy_c"], undefined);
  assert.equal(ovFinal.merges["orca:never_seen_w"], "req-never-seen-tgt");
  assert.equal(ovFinal.merges["other:keep_m"], "req-other-keep");
  assert.deepEqual(ovFinal.detaches, ["other:keep_d"]);
});

test(
  "Chromium CDP + real child viewer restarts: UI standalone target wrapper loss, legacy v1 backfill + reset + 2nd restart, and honest error toast on unmatched reset",
  { skip: !chromium || process.platform === "win32", timeout: 45000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "alibai-restart-cdp-"));
    const dataDir = join(root, "data");
    const configDir = join(root, "config");
    const stateFile = join(root, "state.json");
    await Promise.all([
      mkdir(join(dataDir, "dashboard"), { recursive: true }),
      mkdir(configDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const token = randomBytes(32).toString("hex");
    const scriptPath = await writeChildViewerScript(root);
    const nowIso = "2026-12-26T06:20:00.000Z";
    const ovPath = join(dataDir, "dashboard", "overrides.json");

    // Pre-seed legacy v1 override for `orca:leg_w` -> `req-orca-leg_tgt` (no aliasGroups!)
    await writeFile(
      ovPath,
      JSON.stringify({
        version: 1,
        merges: { "orca:leg_w": "req-orca-leg_tgt", "other:ui_keep": "req-ui-keep" },
        detaches: [],
        customSubtasks: {},
      }),
    );

    const writeUiState = async ({ tgtWrapped, legWrapped }) => {
      await writeFile(
        stateFile,
        JSON.stringify({
          orcaSessions: [
            ...(tgtWrapped
              ? [
                  {
                    id: "orca:ui_tgt_w",
                    app: "codex",
                    surface: "orca",
                    nativeId: "ui_tgt_c",
                    orcaSessionId: "ui_tgt_w",
                    providerHandles: [{ provider: "codex", nativeId: "ui_tgt_c" }],
                    title: "UI Target Wrapped",
                    role: "개발봇",
                    nowWork: "Target work",
                    detailSummary: "Target work",
                    status: "running",
                    repo: "repo-ui-tgt",
                    repoKey: "org/repo-ui-tgt",
                    branch: "feat/ui-tgt",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    evidence: "orca:ui_tgt_w",
                  },
                ]
              : []),
            ...(legWrapped
              ? [
                  {
                    id: "orca:leg_w",
                    app: "codex",
                    surface: "orca",
                    nativeId: "leg_c",
                    orcaSessionId: "leg_w",
                    providerHandles: [{ provider: "codex", nativeId: "leg_c" }],
                    title: "Legacy UI Source",
                    role: "검증봇",
                    nowWork: "Legacy source",
                    detailSummary: "Legacy source",
                    status: "running",
                    repo: "repo-leg-s",
                    repoKey: "org/repo-leg-s",
                    branch: "feat/leg-s",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    evidence: "orca:leg_w",
                  },
                  {
                    id: "orca:leg_tgt",
                    app: "codex",
                    surface: "orca",
                    nativeId: "leg_tgt_c",
                    orcaSessionId: "leg_tgt",
                    providerHandles: [{ provider: "codex", nativeId: "leg_tgt_c" }],
                    title: "Legacy UI Target",
                    role: "개발봇",
                    nowWork: "Legacy target",
                    detailSummary: "Legacy target",
                    status: "running",
                    repo: "repo-leg-t",
                    repoKey: "org/repo-leg-t",
                    branch: "feat/leg-t",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    evidence: "orca:leg_tgt",
                  },
                ]
              : []),
          ],
          codexSessions: [
            {
              id: "codex:ui_src_c",
              app: "codex",
              surface: "cli",
              nativeId: "ui_src_c",
              title: "UI Source Standalone",
              role: "Codex",
              nowWork: "Source work",
              detailSummary: "Source work",
              status: "running",
              repo: "repo-ui-src",
              repoKey: "org/repo-ui-src",
              branch: "feat/ui-src",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "codex:ui_src_c",
            },
            {
              id: "codex:ui_tgt_c",
              app: "codex",
              surface: "cli",
              nativeId: "ui_tgt_c",
              title: "UI Target Wrapped",
              role: "Codex",
              nowWork: "Target work",
              detailSummary: "Target work",
              status: "running",
              repo: "repo-ui-tgt",
              repoKey: "org/repo-ui-tgt",
              branch: "feat/ui-tgt",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "codex:ui_tgt_c",
            },
            {
              id: "codex:leg_c",
              app: "codex",
              surface: "cli",
              nativeId: "leg_c",
              title: "Legacy UI Source",
              role: "Codex",
              nowWork: "Legacy source",
              detailSummary: "Legacy source",
              status: "running",
              repo: "repo-leg-s",
              repoKey: "org/repo-leg-s",
              branch: "feat/leg-s",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "codex:leg_c",
            },
            {
              id: "codex:leg_tgt_c",
              app: "codex",
              surface: "cli",
              nativeId: "leg_tgt_c",
              title: "Legacy UI Target",
              role: "Codex",
              nowWork: "Legacy target",
              detailSummary: "Legacy target",
              status: "running",
              repo: "repo-leg-t",
              repoKey: "org/repo-leg-t",
              branch: "feat/leg-t",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "codex:leg_tgt_c",
            },
          ],
          claudeSessions: [],
        }),
      );
    };

    const { send, sessionId, evaluate } = await connectChromium(t, root, token);

    const waitForCondition = async (expr, msg) =>
      evaluate(`new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (${expr}) return resolve(true);
          if (Date.now() > deadline) return reject(new Error(${JSON.stringify(msg)}));
          setTimeout(tick, 50);
        };
        tick();
      })`);

    // Viewer Process 1: Observe legacy pair (backfills aliases) AND perform normal UI merge into wrapped standalone target
    await writeUiState({ tgtWrapped: true, legWrapped: true });
    let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    t.after(() => proc.stop());

    await send("Page.navigate", { url: proc.url }, sessionId);
    await waitForCondition(
      `document.querySelector('[data-session-id="codex:ui_src_c"]') && document.querySelector('[data-session-id="orca:ui_tgt_w"]')`,
      "Waiting for Process 1 cards",
    );

    // Normal UI merge: merge `codex:ui_src_c` into `UI Target Wrapped`
    await evaluate(`document.querySelector('[data-session-id="codex:ui_src_c"]').click()`);
    await evaluate(`
      const sel = document.querySelector("#select-merge-target");
      const opt = [...sel.options].find((o) => o.textContent.includes("UI Target Wrapped"));
      sel.value = opt.value;
      document.querySelector("#btn-merge-other").click();
    `);
    await waitForCondition(
      `(() => {
        const c = [...document.querySelectorAll("#workbench article.req-block")].find((el) => el.textContent.includes("UI Target Wrapped"));
        return Boolean(c && c.querySelector('[data-session-id="codex:ui_src_c"]') && c.querySelector('[data-session-id="orca:ui_tgt_w"]'));
      })()`,
      "Waiting for UI merge into wrapped target",
    );
    await proc.stop();

    // Viewer Process 2: BOTH target wrapper (`ui_tgt_w`) AND legacy wrappers (`leg_w`, `leg_tgt`) vanish!
    await writeUiState({ tgtWrapped: false, legWrapped: false });
    proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    await send("Page.navigate", { url: proc.url }, sessionId);
    await waitForCondition(
      `(() => {
        const cards = [...document.querySelectorAll("#workbench article.req-block")];
        const uiCard = cards.find((el) => el.textContent.includes("UI Target Wrapped"));
        const legCard = cards.find((el) => el.textContent.includes("Legacy UI Target"));
        return Boolean(
          uiCard && uiCard.querySelector('[data-session-id="codex:ui_src_c"]') && uiCard.querySelector('[data-session-id="codex:ui_tgt_c"]') &&
          legCard && legCard.querySelector('[data-session-id="codex:leg_c"]') && legCard.querySelector('[data-session-id="codex:leg_tgt_c"]')
        );
      })()`,
      "Both normal merged target and backfilled legacy merge must survive wrapper loss + viewer restart",
    );

    // Click actual Reset button on legacy original row `codex:leg_c`!
    await evaluate(`document.querySelector('[data-session-id="codex:leg_c"]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector("#btn-reset-override"))`), true);
    await evaluate(`document.querySelector("#btn-reset-override").click()`);
    await waitForCondition(
      `(() => {
        const legCard = [...document.querySelectorAll("#workbench article.req-block")].find((el) => el.textContent.includes("Legacy UI Target"));
        return Boolean(legCard && !legCard.querySelector('[data-session-id="codex:leg_c"]'));
      })()`,
      "Waiting for legacy reset to separate cards in UI",
    );
    await proc.stop();

    // Viewer Process 3: Wrappers return -> 2nd real process restart -> legacy link MUST NOT resurrect!
    await writeUiState({ tgtWrapped: true, legWrapped: true });
    proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    await send("Page.navigate", { url: proc.url }, sessionId);
    await waitForCondition(
      `document.querySelector('[data-session-id="orca:leg_w"]') && document.querySelector('[data-session-id="orca:ui_tgt_w"]')`,
      "Waiting for Process 3 cards",
    );
    const p3Check = await evaluate(`(() => {
      const cards = [...document.querySelectorAll("#workbench article.req-block")];
      const legCard = cards.find((el) => el.textContent.includes("Legacy UI Target"));
      const uiCard = cards.find((el) => el.textContent.includes("UI Target Wrapped"));
      return {
        legResurrected: Boolean(legCard && legCard.querySelector('[data-session-id="orca:leg_w"]')),
        uiStillMerged: Boolean(uiCard && uiCard.querySelector('[data-session-id="codex:ui_src_c"]') && uiCard.querySelector('[data-session-id="orca:ui_tgt_w"]')),
      };
    })()`);
    assert.equal(p3Check.legResurrected, false, "Reset legacy link must not resurrect after 2nd viewer restart");
    assert.equal(p3Check.uiStillMerged, true, "Normal merged link must remain merged across restarts");

    // Unmatched reset UI check: select `codex:ui_src_c` (which renders `#btn-reset-override`),
    // swap its disk override to an unobserved legacy wrapper key, click Reset, and verify UI shows
    // honest error toast (NOT success toast) while preserving the unobserved disk key!
    await evaluate(`document.querySelector('[data-session-id="codex:ui_src_c"]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector("#btn-reset-override"))`), true);
    const curOv = JSON.parse(await readFile(ovPath, "utf8"));
    delete curOv.merges["codex:ui_src_c"];
    curOv.merges["orca:never_seen_ui_w"] = "req-never-seen-ui";
    await writeFile(ovPath, JSON.stringify(curOv, null, 2));

    await evaluate(`document.querySelector("#btn-reset-override").click()`);
    await waitForCondition(
      `(() => {
        const toast = document.querySelector("#dashToast");
        return Boolean(toast && toast.textContent && toast.textContent.includes("초기화하지 않았습니다"));
      })()`,
      "Waiting for honest 404 error toast on unmatched reset click",
    );
    const toastText = await evaluate(`document.querySelector("#dashToast")?.textContent || ""`);
    assert.equal(toastText.includes("수동 연결 설정을 초기화했습니다"), false, "Must NOT display success toast on 404 unmatched reset");
    await proc.stop();

    // Unobserved wrapper key and other-session override remain untouched on disk
    const finalOv = JSON.parse(await readFile(ovPath, "utf8"));
    assert.equal(finalOv.merges["orca:never_seen_ui_w"], "req-never-seen-ui");
    assert.equal(finalOv.merges["other:ui_keep"], "req-ui-keep");
  },
);

test("P2 Fix 1 (real child viewer restart + Chromium CDP): detached child subagent never hijacks standalone target merge even with polluted legacy requestAliasGroups", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-restart-detached-child-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T06:30:00.000Z";
  const ovPath = join(dataDir, "dashboard", "overrides.json");

  const writeChildScenario = async ({ tgtWrapped }) => {
    await writeFile(
      stateFile,
      JSON.stringify({
        orcaSessions: tgtWrapped
          ? [
              {
                id: "orca:t_root_w",
                app: "codex",
                surface: "orca",
                nativeId: "t_root_c",
                orcaSessionId: "t_root_w",
                providerHandles: [{ provider: "codex", nativeId: "t_root_c" }],
                title: "Target Root Request",
                role: "개발봇",
                nowWork: "Target root work",
                detailSummary: "Target root work",
                status: "running",
                repo: "repo-root",
                repoKey: "org/repo-root",
                branch: "feat/root",
                createdAt: nowIso,
                updatedAt: nowIso,
                evidence: "orca:t_root_w",
              },
            ]
          : [],
        codexSessions: [
          {
            id: "codex:s_src",
            app: "codex",
            surface: "cli",
            nativeId: "s_src",
            title: "Independent Source Task",
            role: "Codex",
            nowWork: "Independent source work",
            detailSummary: "Independent source work",
            status: "running",
            repo: "repo-src",
            repoKey: "org/repo-src",
            branch: "feat/src",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:s_src",
          },
          {
            id: "codex:t_root_c",
            app: "codex",
            surface: "cli",
            nativeId: "t_root_c",
            title: "Target Root Request",
            role: "Codex",
            nowWork: "Target root work",
            detailSummary: "Target root work",
            status: "running",
            repo: "repo-root",
            repoKey: "org/repo-root",
            branch: "feat/root",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:t_root_c",
          },
          {
            id: "codex:t_child",
            app: "codex",
            surface: "cli",
            nativeId: "t_child",
            parentNativeId: "t_root_c",
            isSubagent: true,
            title: "Target Confirmed Child",
            role: "서브에이전트",
            nowWork: "Child work",
            detailSummary: "Child work",
            status: "running",
            repo: "repo-root",
            repoKey: "org/repo-root",
            branch: "feat/root",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:t_child",
          },
        ],
        claudeSessions: [],
      }),
    );
  };

  // Process 1: Target wrapped + confirmed child subagent -> merge source into target, then detach child
  await writeChildScenario({ tgtWrapped: true });
  let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());

  const initSnap = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  const tgtReq = initSnap.requests.find((r) => r.title === "Target Root Request");
  assert.equal(tgtReq.id, "req-orca-t_root_w");
  // Child subagent ID MUST NEVER appear in target request's aliases!
  assert.deepEqual(tgtReq.aliases, ["req-codex-t_root_c"]);

  const mergeRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "merge", sessionKey: "codex:s_src", targetRequestId: tgtReq.id }),
  });
  assert.equal(mergeRes.status, 200);

  // Verify persisted requestAliasGroups strictly contains ONLY root session aliases
  const ovAfterMerge = JSON.parse(await readFile(ovPath, "utf8"));
  assert.deepEqual(ovAfterMerge.requestAliasGroups, [["req-codex-t_root_c", "req-orca-t_root_w"]]);

  // Explicitly detach child subagent `codex:t_child`
  const detachRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "detach", sessionKey: "codex:t_child" }),
  });
  assert.equal(detachRes.status, 200);
  await proc.stop();

  // Process 2: Target wrapper disappears (native target + detached child remain) -> REAL RESTART!
  await writeChildScenario({ tgtWrapped: false });
  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const snapAfterRestart = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  const rootCard = snapAfterRestart.requests.find((r) => r.id === "req-codex-t_root_c");
  const childCard = snapAfterRestart.requests.find((r) => r.id === "req-codex-t_child");
  assert.ok(rootCard, "Original target card must exist");
  assert.ok(childCard, "Detached child card must exist");
  assert.deepEqual(
    rootCard.activeSessions.map((s) => s.id).sort(),
    ["codex:s_src", "codex:t_root_c"],
    "Merged source MUST stay on original target card, NOT move to detached child card",
  );
  assert.deepEqual(
    childCard.activeSessions.map((s) => s.id),
    ["codex:t_child"],
    "Detached child card must contain ONLY the detached child",
  );
  await proc.stop();

  // Process 3: Polluted legacy requestAliasGroups on disk (child ID deliberately listed FIRST!) -> REAL RESTART + Chromium check!
  const polluted = JSON.parse(await readFile(ovPath, "utf8"));
  polluted.requestAliasGroups = [["req-codex-t_child", "req-orca-t_root_w", "req-codex-t_root_c"]];
  await writeFile(ovPath, JSON.stringify(polluted, null, 2));

  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const snapPolluted = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  const rootCardPolluted = snapPolluted.requests.find((r) => r.id === "req-codex-t_root_c");
  const childCardPolluted = snapPolluted.requests.find((r) => r.id === "req-codex-t_child");
  assert.deepEqual(
    rootCardPolluted.activeSessions.map((s) => s.id).sort(),
    ["codex:s_src", "codex:t_root_c"],
    "Even with polluted legacy requestAliasGroups, source MUST stay on original target card",
  );
  assert.deepEqual(childCardPolluted.activeSessions.map((s) => s.id), ["codex:t_child"]);

  if (chromium && process.platform !== "win32") {
    const { send, sessionId, evaluate } = await connectChromium(t, root, token);
    await send("Page.navigate", { url: proc.url }, sessionId);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const cards = [...document.querySelectorAll("#workbench article.req-block")];
        const rootEl = cards.find((el) => el.textContent.includes("Target Root Request"));
        const childEl = cards.find((el) => el.textContent.includes("Target Confirmed Child"));
        if (rootEl && childEl) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Timed out waiting for root & child cards"));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    const domCheck = await evaluate(`(() => {
      const cards = [...document.querySelectorAll("#workbench article.req-block")];
      const rootEl = cards.find((el) => el.textContent.includes("Target Root Request"));
      const childEl = cards.find((el) => el.textContent.includes("Target Confirmed Child"));
      return {
        srcOnRoot: Boolean(rootEl && rootEl.querySelector('[data-session-id="codex:s_src"]')),
        srcOnChild: Boolean(childEl && childEl.querySelector('[data-session-id="codex:s_src"]')),
      };
    })()`);
    assert.equal(domCheck.srcOnRoot, true, "Chromium DOM must render merged source on original target card");
    assert.equal(domCheck.srcOnChild, false, "Chromium DOM must NEVER render merged source on detached child card");
  }

  await proc.stop();
});

test("P2 Fix 2 (Node + Bun): background alias backfill and user reset are serialized under per-path mutex in both rename orders", async (t) => {
  const { DashboardService } = require(join(REPO_ROOT, "dist", "dashboard", "service.js"));
  const { saveOverrides, loadOverrides, dashboardOverridesPath } = require(join(REPO_ROOT, "dist", "dashboard", "storage.js"));

  const nowIso = "2026-12-26T06:40:00.000Z";
  const make = (id) => ({
    id: `codex:${id}`,
    nativeId: id,
    app: "codex",
    surface: "cli",
    title: id,
    role: "fixture",
    nowWork: "fixture",
    detailSummary: "fixture",
    status: "running",
    waitEvidence: "none",
    evidence: "fixture",
    createdAt: nowIso,
    updatedAt: nowIso,
    repoKey: `test/${id}`,
    branch: "main",
  });
  const wrap = (s) => ({
    ...s,
    id: `orca:${s.nativeId}`,
    surface: "orca",
    orcaSessionId: s.nativeId,
    providerHandles: [{ provider: "codex", nativeId: s.nativeId }],
  });
  const marker = (o, id) => (o.aliasGroups ?? []).some((g) => g.includes(id));
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // Run BOTH interleavings:
  // (A) backfill enters lock first & pauses at rename while user reset runs concurrently
  // (B) user reset enters lock first & pauses at rename while backfill runs concurrently
  for (const order of ["backfill_first", "reset_first"]) {
    const root = await mkdtemp(join(tmpdir(), `alibai-race-${order}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ALIBAI_DATA_DIR: root };
    const file = dashboardOverridesPath(env);

    const x = make("x");
    const y = make("y");
    const tgt = make("target");
    let input = [x, y, tgt, wrap(x)];

    const svc = new DashboardService({
      env,
      cacheTtlMs: 0,
      collectors: [
        async () => ({
          app: "orca",
          sessions: input,
          detected: true,
          readMode: "ro",
          durationMs: 1,
        }),
      ],
    });

    await saveOverrides(
      {
        version: 1,
        merges: {
          "orca:x": "req-codex-target",
          "orca:y": "req-codex-target",
          "unrelated:keep": "req-unrelated",
        },
        detaches: [],
        customSubtasks: {},
        aliasGroups: [["codex:x", "orca:x"]],
      },
      env,
    );
    await svc.getSnapshot({ force: true });
    // Now wrap(y) arrives so next getSnapshot triggers background backfill for orca:y
    input = [x, y, tgt, wrap(x), wrap(y)];

    const realRename = fsp.rename;
    const paused = deferred();
    const release = deferred();
    let pausedHit = false;
    let secondCompletedBeforeRelease = false;

    fsp.rename = async (from, to) => {
      if (to !== file) return realRename(from, to);
      const body = JSON.parse(readFileSync(from, "utf8"));
      if (!pausedHit) {
        const shouldPause =
          order === "backfill_first"
            ? marker(body, "orca:y") && Boolean(body.merges["orca:x"])
            : !body.merges["orca:x"];
        if (shouldPause) {
          pausedHit = true;
          paused.resolve();
          await release.promise;
        }
      }
      return realRename(from, to);
    };

    try {
      let refreshPromise;
      let resetPromise;
      if (order === "backfill_first") {
        refreshPromise = svc.getSnapshot({ force: true });
        await paused.promise;
        resetPromise = svc.applyOverride({ action: "reset", sessionKey: "codex:x" }).then((r) => {
          secondCompletedBeforeRelease = true;
          return r;
        });
      } else {
        resetPromise = svc.applyOverride({ action: "reset", sessionKey: "codex:x" });
        await paused.promise;
        refreshPromise = svc.getSnapshot({ force: true }).then((r) => {
          secondCompletedBeforeRelease = true;
          return r;
        });
      }

      // Give microtasks/event loop a tick to prove the second writer is genuinely blocked on the per-path mutex
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        secondCompletedBeforeRelease,
        false,
        `${order}: second writer MUST wait on per-path mutex until first rename completes`,
      );

      release.resolve();
      const [reply] = await Promise.all([resetPromise, refreshPromise]);
      assert.equal(reply.ok, true);

      const final = await loadOverrides(env);
      assert.equal(final.merges["orca:x"], undefined, `${order}: reset merge MUST stay deleted (never resurrected)`);
      assert.equal(final.merges["codex:x"], undefined);
      assert.equal(marker(final, "orca:y"), true, `${order}: orca:y alias must still be backfilled`);
      assert.equal(final.merges["unrelated:keep"], "req-unrelated", `${order}: unrelated override must be preserved`);
    } finally {
      fsp.rename = realRename;
    }
  }
});

test("P2 Fix 3 (Node + Bun + clean real child viewer): first unmatched 404 reset before any GET leaves overrides.json bytes, sha256, size, ino, and mtimeMs 100% unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-first-404-nowrite-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T06:50:00.000Z";
  const ovPath = join(dataDir, "dashboard", "overrides.json");

  // Seed v1 overrides.json WITH a backfillable legacy pair (`orca:leg_w` + `codex:leg_c`) AND unrelated override
  const initialContent = `${JSON.stringify(
    {
      version: 1,
      merges: {
        "orca:leg_w": "req-leg-tgt",
        "other:keep": "req-other-keep",
      },
      detaches: [],
      customSubtasks: {},
    },
    null,
    2,
  )}\n`;
  await writeFile(ovPath, initialContent, "utf8");

  await writeFile(
    stateFile,
    JSON.stringify({
      orcaSessions: [
        {
          id: "orca:leg_w",
          app: "codex",
          surface: "orca",
          nativeId: "leg_c",
          orcaSessionId: "leg_w",
          providerHandles: [{ provider: "codex", nativeId: "leg_c" }],
          title: "Backfillable Legacy Session",
          role: "검증봇",
          nowWork: "Working",
          detailSummary: "Working",
          status: "running",
          repo: "repo-leg",
          repoKey: "org/repo-leg",
          branch: "feat/leg",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "orca:leg_w",
        },
      ],
      codexSessions: [
        {
          id: "codex:leg_c",
          app: "codex",
          surface: "cli",
          nativeId: "leg_c",
          title: "Backfillable Legacy Session",
          role: "Codex",
          nowWork: "Working",
          detailSummary: "Working",
          status: "running",
          repo: "repo-leg",
          repoKey: "org/repo-leg",
          branch: "feat/leg",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "codex:leg_c",
        },
        {
          id: "codex:never_linked",
          app: "codex",
          surface: "cli",
          nativeId: "never_linked",
          title: "Unmatched Session",
          role: "Codex",
          nowWork: "Working",
          detailSummary: "Working",
          status: "running",
          repo: "repo-unmatched",
          repoKey: "org/repo-unmatched",
          branch: "feat/unmatched",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "codex:never_linked",
        },
      ],
      claudeSessions: [],
    }),
  );

  const beforeBytes = await readFile(ovPath);
  const beforeSha = createHash("sha256").update(beforeBytes).digest("hex");
  const beforeStat = await stat(ovPath);

  // Boot a BRAND-NEW viewer process and send unmatched reset as the VERY FIRST HTTP request (NO prior GET!)
  const proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());

  const res = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "reset", sessionKey: "codex:never_linked" }),
  });
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.changed, false);
  assert.equal(body.code, "no_matching_override");

  // overrides.json MUST NOT have been rewritten, renamed, or touched at all!
  const afterBytes = await readFile(ovPath);
  const afterSha = createHash("sha256").update(afterBytes).digest("hex");
  const afterStat = await stat(ovPath);
  assert.equal(afterSha, beforeSha, "overrides.json SHA-256 must be 100% unchanged after first unmatched 404");
  assert.equal(afterStat.size, beforeStat.size, "overrides.json size must be 100% unchanged");
  assert.equal(afterStat.ino, beforeStat.ino, "overrides.json inode must be 100% unchanged (no atomic rewrite)");
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "overrides.json mtimeMs must be 100% unchanged");

  await proc.stop();
});

test("P2-1 (real child viewer restart): polluted legacy requestAliasGroups with independent former-child never hijacks merge, and unconfirmed legacy data refuses to guess", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-p2-1-indep-child-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T07:00:00.000Z";
  const ovPath = join(dataDir, "dashboard", "overrides.json");

  // Collector state: wrapper `orca:t_root_w` is absent; BOTH `codex:t_root_c` and former child `codex:t_child`
  // appear as INDEPENDENT cards (no isSubagent, no parentNativeId, not detached!).
  await writeFile(
    stateFile,
    JSON.stringify({
      orcaSessions: [],
      codexSessions: [
        {
          id: "codex:s_src",
          app: "codex",
          surface: "cli",
          nativeId: "s_src",
          title: "Merged Source",
          role: "Codex",
          nowWork: "Source work",
          detailSummary: "Source work",
          status: "running",
          repo: "repo-src",
          repoKey: "org/repo-src",
          branch: "feat/src",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "codex:s_src",
        },
        {
          id: "codex:t_child",
          app: "codex",
          surface: "cli",
          nativeId: "t_child",
          title: "Former Child Now Independent",
          role: "Codex",
          nowWork: "Independent child work",
          detailSummary: "Independent child work",
          status: "running",
          repo: "repo-child",
          repoKey: "org/repo-child",
          branch: "feat/child",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "codex:t_child",
        },
        {
          id: "codex:t_root_c",
          app: "codex",
          surface: "cli",
          nativeId: "t_root_c",
          title: "Original Root Target",
          role: "Codex",
          nowWork: "Root work",
          detailSummary: "Root work",
          status: "running",
          repo: "repo-root",
          repoKey: "org/repo-root",
          branch: "feat/root",
          createdAt: nowIso,
          updatedAt: nowIso,
          evidence: "codex:t_root_c",
        },
      ],
      claudeSessions: [],
    }),
  );

  // Case A: Polluted requestAliasGroups with child ID FIRST, plus confirmed root identity (`aliasGroups` or `mergeTargetSessions`)
  await writeFile(
    ovPath,
    JSON.stringify({
      version: 1,
      merges: { "codex:s_src": "req-orca-t_root_w" },
      detaches: [],
      customSubtasks: {},
      aliasGroups: [["codex:t_root_c", "orca:t_root_w"]],
      requestAliasGroups: [["req-codex-t_child", "req-orca-t_root_w", "req-codex-t_root_c"]],
    }),
  );

  let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());
  const snapA = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  const rootCardA = snapA.requests.find((r) => r.id === "req-codex-t_root_c");
  const childCardA = snapA.requests.find((r) => r.id === "req-codex-t_child");
  assert.ok(rootCardA);
  assert.ok(childCardA);
  assert.deepEqual(
    rootCardA.activeSessions.map((s) => s.id).sort(),
    ["codex:s_src", "codex:t_root_c"],
    "Confirmed root identity must route merge to original root card even when former child is independent",
  );
  assert.deepEqual(childCardA.activeSessions.map((s) => s.id), ["codex:t_child"]);
  await proc.stop();

  // Case B: Ambiguous/unconfirmed legacy file (ONLY polluted requestAliasGroups, NO mergeTargetSessions, NO aliasGroups for t_root)
  const unconfirmedRaw = `${JSON.stringify(
    {
      version: 1,
      merges: { "codex:s_src": "req-orca-t_root_w", "other:keep": "req-other-keep" },
      detaches: [],
      customSubtasks: {},
      requestAliasGroups: [["req-codex-t_child", "req-orca-t_root_w", "req-codex-t_root_c"]],
    },
    null,
    2,
  )}\n`;
  await writeFile(ovPath, unconfirmedRaw, "utf8");

  proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  const snapB = await (
    await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
  ).json();
  const childCardB = snapB.requests.find((r) => r.id === "req-codex-t_child");
  const rootCardB = snapB.requests.find((r) => r.id === "req-codex-t_root_c");
  assert.deepEqual(
    childCardB.activeSessions.map((s) => s.id),
    ["codex:t_child"],
    "Unconfirmed polluted legacy requestAliasGroups must NEVER hijack independent former-child card by array order",
  );
  assert.deepEqual(rootCardB.activeSessions.map((s) => s.id), ["codex:t_root_c"]);
  const fallbackCardB = snapB.requests.find((r) => r.id === "req-orca-t_root_w");
  assert.ok(fallbackCardB, "Source stays in safe isolated fallback card when target root identity is unconfirmed");
  assert.deepEqual(fallbackCardB.activeSessions.map((s) => s.id), ["codex:s_src"]);
  await proc.stop();

  // Original disk settings must remain preserved intact
  const diskAfterB = JSON.parse(await readFile(ovPath, "utf8"));
  assert.equal(diskAfterB.merges["codex:s_src"], "req-orca-t_root_w");
  assert.equal(diskAfterB.merges["other:keep"], "req-other-keep");
});

test("P2-2 (real child viewer restart + Chromium CDP): merging into an explicitly detached target card survives target wrapper loss and restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-p2-2-detached-target-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const stateFile = join(root, "state.json");
  await Promise.all([
    mkdir(join(dataDir, "dashboard"), { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);
  t.after(() => rm(root, { recursive: true, force: true }));

  const token = randomBytes(32).toString("hex");
  const scriptPath = await writeChildViewerScript(root);
  const nowIso = "2026-12-26T07:10:00.000Z";
  const ovPath = join(dataDir, "dashboard", "overrides.json");

  const writeDetachedTargetState = async ({ tgtWrapped }) => {
    await writeFile(
      stateFile,
      JSON.stringify({
        orcaSessions: tgtWrapped
          ? [
              {
                id: "orca:det_tgt_w",
                app: "codex",
                surface: "orca",
                nativeId: "det_tgt_c",
                orcaSessionId: "det_tgt_w",
                providerHandles: [{ provider: "codex", nativeId: "det_tgt_c" }],
                title: "Detached Target Root",
                role: "개발봇",
                nowWork: "Target work",
                detailSummary: "Target work",
                status: "running",
                repo: "repo-det-tgt",
                repoKey: "org/repo-det-tgt",
                branch: "feat/det-tgt",
                createdAt: nowIso,
                updatedAt: nowIso,
                evidence: "orca:det_tgt_w",
              },
            ]
          : [],
        codexSessions: [
          {
            id: "codex:det_tgt_c",
            app: "codex",
            surface: "cli",
            nativeId: "det_tgt_c",
            title: "Detached Target Root",
            role: "Codex",
            nowWork: "Target work",
            detailSummary: "Target work",
            status: "running",
            repo: "repo-det-tgt",
            repoKey: "org/repo-det-tgt",
            branch: "feat/det-tgt",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:det_tgt_c",
          },
          {
            id: "codex:det_src",
            app: "codex",
            surface: "cli",
            nativeId: "det_src",
            title: "Source Merged Into Detached Target",
            role: "Codex",
            nowWork: "Source work",
            detailSummary: "Source work",
            status: "running",
            repo: "repo-det-src",
            repoKey: "org/repo-det-src",
            branch: "feat/det-src",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:det_src",
          },
        ],
        claudeSessions: [],
      }),
    );
  };

  // Process 1: Explicitly detach target root `orca:det_tgt_w`, then merge `codex:det_src` into that detached card!
  await writeDetachedTargetState({ tgtWrapped: true });
  let proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
  t.after(() => proc.stop());

  // Explicitly detach target root
  const detachRes = await fetch(`${proc.url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": token,
      Origin: new URL(proc.url).origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "detach", sessionKey: "orca:det_tgt_w" }),
  });
  assert.equal(detachRes.status, 200);

  if (chromium && process.platform !== "win32") {
    const { send, sessionId, evaluate } = await connectChromium(t, root, token);
    await send("Page.navigate", { url: proc.url }, sessionId);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        if (document.querySelector('[data-session-id="codex:det_src"]') && document.querySelector('[data-session-id="orca:det_tgt_w"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for detached target & source cards"));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    // Normal UI merge of `codex:det_src` into the detached target card `Detached Target Root`
    await evaluate(`document.querySelector('[data-session-id="codex:det_src"]').click()`);
    await evaluate(`
      const sel = document.querySelector("#select-merge-target");
      const opt = [...sel.options].find((o) => o.textContent.includes("Detached Target Root"));
      sel.value = opt.value;
      document.querySelector("#btn-merge-other").click();
    `);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const card = [...document.querySelectorAll("#workbench article.req-block")].find((el) => el.textContent.includes("Detached Target Root"));
        if (card && card.querySelector('[data-session-id="codex:det_src"]') && card.querySelector('[data-session-id="orca:det_tgt_w"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for UI merge into detached target"));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    await proc.stop();

    // Verify mergeTargetSessions persisted confirmed root identity
    const ovPersisted = JSON.parse(await readFile(ovPath, "utf8"));
    assert.deepEqual(ovPersisted.mergeTargetSessions["req-orca-det_tgt_w"], ["codex:det_tgt_c", "orca:det_tgt_w"]);

    // Process 2: Target wrapper disappears -> REAL VIEWER RESTART -> BOTH stay together on the detached target card in API & Chromium!
    await writeDetachedTargetState({ tgtWrapped: false });
    proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    const snapRestarted = await (
      await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
    ).json();
    assert.equal(snapRestarted.requests.length, 1, "Source merged into detached target MUST stay on 1 card after wrapper loss + restart");
    assert.deepEqual(
      snapRestarted.requests[0].activeSessions.map((s) => s.id).sort(),
      ["codex:det_src", "codex:det_tgt_c"],
    );

    await send("Page.navigate", { url: proc.url }, sessionId);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const cards = [...document.querySelectorAll("#workbench article.req-block")];
        const card = cards.find((el) => el.textContent.includes("Detached Target Root"));
        if (cards.length === 1 && card && card.querySelector('[data-session-id="codex:det_src"]') && card.querySelector('[data-session-id="codex:det_tgt_c"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for restarted single detached card in Chromium"));
        setTimeout(tick, 50);
      };
      tick();
    })`);
    await proc.stop();
  } else {
    // Non-Chromium fallback: exercise via HTTP API directly
    const mergeRes = await fetch(`${proc.url}api/dashboard/overrides`, {
      method: "POST",
      headers: {
        "X-Alibai-Desktop-Token": token,
        Origin: new URL(proc.url).origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "merge", sessionKey: "codex:det_src", targetRequestId: "req-orca-det_tgt_w" }),
    });
    assert.equal(mergeRes.status, 200);
    await proc.stop();

    await writeDetachedTargetState({ tgtWrapped: false });
    proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    const snapRestarted = await (
      await fetch(`${proc.url}api/dashboard/snapshot?force=1`, { headers: { "X-Alibai-Desktop-Token": token } })
    ).json();
    assert.equal(snapRestarted.requests.length, 1);
    assert.deepEqual(
      snapRestarted.requests[0].activeSessions.map((s) => s.id).sort(),
      ["codex:det_src", "codex:det_tgt_c"],
    );
    await proc.stop();
  }
});

test("P3 (Node + Bun + Chromium UI): reset never reuses stale in-flight GET/backfill snapshot and UI ignores late stale GET responses", async (t) => {
  const { DashboardService } = require(join(REPO_ROOT, "dist", "dashboard", "service.js"));
  const { saveOverrides, loadOverrides, dashboardOverridesPath } = require(join(REPO_ROOT, "dist", "dashboard", "storage.js"));

  const nowIso = "2026-12-26T07:20:00.000Z";
  const make = (id) => ({
    id: `codex:${id}`,
    nativeId: id,
    app: "codex",
    surface: "cli",
    title: `Task ${id}`,
    role: "Codex",
    nowWork: `Work ${id}`,
    detailSummary: `Work ${id}`,
    status: "running",
    waitEvidence: "none",
    evidence: "fixture",
    createdAt: nowIso,
    updatedAt: nowIso,
    repoKey: `test/${id}`,
    branch: "main",
  });
  const wrap = (s) => ({
    ...s,
    id: `orca:${s.nativeId}`,
    surface: "orca",
    orcaSessionId: s.nativeId,
    providerHandles: [{ provider: "codex", nativeId: s.nativeId }],
  });
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };

  // Part A-1: Overlapping slow GET (collector paused after reading pre-reset overrides.json) vs reset
  {
    const root = await mkdtemp(join(tmpdir(), "alibai-p3-overlap-get-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ALIBAI_DATA_DIR: root };

    const x = make("x");
    const tgt = make("target");
    await saveOverrides(
      {
        version: 1,
        merges: { "codex:x": "req-codex-target" },
        detaches: [],
        customSubtasks: {},
      },
      env,
    );

    const getEntered = deferred();
    const releaseGet = deferred();
    let blockNext = false;

    const svc = new DashboardService({
      env,
      cacheTtlMs: 60_000,
      collectors: [
        async () => {
          if (blockNext) {
            blockNext = false;
            getEntered.resolve();
            await releaseGet.promise;
          }
          return { app: "codex", sessions: [x, tgt], detected: true, readMode: "ro", durationMs: 1 };
        },
      ],
    });

    // Warm cache with merged state
    const initial = (await svc.getSnapshot({ force: true })).snapshot;
    assert.equal(initial.requests.length, 1);

    // Start overlapping slow GET that has ALREADY read stale overrides.json
    blockNext = true;
    const slowGetPromise = svc.getSnapshot({ force: true });
    await getEntered.promise;

    // Now run reset while slow GET is still in flight!
    const resetRes = await svc.applyOverride({ action: "reset", sessionKey: "codex:x" });
    assert.equal(resetRes.ok, true);
    assert.equal(
      resetRes.snapshot.requests.length,
      2,
      "reset response MUST NOT reuse stale in-flight GET snapshot",
    );

    // Release slow GET and confirm cached snapshot is NOT overwritten with stale merged state!
    releaseGet.resolve();
    await slowGetPromise;
    const cachedAfter = (await svc.getSnapshot()).snapshot;
    assert.equal(cachedAfter.requests.length, 2, "late slow GET MUST NOT overwrite newer post-reset cache");
  }

  // Part A-2: Overlapping background backfill rename vs reset (ensuring reset response is immediately clean)
  {
    const root = await mkdtemp(join(tmpdir(), "alibai-p3-overlap-backfill-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ALIBAI_DATA_DIR: root };
    const file = dashboardOverridesPath(env);

    const x = make("x");
    const y = make("y");
    const tgt = make("target");
    let input = [x, y, tgt, wrap(x)];
    const svc = new DashboardService({
      env,
      cacheTtlMs: 60_000,
      collectors: [async () => ({ app: "orca", sessions: input, detected: true, readMode: "ro", durationMs: 1 })],
    });

    await saveOverrides(
      {
        version: 1,
        merges: { "orca:x": "req-codex-target", "orca:y": "req-codex-target" },
        detaches: [],
        customSubtasks: {},
        aliasGroups: [["codex:x", "orca:x"]],
      },
      env,
    );
    await svc.getSnapshot({ force: true });
    input = [x, y, tgt, wrap(x), wrap(y)];

    const realRename = fsp.rename;
    const backfillPaused = deferred();
    const releaseBackfill = deferred();
    let pausedOnce = false;
    fsp.rename = async (from, to) => {
      if (to === file && !pausedOnce) {
        const body = JSON.parse(readFileSync(from, "utf8"));
        if ((body.aliasGroups ?? []).some((g) => g.includes("orca:y")) && body.merges["orca:x"]) {
          pausedOnce = true;
          backfillPaused.resolve();
          await releaseBackfill.promise;
        }
      }
      return realRename(from, to);
    };

    try {
      const backfillGet = svc.getSnapshot({ force: true });
      await backfillPaused.promise;
      const resetPromise = svc.applyOverride({ action: "reset", sessionKey: "codex:x" });
      releaseBackfill.resolve();
      const [resetRes] = await Promise.all([resetPromise, backfillGet]);
      assert.equal(resetRes.ok, true);
      // Target card has only `target` + `orca:y`; `orca:x` is separated into its own card (2 cards total)!
      assert.equal(resetRes.snapshot.requests.length, 2, "reset response during backfill MUST immediately reflect deletion");
      const tgtCard = resetRes.snapshot.requests.find((r) => r.id === "req-codex-target");
      assert.equal(tgtCard.activeSessions.some((s) => s.id === "orca:x"), false);
      const cached = (await svc.getSnapshot()).snapshot;
      assert.equal(cached.requests.length, 2);
      const finalOv = await loadOverrides(env);
      assert.equal(finalOv.merges["orca:x"], undefined);
      assert.equal((finalOv.aliasGroups ?? []).some((g) => g.includes("orca:y")), true);
    } finally {
      fsp.rename = realRename;
    }
  }

  // Part B: Chromium UI sequence guard — late stale GET arriving AFTER postOverride never reverts DOM
  if (chromium && process.platform !== "win32") {
    const root = await mkdtemp(join(tmpdir(), "alibai-p3-ui-seq-"));
    const dataDir = join(root, "data");
    const configDir = join(root, "config");
    const stateFile = join(root, "state.json");
    await Promise.all([
      mkdir(join(dataDir, "dashboard"), { recursive: true }),
      mkdir(configDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const token = randomBytes(32).toString("hex");
    const scriptPath = await writeChildViewerScript(root);
    await writeFile(
      join(dataDir, "dashboard", "overrides.json"),
      JSON.stringify({
        version: 1,
        merges: { "codex:ui_x": "req-codex-ui_tgt" },
        detaches: [],
        customSubtasks: {},
      }),
    );
    await writeFile(
      stateFile,
      JSON.stringify({
        orcaSessions: [],
        codexSessions: [make("ui_x"), make("ui_tgt")],
        claudeSessions: [],
      }),
    );

    const proc = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    t.after(() => proc.stop());

    const { send, sessionId, evaluate } = await connectChromium(t, root, token);
    await send("Page.navigate", { url: proc.url }, sessionId);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const cards = document.querySelectorAll("#workbench article.req-block");
        if (cards.length === 1 && document.querySelector('[data-session-id="codex:ui_x"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for merged card"));
        setTimeout(tick, 50);
      };
      tick();
    })`);

    // Wrap fetch so the NEXT GET /api/dashboard/snapshot stays pending until released (returning stale 1-card snapshot)
    await evaluate(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__holdNextGet = true;
      window.__releaseHeldGet = null;
      window.__heldGetSettled = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input?.url || "";
        if (window.__holdNextGet && url.includes("api/dashboard/snapshot")) {
          window.__holdNextGet = false;
          const resp = await origFetch(input, init);
          const staleText = await resp.text();
          await new Promise((r) => { window.__releaseHeldGet = r; });
          window.__heldGetSettled = true;
          return new Response(staleText, { status: 200, headers: { "Content-Type": "application/json", ETag: '"stale-get"' } });
        }
        return origFetch(input, init);
      };
    })()`);

    // Start slow GET (captures stale 1-card snapshot and pauses)
    await evaluate(`void window.AlibaiDashboard.refresh()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (typeof window.__releaseHeldGet === "function") return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Timed out waiting for held GET"));
        setTimeout(tick, 20);
      };
      tick();
    })`);

    // Click Reset in UI while stale GET is still in flight -> immediately separates into 2 cards!
    await evaluate(`document.querySelector('[data-session-id="codex:ui_x"]').click()`);
    await evaluate(`document.querySelector("#btn-reset-override").click()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        if (document.querySelectorAll("#workbench article.req-block").length === 2) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for 2 cards after reset"));
        setTimeout(tick, 40);
      };
      tick();
    })`);

    // Now release the stale GET -> UI MUST stay at 2 cards (never revert to stale 1 card)!
    await evaluate(`window.__releaseHeldGet()`);
    await new Promise((r) => setTimeout(r, 150));
    const afterLateGet = await evaluate(`({
      settled: Boolean(window.__heldGetSettled),
      cardCount: document.querySelectorAll("#workbench article.req-block").length,
    })`);
    assert.equal(afterLateGet.settled, true);
    assert.equal(afterLateGet.cardCount, 2, "Late stale GET MUST NOT revert UI back to pre-reset merged card");

    // Part B-2 (Reversed order — exact /tmp/alibai-e609-restart-ui.test.cjs repro):
    // Re-seed merged state, click Reset while POST send is held -> later GET paints pre-reset 1-card state
    // (overrideGeneration=0) -> release held POST (saves overrideGeneration=1) -> UI MUST immediately paint
    // 2 cards WITHOUT any extra refresh(), and a subsequent stale gen=0 GET arriving late MUST be discarded!
    await writeFile(
      join(dataDir, "dashboard", "overrides.json"),
      JSON.stringify({
        version: 1,
        merges: { "codex:ui_x": "req-codex-ui_tgt" },
        detaches: [],
        customSubtasks: {},
      }),
    );
    const proc2 = await spawnViewerProcess({ scriptPath, stateFile, dataDir, configDir, token });
    t.after(() => proc2.stop());
    await send("Page.navigate", { url: proc2.url }, sessionId);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const cards = document.querySelectorAll("#workbench article.req-block");
        if (cards.length === 1 && document.querySelector('[data-session-id="codex:ui_x"]')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for merged card in Part B-2"));
        setTimeout(tick, 50);
      };
      tick();
    })`);

    await evaluate(`document.querySelector('[data-session-id="codex:ui_x"]').click()`);
    await evaluate(`(() => {
      const origFetch = window.fetch.bind(window);
      window.__postHeld = false;
      window.__releasePost = null;
      window.__postReply = null;
      window.__staleGen0Body = null;
      window.__holdStaleGetAfterPost = false;
      window.__releaseStaleGet2 = null;
      window.__staleGet2Settled = false;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input?.url || "";
        if (!window.__postHeld && url.includes("api/dashboard/overrides")) {
          window.__postHeld = true;
          await new Promise((r) => { window.__releasePost = r; });
          const resp = await origFetch(input, init);
          window.__postReply = await resp.clone().json();
          return resp;
        }
        if (url.includes("api/dashboard/snapshot")) {
          if (window.__holdStaleGetAfterPost && window.__staleGen0Body) {
            window.__holdStaleGetAfterPost = false;
            await new Promise((r) => { window.__releaseStaleGet2 = r; });
            window.__staleGet2Settled = true;
            return new Response(window.__staleGen0Body, {
              status: 200,
              headers: { "Content-Type": "application/json", ETag: '"stale-gen0"' },
            });
          }
          const resp = await origFetch(input, init);
          if (!window.__staleGen0Body && resp.ok) {
            window.__staleGen0Body = await resp.clone().text();
          }
          return resp;
        }
        return origFetch(input, init);
      };
      document.querySelector("#btn-reset-override").click();
    })()`);

    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (typeof window.__releasePost === "function") return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for held POST"));
        setTimeout(tick, 20);
      };
      tick();
    })`);

    // Start a LATER GET while POST is still held -> paints pre-reset 1-card state (overrideGeneration=0)
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (window.__staleGen0Body) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for later pre-reset GET to paint"));
        setTimeout(tick, 20);
      };
      tick();
    })`);
    // Still 1 merged card before POST is released
    assert.equal(await evaluate(`document.querySelectorAll("#workbench article.req-block").length`), 1);

    // Also queue a stale gen=0 GET that will resolve AFTER POST finishes
    await evaluate(`window.__holdStaleGetAfterPost = true; void window.AlibaiDashboard.refresh();`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (typeof window.__releaseStaleGet2 === "function") return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for queued stale gen=0 GET"));
        setTimeout(tick, 20);
      };
      tick();
    })`);

    // Release the held POST -> server increments overrideGeneration (0 -> 1) and returns 2 cards
    await evaluate(`window.__releasePost()`);
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        const toast = document.querySelector("#dashToast")?.textContent || "";
        if (window.__postReply?.ok && toast.includes("초기화했습니다")) return resolve(true);
        if (Date.now() > deadline) return reject(new Error("Waiting for POST success toast"));
        setTimeout(tick, 25);
      };
      tick();
    })`);

    // IMMEDIATELY after POST finishes (NO extra refresh()!), UI MUST show 2 separated cards!
    const immediatelyAfterPost = await evaluate(`({
      gen: window.__postReply?.overrideGeneration,
      cardCount: document.querySelectorAll("#workbench article.req-block").length,
    })`);
    assert.equal(immediatelyAfterPost.gen, 1, "POST snapshot must carry incremented server overrideGeneration=1");
    assert.equal(
      immediatelyAfterPost.cardCount,
      2,
      "Delayed POST with newer server overrideGeneration MUST immediately update UI to 2 cards even after a later pre-reset GET",
    );

    // Release the late stale gen=0 GET -> MUST be discarded and UI MUST stay at 2 cards!
    await evaluate(`window.__releaseStaleGet2()`);
    await new Promise((r) => setTimeout(r, 150));
    const afterStaleGen0 = await evaluate(`({
      settled: Boolean(window.__staleGet2Settled),
      cardCount: document.querySelectorAll("#workbench article.req-block").length,
    })`);
    assert.equal(afterStaleGen0.settled, true);
    assert.equal(afterStaleGen0.cardCount, 2, "Stale gen=0 GET arriving after delayed POST must NOT revert UI");

    await proc2.stop();
    await proc.stop();
  }
});
