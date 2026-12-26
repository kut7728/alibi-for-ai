const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdir, mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { startViewer } = require("../dist/viewer");
const { RunStore } = require("../dist/store");
const { DashboardService } = require("../dist/dashboard/service");
const { appendHookEvent, dashboardDataDir } = require("../dist/dashboard/storage");

test("dashboard API enforces desktop token/origin guards and physically isolates dashboard storage from runs and export", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-dash-api-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const fakeHome = join(root, "home");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(fakeHome, { recursive: true }),
  ]);

  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;

  const store = new RunStore(dataDir);
  const runUuid = randomUUID();
  await store.start({
    formatVersion: 2,
    id: runUuid,
    title: "Existing case record",
    platform: "web",
    createdAt: "2026-12-26T01:00:00.000Z",
    endedAt: "2026-12-26T01:05:00.000Z",
    verdict: "pass",
    summary: "Evidence verified.",
    git: { baseSha: "a".repeat(40), branch: "main", headSha: "b".repeat(40), dirty: false },
    project: { name: "sample-repo", commonDir: join(root, "sample/.git"), worktree: join(root, "sample") },
    steps: [],
    checks: [],
  });

  const mockBundles = [
    {
      app: "claude",
      detected: true,
      readMode: "ro",
      durationMs: 4,
      sessions: [
        {
          id: "claude:ses_iso_1",
          app: "claude",
          surface: "cli",
          nativeId: "ses_iso_1",
          title: "Dashboard only secret work status",
          role: "단독 세션",
          nowWork: "Working locally",
          detailSummary: "Working locally",
          status: "running",
          repo: "sample-repo",
          repoKey: "sample-repo",
          branch: "feat/dash",
          createdAt: "2026-12-26T04:00:00.000Z",
          updatedAt: "2026-12-26T04:01:00.000Z",
          evidence: "claude:ses_iso_1",
        },
      ],
    },
  ];

  const desktopSessionToken = randomBytes(32).toString("hex");
  const dashboardService = new DashboardService({
    env: { ...process.env, ALIBAI_DATA_DIR: dataDir },
    homeDir: fakeHome,
    collectors: [async () => mockBundles[0]],
  });

  const { server, url } = await startViewer(undefined, { desktopSessionToken, dashboardService });
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    await rm(root, { recursive: true, force: true });
  });

  // 1. Missing/invalid desktop token rejected
  const unauth = await fetch(`${url}api/dashboard/snapshot`);
  assert.equal(unauth.status, 403);

  // 2. Valid desktop token returns snapshot + ETag 304 support
  const okResp = await fetch(`${url}api/dashboard/snapshot`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(okResp.status, 200);
  const etag = okResp.headers.get("ETag");
  assert.ok(etag);
  const snap = await okResp.json();
  assert.equal(snap.requests.length, 1);
  assert.equal(snap.requests[0].title, "Dashboard only secret work status");

  const notMod = await fetch(`${url}api/dashboard/snapshot`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken, "If-None-Match": etag },
  });
  assert.equal(notMod.status, 304);

  // 3. Overrides write strictly to <dataDir>/dashboard/, never <dataDir>/runs/
  const origin = new URL(url).origin;
  const ovResp = await fetch(`${url}api/dashboard/overrides`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": desktopSessionToken,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "add_subtask",
      requestId: snap.requests[0].id,
      title: "Check isolation",
    }),
  });
  assert.equal(ovResp.status, 200);
  await appendHookEvent(
    { app: "codex", event: "Stop", sessionId: "thr_1", receivedAt: new Date().toISOString() },
    { ...process.env, ALIBAI_DATA_DIR: dataDir },
  );

  // Verify physical directory separation
  const dashDir = dashboardDataDir({ ...process.env, ALIBAI_DATA_DIR: dataDir });
  assert.equal(existsSync(join(dashDir, "overrides.json")), true);
  assert.equal(existsSync(join(dashDir, "hook-events.jsonl")), true);
  assert.equal(dashDir.includes(join(dataDir, "runs")), false);

  // 4. Case History API & RunStore remain 100% uncontaminated by dashboard state
  const runsResp = await fetch(`${url}api/runs`);
  assert.equal(runsResp.status, 200);
  const runsPayload = await runsResp.json();
  assert.equal(runsPayload.runs.length, 1);
  assert.equal(runsPayload.runs[0].id, runUuid);
  assert.equal(JSON.stringify(runsPayload).includes("Dashboard only secret work status"), false);
  assert.equal(JSON.stringify(runsPayload).includes("Check isolation"), false);

  const listed = await store.list();
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.invalidRuns.length, 0);

  // 5. Static assets served
  const cssResp = await fetch(`${url}dashboard.css`);
  assert.equal(cssResp.status, 200);
  const jsResp = await fetch(`${url}dashboard.js`);
  assert.equal(jsResp.status, 200);

  // 6. P1-2: Hooks toggle endpoint returns 409 on stale expectedVersion and 422 on incompatible JSON
  const hooksInit = await fetch(`${url}api/dashboard/hooks`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(hooksInit.status, 200);
  const hooksConflict = await fetch(`${url}api/dashboard/hooks/toggle`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": desktopSessionToken,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: "codex", enabled: true, expectedVersion: "stale-hash-0000" }),
  });
  assert.equal(hooksConflict.status, 409);
  const conflictJson = await hooksConflict.json();
  assert.equal(conflictJson.code, "conflict");
  assert.ok(Array.isArray(conflictJson.hooks));

  const { writeFile: writeFs } = require("node:fs/promises");
  await mkdir(join(fakeHome, ".claude"), { recursive: true });
  await writeFs(join(fakeHome, ".claude", "settings.json"), JSON.stringify({ hooks: "broken-string" }));
  const hooksIncompat = await fetch(`${url}api/dashboard/hooks/toggle`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": desktopSessionToken,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: "claude", enabled: true }),
  });
  assert.equal(hooksIncompat.status, 422);
  const incompatJson = await hooksIncompat.json();
  assert.equal(incompatJson.code, "incompatible");
});
