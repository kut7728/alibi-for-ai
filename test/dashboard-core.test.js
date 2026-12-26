const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { encodeSqliteFileUri, querySqliteReadOnly } = require("../dist/dashboard/sqlite-ro");
const { deduplicateSessions } = require("../dist/dashboard/dedup");
const { buildDashboardRequests, diffDashboardAlerts, statusLabelKo } = require("../dist/dashboard/graph");
const { applyOverrideAction, emptyOverrides, loadOverrides } = require("../dist/dashboard/storage");
const { collectClaude } = require("../dist/dashboard/collectors/claude");
const { collectCodex } = require("../dist/dashboard/collectors/codex");
const { collectCursor } = require("../dist/dashboard/collectors/cursor");
const { collectAntigravity } = require("../dist/dashboard/collectors/antigravity");

test("sqlite-ro reads WAL and non-WAL databases with percent-encoded spaces in path", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-sqlite-ro-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const spacedDir = join(root, "Application Support", "orca");
  await mkdir(spacedDir, { recursive: true });
  const dbPath = join(spacedDir, "sample.sqlite");

  execFileSync("sqlite3", [
    dbPath,
    "PRAGMA journal_mode=WAL; CREATE TABLE t (id TEXT PRIMARY KEY, val INTEGER); INSERT INTO t VALUES ('a', 1), ('b', 2);",
  ]);

  assert.match(encodeSqliteFileUri(dbPath, "mode=ro"), /Application%20Support/);
  const rows = querySqliteReadOnly(dbPath, "SELECT id, val FROM t ORDER BY id ASC");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, "a");
  assert.equal(Number(rows[1].val), 2);

  // Missing DB returns empty safely
  assert.deepEqual(querySqliteReadOnly(join(spacedDir, "missing.sqlite"), "SELECT 1"), []);
});

test("deduplicateSessions merges Orca providerHandleChain 1:1 with Claude, Codex, Cursor ACP, and Antigravity", () => {
  const now = "2026-12-26T04:00:00.000Z";
  const sessions = [
    {
      id: "orca:o-claude",
      app: "claude",
      surface: "orca",
      nativeId: "ses_cc_1",
      orcaSessionId: "o-claude",
      orcaDispatchId: "ctx_1",
      providerHandles: [{ provider: "claude", nativeId: "ses_cc_1" }],
      title: "Worker Claude",
      role: "검증봇",
      nowWork: "running tests",
      detailSummary: "running tests",
      status: "running",
      createdAt: now,
      updatedAt: now,
      evidence: "dispatch:ctx_1",
    },
    {
      id: "claude:ses_cc_1",
      app: "claude",
      surface: "cli",
      nativeId: "ses_cc_1",
      title: "Worker Claude local",
      role: "단독 세션",
      nowWork: "waiting approval",
      detailSummary: "Bash 권한 승인 대기",
      questionText: "Bash 실행 권한 승인 대기",
      status: "needs_decision",
      createdAt: now,
      updatedAt: now,
      evidence: "claude:ses_cc_1",
    },
    {
      id: "orca:o-codex",
      app: "codex",
      surface: "orca",
      nativeId: "thr_codex_1",
      orcaSessionId: "o-codex",
      orcaDispatchId: "ctx_2",
      providerHandles: [{ provider: "codex", nativeId: "thr_codex_1" }],
      title: "Worker Codex",
      role: "개발봇",
      nowWork: "editing",
      detailSummary: "editing",
      status: "running",
      createdAt: now,
      updatedAt: now,
      evidence: "dispatch:ctx_2",
    },
    {
      id: "codex:thr_codex_1",
      app: "codex",
      surface: "cli",
      nativeId: "thr_codex_1",
      title: "Worker Codex local",
      role: "단독 세션",
      nowWork: "editing",
      detailSummary: "editing",
      status: "running",
      createdAt: now,
      updatedAt: now,
      evidence: "codex:thr_codex_1",
    },
    {
      id: "cursor:desktop-999",
      app: "cursor",
      surface: "desktop",
      nativeId: "desktop-999",
      title: "Cursor Desktop Separate",
      role: "Cursor (단독 세션)",
      nowWork: "css tweak",
      detailSummary: "css tweak",
      status: "wait_unverifiable",
      createdAt: now,
      updatedAt: now,
      evidence: "cursor:desktop-999",
    },
  ];

  const deduped = deduplicateSessions(sessions);
  assert.equal(deduped.length, 3);
  const claudeMerged = deduped.find((s) => s.orcaSessionId === "o-claude");
  assert.equal(claudeMerged.status, "needs_decision");
  assert.equal(claudeMerged.questionText, "Bash 실행 권한 승인 대기");
  assert.match(claudeMerged.evidence, /로컬 원본 ID claude:ses_cc_1 통합/);
  assert.ok(deduped.some((s) => s.id === "cursor:desktop-999"));
});

test("buildDashboardRequests separates confirmed handoffs, suspected links, planned exclusion, stalled status, overrides, and alerts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-graph-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, ALIBAI_DATA_DIR: root };

  const nowMs = Date.parse("2026-12-26T04:30:00.000Z");
  const activeTs = "2026-12-26T04:28:00.000Z";
  const stalledTs = "2026-12-26T04:10:00.000Z";

  const bundles = [
    {
      app: "orca",
      detected: true,
      readMode: "ro",
      durationMs: 5,
      orcaItems: [
        {
          uid: "item-uid-0001",
          id: "101",
          title: "PDF export perf fix",
          status: "working",
          ownerBotName: "헤드봇",
          chatId: "chat_1",
          pr: "PR #114",
          repo: "demo-repo",
          branch: "perf/pdf",
          createdAt: stalledTs,
          updatedAt: activeTs,
          dispatchIds: ["disp_a", "disp_b"],
          linkedSessions: [],
        },
        {
          uid: "item-uid-planned",
          id: "102",
          title: "Planned future work must be hidden",
          status: "planned",
          createdAt: stalledTs,
          updatedAt: activeTs,
          dispatchIds: [],
          linkedSessions: [],
        },
      ],
      orcaDispatches: [
        {
          dispatchId: "disp_a",
          assigneeOrcaSessionId: "orca_a",
          status: "working",
          depth: 1,
          createdAt: stalledTs,
          updatedAt: activeTs,
        },
        {
          dispatchId: "disp_b",
          creatorDispatchId: "disp_a",
          assigneeOrcaSessionId: "orca_b",
          status: "working",
          depth: 2,
          createdAt: stalledTs,
          updatedAt: stalledTs,
        },
      ],
      sessions: [
        {
          id: "orca:orca_a",
          app: "antigravity",
          surface: "orca",
          nativeId: "agy_1",
          orcaSessionId: "orca_a",
          orcaDispatchId: "disp_a",
          orcaItemUid: "item-uid-0001",
          orcaBotName: "개발봇",
          title: "Stream encoder",
          role: "개발봇",
          nowWork: "Async chunk encoding",
          detailSummary: "Async chunk encoding",
          status: "running",
          repo: "demo-repo",
          repoKey: "org/demo-repo",
          branch: "perf/pdf",
          pr: "PR #114",
          createdAt: stalledTs,
          updatedAt: activeTs,
          evidence: "dispatch:disp_a",
        },
        {
          id: "orca:orca_b",
          app: "codex",
          surface: "orca",
          nativeId: "codex_1",
          orcaSessionId: "orca_b",
          orcaDispatchId: "disp_b",
          parentDispatchId: "disp_a",
          isSubagent: true,
          orcaItemUid: "item-uid-0001",
          orcaBotName: "개발봇",
          title: "Stalled worker",
          role: "하위 워커",
          nowWork: "Waiting long run",
          detailSummary: "Waiting long run",
          status: "running",
          repo: "demo-repo",
          repoKey: "org/demo-repo",
          branch: "perf/pdf",
          createdAt: stalledTs,
          updatedAt: stalledTs,
          evidence: "dispatch:disp_b",
        },
      ],
    },
    {
      app: "cursor",
      detected: true,
      readMode: "ro",
      durationMs: 3,
      sessions: [
        {
          id: "cursor:cur_1",
          app: "cursor",
          surface: "desktop",
          nativeId: "cur_1",
          title: "print.css tweak",
          role: "Cursor (단독 세션)",
          nowWork: "print.css margin",
          detailSummary: "print.css margin",
          status: "wait_unverifiable",
          repo: "demo-repo",
          repoKey: "org/demo-repo",
          branch: "perf/pdf",
          createdAt: activeTs,
          updatedAt: activeTs,
          evidence: "cursor:cur_1",
        },
      ],
    },
  ];

  const reqs = buildDashboardRequests({
    bundles,
    overrides: emptyOverrides(),
    stalledMinutes: 10,
    nowMs,
  });

  // Planned item excluded; suspected cursor attached to item request in detached lane
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].multiBot, true);
  assert.equal(reqs[0].defaultSessionId, "orca:orca_a"); // running preferred
  const sub = reqs[0].activeSessions.find((s) => s.id === "orca:orca_b");
  assert.equal(sub.status, "stalled");
  assert.equal(sub.statusLabel, statusLabelKo("stalled"));
  const cur = reqs[0].activeSessions.find((s) => s.id === "cursor:cur_1");
  assert.equal(cur.linkConfidence, "suspected");
  assert.equal(cur.status, "wait_unverifiable");
  assert.match(cur.statusLabel, /결정 대기를 확인할 수 없음/);
  assert.ok(reqs[0].flowLanes.some((l) => l.detached === true));

  // Manual detach + custom subtask override persistence
  await applyOverrideAction({ action: "detach", sessionKey: "cursor:cur_1" }, env);
  await applyOverrideAction({ action: "add_subtask", requestId: reqs[0].id, title: "벤치마크 확인", status: "running" }, env);
  const loadedOverrides = await loadOverrides(env);
  const reqsAfter = buildDashboardRequests({ bundles, overrides: loadedOverrides, stalledMinutes: 10, nowMs });
  assert.equal(reqsAfter.length, 2);
  const mainReq = reqsAfter.find((r) => r.id === reqs[0].id);
  assert.ok(mainReq.subtasks.some((st) => st.title === "벤치마크 확인" && st.source === "user"));

  // Alert transition diffs: initial seed emits 0 alerts, transition to needs_decision emits 1
  const seed = diffDashboardAlerts(null, reqs, activeTs);
  assert.equal(seed.alerts.length, 0);
  const mutated = structuredClone(reqs);
  mutated[0].activeSessions[0].status = "needs_decision";
  mutated[0].activeSessions[0].questionText = "JPEG 85%로 변경할까요?";
  const next = diffDashboardAlerts(seed.nextState, mutated, "2026-12-26T04:31:00.000Z");
  assert.equal(next.alerts.length, 1);
  assert.equal(next.alerts[0].category, "decision");
  assert.match(next.alerts[0].body, /JPEG 85%/);
});

test("pure RO collectors detect Claude AskUserQuestion, Codex async questions, Antigravity ask_question, and Cursor wait_unverifiable", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-collectors-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  // 1. Claude Code waiting + AskUserQuestion JSONL
  const claudeSessDir = join(fakeHome, ".claude", "sessions");
  const claudeProjDir = join(fakeHome, ".claude", "projects", "demo");
  await mkdir(claudeSessDir, { recursive: true });
  await mkdir(claudeProjDir, { recursive: true });
  await writeFile(
    join(claudeSessDir, `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: "cc-test-1",
      status: "waiting",
      cwd: fakeHome,
      updatedAt: new Date().toISOString(),
    }),
  );
  await writeFile(
    join(claudeProjDir, "cc-test-1.jsonl"),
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

  // 2. Codex state_5 + thread_history_1 async questions
  const codexDir = join(fakeHome, ".codex");
  await mkdir(codexDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000);
  execFileSync("sqlite3", [
    join(codexDir, "state_5.sqlite"),
    `CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, git_branch TEXT, git_origin_url TEXT, title TEXT, source TEXT, archived INTEGER, created_at INTEGER, updated_at INTEGER, rollout_path TEXT);
     CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
     INSERT INTO threads VALUES ('thr-1', '${fakeHome}', 'feat/test', '', 'Codex plan', 'cli', 0, ${nowSec}, ${nowSec}, '');`,
  ]);
  const itemJson = JSON.stringify({ questions: [{ title: "Use SQLite RO?", options: ["Yes", "No"] }] }).replace(/'/g, "''");
  execFileSync("sqlite3", [
    join(codexDir, "thread_history_1.sqlite"),
    `CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, status TEXT, error_json TEXT, started_at INTEGER, completed_at INTEGER);
     CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_type TEXT, item_json TEXT);
     INSERT INTO thread_turns VALUES ('thr-1', 'turn-1', 'completed', NULL, ${nowSec}, ${nowSec});
     INSERT INTO thread_items VALUES ('thr-1', 'turn-1', 'agentMessage', '${itemJson}');`,
  ]);
  const codexRes = await collectCodex({ homeDir: fakeHome });
  assert.equal(codexRes.detected, true);
  assert.equal(codexRes.sessions[0].status, "needs_decision");
  assert.equal(codexRes.sessions[0].questionText, "Use SQLite RO?");

  // 3. Antigravity conversation_summaries + transcript.jsonl ask_question
  const agyRoot = join(fakeHome, ".gemini", "antigravity-cli");
  const agyLogDir = join(agyRoot, "brain", "conv-1", ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  execFileSync("sqlite3", [
    join(agyRoot, "conversation_summaries.db"),
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER, killed INTEGER, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time INTEGER);
     INSERT INTO conversation_summaries VALUES ('conv-1', 'Agy ask test', 'CASCADE_RUN_STATUS_RUNNING', 1, 0, '["file://${fakeHome}"]', NULL, 0, ${Date.now()});`,
  ]);
  await writeFile(
    join(agyLogDir, "transcript.jsonl"),
    `${JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "ask_question", args: { questions: [{ question: "Confirm deployment target?", options: ["Staging"] }] } }],
    })}\n`,
  );
  const agyRes = await collectAntigravity({ homeDir: fakeHome });
  assert.equal(agyRes.detected, true);
  assert.equal(agyRes.sessions[0].status, "needs_decision");
  assert.equal(agyRes.sessions[0].questionText, "Confirm deployment target?");

  // 4. Cursor state.vscdb indexed composerHeaders -> wait_unverifiable
  const cursorDir = join(fakeHome, "Library", "Application Support", "Cursor", "User", "globalStorage");
  await mkdir(cursorDir, { recursive: true });
  execFileSync("sqlite3", [
    join(cursorDir, "state.vscdb"),
    `CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, recency INTEGER, isArchived INTEGER, isSubagent INTEGER, subagentTypeName TEXT, value TEXT);
     CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);
     INSERT INTO composerHeaders VALUES ('comp-1', 'ws-1', ${Date.now()}, ${Date.now()}, ${Date.now()}, 0, 0, NULL, '{"name":"Cursor task"}');
     INSERT INTO cursorDiskKV VALUES ('composerData:comp-1', '{"status":"none","activeBranch":"feat/ui"}');`,
  ]);
  const cursorRes = await collectCursor({ homeDir: fakeHome });
  assert.equal(cursorRes.detected, true);
  assert.equal(cursorRes.sessions[0].status, "wait_unverifiable");
  assert.match(cursorRes.sessions[0].limitationNote, /결정 대기를 확인할 수 없음/);
  assert.equal(existsSync(join(fakeHome, ".claude", "settings.json")), false);
});
