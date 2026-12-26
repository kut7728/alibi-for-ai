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

  // 6. Read-only hooks endpoint returns 200 GET and rejects write paths (404/405)
  const hooksInit = await fetch(`${url}api/dashboard/hooks`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(hooksInit.status, 200);
  const hooksJson = await hooksInit.json();
  assert.equal(hooksJson.readOnly, true);
  assert.ok(Array.isArray(hooksJson.providers));

  const hooksToggle = await fetch(`${url}api/dashboard/hooks/toggle`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": desktopSessionToken,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: "codex", enabled: true }),
  });
  assert.ok(hooksToggle.status === 404 || hooksToggle.status === 405);
});

test("alias-consistent override writes (detach -> wrapper arrival -> merge -> reset & reverse) clean stale keys while preserving other sessions", async (t) => {
  const { loadOverrides, saveOverrides } = require("../dist/dashboard/storage");
  const root = await mkdtemp(join(tmpdir(), "alibai-alias-ov-"));
  const dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const env = { ...process.env, ALIBAI_DATA_DIR: dataDir };
  const nowIso = "2026-12-26T05:00:00.000Z";

  // Pre-seed another unrelated session's overrides that MUST stay 100% intact across all mutations!
  await saveOverrides(
    {
      version: 1,
      merges: { "other:merged_1": "req-other-target" },
      detaches: ["other:detached_1"],
      customSubtasks: {},
    },
    env,
  );

  let wrapperArrived = false;
  const service = new DashboardService({
    env,
    cacheTtlMs: 0,
    collectors: [
      async () => ({
        app: "orca",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        orcaItems: [
          {
            uid: "item-target-1",
            id: "701",
            title: "Target Item Request",
            status: "working",
            ownerBotName: "헤드봇",
            repo: "demo-repo",
            branch: "feat/alias",
            createdAt: nowIso,
            updatedAt: nowIso,
            dispatchIds: ["disp_target"],
            linkedSessions: [],
          },
        ],
        orcaDispatches: [
          {
            dispatchId: "disp_target",
            assigneeOrcaSessionId: "o_target_worker",
            status: "working",
            depth: 1,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        sessions: [
          {
            id: "orca:o_target_worker",
            app: "claude",
            surface: "orca",
            nativeId: "cc_target",
            orcaSessionId: "o_target_worker",
            orcaDispatchId: "disp_target",
            orcaItemUid: "item-target-1",
            title: "Target Worker",
            role: "개발봇",
            nowWork: "Working on target",
            detailSummary: "Working on target",
            status: "running",
            repo: "demo-repo",
            repoKey: "org/demo-repo",
            branch: "feat/alias",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "dispatch:disp_target",
          },
          ...(wrapperArrived
            ? [
                {
                  id: "orca:o_alias_1",
                  app: "codex",
                  surface: "orca",
                  nativeId: "thr_alias_1",
                  orcaSessionId: "o_alias_1",
                  providerHandles: [{ provider: "codex", nativeId: "thr_alias_1" }],
                  title: "Wrapped Codex Worker",
                  role: "검증봇",
                  nowWork: "Running checks",
                  detailSummary: "Running checks",
                  status: "running",
                  repo: "demo-repo",
                  repoKey: "org/demo-repo",
                  branch: "feat/alias",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "orca:o_alias_1",
                },
              ]
            : []),
        ],
      }),
      async () => ({
        app: "codex",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: [
          {
            id: "codex:thr_alias_1",
            app: "codex",
            surface: "cli",
            nativeId: "thr_alias_1",
            title: "Standalone Codex Session",
            role: "단독 세션",
            nowWork: "Running checks",
            detailSummary: "Running checks",
            status: "running",
            repo: "demo-repo",
            repoKey: "org/demo-repo",
            branch: "feat/alias",
            createdAt: nowIso,
            updatedAt: nowIso,
            evidence: "codex:thr_alias_1",
          },
        ],
      }),
    ],
  });

  // Step 1: Standalone session (`oldId`) detached
  await service.applyOverride({ action: "detach", sessionKey: "codex:thr_alias_1" });
  const snapDetached = (await service.getSnapshot({ force: true })).snapshot;
  assert.equal(snapDetached.requests.length, 2);

  // Step 2: Orca wrapper (`newId`, aliases: ["codex:thr_alias_1"]) arrives -> still detached!
  wrapperArrived = true;
  const snapWrapped = (await service.getSnapshot({ force: true })).snapshot;
  assert.equal(snapWrapped.requests.length, 2);
  const targetReqId = snapWrapped.requests.find((r) => r.title === "Target Item Request").id;
  const detachedReq = snapWrapped.requests.find((r) => r.id !== targetReqId);
  assert.equal(detachedReq.activeSessions[0].id, "orca:o_alias_1");
  assert.equal(detachedReq.activeSessions[0].linkConfidence, "manual");

  // Step 3: Re-merge using CURRENT `newId` into `targetReqId` -> stale `detaches["codex:thr_alias_1"]` MUST be cleaned,
  // collapsing cleanly into 1 single request card while preserving `otherSession` overrides!
  const snapMerged = (
    await service.applyOverride({
      action: "merge",
      sessionKey: "orca:o_alias_1",
      targetRequestId: targetReqId,
    })
  ).snapshot;
  assert.equal(snapMerged.requests.length, 1, "Re-merging via newId must collapse into 1 single request card");
  assert.equal(snapMerged.requests[0].id, targetReqId);
  assert.equal(snapMerged.requests[0].activeSessions.length, 2);

  const ovAfterMerge = await loadOverrides(env);
  assert.equal(ovAfterMerge.detaches.includes("codex:thr_alias_1"), false);
  assert.equal(ovAfterMerge.detaches.includes("orca:o_alias_1"), false);
  assert.equal(ovAfterMerge.merges["orca:o_alias_1"], targetReqId);
  assert.equal(ovAfterMerge.merges["codex:thr_alias_1"], undefined);
  // Other session's overrides 100% preserved!
  assert.equal(ovAfterMerge.merges["other:merged_1"], "req-other-target");
  assert.ok(ovAfterMerge.detaches.includes("other:detached_1"));

  // Step 4: Reset via `newId` cleans ALL keys for this session and preserves `otherSession` overrides!
  await service.applyOverride({ action: "reset", sessionKey: "orca:o_alias_1" });
  const ovAfterReset = await loadOverrides(env);
  assert.equal(ovAfterReset.merges["orca:o_alias_1"], undefined);
  assert.equal(ovAfterReset.merges["codex:thr_alias_1"], undefined);
  assert.equal(ovAfterReset.detaches.includes("orca:o_alias_1"), false);
  assert.equal(ovAfterReset.detaches.includes("codex:thr_alias_1"), false);
  assert.equal(ovAfterReset.merges["other:merged_1"], "req-other-target");
  assert.ok(ovAfterReset.detaches.includes("other:detached_1"));

  // Step 5: Reverse flow — merge under `oldId`, then wrapper arrives (`newId`), then detach under `newId`
  wrapperArrived = false;
  await service.getSnapshot({ force: true });
  await service.applyOverride({
    action: "merge",
    sessionKey: "codex:thr_alias_1",
    targetRequestId: targetReqId,
  });
  wrapperArrived = true;
  const snapRevMerged = (await service.getSnapshot({ force: true })).snapshot;
  assert.equal(snapRevMerged.requests.length, 1);

  const snapRevDetached = (
    await service.applyOverride({ action: "detach", sessionKey: "orca:o_alias_1" })
  ).snapshot;
  assert.equal(snapRevDetached.requests.length, 2);
  const ovAfterRevDetach = await loadOverrides(env);
  assert.equal(ovAfterRevDetach.merges["codex:thr_alias_1"], undefined, "Stale merge under oldId must be cleaned on detach");
  assert.equal(ovAfterRevDetach.merges["orca:o_alias_1"], undefined);
  assert.ok(ovAfterRevDetach.detaches.includes("orca:o_alias_1"));
  assert.equal(ovAfterRevDetach.merges["other:merged_1"], "req-other-target");
  assert.ok(ovAfterRevDetach.detaches.includes("other:detached_1"));
});
