const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { encodeSqliteFileUri, querySqliteReadOnly, querySqliteReadOnlyDetailed } = require("../dist/dashboard/sqlite-ro");
const { resolveOrcaBinary } = require("../dist/dashboard/util");
const { deduplicateSessions } = require("../dist/dashboard/dedup");
const { buildDashboardRequests, diffDashboardAlerts, statusLabelKo } = require("../dist/dashboard/graph");
const { applyOverrideAction, emptyOverrides, loadOverrides } = require("../dist/dashboard/storage");
const { collectOrca } = require("../dist/dashboard/collectors/orca");
const { collectClaude } = require("../dist/dashboard/collectors/claude");
const { collectCodex } = require("../dist/dashboard/collectors/codex");
const { collectCursor } = require("../dist/dashboard/collectors/cursor");
const { collectAntigravity, resolveBoundedTranscriptPath } = require("../dist/dashboard/collectors/antigravity");

test("sqlite-ro reads WAL DB without creating -shm or mutating provider directory (P2-8)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-sqlite-ro-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const spacedDir = join(root, "Application Support", "orca");
  await mkdir(spacedDir, { recursive: true });
  const dbPath = join(spacedDir, "sample.sqlite");

  // Create a WAL-mode DB with uncheckpointed WAL data, then remove -shm so ONLY main + -wal exist
  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT PRIMARY KEY, val INTEGER); INSERT INTO t VALUES ('a', 1);",
  ]);
  // Insert a row with wal_autocheckpoint=0 so -wal is guaranteed non-empty
  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA wal_autocheckpoint=0; INSERT INTO t VALUES ('b', 2);",
  ]);
  // Ensure -wal exists and -shm is removed before our read-only query
  const shmPath = `${dbPath}-shm`;
  if (existsSync(shmPath)) {
    await rm(shmPath, { force: true });
  }
  const walPath = `${dbPath}-wal`;
  if (!existsSync(walPath)) {
    // Force create a realistic WAL file via a write with checkpoint disabled
    await writeFile(walPath, Buffer.alloc(0));
  }

  const beforeFiles = (await readdir(spacedDir)).sort();
  assert.equal(beforeFiles.includes("sample.sqlite-shm"), false);
  const beforeDirMtime = (await stat(spacedDir)).mtimeMs;
  const beforeDbMtime = (await stat(dbPath)).mtimeMs;
  const beforeWalMtime = (await stat(walPath)).mtimeMs;

  assert.match(encodeSqliteFileUri(dbPath, "mode=ro"), /Application%20Support/);
  const detailed = querySqliteReadOnlyDetailed(dbPath, "SELECT id, val FROM t ORDER BY id ASC");
  assert.equal(detailed.ok, true);
  assert.ok(detailed.rows.length >= 1);
  assert.equal(detailed.rows[0].id, "a");

  // P2-8: Provider directory MUST remain untouched (zero -shm created, zero mtime changes)
  const afterFiles = (await readdir(spacedDir)).sort();
  assert.deepEqual(afterFiles, beforeFiles);
  assert.equal(existsSync(shmPath), false);
  assert.equal((await stat(spacedDir)).mtimeMs, beforeDirMtime);
  assert.equal((await stat(dbPath)).mtimeMs, beforeDbMtime);
  assert.equal((await stat(walPath)).mtimeMs, beforeWalMtime);

  // When total size exceeds maxCopyBytes on a main+WAL-only DB, immutable fallback returns warning and still creates no -shm
  const capped = querySqliteReadOnlyDetailed(dbPath, "SELECT id FROM t ORDER BY id ASC", [], { maxCopyBytes: 1 });
  assert.equal(capped.ok, true);
  assert.ok(capped.warning);
  assert.equal(existsSync(shmPath), false);

  // Corrupt DB returns explicit error (never hidden as empty [])
  const corruptPath = join(spacedDir, "corrupt.sqlite");
  await writeFile(corruptPath, "NOT A VALID SQLITE DATABASE HEADER");
  const corruptRes = querySqliteReadOnlyDetailed(corruptPath, "SELECT 1");
  assert.equal(corruptRes.ok, false);
  assert.ok(corruptRes.error);

  // Missing DB returns empty safely without error
  assert.deepEqual(querySqliteReadOnly(join(spacedDir, "missing.sqlite"), "SELECT 1"), []);
});

test("Orca collector resolves CLI wrapper over GUI binary, unwraps real CLI envelopes, separates failures, and scopes worker openTarget (P1-1, P1-5)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-orca-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. resolveOrcaBinary must reject .app/Contents/MacOS/orca even when passed via env
  const guiBin = join(root, "Orca.app", "Contents", "MacOS", "orca");
  const cliBin = join(root, "Orca.app", "Contents", "Resources", "bin", "orca");
  await mkdir(join(root, "Orca.app", "Contents", "MacOS"), { recursive: true });
  await mkdir(join(root, "Orca.app", "Contents", "Resources", "bin"), { recursive: true });
  await writeFile(guiBin, "#!/bin/sh\necho GUI\n");
  await writeFile(cliBin, "#!/bin/sh\necho CLI\n");
  await chmod(guiBin, 0o755);
  await chmod(cliBin, 0o755);

  const chosen = resolveOrcaBinary({
    ALIBAI_ORCA_BIN: guiBin,
    ORCA_CLI_COMMAND: cliBin,
    PATH: "",
  });
  assert.equal(chosen, cliBin);

  // 2. Synthetic Orca CLI matching real { ok: true, result: { agents, bots, asks } } & worker-show envelopes
  const fakeHome = join(root, "home");
  const orcaDir = join(fakeHome, "Library", "Application Support", "orca");
  await mkdir(orcaDir, { recursive: true });
  // Seed orchestration.db with an active dispatch so `orca orchestration worker-show` is genuinely exercised
  execFileSync("sqlite3", [
    join(orcaDir, "orchestration.db"),
    `CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, creator_dispatch_id TEXT, creator_orca_session_id TEXT, assignee_orca_session_id TEXT, status TEXT, termination_reason TEXT, depth INTEGER, created_at TEXT, progress_updated_at TEXT, last_heartbeat_at TEXT, completed_at TEXT, dispatched_at TEXT);
     CREATE TABLE question_threads (id TEXT PRIMARY KEY, dispatch_id TEXT, status TEXT, awaiting TEXT, created_at TEXT);
     CREATE TABLE worker_dock_delegations (source TEXT, target TEXT, message_id TEXT, created_at TEXT);
     INSERT INTO dispatch_contexts VALUES ('ctx_live_1', 'run_1', 'task_1', NULL, 'orca-coord', 'orca-live-1', 'working', NULL, 1, '2026-12-26T04:55:00.000Z', '2026-12-26T05:00:00.000Z', '2026-12-26T05:00:00.000Z', NULL, '2026-12-26T04:55:00.000Z');`,
  ]);
  const synthCli = join(root, "fake-orca-ok.sh");
  await writeFile(
    synthCli,
    `#!/bin/sh
if [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  echo '{"ok":true,"result":{"agents":[{"sessionId":"orca-live-1","provider":"codex","name":"worker-codex","status":"running","cwd":"/tmp","branch":"feat/live","title":"Live worker task","providerHandleChain":[{"provider":"codex","nativeId":"thr_live_1"}],"updatedAt":"2026-12-26T05:00:00.000Z"}]}}'
  exit 0
fi
if [ "$1" = "bot" ] && [ "$2" = "list" ]; then
  echo '{"ok":true,"result":{"bots":[{"id":"bot-1","name":"헤드봇","chatId":"chat_owner_99"}]}}'
  exit 0
fi
if [ "$1" = "bot" ] && [ "$2" = "asks" ]; then
  echo '{"ok":true,"result":{"asks":[{"id":"ask-1","itemUid":"item-live-1","question":"Approve step?"}]}}'
  exit 0
fi
if [ "$1" = "worktree" ] && [ "$2" = "ps" ]; then
  echo '{"ok":true,"result":{"worktrees":[]}}'
  exit 0
fi
if [ "$1" = "orchestration" ] && [ "$2" = "worker-show" ]; then
  echo '{"ok":true,"result":{"sessionId":"orca-live-1","waitingOnHuman":true,"observation":{"agentWait":{"waiting":true,"evidence":"hook","summary":"Permission needed"}}}}'
  exit 0
fi
echo '{"ok":true,"result":{}}'
`,
  );
  await chmod(synthCli, 0o755);

  const okBundle = await collectOrca({
    homeDir: fakeHome,
    env: { ...process.env, ALIBAI_ORCA_BIN: synthCli },
  });
  assert.equal(okBundle.detected, true);
  assert.equal(okBundle.error, undefined);
  assert.equal(okBundle.sessions.length, 1);
  assert.equal(okBundle.sessions[0].orcaSessionId, "orca-live-1");
  assert.equal(okBundle.sessions[0].status, "needs_decision");
  assert.equal(okBundle.sessions[0].questionText, "Permission needed");
  // P1-5: Worker without terminalHandle must NOT inherit Item owner chatId; must report app_only scope
  assert.equal(okBundle.sessions[0].openTarget?.chatId, undefined);
  assert.equal(okBundle.sessions[0].openTarget?.openScope, "app_only");

  // 3. Failing Orca CLI (non-zero exit / non-JSON / ok:false) surfaces provider error instead of silent []
  const emptyHome = join(root, "empty-home");
  await mkdir(emptyHome, { recursive: true });
  const failCli = join(root, "fake-orca-fail.sh");
  await writeFile(
    failCli,
    `#!/bin/sh
echo "Another instance of Orca is already running"
exit 1
`,
  );
  await chmod(failCli, 0o755);

  const failBundle = await collectOrca({
    homeDir: emptyHome,
    env: { ...process.env, ALIBAI_ORCA_BIN: failCli },
  });
  assert.ok(failBundle.error, "failing CLI must surface diagnostic error instead of empty list");
  assert.equal(failBundle.sessions.length, 0);
});

test("deduplicateSessions guarantees 1 canonical session for duplicate Orca records and resolves status by latest valid evidence (P2-6)", () => {
  const older = "2026-12-26T04:00:00.000Z";
  const newer = "2026-12-26T04:10:00.000Z";
  const sessions = [
    {
      id: "orca:o-dup-1",
      app: "claude",
      surface: "orca",
      nativeId: "ses_cc_1",
      orcaSessionId: "o-dup-1",
      orcaDispatchId: "ctx_1",
      providerHandles: [{ provider: "claude", nativeId: "ses_cc_1" }],
      title: "Worker Claude A",
      role: "검증봇",
      nowWork: "stale running",
      detailSummary: "stale running",
      questionText: "Old stale question?",
      status: "running",
      createdAt: older,
      updatedAt: older,
      evidence: "dispatch:ctx_1",
    },
    {
      id: "orca:o-dup-2",
      app: "claude",
      surface: "orca",
      nativeId: "ses_cc_1",
      orcaSessionId: "o-dup-2",
      providerHandles: [{ provider: "claude", nativeId: "ses_cc_1" }],
      title: "Worker Claude duplicate CLI record",
      role: "검증봇",
      nowWork: "stale running 2",
      detailSummary: "stale running 2",
      status: "running",
      createdAt: older,
      updatedAt: older,
      evidence: "orca-cli",
    },
    {
      id: "claude:ses_cc_1",
      app: "claude",
      surface: "cli",
      nativeId: "ses_cc_1",
      title: "Worker Claude local",
      role: "단독 세션",
      nowWork: "Done all tests",
      detailSummary: "Done all tests",
      status: "completed",
      createdAt: older,
      updatedAt: newer,
      evidence: "claude:ses_cc_1",
    },
  ];

  const deduped = deduplicateSessions(sessions);
  // Two Orca records + 1 native record pointing to same native ID -> strictly 1 canonical session!
  assert.equal(deduped.length, 1);
  // Deterministic canonical ID keeps the dispatch-linked record's ID stable for overrides & alerts
  assert.equal(deduped[0].id, "orca:o-dup-1");
  // Newer `completed` beats older stale `running` and clears stale questionText
  assert.equal(deduped[0].status, "completed");
  assert.equal(deduped[0].questionText, undefined);
});

test("Orca Item needs_you keeps request active when last worker finishes, emits decision alert, and completes only when Item is done (P1-3, P2-10)", () => {
  const t0 = "2026-12-26T04:00:00.000Z";
  const t1 = "2026-12-26T04:05:00.000Z";
  const nowMs = Date.parse(t1);

  const makeBundles = (itemStatus, workerStatus) => [
    {
      app: "orca",
      detected: true,
      readMode: "ro",
      durationMs: 2,
      orcaItems: [
        {
          uid: "item-needs-you-1",
          id: "501",
          title: "Confidential Release Approval",
          status: itemStatus,
          ownerBotName: "헤드봇",
          chatId: "chat_head_1",
          questionText: "Secret question: deploy prod now?",
          repo: "private-repo",
          branch: "feat/item-gate",
          createdAt: t0,
          updatedAt: t1,
          dispatchIds: ["disp_1"],
          linkedSessions: [],
        },
      ],
      orcaDispatches: [
        {
          dispatchId: "disp_1",
          assigneeOrcaSessionId: "orca_w1",
          status: workerStatus === "completed" ? "done" : "working",
          depth: 1,
          createdAt: t0,
          updatedAt: t1,
        },
      ],
      sessions: [
        {
          id: "orca:orca_w1",
          app: "codex",
          surface: "orca",
          nativeId: "thr_w1",
          orcaSessionId: "orca_w1",
          orcaDispatchId: "disp_1",
          orcaItemUid: "item-needs-you-1",
          title: "Worker step",
          role: "개발봇",
          nowWork: "Worker finished",
          detailSummary: "Worker finished",
          status: workerStatus,
          repo: "private-repo",
          repoKey: "org/private-repo",
          branch: "feat/item-gate",
          createdAt: t0,
          updatedAt: t1,
          evidence: "dispatch:disp_1",
        },
      ],
    },
  ];

  // Phase 1: Item working + worker running -> seed state
  const reqsWorking = buildDashboardRequests({
    bundles: makeBundles("working", "running"),
    overrides: emptyOverrides(),
    nowMs,
  });
  assert.equal(reqsWorking[0].bucket, "active");
  const seeded = diffDashboardAlerts(null, reqsWorking, t0);
  assert.equal(seeded.alerts.length, 0);

  // Phase 2: Worker finishes (`completed`), but Item becomes `needs_you`!
  // Request MUST stay active (NOT finished), emit `decision` alert, NEVER emit `completed` alert!
  const reqsNeedsYou = buildDashboardRequests({
    bundles: makeBundles("needs_you", "completed"),
    overrides: emptyOverrides(),
    nowMs,
  });
  assert.equal(reqsNeedsYou[0].bucket, "active");
  const ownerRow = reqsNeedsYou[0].activeSessions.find((s) => s.id === "orca-item:item-needs-you-1");
  assert.ok(ownerRow, "Item owner needs_you row must appear on request card");
  assert.equal(ownerRow.status, "needs_decision");

  const alertStep1 = diffDashboardAlerts(seeded.nextState, reqsNeedsYou, t1);
  assert.equal(alertStep1.alerts.some((a) => a.category === "completed"), false);
  const decAlert = alertStep1.alerts.find((a) => a.category === "decision");
  assert.ok(decAlert, "decision alert must fire for Item needs_you");
  // P2-10: OS alert payload must NOT leak raw work title, repo name, or question text!
  assert.equal(decAlert.title, "Alibai");
  assert.equal(JSON.stringify(decAlert).includes("Confidential Release Approval"), false);
  assert.equal(JSON.stringify(decAlert).includes("private-repo"), false);
  assert.equal(JSON.stringify(decAlert).includes("Secret question"), false);

  // Phase 3: Item becomes `done` and worker is `completed` -> moves to finished and emits `completed` alert!
  const reqsDone = buildDashboardRequests({
    bundles: makeBundles("done", "completed"),
    overrides: emptyOverrides(),
    nowMs,
  });
  assert.equal(reqsDone[0].bucket, "finished");
  const alertStep2 = diffDashboardAlerts(alertStep1.nextState, reqsDone, "2026-12-26T04:06:00.000Z");
  const doneAlert = alertStep2.alerts.find((a) => a.category === "completed");
  assert.ok(doneAlert, "completed alert must fire once Item is done and all workers completed");
  assert.equal(doneAlert.title, "Alibai");
  assert.equal(JSON.stringify(doneAlert).includes("Confidential Release Approval"), false);
  assert.equal(JSON.stringify(doneAlert).includes("private-repo"), false);
});

test("graph scopes PR matching by repo+host, groups unlinked Orca delegations, preserves 2-pass child-before-parent arrows, and excludes suspected from completion (P2-7)", () => {
  const t0 = "2026-12-26T04:00:00.000Z";
  const t1 = "2026-12-26T04:05:00.000Z";
  const nowMs = Date.parse(t1);

  // 1. Different repos with same PR #42 MUST NOT merge!
  const prBundles = [
    {
      app: "claude",
      detected: true,
      readMode: "ro",
      durationMs: 1,
      sessions: [
        {
          id: "claude:a",
          app: "claude",
          surface: "cli",
          nativeId: "a",
          title: "Repo A PR #42",
          role: "Claude",
          nowWork: "Working on #42",
          detailSummary: "Working",
          status: "completed",
          repo: "repo-a",
          repoKey: "org/repo-a",
          repoHost: "github.com",
          branch: "feat/a",
          pr: "PR #42",
          prRef: { host: "github.com", repo: "org/repo-a", number: "42" },
          createdAt: t0,
          updatedAt: t1,
          evidence: "claude:a",
        },
        {
          id: "codex:b",
          app: "codex",
          surface: "cli",
          nativeId: "b",
          title: "Repo B PR #42",
          role: "Codex",
          nowWork: "Working on #42",
          detailSummary: "Working",
          status: "running",
          repo: "repo-b",
          repoKey: "org/repo-b",
          repoHost: "github.com",
          branch: "feat/b",
          pr: "PR #42",
          prRef: { host: "github.com", repo: "org/repo-b", number: "42" },
          createdAt: t0,
          updatedAt: t1,
          evidence: "codex:b",
        },
      ],
    },
  ];
  const prReqs = buildDashboardRequests({ bundles: prBundles, overrides: emptyOverrides(), nowMs });
  assert.equal(prReqs.length, 2, "PR #42 across different repos must stay separate");

  // 2. Unlinked Orca delegations + child-before-parent 2-pass arrows + suspected exclusion from completion
  const delBundles = [
    {
      app: "orca",
      detected: true,
      readMode: "ro",
      durationMs: 2,
      orcaDelegations: [
        { sourceSessionId: "orca_parent", targetSessionId: "orca_child", createdAt: t0 },
      ],
      sessions: [
        // Child placed BEFORE parent in input and with newer timestamp to test 2-pass wiring!
        {
          id: "orca:orca_child",
          app: "codex",
          surface: "orca",
          nativeId: "child_1",
          orcaSessionId: "orca_child",
          title: "Delegated child",
          role: "하위 워커",
          nowWork: "Child completed",
          detailSummary: "Child completed",
          status: "completed",
          repo: "org/app",
          repoKey: "org/app",
          repoHost: "github.com",
          branch: "feat/del",
          pr: "PR #99",
          prRef: { host: "github.com", repo: "org/app", number: "99" },
          createdAt: t1,
          updatedAt: t1,
          evidence: "orca:orca_child",
        },
        {
          id: "orca:orca_parent",
          app: "claude",
          surface: "orca",
          nativeId: "parent_1",
          orcaSessionId: "orca_parent",
          title: "Parent session",
          role: "개발봇",
          nowWork: "Parent completed",
          detailSummary: "Parent completed",
          status: "completed",
          repo: "org/app",
          repoKey: "org/app",
          repoHost: "github.com",
          branch: "feat/del",
          pr: "PR #99",
          prRef: { host: "github.com", repo: "org/app", number: "99" },
          createdAt: t0,
          updatedAt: t0,
          evidence: "orca:orca_parent",
        },
      ],
    },
    {
      app: "cursor",
      detected: true,
      readMode: "ro",
      durationMs: 1,
      sessions: [
        {
          id: "cursor:sus_active",
          app: "cursor",
          surface: "desktop",
          nativeId: "sus_active",
          title: "Suspected cursor session",
          role: "Cursor",
          nowWork: "Same branch edit",
          detailSummary: "Same branch edit",
          status: "running",
          repo: "org/app",
          repoKey: "org/app",
          repoHost: "github.com",
          branch: "feat/del",
          pr: "PR #99",
          prRef: { host: "github.com", repo: "org/app", number: "99" },
          createdAt: t1,
          updatedAt: t1,
          evidence: "cursor:sus_active",
        },
      ],
    },
  ];
  const delReqs = buildDashboardRequests({ bundles: delBundles, overrides: emptyOverrides(), nowMs });
  assert.equal(delReqs.length, 1, "Unlinked Orca delegated sessions must group into 1 request");
  const parentNode = delReqs[0].flowNodes.find((n) => n.id === "orca:orca_parent");
  assert.ok(parentNode, "parent flow node must exist");
  assert.ok(parentNode.to.includes("orca:orca_child"), "2-pass flow must preserve parent -> child arrow even when child appears before parent");
  // Confirmed sessions are both completed; active suspected session MUST NOT force bucket to 'active'!
  assert.equal(delReqs[0].bucket, "finished");
});

test("stale wait hooks expire across Codex/Claude/Antigravity, generic Claude Notification is ignored, Cursor stays wait_unverifiable, and Antigravity blocks path traversal (P1-4, P2-8)", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-stale-hooks-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const nowMs = Date.now();
  const oneHourAgoIso = new Date(nowMs - 3600_000).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);

  // 1. Codex: 1-hour-old PermissionRequest hook + newer completed turn -> completed (NOT needs_decision!)
  const codexDir = join(fakeHome, ".codex");
  await mkdir(codexDir, { recursive: true });
  execFileSync("sqlite3", [
    join(codexDir, "state_5.sqlite"),
    `CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, git_branch TEXT, git_origin_url TEXT, title TEXT, source TEXT, archived INTEGER, created_at INTEGER, updated_at INTEGER, rollout_path TEXT);
     CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
     INSERT INTO threads VALUES ('thr-stale-1', '${fakeHome}', 'feat/x', '', 'Codex done', 'cli', 0, ${nowSec - 4000}, ${nowSec}, '');`,
  ]);
  execFileSync("sqlite3", [
    join(codexDir, "thread_history_1.sqlite"),
    `CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER);
     CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_type TEXT, item_json TEXT);
     INSERT INTO thread_turns VALUES ('thr-stale-1', 'turn-1', 'completed', NULL, ${nowSec - 10}, ${nowSec});`,
  ]);
  const codexRes = await collectCodex({
    homeDir: fakeHome,
    hookEvents: [
      {
        app: "codex",
        event: "PermissionRequest",
        sessionId: "thr-stale-1",
        summary: "Old permission prompt",
        receivedAt: oneHourAgoIso,
      },
    ],
  });
  assert.equal(codexRes.sessions[0].status, "completed");

  // 2. Claude: generic Notification / idle_prompt ignored, and stale PermissionRequest older than completed JSONL released
  const claudeProjDir = join(fakeHome, ".claude", "projects", "demo");
  await mkdir(claudeProjDir, { recursive: true });
  await writeFile(
    join(claudeProjDir, "cc-notif-1.jsonl"),
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "Run check" }, timestamp: oneHourAgoIso }),
      JSON.stringify({ type: "assistant", timestamp: nowIso, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "All checks passed." }] } }),
    ].join("\n") + "\n",
  );
  const claudeGeneric = await collectClaude({
    homeDir: fakeHome,
    hookEvents: [
      { app: "claude", event: "Notification", notificationType: "idle_prompt", sessionId: "cc-notif-1", summary: "Idle", receivedAt: nowIso },
    ],
  });
  assert.notEqual(claudeGeneric.sessions[0].status, "needs_decision");

  const claudeStalePerm = await collectClaude({
    homeDir: fakeHome,
    hookEvents: [
      { app: "claude", event: "PermissionRequest", sessionId: "cc-notif-1", summary: "Stale approval", receivedAt: oneHourAgoIso },
    ],
  });
  assert.equal(claudeStalePerm.sessions[0].status, "completed");

  // 3. Antigravity: stale PreToolUse(ask_question) released when DB shows IDLE + path traversal & symlink escape blocked!
  const agyRoot = join(fakeHome, ".gemini", "antigravity-cli");
  const agyBrain = join(agyRoot, "brain");
  const agyLogDir = join(agyBrain, "conv-stale", ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  await writeFile(join(agyLogDir, "transcript.jsonl"), `${JSON.stringify({ type: "TASK_BOUNDARY", status: "DONE" })}\n`);
  execFileSync("sqlite3", [
    join(agyRoot, "conversation_summaries.db"),
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time INTEGER);
     INSERT INTO conversation_summaries VALUES ('conv-stale', 'Agy done', 'CASCADE_RUN_STATUS_IDLE', 0, 0, '["file://${fakeHome}"]', NULL, 0, ${nowMs});`,
  ]);
  const agyRes = await collectAntigravity({
    homeDir: fakeHome,
    hookEvents: [
      { app: "antigravity", event: "PreToolUse", toolName: "ask_question", sessionId: "conv-stale", summary: "Old ask", receivedAt: oneHourAgoIso },
    ],
  });
  assert.equal(agyRes.sessions[0].status, "completed");

  // P2-8: Path traversal and symlink escape blocked
  assert.equal(await resolveBoundedTranscriptPath(agyRoot, "../../etc/passwd"), null);
  assert.equal(await resolveBoundedTranscriptPath(agyRoot, "../outside"), null);
  const outsideDir = join(fakeHome, "outside-secret");
  await mkdir(join(outsideDir, ".system_generated", "logs"), { recursive: true });
  await writeFile(join(outsideDir, ".system_generated", "logs", "transcript.jsonl"), "{}\n");
  await symlink(outsideDir, join(agyBrain, "conv-symlink"));
  assert.equal(await resolveBoundedTranscriptPath(agyRoot, "conv-symlink"), null);
  assert.ok(await resolveBoundedTranscriptPath(agyRoot, "conv-stale"));

  // 4. Cursor: old session (>48h) with no explicit completion/abort evidence stays wait_unverifiable (NOT completed)
  const cursorDir = join(fakeHome, "Library", "Application Support", "Cursor", "User", "globalStorage");
  await mkdir(cursorDir, { recursive: true });
  const twoDaysAgoMs = nowMs - 48 * 3600_000;
  execFileSync("sqlite3", [
    join(cursorDir, "state.vscdb"),
    `CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, recency INTEGER, isArchived INTEGER, isSubagent INTEGER, subagentTypeName TEXT, value TEXT);
     CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
     INSERT INTO composerHeaders VALUES ('comp-old-1', 'ws-1', ${twoDaysAgoMs}, ${twoDaysAgoMs}, ${twoDaysAgoMs}, 0, 0, NULL, '{"name":"Old Cursor task"}');
     INSERT INTO cursorDiskKV VALUES ('composerData:comp-old-1', '{"status":"none","activeBranch":"feat/ui"}');`,
  ]);
  const cursorRes = await collectCursor({ homeDir: fakeHome });
  assert.equal(cursorRes.sessions[0].status, "wait_unverifiable");
  assert.match(cursorRes.sessions[0].limitationNote, /결정 대기를 확인할 수 없음/);
});

test("pure RO collectors detect Claude AskUserQuestion, Codex async questions, Antigravity ask_question, stalled rule, and manual overrides", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-collectors-ro-"));
  const dataDir = await mkdtemp(join(tmpdir(), "alibai-overrides-ro-"));
  t.after(async () => {
    await rm(fakeHome, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  });

  const claudeSessDir = join(fakeHome, ".claude", "sessions");
  const claudeProjDir = join(fakeHome, ".claude", "projects", "demo");
  await mkdir(claudeSessDir, { recursive: true });
  await mkdir(claudeProjDir, { recursive: true });
  await writeFile(
    join(claudeSessDir, `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: "cc-ask-1",
      status: "waiting",
      cwd: fakeHome,
      updatedAt: new Date().toISOString(),
    }),
  );
  await writeFile(
    join(claudeProjDir, "cc-ask-1.jsonl"),
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "Check config" }, timestamp: new Date().toISOString() }),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "AskUserQuestion",
              input: { questions: [{ question: "Proceed with option A?", options: [{ label: "A" }, { label: "B" }] }] },
            },
          ],
        },
      }),
    ].join("\n") + "\n",
  );
  const claudeRes = await collectClaude({ homeDir: fakeHome });
  assert.equal(claudeRes.detected, true);
  assert.equal(claudeRes.sessions[0].status, "needs_decision");
  assert.equal(claudeRes.sessions[0].questionText, "Proceed with option A?");
  assert.deepEqual(claudeRes.sessions[0].questionOptions, ["A", "B"]);

  const codexDir = join(fakeHome, ".codex");
  await mkdir(codexDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  execFileSync("sqlite3", [
    join(codexDir, "state_5.sqlite"),
    `CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, git_branch TEXT, git_origin_url TEXT, title TEXT, source TEXT, archived INTEGER, created_at INTEGER, updated_at INTEGER, rollout_path TEXT);
     CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
     INSERT INTO threads VALUES ('thr-ask-1', '${fakeHome}', 'feat/test', '', 'Codex plan', 'cli', 0, ${nowSec}, ${nowSec}, '');`,
  ]);
  const itemJson = JSON.stringify({ questions: [{ title: "Use SQLite RO?", options: ["Yes", "No"] }] }).replace(/'/g, "''");
  execFileSync("sqlite3", [
    join(codexDir, "thread_history_1.sqlite"),
    `CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER);
     CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_type TEXT, item_json TEXT);
     INSERT INTO thread_turns VALUES ('thr-ask-1', 'turn-1', 'completed', NULL, ${nowSec}, ${nowSec});
     INSERT INTO thread_items VALUES ('thr-ask-1', 'turn-1', 'agentMessage', '${itemJson}');`,
  ]);
  const codexRes = await collectCodex({ homeDir: fakeHome });
  assert.equal(codexRes.sessions[0].status, "needs_decision");
  assert.equal(codexRes.sessions[0].questionText, "Use SQLite RO?");
  // P3: Detected Codex limitationNote must describe read-only limit without removed opt-in hook guidance
  assert.match(codexRes.limitationNote, /waitingOnApproval/);
  assert.match(codexRes.limitationNote, /읽기 전용/);
  assert.equal(codexRes.limitationNote.includes("옵트인"), false);
  assert.equal(codexRes.limitationNote.includes("hooks.json"), false);

  const agyRoot = join(fakeHome, ".gemini", "antigravity-cli");
  const agyLogDir = join(agyRoot, "brain", "conv-ask-1", ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  execFileSync("sqlite3", [
    join(agyRoot, "conversation_summaries.db"),
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time INTEGER);
     INSERT INTO conversation_summaries VALUES ('conv-ask-1', 'Agy ask test', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '["file://${fakeHome}"]', NULL, 0, ${Date.now()});`,
  ]);
  await writeFile(
    join(agyLogDir, "transcript.jsonl"),
    `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Confirm target?", options: ["Staging"] }] } }],
    })}\n`,
  );
  const agyRes = await collectAntigravity({ homeDir: fakeHome });
  assert.equal(agyRes.sessions[0].status, "needs_decision");
  assert.equal(agyRes.sessions[0].questionText, "Confirm target?");

  // Stalled rule + planned exclusion + override persistence
  const env = { ...process.env, ALIBAI_DATA_DIR: dataDir };
  const nowMs = Date.parse("2026-12-26T04:30:00.000Z");
  const stalledTs = "2026-12-26T04:10:00.000Z";
  const bundles = [
    {
      app: "orca",
      detected: true,
      readMode: "ro",
      durationMs: 1,
      orcaItems: [
        { uid: "planned-1", title: "Planned hidden", status: "planned", createdAt: stalledTs, updatedAt: stalledTs, dispatchIds: [], linkedSessions: [] },
      ],
      sessions: [
        {
          id: "codex:stalled-1",
          app: "codex",
          surface: "cli",
          nativeId: "stalled-1",
          title: "Long running task",
          role: "Codex",
          nowWork: "Waiting",
          detailSummary: "Waiting",
          status: "running",
          repo: "demo-repo",
          repoKey: "org/demo-repo",
          branch: "feat/stall",
          createdAt: stalledTs,
          updatedAt: stalledTs,
          evidence: "codex:stalled-1",
        },
      ],
    },
  ];
  const reqs = buildDashboardRequests({ bundles, overrides: emptyOverrides(), stalledMinutes: 10, nowMs });
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].activeSessions[0].status, "stalled");
  assert.equal(reqs[0].activeSessions[0].statusLabel, statusLabelKo("stalled"));
  await applyOverrideAction({ action: "add_subtask", requestId: reqs[0].id, title: "Manual check", status: "running" }, env);
  const loaded = await loadOverrides(env);
  const afterOv = buildDashboardRequests({ bundles, overrides: loaded, stalledMinutes: 10, nowMs });
  assert.ok(afterOv[0].subtasks.some((st) => st.title === "Manual check" && st.source === "user"));
});

test("RECHECK Blocker 1: Orca agent list with only paneKey + worker-show result.terminal and textless waitingOnHuman maps to direct handle and needs_decision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-orca-blocker1-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const fakeHome = join(root, "home");
  const orcaDir = join(fakeHome, "Library", "Application Support", "orca");
  await mkdir(orcaDir, { recursive: true });
  execFileSync("sqlite3", [
    join(orcaDir, "bot-items.sqlite"),
    `CREATE TABLE items (uid TEXT PRIMARY KEY, number INTEGER, title TEXT, status TEXT, owner_bot_id TEXT, chat_id TEXT, created_at TEXT, updated_at TEXT, last_activity_at TEXT);
     CREATE TABLE item_links (item_uid TEXT, kind TEXT, ref TEXT);
     CREATE TABLE item_waiting_asks (item_uid TEXT, ask TEXT);
     INSERT INTO items VALUES ('item-b1', 901, 'Real CLI worker check', 'working', 'bot-1', 'chat_owner_secret', '2026-12-26T04:50:00.000Z', '2026-12-26T05:00:00.000Z', '2026-12-26T05:00:00.000Z');
     INSERT INTO item_links VALUES ('item-b1', 'dispatch', 'ctx_b1');`,
  ]);
  execFileSync("sqlite3", [
    join(orcaDir, "orchestration.db"),
    `CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, run_id TEXT, task_id TEXT, creator_dispatch_id TEXT, creator_orca_session_id TEXT, assignee_orca_session_id TEXT, status TEXT, termination_reason TEXT, depth INTEGER, created_at TEXT, progress_updated_at TEXT, last_heartbeat_at TEXT, completed_at TEXT, dispatched_at TEXT);
     CREATE TABLE question_threads (id TEXT PRIMARY KEY, dispatch_id TEXT, status TEXT, awaiting TEXT, created_at TEXT);
     CREATE TABLE worker_dock_delegations (source TEXT, target TEXT, message_id TEXT, created_at TEXT);
     INSERT INTO dispatch_contexts VALUES ('ctx_b1', 'run_1', 'task_1', NULL, 'orca-coord', 'orca-worker-b1', 'working', NULL, 1, '2026-12-26T04:55:00.000Z', '2026-12-26T05:00:00.000Z', '2026-12-26T05:00:00.000Z', NULL, '2026-12-26T04:55:00.000Z');`,
  ]);

  // Real CLI shape: agent list has ONLY paneKey (no terminalHandle/terminal); worker-show returns result.terminal string and textless waitingOnHuman:true
  const synthCli = join(root, "fake-orca-b1.sh");
  await writeFile(
    synthCli,
    `#!/bin/sh
if [ "$1" = "agent" ] && [ "$2" = "list" ]; then
  echo '{"ok":true,"result":{"agents":[{"sessionId":"orca-worker-b1","provider":"codex","paneKey":"pane:abc","status":"running","cwd":"/tmp","title":"Worker B1","updatedAt":"2026-12-26T05:00:00.000Z"}]}}'
  exit 0
fi
if [ "$1" = "bot" ] && [ "$2" = "list" ]; then
  echo '{"ok":true,"result":{"bots":[{"id":"bot-1","name":"헤드봇","chatId":"chat_owner_secret"}]}}'
  exit 0
fi
if [ "$1" = "bot" ] && [ "$2" = "asks" ]; then
  printf '%s\n' '{"ok":false,"error":{"code":"invalid_argument","message":"Run this from the bot chat; a bot lists only its own asks."}}'
  exit 1
fi
if [ "$1" = "orchestration" ] && [ "$2" = "worker-show" ]; then
  echo '{"ok":true,"result":{"sessionId":"orca-worker-b1","terminal":"term_handle_real_42","waitingOnHuman":true}}'
  exit 0
fi
echo '{"ok":true,"result":{}}'
`,
  );
  await chmod(synthCli, 0o755);

  const bundle = await collectOrca({
    homeDir: fakeHome,
    env: { ...process.env, ALIBAI_ORCA_BIN: synthCli },
  });
  assert.equal(bundle.error, undefined);
  assert.equal(bundle.sessions.length, 1);
  const w = bundle.sessions[0];
  assert.equal(w.openTarget?.openScope, "direct");
  assert.equal(w.openTarget?.terminalHandle, "term_handle_real_42");
  assert.equal(w.openTarget?.chatId, undefined);
  assert.equal(w.status, "needs_decision");
});

test("RECHECK Blocker 3: Codex newer PermissionRequest after prior completed turn stays needs_decision and clears on subsequent Stop or newer turn", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-codex-b3-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  const codexDir = join(fakeHome, ".codex");
  await mkdir(codexDir, { recursive: true });
  const t1Sec = Math.floor(Date.now() / 1000) - 60;
  const t2Iso = new Date((t1Sec + 30) * 1000).toISOString();
  const t3Iso = new Date((t1Sec + 45) * 1000).toISOString();
  const staleIso = new Date((t1Sec - 3600) * 1000).toISOString();

  execFileSync("sqlite3", [
    join(codexDir, "state_5.sqlite"),
    `CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, git_branch TEXT, git_origin_url TEXT, title TEXT, source TEXT, archived INTEGER, created_at INTEGER, updated_at INTEGER, rollout_path TEXT);
     CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
     INSERT INTO threads VALUES ('thr-b3', '${fakeHome}', 'feat/b3', '', 'Codex multi-turn', 'cli', 0, ${t1Sec - 120}, ${t1Sec}, '');`,
  ]);
  execFileSync("sqlite3", [
    join(codexDir, "thread_history_1.sqlite"),
    `CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER);
     CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_type TEXT, item_json TEXT);
     INSERT INTO thread_turns VALUES ('thr-b3', 'turn-1', 'completed', NULL, ${t1Sec - 20}, ${t1Sec});`,
  ]);

  // 1. Old PermissionRequest (T1 - 1h) vs completed turn (T1) -> completed
  const staleRes = await collectCodex({
    homeDir: fakeHome,
    hookEvents: [{ app: "codex", event: "PermissionRequest", sessionId: "thr-b3", message: "Old", receivedAt: staleIso }],
  });
  assert.equal(staleRes.sessions[0].status, "completed");

  // 2. Newer PermissionRequest (T2 > T1) after completed turn (T1) with no subsequent Stop -> needs_decision!
  const freshRes = await collectCodex({
    homeDir: fakeHome,
    hookEvents: [{ app: "codex", event: "PermissionRequest", sessionId: "thr-b3", message: "Approve shell command?", receivedAt: t2Iso }],
  });
  assert.equal(freshRes.sessions[0].status, "needs_decision");
  assert.match(freshRes.sessions[0].questionText, /Approve shell command/);

  // 3. Subsequent Stop hook at T3 > T2 clears needs_decision!
  const clearedByStop = await collectCodex({
    homeDir: fakeHome,
    hookEvents: [
      { app: "codex", event: "PermissionRequest", sessionId: "thr-b3", message: "Approve shell command?", receivedAt: t2Iso },
      { app: "codex", event: "Stop", sessionId: "thr-b3", receivedAt: t3Iso },
    ],
  });
  assert.equal(clearedByStop.sessions[0].status, "completed");

  // 4. Subsequent newer completed turn at T3 > T2 clears needs_decision!
  execFileSync("sqlite3", [
    join(codexDir, "thread_history_1.sqlite"),
    `INSERT INTO thread_turns VALUES ('thr-b3', 'turn-2', 'completed', NULL, ${t1Sec + 35}, ${t1Sec + 45});`,
  ]);
  const clearedByTurn = await collectCodex({
    homeDir: fakeHome,
    hookEvents: [{ app: "codex", event: "PermissionRequest", sessionId: "thr-b3", message: "Approve shell command?", receivedAt: t2Iso }],
  });
  assert.equal(clearedByTurn.sessions[0].status, "completed");
});

test("RECHECK Blocker 4: WAL+SHM provider DB leaves .db, -wal, and -shm bytes 100% identical (SHA-256) in both normal and oversized modes", async (t) => {
  const { createHash } = require("node:crypto");
  const { readFile } = require("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "alibai-wal-shm-b4-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const dbPath = join(root, "provider.sqlite");
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;

  // Create WAL + SHM DB with uncheckpointed WAL row and keep a realistic -shm file alongside
  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA journal_mode=WAL; CREATE TABLE items (id TEXT PRIMARY KEY, v INTEGER); INSERT INTO items VALUES ('base', 1);",
  ]);
  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA wal_autocheckpoint=0; INSERT INTO items VALUES ('wal_latest', 2);",
  ]);
  // Ensure BOTH -wal and -shm exist (mimicking an actively open provider DB)
  if (!existsSync(walPath)) await writeFile(walPath, Buffer.alloc(4096, 1));
  if (!existsSync(shmPath)) await writeFile(shmPath, Buffer.alloc(32768, 0));

  const sha = async (p) => createHash("sha256").update(await readFile(p)).digest("hex");
  const beforeFiles = (await readdir(root)).sort();
  const beforeMainSha = await sha(dbPath);
  const beforeWalSha = await sha(walPath);
  const beforeShmSha = await sha(shmPath);

  // 1. Normal size (<= 100 MiB): reads latest WAL row with ZERO byte changes to provider .db, -wal, -shm
  const res = querySqliteReadOnlyDetailed(dbPath, "SELECT id, v FROM items ORDER BY v ASC");
  assert.equal(res.ok, true);
  assert.ok(res.rows.some((r) => r.id === "wal_latest"), "must read uncheckpointed WAL row");
  assert.deepEqual((await readdir(root)).sort(), beforeFiles);
  assert.equal(await sha(dbPath), beforeMainSha);
  assert.equal(await sha(walPath), beforeWalSha);
  assert.equal(await sha(shmPath), beforeShmSha, "provider -shm bytes MUST NOT change");

  // 2. Oversized (> maxCopyBytes) WAL+SHM DB: immutable fallback, returns warning, ZERO byte changes to all 3 files
  const capped = querySqliteReadOnlyDetailed(dbPath, "SELECT id FROM items ORDER BY id ASC", [], { maxCopyBytes: 1 });
  assert.equal(capped.ok, true);
  assert.ok(capped.warning, "oversized WAL+SHM DB must report immutable fallback warning");
  assert.equal(await sha(dbPath), beforeMainSha);
  assert.equal(await sha(walPath), beforeWalSha);
  assert.equal(await sha(shmPath), beforeShmSha, "oversized provider -shm bytes MUST NOT change");
});

test("RECHECK B-1 & B-2: alias stability when Orca wrapper arrives later, multi-native chain collapse, and reverse-order grandchild assignment", () => {
  const t0 = "2026-12-26T04:00:00.000Z";
  const t1 = "2026-12-26T04:05:00.000Z";
  const nowMs = Date.parse(t1);

  // B-1a: One providerHandleChain pointing to TWO native sessions collapses into 1 canonical session (no duplicate row)
  const chainDup = deduplicateSessions([
    {
      id: "orca:o-chain",
      app: "codex",
      surface: "orca",
      nativeId: "thr_v2",
      orcaSessionId: "o-chain",
      providerHandles: [
        { provider: "codex", nativeId: "thr_v1" },
        { provider: "codex", nativeId: "thr_v2" },
      ],
      title: "Chained worker",
      role: "개발봇",
      nowWork: "running",
      detailSummary: "running",
      status: "running",
      createdAt: t0,
      updatedAt: t0,
      evidence: "orca:o-chain",
    },
    {
      id: "codex:thr_v1",
      app: "codex",
      surface: "cli",
      nativeId: "thr_v1",
      title: "Old turn",
      role: "단독 세션",
      nowWork: "old",
      detailSummary: "old",
      status: "completed",
      createdAt: t0,
      updatedAt: t0,
      evidence: "codex:thr_v1",
    },
    {
      id: "codex:thr_v2",
      app: "codex",
      surface: "cli",
      nativeId: "thr_v2",
      title: "Current turn",
      role: "단독 세션",
      nowWork: "current",
      detailSummary: "current",
      status: "completed",
      createdAt: t0,
      updatedAt: t1,
      evidence: "codex:thr_v2",
    },
  ]);
  assert.equal(chainDup.length, 1, "All native records in one providerHandleChain must collapse into 1 canonical session");
  assert.equal(chainDup[0].status, "completed");
  assert.ok(chainDup[0].aliases?.includes("codex:thr_v1"));
  assert.ok(chainDup[0].aliases?.includes("codex:thr_v2"));

  // B-1b: Standalone session manually merged under `claude:ses_late` keeps override & alias when Orca wrapper arrives later
  const overridesWithStandaloneKey = {
    version: 1,
    merges: { "claude:ses_late": "req-target-manual" },
    detaches: [],
    customSubtasks: {},
  };
  const lateReqs = buildDashboardRequests({
    bundles: [
      {
        app: "orca",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: [
          {
            id: "orca:o-late",
            app: "claude",
            surface: "orca",
            nativeId: "ses_late",
            orcaSessionId: "o-late",
            providerHandles: [{ provider: "claude", nativeId: "ses_late" }],
            title: "Wrapped later",
            role: "개발봇",
            nowWork: "running",
            detailSummary: "running",
            status: "running",
            createdAt: t0,
            updatedAt: t1,
            evidence: "orca:o-late",
          },
        ],
      },
      {
        app: "claude",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: [
          {
            id: "claude:ses_late",
            app: "claude",
            surface: "cli",
            nativeId: "ses_late",
            title: "Standalone first",
            role: "단독 세션",
            nowWork: "running",
            detailSummary: "running",
            status: "running",
            createdAt: t0,
            updatedAt: t1,
            evidence: "claude:ses_late",
          },
        ],
      },
    ],
    overrides: overridesWithStandaloneKey,
    nowMs,
  });
  assert.equal(lateReqs.length, 1);
  assert.equal(lateReqs[0].id, "req-target-manual", "Manual merge keyed by prior standalone ID must still apply after Orca wrapper appears");
  assert.ok(lateReqs[0].activeSessions[0].aliases?.includes("claude:ses_late"));

  // B-2: Reverse input order [grandchild, middle_parent, root] must assign all 3 to root's single request with confirmed edges
  const nestedReqs = buildDashboardRequests({
    bundles: [
      {
        app: "claude",
        detected: true,
        readMode: "ro",
        durationMs: 1,
        sessions: [
          {
            id: "claude:grandchild",
            app: "claude",
            surface: "cli",
            nativeId: "grandchild",
            parentNativeId: "middle",
            isSubagent: true,
            title: "Grandchild task",
            role: "손자 에이전트",
            nowWork: "leaf check",
            detailSummary: "leaf check",
            status: "running",
            repo: "demo",
            repoKey: "org/demo",
            branch: "feat/nested",
            createdAt: t1,
            updatedAt: t1,
            evidence: "claude:grandchild",
          },
          {
            id: "claude:middle",
            app: "claude",
            surface: "cli",
            nativeId: "middle",
            parentNativeId: "root",
            isSubagent: true,
            title: "Middle parent task",
            role: "중간 에이전트",
            nowWork: "delegating",
            detailSummary: "delegating",
            status: "running",
            repo: "demo",
            repoKey: "org/demo",
            branch: "feat/nested",
            createdAt: t0,
            updatedAt: t1,
            evidence: "claude:middle",
          },
          {
            id: "claude:root",
            app: "claude",
            surface: "cli",
            nativeId: "root",
            title: "Root task",
            role: "단독 세션",
            nowWork: "orchestrating",
            detailSummary: "orchestrating",
            status: "running",
            repo: "demo",
            repoKey: "org/demo",
            branch: "feat/nested",
            createdAt: t0,
            updatedAt: t1,
            evidence: "claude:root",
          },
        ],
      },
    ],
    overrides: emptyOverrides(),
    nowMs,
  });
  assert.equal(nestedReqs.length, 1, "Reverse-ordered [grandchild, middle, root] must stay in 1 request card");
  const rootNode = nestedReqs[0].flowNodes.find((n) => n.id === "claude:root");
  const midNode = nestedReqs[0].flowNodes.find((n) => n.id === "claude:middle");
  assert.ok(rootNode?.to.includes("claude:middle"), "root -> middle confirmed edge must exist");
  assert.ok(midNode?.to.includes("claude:grandchild"), "middle -> grandchild confirmed edge must exist");
});
