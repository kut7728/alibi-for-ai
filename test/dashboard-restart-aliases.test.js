const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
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
