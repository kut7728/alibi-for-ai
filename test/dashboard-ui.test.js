const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { cp, mkdir, mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const { buildPages } = require("../scripts/build-pages");
const { startViewer } = require("../dist/viewer");
const { RunStore } = require("../dist/store");
const { DashboardService } = require("../dist/dashboard/service");

const REAL_HOME = process.env.HOME;
const CHROMIUM_CANDIDATES = [
  process.env.ALIBAI_TEST_CHROMIUM,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean);
const chromium = CHROMIUM_CANDIDATES.find((p) => existsSync(p));

async function connectChromium(t, root) {
  const profile = await mkdtemp(`${root}-chromium-`);
  const browser = spawn(
    chromium,
    ["--headless", "--no-first-run", "--remote-debugging-pipe", `--user-data-dir=${profile}`],
    {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env: { ...process.env, ...(REAL_HOME ? { HOME: REAL_HOME } : {}) },
    },
  );
  const closed = new Promise((resolve) => browser.once("close", resolve));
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
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      input.write(`${JSON.stringify(payload)}\0`);
    });

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false }, sessionId);

  const evaluate = async (expression) => {
    const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  return { send, sessionId, evaluate };
}

test(
  "desktop dashboard 3-pane UI, click separation, flow detail, narrow drawer, and Case History + export regression",
  { skip: !chromium || process.platform === "win32", timeout: 45000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "alibai-dash-ui-"));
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
      title: "Regression Case History Run",
      platform: "web",
      createdAt: "2026-12-26T02:00:00.000Z",
      endedAt: "2026-12-26T02:05:00.000Z",
      verdict: "pass",
      summary: "All checks hold.",
      git: { baseSha: "a".repeat(40), branch: "main", headSha: "b".repeat(40), dirty: false },
      project: { name: "ui-test-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
      steps: [],
      checks: [
        {
          id: randomUUID(),
          target: "pricing.total",
          input: { qty: 2 },
          before: { total: 100 },
          after: { total: 200 },
          result: "pass",
        },
      ],
    });

    const nowIso = new Date().toISOString();
    const desktopSessionToken = randomBytes(32).toString("hex");
    let workerAStatus = "running";
    let aliasWrapperArrived = false;
    let standaloneFlapActive = false;
    let standaloneFlapWrapperVisible = true;
    const dashboardService = new DashboardService({
      env: { ...process.env, ALIBAI_DATA_DIR: dataDir },
      homeDir: fakeHome,
      cacheTtlMs: 0,
      collectors: [
        async () => ({
          app: "orca",
          detected: true,
          readMode: "ro",
          durationMs: 3,
          orcaItems: [
            {
              uid: "ui-item-0001",
              id: "401",
              title: "Multi-bot PDF streaming improvement",
              status: "working",
              ownerBotName: "헤드봇",
              chatId: "chat_ui_1",
              pr: "PR #204",
              repo: "ui-test-repo",
              branch: "perf/pdf",
              createdAt: nowIso,
              updatedAt: nowIso,
              dispatchIds: ["disp_1", "disp_2"],
              linkedSessions: [],
            },
          ],
          orcaDispatches: [
            { dispatchId: "disp_1", assigneeOrcaSessionId: "os_1", status: "working", depth: 1, createdAt: nowIso, updatedAt: nowIso },
            { dispatchId: "disp_2", assigneeOrcaSessionId: "os_2", status: "working", depth: 1, createdAt: nowIso, updatedAt: nowIso },
          ],
          sessions: [
            {
              id: "orca:os_1",
              app: "antigravity",
              surface: "orca",
              nativeId: "agy_ui_1",
              orcaSessionId: "os_1",
              orcaDispatchId: "disp_1",
              orcaItemUid: "ui-item-0001",
              orcaBotName: "개발봇 / 워커 A",
              title: "Async PDF stream",
              role: "개발봇 / 워커 A",
              nowWork: "Implementing chunk worker",
              detailSummary: "Async chunk encoding pipeline.",
              status: workerAStatus,
              repo: "ui-test-repo",
              repoKey: "ui-test-repo",
              branch: "perf/pdf",
              pr: "PR #204",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "dispatch:disp_1",
              openTarget: { kind: "orca", orcaSessionId: "os_1", openScope: "app_only", label: "Orca 앱 열기 (워커 선택) ↗" },
            },
            {
              id: "orca:os_2",
              app: "codex",
              surface: "orca",
              nativeId: "codex_ui_2",
              orcaSessionId: "os_2",
              orcaDispatchId: "disp_2",
              orcaItemUid: "ui-item-0001",
              orcaBotName: "개발봇 / 워커 B",
              providerHandles: [{ provider: "codex", nativeId: "codex_ui_2" }],
              title: "Compression decision",
              role: "개발봇 / 워커 B",
              nowWork: "JPEG 85% vs PNG 확인 대기",
              detailSummary: "JPEG 85% vs PNG 확인을 기다리고 있습니다.",
              questionText: "JPEG 85% vs PNG 확인 대기",
              questionOptions: ["JPEG 85%", "PNG"],
              status: "needs_decision",
              repo: "ui-test-repo",
              repoKey: "ui-test-repo",
              branch: "perf/pdf",
              pr: "PR #204",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "dispatch:disp_2",
              openTarget: { kind: "terminal", cli: "codex", sessionId: "codex_ui_2", resumeCmd: "codex resume codex_ui_2", openScope: "direct", label: "Codex 터미널에서 이어 열기 ↗" },
            },
            ...(aliasWrapperArrived
              ? [
                  {
                    id: "orca:os_alias_cur",
                    app: "cursor",
                    surface: "orca",
                    nativeId: "cur_ui_1",
                    orcaSessionId: "os_alias_cur",
                    providerHandles: [{ provider: "cursor", nativeId: "cur_ui_1" }],
                    title: "print.css margin adjustment",
                    role: "Cursor 워커",
                    nowWork: "print.css margin adjustment",
                    detailSummary: "Cursor는 결정 대기를 확인할 수 없음",
                    status: "wait_unverifiable",
                    repo: "ui-test-repo",
                    repoKey: "ui-test-repo",
                    branch: "perf/pdf",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    evidence: "orca:os_alias_cur",
                    limitationNote: "Cursor는 결정 대기를 확인할 수 없음",
                  },
                ]
              : []),
            ...(standaloneFlapActive && standaloneFlapWrapperVisible
              ? [
                  {
                    id: "orca:w_flap_ui",
                    app: "codex",
                    surface: "orca",
                    nativeId: "c_flap_ui",
                    orcaSessionId: "w_flap_ui",
                    providerHandles: [{ provider: "codex", nativeId: "c_flap_ui" }],
                    title: "Standalone Source A",
                    role: "검증봇",
                    nowWork: "Flap source work",
                    detailSummary: "Flap source work",
                    status: "running",
                    repo: "repo-flap-a",
                    repoKey: "org/repo-flap-a",
                    branch: "feat/flap-a",
                    createdAt: nowIso,
                    updatedAt: nowIso,
                    evidence: "orca:w_flap_ui",
                  },
                ]
              : []),
          ],
        }),
        async () => ({
          app: "cursor",
          detected: true,
          readMode: "ro",
          durationMs: 2,
          sessions: [
            {
              id: "cursor:cur_ui_1",
              app: "cursor",
              surface: "desktop",
              nativeId: "cur_ui_1",
              title: "print.css margin adjustment",
              role: "Cursor (단독 세션)",
              nowWork: "print.css margin adjustment",
              detailSummary: "Cursor는 결정 대기를 확인할 수 없음",
              status: "wait_unverifiable",
              repo: "ui-test-repo",
              repoKey: "ui-test-repo",
              branch: "perf/pdf",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "cursor:cur_ui_1",
              limitationNote: "Cursor는 결정 대기를 확인할 수 없음",
              openTarget: { kind: "desktop", app: "Cursor", title: "print.css margin adjustment", openScope: "app_only", label: "Cursor 열고 대화 제목 복사" },
            },
          ],
        }),
        async () => ({
          app: "codex",
          detected: true,
          readMode: "ro",
          durationMs: 1,
          sessions: standaloneFlapActive
            ? [
                {
                  id: "codex:c_flap_ui",
                  app: "codex",
                  surface: "cli",
                  nativeId: "c_flap_ui",
                  title: "Standalone Source A",
                  role: "Codex",
                  nowWork: "Flap source work",
                  detailSummary: "Flap source work",
                  status: "running",
                  repo: "repo-flap-a",
                  repoKey: "org/repo-flap-a",
                  branch: "feat/flap-a",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "codex:c_flap_ui",
                },
                {
                  id: "codex:standalone_target_b",
                  app: "codex",
                  surface: "cli",
                  nativeId: "standalone_target_b",
                  title: "Standalone Target B",
                  role: "Codex",
                  nowWork: "Standalone target B work",
                  detailSummary: "Standalone target B work",
                  status: "running",
                  repo: "repo-flap-b",
                  repoKey: "org/repo-flap-b",
                  branch: "feat/flap-b",
                  createdAt: nowIso,
                  updatedAt: nowIso,
                  evidence: "codex:standalone_target_b",
                },
              ]
            : [],
          error: "Codex DB schema mismatch test diagnostic",
        }),
      ],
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

    const { send, sessionId, evaluate } = await connectChromium(t, root);

    // Inject mock Tauri IPC bridge before page loads
    await send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `
          window.__openedSources = [];
          window.__dispatchedAlerts = [];
          window.__clipboardWrites = [];
          window.__failNextOpen = false;
          try {
            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: {
                writeText: async (text) => { window.__clipboardWrites.push(text); },
              },
            });
          } catch {}
          window.__TAURI__ = {
            core: {
              invoke: async (cmd, args) => {
                if (cmd === "get_desktop_state") {
                  return {
                    appVersion: "0.2.2",
                    desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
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
                if (cmd === "open_dashboard_source") {
                  window.__openedSources.push(args.request);
                  if (window.__failNextOpen) {
                    window.__failNextOpen = false;
                    return { ok: false, opened: false, copied: false, scope: "none", mode: "terminal-failed", message: "원본 세션을 열지 못했습니다.", error: "osascript exit 1" };
                  }
                  if (args.request?.kind === "terminal") {
                    return { ok: true, opened: true, copied: false, scope: "direct", mode: "terminal-window", verifiedResumeCmd: "codex resume codex_ui_2", message: "새 터미널에 재개 명령을 전달했습니다 (codex resume codex_ui_2)" };
                  }
                  return { ok: true, opened: true, copied: false, scope: args.request?.openScope || "direct", mode: "mock", message: "원본 열기 확인됨" };
                }
                if (cmd === "dispatch_dashboard_notification") {
                  window.__dispatchedAlerts.push(args.alert);
                  return true;
                }
                return {};
              },
            },
            event: {
              listen: async () => () => {},
            },
          };
        `,
      },
      sessionId,
    );

    await send("Page.navigate", { url }, sessionId);

    // Wait for dashboard workbench + request card to render
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (document.querySelector("#workbench article.req-block")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for dashboard card"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);

    // 1. Verify sidebar structure: PanelTop 44px button, NO Case History / workspace toggle in sidebar
    const sidebarChecks = await evaluate(`({
      hash: location.hash,
      hasPanelTop: Boolean(document.querySelector("#nav-item-dashboard svg.lucide-panel-top")),
      dashBtnHeight: Math.round(document.querySelector("#nav-item-dashboard").getBoundingClientRect().height),
      dashCurrent: document.querySelector("#nav-item-dashboard").getAttribute("aria-current"),
      sidebarText: document.querySelector("#pane-sidebar").textContent,
      cardRadius: getComputedStyle(document.querySelector("article.req-block")).borderRadius,
    })`);
    assert.equal(sidebarChecks.hash, "#dashboard");
    assert.equal(sidebarChecks.hasPanelTop, true);
    assert.equal(sidebarChecks.dashBtnHeight, 44);
    assert.equal(sidebarChecks.dashCurrent, "page");
    assert.equal(sidebarChecks.cardRadius, "8px");
    assert.equal(sidebarChecks.sidebarText.includes("사건 기록"), false);

    // P2-8: Provider error diagnostic banner distinguishes collector errors from empty lists
    const diagText = await evaluate(`document.querySelector("#dashboard-provider-diagnostics")?.textContent || ""`);
    assert.match(diagText, /Codex DB schema mismatch test diagnostic/);

    // 2. Verify independent sidebar group toggle
    await evaluate(`document.querySelector("#sidebar-toggle-active").click()`);
    const collapsed = await evaluate(`document.querySelector("#sidebar-toggle-active").getAttribute("aria-expanded")`);
    assert.equal(collapsed, "false");
    await evaluate(`document.querySelector("#sidebar-toggle-active").click()`);

    // 3. Verify 3-way click separation:
    // (a) Clicking session row selects session & updates inspector WITHOUT leaving dashboard
    await evaluate(`document.querySelector('[data-session-id="orca:os_2"]').click()`);
    const afterSessionClick = await evaluate(`({
      hash: location.hash,
      inspTitle: document.querySelector("#inspector-session-title").textContent,
      hasReplyInput: Boolean(document.querySelector('#pane-inspector textarea, #pane-inspector button[data-approve]')),
    })`);
    assert.equal(afterSessionClick.hash, "#dashboard");
    assert.match(afterSessionClick.inspTitle, /JPEG 85%/);
    assert.equal(afterSessionClick.hasReplyInput, false);

    // (b) Clicking preview toggle unfolds mini swimlane board
    await evaluate(`document.querySelector('[data-toggle-prev]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector(".req-preview .mini-board"))`), true);

    // (c) Clicking empty space on card opens Request Detail with back button, breadcrumb, flow board & detached lane
    await evaluate(`document.querySelector("article.req-block").click()`);
    const detailChecks = await evaluate(`({
      hash: location.hash,
      hasBack: Boolean(document.querySelector("#btn-back-dashboard")),
      crumb: document.querySelector(".detail-crumb")?.textContent || "",
      hasDetached: Boolean(document.querySelector(".f-lane--detached")),
      cursorBadge: document.querySelector("#wsScroll").textContent.includes("결정 대기를 확인할 수 없음") || document.querySelector("#wsScroll").textContent.includes("관련 추정"),
    })`);
    assert.ok(detailChecks.hash.startsWith("#dashboard/req/"));
    assert.equal(detailChecks.hasBack, true);
    assert.match(detailChecks.crumb, /대시보드/);
    assert.equal(detailChecks.hasDetached, true);
    assert.equal(detailChecks.cursorBadge, true);

    // Open original source link triggers Tauri command and shows honest localized wording for terminal dispatch (B-3)
    await evaluate(`document.querySelector('[data-pick-ev="orca:os_2"]').click()`);
    await evaluate(`document.querySelector("#inspector-link-open-source").click()`);
    await new Promise((r) => setTimeout(r, 80));
    const openedState = await evaluate(`({
      len: window.__openedSources.length,
      toast: document.querySelector("#dashToast")?.textContent || "",
    })`);
    assert.equal(openedState.len, 1);
    assert.match(openedState.toast, /Sent resume command|재개 명령을 전달했습니다|再開コマンドを送信しました/);

    // P1-5: When open_dashboard_source fails, UI shows honest error toast and does NOT copy unverified resumeCmd!
    await evaluate(`window.__failNextOpen = true; document.querySelector("#inspector-link-open-source").click()`);
    await new Promise((r) => setTimeout(r, 80));
    const failOpenState = await evaluate(`({
      toast: document.querySelector("#dashToast")?.textContent || "",
      clipCount: window.__clipboardWrites.length,
    })`);
    assert.match(failOpenState.toast, /osascript exit 1/);
    assert.equal(failOpenState.clipCount, 0);

    // P2-9: Expired/missing request ID shows explicit not-found state with back button (no substitution!)
    await evaluate(`location.hash = "#dashboard/req/req-expired-999"`);
    await new Promise((r) => setTimeout(r, 80));
    const expiredChecks = await evaluate(`({
      hash: location.hash,
      hasNotFound: Boolean(document.querySelector("#detail-not-found")),
      hasBackBtn: Boolean(document.querySelector("#btn-not-found-back")),
      body: document.querySelector("#wsScroll")?.textContent || "",
    })`);
    assert.equal(expiredChecks.hash, "#dashboard/req/req-expired-999");
    assert.equal(expiredChecks.hasNotFound, true);
    assert.equal(expiredChecks.hasBackBtn, true);
    assert.equal(expiredChecks.body.includes("Multi-bot PDF streaming improvement"), false);

    // Back button from not-found returns to dashboard
    await evaluate(`document.querySelector("#btn-not-found-back").click()`);
    assert.equal(await evaluate(`location.hash`), "#dashboard");

    // 4. Narrow window (700px) drawer behavior + dark/light theme toggle
    await send("Emulation.setDeviceMetricsOverride", { width: 700, height: 840, deviceScaleFactor: 1, mobile: false }, sessionId);
    await evaluate(`window.dispatchEvent(new Event("resize"))`);
    await evaluate(`document.querySelector("#btn-toggle-theme").click()`);
    const themeAfter = await evaluate(`document.documentElement.dataset.theme`);
    assert.ok(themeAfter === "light" || themeAfter === "dark");

    // 5. Case History regression: clicking topbar '사건 기록' opens #cases with seeded run & clean buildReport
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false }, sessionId);
    await evaluate(`document.querySelector("#btn-open-cases").click()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.body.textContent.includes("Regression Case History Run")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for Case History list"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    assert.equal(await evaluate(`location.hash`), "#cases");
    assert.equal(await evaluate(`document.documentElement.classList.contains("is-dashboard")`), false);

    // Open case detail & verify buildReport HTML has zero dashboard data contamination
    await evaluate(`location.hash = "#case/${runUuid}"`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelector(".case-detail")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for Case Detail"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    const reportHtml = await evaluate(`(async () => {
      const run = files.runs.find((r) => r.id === ${JSON.stringify(runUuid)});
      const exhibits = timeline(run);
      return await buildReport(run, exhibits, new Set(exhibits.map((e) => e.item.id)), "width");
    })()`);
    assert.match(reportHtml, /Regression Case History Run/);
    assert.equal(reportHtml.includes("Multi-bot PDF streaming improvement"), false);
    assert.equal(reportHtml.includes("JPEG 85%"), false);

    // Return to dashboard via appbar tab
    await evaluate(`document.querySelector("#dashboard-tab").click()`);
    assert.equal(await evaluate(`location.hash`), "#dashboard");

    // P2-9: Leaving dashboard for #cases keeps background alert polling active!
    await evaluate(`document.querySelector("#btn-open-cases").click()`);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await evaluate(`location.hash`), "#cases");
    const alertsBeforeBg = await evaluate(`window.__dispatchedAlerts.length`);
    // Transition worker A to failed while user is on #cases; trigger background refresh/poll
    workerAStatus = "failed";
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await new Promise((r) => setTimeout(r, 150));
    const alertsAfterBg = await evaluate(`window.__dispatchedAlerts`);
    assert.equal(alertsAfterBg.length, alertsBeforeBg + 1, "Alert must dispatch while viewing Case History");
    assert.equal(alertsAfterBg[alertsAfterBg.length - 1].category, "failure_or_stalled");
    assert.equal(alertsAfterBg[alertsAfterBg.length - 1].title, "Alibai");

    // P2-9: Fresh navigation directly to #dashboard/req/<id>?sel=<sid> BEFORE first snapshot preserves detail URL!
    await send("Page.navigate", { url: `${url}#dashboard/req/req-item-ui-item-0001?sel=orca%3Aos_2` }, sessionId);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (document.querySelector("#detail-title")?.textContent?.includes("Multi-bot PDF streaming improvement")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for preserved detail view"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    const preservedDetail = await evaluate(`({
      hash: location.hash,
      inspTitle: document.querySelector("#inspector-session-title")?.textContent || "",
      inspSummary: document.querySelector("#inspector-session-summary")?.textContent || "",
    })`);
    assert.match(preservedDetail.hash, /^#dashboard\/req\/req-item-ui-item-0001/);
    assert.match(preservedDetail.inspTitle, /Compression decision/);
    assert.match(preservedDetail.inspSummary, /JPEG 85%/);

    // B-1 UI: Navigating via standalone alias URL (#dashboard/req/req-codex-codex_ui_2?sel=codex:codex_ui_2)
    // still resolves to the Orca-wrapped request and session seamlessly!
    await send("Page.navigate", { url: `${url}#dashboard/req/req-codex-codex_ui_2?sel=codex%3Acodex_ui_2` }, sessionId);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (document.querySelector("#detail-title")?.textContent?.includes("Multi-bot PDF streaming improvement")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for alias-resolved detail view"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    const aliasResolved = await evaluate(`({
      inspTitle: document.querySelector("#inspector-session-title")?.textContent || "",
      inspSummary: document.querySelector("#inspector-session-summary")?.textContent || "",
    })`);
    assert.match(aliasResolved.inspTitle, /Compression decision/);
    assert.match(aliasResolved.inspSummary, /JPEG 85%/);

    // Fix 2 UI: Detach `cursor:cur_ui_1` -> Orca wrapper arrives (`orca:os_alias_cur`) ->
    // re-merge via UI using newId -> collapses into 1 card -> reset via UI!
    await evaluate(`location.hash = "#dashboard"`);
    await new Promise((r) => setTimeout(r, 100));
    await evaluate(`document.querySelector('[data-session-id="cursor:cur_ui_1"]').click()`);
    await evaluate(`document.querySelector("#btn-detach-session").click()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelectorAll("#workbench article.req-block").length === 2) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for 2 cards after detach"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    aliasWrapperArrived = true;
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelector('[data-session-id="orca:os_alias_cur"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for Orca wrapper session"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    assert.equal(await evaluate(`document.querySelectorAll("#workbench article.req-block").length`), 2);
    await evaluate(`document.querySelector('[data-session-id="orca:os_alias_cur"]').click()`);
    await evaluate(`document.querySelector("#btn-merge-other").click()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelectorAll("#workbench article.req-block").length === 1) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for 1 merged card after alias re-merge"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    // Reset manual override via UI button
    await evaluate(`document.querySelector('[data-session-id="orca:os_alias_cur"]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector("#btn-reset-override"))`), true);
    await evaluate(`document.querySelector("#btn-reset-override").click()`);
    await new Promise((r) => setTimeout(r, 120));

    // P2 Fix 1 + Fix 2 UI: Merge standalone Source A (`orca:w_flap_ui` wrapping `codex:c_flap_ui`)
    // into standalone Target B (`codex:standalone_target_b`) -> BOTH sessions remain visible in Target B DOM ->
    // wrapper disappears (`codex:c_flap_ui` only) -> still in Target B with #btn-reset-override visible ->
    // click #btn-reset-override -> wrapper returns -> merge does NOT resurrect!
    standaloneFlapActive = true;
    standaloneFlapWrapperVisible = true;
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelector('[data-session-id="orca:w_flap_ui"]') && document.querySelector('[data-session-id="codex:standalone_target_b"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for standalone A & B"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    await evaluate(`document.querySelector('[data-session-id="orca:w_flap_ui"]').click()`);
    await evaluate(`
      const sel = document.querySelector("#select-merge-target");
      const targetOpt = [...sel.options].find((o) => o.textContent.includes("Standalone Target B"));
      sel.value = targetOpt.value;
      document.querySelector("#btn-merge-other").click();
    `);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const cardB = [...document.querySelectorAll("#workbench article.req-block")].find((c) => c.textContent.includes("Standalone Target B"));
          if (cardB && cardB.querySelector('[data-session-id="codex:standalone_target_b"]') && cardB.querySelector('[data-session-id="orca:w_flap_ui"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for BOTH standalone sessions in Target B card"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    // Select merged source in Target B and verify Reset button appears
    await evaluate(`document.querySelector('[data-session-id="orca:w_flap_ui"]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector("#btn-reset-override"))`), true);

    // Wrapper disappears (`codex:c_flap_ui` only): still merged inside Target B AND Reset button remains visible!
    standaloneFlapWrapperVisible = false;
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const cardB = [...document.querySelectorAll("#workbench article.req-block")].find((c) => c.textContent.includes("Standalone Target B"));
          if (cardB && cardB.querySelector('[data-session-id="codex:c_flap_ui"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for codex:c_flap_ui to stay merged in Target B when wrapper disappeared"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    await evaluate(`document.querySelector('[data-session-id="codex:c_flap_ui"]').click()`);
    assert.equal(await evaluate(`Boolean(document.querySelector("#btn-reset-override"))`), true, "Reset button must remain visible when wrapper disappears");

    // Click Reset while wrapper is absent -> separates into its own card
    await evaluate(`document.querySelector("#btn-reset-override").click()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const cardB = [...document.querySelectorAll("#workbench article.req-block")].find((c) => c.textContent.includes("Standalone Target B"));
          if (cardB && !cardB.querySelector('[data-session-id="codex:c_flap_ui"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for codex:c_flap_ui to separate on reset"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);

    // Wrapper returns -> merge MUST NOT resurrect!
    standaloneFlapWrapperVisible = true;
    await evaluate(`window.AlibaiDashboard.refresh()`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelector('[data-session-id="orca:w_flap_ui"]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for returned wrapper"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    const resurrected = await evaluate(`(() => {
      const cardB = [...document.querySelectorAll("#workbench article.req-block")].find((c) => c.textContent.includes("Standalone Target B"));
      return Boolean(cardB && cardB.querySelector('[data-session-id="orca:w_flap_ui"]'));
    })()`);
    assert.equal(resurrected, false, "Reset merge must NOT resurrect in UI when wrapper returns");

    // Fix 1 UI: Settings -> Agents shows strictly Read-Only integration & limits section with ZERO hook write toggles
    await evaluate(`window.AlibaiDesktopUI.openSettings("agents")`);
    await evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.querySelector('[data-st-dashboard-readonly]')) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for read-only integration section"));
          setTimeout(tick, 50);
        };
        tick();
      })
    `);
    const roUi = await evaluate(`({
      toggleCount: document.querySelectorAll('[data-st-hook-toggle]').length,
      providerCount: document.querySelectorAll('[data-st-dashboard-provider]').length,
      text: document.querySelector('[data-st-dashboard-readonly]')?.textContent || "",
      hasSkillsApply: Boolean(document.querySelector('[data-st-agents-apply]')),
    })`);
    assert.equal(roUi.toggleCount, 0, "Hook write toggles must be completely removed");
    assert.equal(roUi.providerCount, 5);
    assert.match(roUi.text, /waitingOnApproval/);
    assert.match(roUi.text, /run_command/);
    assert.match(roUi.text, /결정 대기를 확인할 수 없음/);
    assert.match(roUi.text, /Cowork VM/);
    assert.equal(roUi.hasSkillsApply, true, "Existing agent skills UI must remain intact");
  },
);

test(
  "macOS overlay titlebar inset, drag-region separation, fullscreen toggle, Case History round-trip, and strict non-macOS/web/Pages isolation",
  { skip: !chromium || process.platform === "win32", timeout: 45000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "alibai-titlebar-ui-"));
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
      title: "Overlay Titlebar Regression Case",
      platform: "web",
      createdAt: "2026-12-26T02:00:00.000Z",
      endedAt: "2026-12-26T02:05:00.000Z",
      verdict: "pass",
      summary: "All checks hold.",
      git: { baseSha: "a".repeat(40), branch: "main", headSha: "b".repeat(40), dirty: false },
      project: { name: "titlebar-test-repo", commonDir: join(root, "repo/.git"), worktree: join(root, "repo") },
      steps: [],
      checks: Array.from({ length: 8 }, (_, idx) => ({
        id: randomUUID(),
        target: `titlebar.layout.${idx}`,
        input: { platform: "macos", idx },
        before: { rows: 2 },
        after: { rows: 1 },
        result: "pass",
      })),
    });

    const nowIso = new Date().toISOString();
    const desktopSessionToken = randomBytes(32).toString("hex");
    const dashboardService = new DashboardService({
      env: { ...process.env, ALIBAI_DATA_DIR: dataDir },
      homeDir: fakeHome,
      cacheTtlMs: 0,
      collectors: [
        async () => ({
          app: "claude",
          detected: true,
          readMode: "ro",
          durationMs: 1,
          sessions: [
            {
              id: "claude:tb_1",
              app: "claude",
              surface: "cli",
              nativeId: "tb_1",
              title: "Single-row macOS overlay titlebar",
              role: "Claude Code",
              nowWork: "Verifying traffic light alignment",
              detailSummary: "Verifying single-row titlebar chrome.",
              status: "running",
              repo: "titlebar-test-repo",
              repoKey: "titlebar-test-repo",
              branch: "fix/macos-overlay-titlebar",
              createdAt: nowIso,
              updatedAt: nowIso,
              evidence: "claude:tb_1",
            },
          ],
        }),
      ],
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

    // Helper to open an isolated tab with a chosen runtime mode
    async function openWithMode(modeConfig) {
      const conn = await connectChromium(t, root);
      if (modeConfig.tauri) {
        await conn.send(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: `
              window.__tauriListeners = {};
              window.__invokedWindowChrome = [];
              window.__emitTauriEvent = (name, payload) => {
                for (const cb of (window.__tauriListeners[name] || [])) cb({ payload });
              };
              window.__TAURI__ = {
                core: {
                  invoke: async (cmd) => {
                    if (cmd === "start_window_dragging" || cmd === "toggle_window_maximize") {
                      window.__invokedWindowChrome.push(cmd);
                      return null;
                    }
                    if (cmd === "get_desktop_state") {
                      return {
                        appVersion: "0.2.2",
                        platform: ${JSON.stringify(modeConfig.platform)},
                        macosOverlayTitlebar: ${JSON.stringify(modeConfig.macosOverlayTitlebar)},
                        isFullscreen: ${JSON.stringify(Boolean(modeConfig.isFullscreen))},
                        desktopSessionToken: ${JSON.stringify(desktopSessionToken)},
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
                    if (cmd === "get_cli_status") return { status: "not_installed", requiresAdmin: false, isAdminUser: true };
                    if (cmd === "get_updater_status") return { phase: "idle", currentVersion: "0.2.2" };
                    if (cmd === "get_cli_updater_status") return { phase: "idle", currentCliVersion: "0.10.0" };
                    return null;
                  },
                },
                event: {
                  listen: async (name, cb) => {
                    (window.__tauriListeners[name] ||= []).push(cb);
                    return () => {};
                  },
                },
              };
            `,
          },
          conn.sessionId,
        );
      }
      await conn.send("Page.navigate", { url: modeConfig.url || url }, conn.sessionId);
      return conn;
    }

    // 1. macOS Tauri desktop app
    const mac = await openWithMode({ tauri: true, platform: "macos", macosOverlayTitlebar: true, isFullscreen: false });
    await mac.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 8000;
        const tick = () => {
          if (document.querySelector("#workbench #app-titlebar") && document.documentElement.dataset.macosOverlayTitlebar === "true") {
            return resolve(true);
          }
          if (Date.now() > deadline) return reject(new Error("Timed out waiting for macOS dashboard titlebar"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);

    const macDash = await mac.evaluate(`(() => {
      const tb = document.querySelector("#app-titlebar");
      const spacer = document.querySelector("#titlebar-drag-spacer");
      const brand = document.querySelector("#btn-brand-home");
      const sidebarBtn = document.querySelector("#btn-toggle-sidebar");
      const casesBtn = document.querySelector("#btn-open-cases");
      const themeBtn = document.querySelector("#btn-toggle-theme");
      const settingsBtn = document.querySelector("#btn-open-settings");
      const inspBtn = document.querySelector("#btn-toggle-inspector");
      const controls = [brand, sidebarBtn, casesBtn, themeBtn, settingsBtn, inspBtn];
      const tbRect = tb.getBoundingClientRect();
      return {
        platform: document.documentElement.dataset.desktopPlatform,
        overlay: document.documentElement.dataset.macosOverlayTitlebar,
        fullscreen: document.documentElement.dataset.windowFullscreen,
        fakeTrafficLights: document.querySelectorAll(".traffic-lights").length,
        height: Math.round(tbRect.height),
        paddingLeft: getComputedStyle(tb).paddingLeft,
        brandText: brand.textContent.trim(),
        brandHasSvg: Boolean(brand.querySelector("svg")),
        brandLeft: Math.round(brand.getBoundingClientRect().left),
        tbHasDrag: tb.getAttribute("data-alibai-drag-region"),
        spacerHasDrag: spacer.getAttribute("data-alibai-drag-region"),
        spacerWidth: Math.round(spacer.getBoundingClientRect().width),
        anyControlHasDrag: controls.some((c) => c.hasAttribute("data-alibai-drag-region") || c.hasAttribute("data-tauri-drag-region")),
        anyBuiltinTauriDrag: document.querySelectorAll("[data-tauri-drag-region]").length,
        allSameRow: controls.every((c) => {
          const r = c.getBoundingClientRect();
          return r.top >= tbRect.top && r.bottom <= tbRect.bottom && r.height <= 30;
        }),
      };
    })()`);

    assert.equal(macDash.platform, "macos");
    assert.equal(macDash.overlay, "true");
    assert.equal(macDash.fullscreen, "false");
    assert.equal(macDash.fakeTrafficLights, 0, "Must never render fake HTML traffic lights");
    assert.equal(macDash.height, 40, "Dashboard titlebar must be single-row 40px");
    assert.equal(macDash.paddingLeft, "78px", "macOS desktop must reserve native traffic-light inset");
    assert.equal(macDash.brandText, "alibai");
    assert.equal(macDash.brandHasSvg, false, "Wordmark only without duplicate brand icon");
    assert.ok(macDash.brandLeft >= 78, `Expected brand button left >= 78px, got ${macDash.brandLeft}`);
    assert.equal(macDash.tbHasDrag, "");
    assert.equal(macDash.spacerHasDrag, "");
    assert.ok(macDash.spacerWidth > 100, `Expected wide empty drag spacer, got ${macDash.spacerWidth}`);
    assert.equal(macDash.anyControlHasDrag, false, "Interactive titlebar controls must not carry drag attributes");
    assert.equal(macDash.anyBuiltinTauriDrag, 0, "Must not use unguarded builtin data-tauri-drag-region");
    assert.equal(macDash.allSameRow, true, "All titlebar controls must stay cleanly aligned on one 40px row");

    // Empty drag spacer invokes custom origin-guarded start_window_dragging & toggle_window_maximize;
    // interactive controls (including nested SVG/span) NEVER invoke them
    const dragIpcCheck = await mac.evaluate(`(() => {
      window.__invokedWindowChrome.length = 0;
      const spacer = document.querySelector("#titlebar-drag-spacer");
      spacer.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      spacer.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
      const afterSpacer = [...window.__invokedWindowChrome];

      const sidebarSvg = document.querySelector("#btn-toggle-sidebar svg");
      const brandSpan = document.querySelector("#btn-brand-home span");
      sidebarSvg.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      sidebarSvg.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
      brandSpan.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      return { afterSpacer, afterControls: [...window.__invokedWindowChrome] };
    })()`);
    assert.deepEqual(dragIpcCheck.afterSpacer, ["start_window_dragging", "toggle_window_maximize"]);
    assert.deepEqual(dragIpcCheck.afterControls, ["start_window_dragging", "toggle_window_maximize"]);

    // Interactive buttons in titlebar still work (dark <-> light theme, sidebar toggle, inspector toggle)
    await mac.evaluate(`document.querySelector("#btn-toggle-theme").click()`);
    const themeAfterToggle = await mac.evaluate(`({
      theme: document.documentElement.dataset.theme,
      height: Math.round(document.querySelector("#app-titlebar").getBoundingClientRect().height),
      paddingLeft: getComputedStyle(document.querySelector("#app-titlebar")).paddingLeft,
    })`);
    assert.ok(themeAfterToggle.theme === "light" || themeAfterToggle.theme === "dark");
    assert.equal(themeAfterToggle.height, 40);
    assert.equal(themeAfterToggle.paddingLeft, "78px");

    await mac.evaluate(`document.querySelector("#btn-toggle-sidebar").click()`);
    assert.equal(await mac.evaluate(`document.querySelector("#workbench").classList.contains("left-collapsed")`), true);
    await mac.evaluate(`document.querySelector("#btn-toggle-sidebar").click()`);
    assert.equal(await mac.evaluate(`document.querySelector("#workbench").classList.contains("left-collapsed")`), false);

    // Narrow window (640x840): keeps macOS traffic-light inset AND stays single-row 40px without overlap
    await mac.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 840, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    const macNarrow = await mac.evaluate(`(() => {
      const tb = document.querySelector("#app-titlebar");
      const spacer = document.querySelector("#titlebar-drag-spacer");
      const brand = document.querySelector("#btn-brand-home");
      const casesBtn = document.querySelector("#btn-open-cases");
      const inspBtn = document.querySelector("#btn-toggle-inspector");
      const tbRect = tb.getBoundingClientRect();
      return {
        height: Math.round(tbRect.height),
        paddingLeft: getComputedStyle(tb).paddingLeft,
        brandLeft: Math.round(brand.getBoundingClientRect().left),
        spacerWidth: Math.round(spacer.getBoundingClientRect().width),
        casesTop: Math.round(casesBtn.getBoundingClientRect().top),
        inspRight: Math.round(inspBtn.getBoundingClientRect().right),
        overflowX: tb.scrollWidth > tb.clientWidth,
      };
    })()`);
    assert.equal(macNarrow.height, 40);
    assert.equal(macNarrow.paddingLeft, "78px", "Narrow macOS window must preserve native traffic-light inset");
    assert.ok(macNarrow.brandLeft >= 78);
    assert.ok(macNarrow.spacerWidth >= 12);
    assert.ok(macNarrow.inspRight <= 640);
    assert.equal(macNarrow.overflowX, false);

    // Fullscreen enter -> removes left traffic-light inset; fullscreen exit -> restores 78px inset
    await mac.evaluate(`window.__emitTauriEvent("alibai://window-chrome-changed", { platform: "macos", macosOverlayTitlebar: true, isFullscreen: true })`);
    assert.equal(await mac.evaluate(`getComputedStyle(document.querySelector("#app-titlebar")).paddingLeft`), "14px");
    await mac.evaluate(`window.__emitTauriEvent("alibai://window-chrome-changed", { platform: "macos", macosOverlayTitlebar: true, isFullscreen: false })`);
    assert.equal(await mac.evaluate(`getComputedStyle(document.querySelector("#app-titlebar")).paddingLeft`), "78px");

    // Settings overlay clears traffic lights in both wide & narrow widths
    await mac.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    await mac.evaluate(`document.querySelector("#btn-open-settings").click()`);
    await mac.evaluate(`new Promise((r) => setTimeout(r, 120))`);
    const settingsWide = await mac.evaluate(`({
      sidebarPadTop: getComputedStyle(document.querySelector(".al-settings-sidebar")).paddingTop,
      sidebarDrag: document.querySelector(".al-settings-sidebar").getAttribute("data-alibai-drag-region"),
      topbarDrag: document.querySelector(".al-settings-topbar").getAttribute("data-alibai-drag-region"),
    })`);
    assert.equal(settingsWide.sidebarPadTop, "46px");
    assert.equal(settingsWide.sidebarDrag, "");
    assert.equal(settingsWide.topbarDrag, "");

    await mac.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 840, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    assert.equal(await mac.evaluate(`getComputedStyle(document.querySelector(".al-settings-topbar")).paddingLeft`), "78px");
    await mac.evaluate(`window.AlibaiDesktopUI.closeOverlay()`);

    // Case History (#cases) -> Test Targets (#targets/app) -> Case Detail (#case/<uuid>) -> Dashboard round-trip
    await mac.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 840, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    await mac.evaluate(`document.querySelector("#btn-open-cases").click()`);
    await mac.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (!document.documentElement.classList.contains("is-dashboard") && location.hash === "#cases") return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out navigating to #cases"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);
    const macCasesAppbar = await mac.evaluate(`(() => {
      const appbar = document.querySelector("header.appbar");
      const inner = document.querySelector(".appbar-inner");
      const logo = document.querySelector("header.appbar a.logo");
      return {
        appbarDrag: appbar.getAttribute("data-alibai-drag-region"),
        innerDrag: inner.getAttribute("data-alibai-drag-region"),
        logoHasDrag: logo.hasAttribute("data-alibai-drag-region"),
        logoLeft: Math.round(logo.getBoundingClientRect().left),
      };
    })()`);
    assert.equal(macCasesAppbar.appbarDrag, "");
    assert.equal(macCasesAppbar.innerDrag, "");
    assert.equal(macCasesAppbar.logoHasDrag, false);
    assert.ok(macCasesAppbar.logoLeft >= 78, `Expected .appbar logo left >= 78px on macOS at 720px width, got ${macCasesAppbar.logoLeft}`);

    // Case Detail (#case/<uuid>) — including P3 collapsed top-strip drag check at 640x480
    await mac.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    await mac.evaluate(`location.hash = ${JSON.stringify(`#case/${runUuid}`)}`);
    await mac.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.documentElement.classList.contains("is-case-detail") && document.querySelector(".case-header-top")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out navigating to case detail"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);
    const macCaseDetail = await mac.evaluate(`({
      mainPadTop: getComputedStyle(document.querySelector("main#app")).paddingTop,
      stripHeight: Math.round(document.querySelector(".macos-case-drag-strip").getBoundingClientRect().height),
      topRowDrag: document.querySelector(".case-header-top").getAttribute("data-alibai-drag-region"),
    })`);
    assert.equal(macCaseDetail.mainPadTop, "44px");
    assert.equal(macCaseDetail.stripHeight, 40);
    assert.equal(macCaseDetail.topRowDrag, "");

    // Scroll to fully collapsed state and verify (320, 5) & (210, 20) are draggable while interactive controls stay uncovered
    const collapsedCaseCheck = await mac.evaluate(`(async () => {
      window.scrollTo(0, 600);
      await new Promise((r) => setTimeout(r, 80));
      const summary = document.querySelector(".summary.case-sticky-header");
      const back = document.querySelector(".case-sticky-header a.case-back");
      const menu = document.querySelector(".case-sticky-header button.case-menu-trigger");
      const backRect = back.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const hitTopEdge = document.elementFromPoint(320, 5);
      const hitTopRow = document.elementFromPoint(210, 20);
      const hitBack = document.elementFromPoint(backRect.left + backRect.width / 2, backRect.top + backRect.height / 2);
      const hitMenu = document.elementFromPoint(menuRect.left + menuRect.width / 2, menuRect.top + menuRect.height / 2);

      window.__invokedWindowChrome.length = 0;
      hitTopEdge.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      hitTopEdge.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
      hitTopRow.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      const invokedOnDragZones = [...window.__invokedWindowChrome];

      hitBack.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      hitMenu.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      const invokedAfterButtons = [...window.__invokedWindowChrome];

      return {
        isCollapsed: summary.classList.contains("is-collapsed"),
        topEdgeDragAttr: hitTopEdge?.getAttribute("data-alibai-drag-region"),
        topRowDragAttr: hitTopRow?.getAttribute("data-alibai-drag-region"),
        backLeft: Math.round(backRect.left),
        backCovered: !back.contains(hitBack),
        menuCovered: !menu.contains(hitMenu),
        invokedOnDragZones,
        invokedAfterButtons,
      };
    })()`);
    assert.equal(collapsedCaseCheck.isCollapsed, true, "Case Detail header must reach collapsed state at 640x480");
    assert.equal(collapsedCaseCheck.topEdgeDragAttr, "", "Collapsed top strip (320, 5) must be a drag region");
    assert.equal(collapsedCaseCheck.topRowDragAttr, "", "Collapsed header row (210, 20) must be a drag region");
    assert.ok(collapsedCaseCheck.backLeft >= 78, `Collapsed back link left must be >= 78px, got ${collapsedCaseCheck.backLeft}`);
    assert.equal(collapsedCaseCheck.backCovered, false, "Collapsed back link must not be covered by any drag overlay");
    assert.equal(collapsedCaseCheck.menuCovered, false, "Collapsed menu button must not be covered by any drag overlay");
    assert.deepEqual(collapsedCaseCheck.invokedOnDragZones, [
      "start_window_dragging",
      "toggle_window_maximize",
      "start_window_dragging",
    ]);
    assert.deepEqual(collapsedCaseCheck.invokedAfterButtons, collapsedCaseCheck.invokedOnDragZones);

    // Back link click works cleanly from collapsed Case Detail
    await mac.evaluate(`document.querySelector(".case-sticky-header a.case-back").click()`);
    await mac.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (!document.documentElement.classList.contains("is-case-detail")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out returning from collapsed case detail"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);

    // Return to Dashboard
    await mac.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false }, mac.sessionId);
    await mac.evaluate(`location.hash = "#dashboard"`);
    await mac.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.documentElement.classList.contains("is-dashboard") && document.querySelector("#app-titlebar")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out returning to dashboard"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);
    assert.equal(await mac.evaluate(`getComputedStyle(document.querySelector("#app-titlebar")).paddingLeft`), "78px");

    // 2. Non-macOS Desktop (Windows & Linux) -> ZERO macOS traffic-light inset!
    for (const nonMacPlatform of ["windows", "linux"]) {
      const nonMac = await openWithMode({
        tauri: true,
        platform: nonMacPlatform,
        macosOverlayTitlebar: false,
        isFullscreen: false,
      });
      await nonMac.evaluate(`
        new Promise((resolve, reject) => {
          const deadline = Date.now() + 8000;
          const tick = () => {
            if (document.querySelector("#workbench #app-titlebar") && document.documentElement.dataset.desktopPlatform === ${JSON.stringify(nonMacPlatform)}) {
              return resolve(true);
            }
            if (Date.now() > deadline) return reject(new Error("Timed out waiting for non-macOS dashboard"));
            setTimeout(tick, 40);
          };
          tick();
        })
      `);
      assert.equal(await nonMac.evaluate(`document.documentElement.dataset.macosOverlayTitlebar`), undefined);
      assert.equal(await nonMac.evaluate(`getComputedStyle(document.querySelector("#app-titlebar")).paddingLeft`), "14px");

      await nonMac.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 840, deviceScaleFactor: 1, mobile: false }, nonMac.sessionId);
      await nonMac.evaluate(`document.querySelector("#btn-open-cases").click()`);
      await nonMac.evaluate(`new Promise((r) => setTimeout(r, 120))`);
      assert.equal(
        await nonMac.evaluate(`getComputedStyle(document.querySelector(".appbar-inner")).paddingLeft`),
        "16px",
        `${nonMacPlatform} .appbar-inner must have zero macOS traffic-light inset`,
      );
    }

    // 3. Web browser mode (no __TAURI__, e.g. `alibai open --browser`) -> ZERO macOS inset even on macOS host!
    const browserConn = await openWithMode({ tauri: false });
    await browserConn.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 840, deviceScaleFactor: 1, mobile: false }, browserConn.sessionId);
    await browserConn.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const inner = document.querySelector(".appbar-inner");
          if (document.readyState === "complete" && inner && getComputedStyle(inner).minHeight === "56px") return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out loading browser viewer"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);
    assert.equal(await browserConn.evaluate(`document.documentElement.dataset.macosOverlayTitlebar`), undefined);
    assert.equal(
      await browserConn.evaluate(`getComputedStyle(document.querySelector(".appbar-inner")).paddingLeft`),
      "16px",
      "Web browser mode must never apply macOS traffic-light inset",
    );

    // 4. GitHub Pages static demo (built via buildPages into temp dir) -> ZERO macOS inset!
    const pagesSrc = join(root, "pages-src");
    await mkdir(pagesSrc, { recursive: true });
    await Promise.all([
      cp(join(__dirname, "..", "viewer"), join(pagesSrc, "viewer"), { recursive: true }),
      cp(join(__dirname, "..", "examples"), join(pagesSrc, "examples"), { recursive: true }),
    ]);
    const pagesOut = await buildPages(pagesSrc);
    const pagesConn = await connectChromium(t, root);
    const pagesUrl = `file://${join(pagesOut, "index.html")}`;
    await pagesConn.send("Emulation.setDeviceMetricsOverride", { width: 720, height: 840, deviceScaleFactor: 1, mobile: false }, pagesConn.sessionId);
    await pagesConn.send("Page.navigate", { url: pagesUrl }, pagesConn.sessionId);
    await pagesConn.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          const inner = document.querySelector(".appbar-inner");
          if (document.readyState === "complete" && inner && getComputedStyle(inner).minHeight === "56px") return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out loading Pages demo"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);
    assert.equal(await pagesConn.evaluate(`document.documentElement.dataset.runsUrl`), "./runs.json");
    assert.equal(await pagesConn.evaluate(`document.documentElement.dataset.macosOverlayTitlebar`), undefined);
    assert.equal(
      await pagesConn.evaluate(`getComputedStyle(document.querySelector(".appbar-inner")).paddingLeft`),
      "16px",
      "GitHub Pages static demo must never apply macOS traffic-light inset",
    );

    // 5. Startup splash screen (desktop/frontend/index.html): 40px drag strip & 48px top padding ONLY under html.is-macos-overlay
    const splashUrl = `file://${join(__dirname, "..", "desktop", "frontend", "index.html")}`;
    const splashConn = await connectChromium(t, root);
    await splashConn.send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false }, splashConn.sessionId);
    await splashConn.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `
          window.__splashInvokes = [];
          window.__TAURI__ = {
            core: {
              invoke: async (cmd) => {
                window.__splashInvokes.push(cmd);
                if (cmd === "get_startup_state") return { status: "failed", attempt: 1, message: "Synthetic test error" };
                return null;
              },
            },
            event: { listen: async () => () => {} },
          };
        `,
      },
      splashConn.sessionId,
    );
    await splashConn.send("Page.navigate", { url: splashUrl }, splashConn.sessionId);
    await splashConn.evaluate(`
      new Promise((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
          if (document.readyState === "complete" && document.querySelector("#retry-btn")) return resolve(true);
          if (Date.now() > deadline) return reject(new Error("Timed out loading startup splash"));
          setTimeout(tick, 40);
        };
        tick();
      })
    `);

    // 5a. Windows/Linux (no is-macos-overlay class): original 24px padding-top, 40px drag strip hidden, zero drag IPC
    const splashNonMac = await splashConn.evaluate(`(() => {
      const dragStrip = document.querySelector(".titlebar-drag");
      const topHit = document.elementFromPoint(320, 10);
      window.__splashInvokes.length = 0;
      topHit.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      topHit.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
      return {
        hasClass: document.documentElement.classList.contains("is-macos-overlay"),
        bodyPaddingTop: getComputedStyle(document.body).paddingTop,
        stripDisplay: getComputedStyle(dragStrip).display,
        topHitIsStrip: topHit === dragStrip,
        invokes: [...window.__splashInvokes],
      };
    })()`);
    assert.equal(splashNonMac.hasClass, false);
    assert.equal(splashNonMac.bodyPaddingTop, "24px", "Windows/Linux splash must keep original 24px padding-top");
    assert.equal(splashNonMac.stripDisplay, "none", "Windows/Linux splash must hide 40px overlay drag strip");
    assert.equal(splashNonMac.topHitIsStrip, false);
    assert.deepEqual(splashNonMac.invokes, [], "Windows/Linux splash must not intercept clicks as macOS overlay drag");

    // 5b. macOS Overlay (html.is-macos-overlay applied): 48px padding-top, 40px drag strip active, Retry/Quit not intercepted
    const splashMac = await splashConn.evaluate(`(() => {
      document.documentElement.classList.add("is-macos-overlay");
      const dragStrip = document.querySelector(".titlebar-drag");
      const retryBtn = document.querySelector("#retry-btn");
      const topHit = document.elementFromPoint(320, 10);
      window.__splashInvokes.length = 0;
      topHit.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      topHit.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, button: 0, detail: 2 }));
      const afterStrip = [...window.__splashInvokes];
      retryBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, detail: 1 }));
      return {
        bodyPaddingTop: getComputedStyle(document.body).paddingTop,
        stripDisplay: getComputedStyle(dragStrip).display,
        stripHeight: Math.round(dragStrip.getBoundingClientRect().height),
        topHitIsStrip: topHit === dragStrip,
        afterStrip,
        afterRetry: [...window.__splashInvokes],
      };
    })()`);
    assert.equal(splashMac.bodyPaddingTop, "48px");
    assert.equal(splashMac.stripDisplay, "block");
    assert.equal(splashMac.stripHeight, 40);
    assert.equal(splashMac.topHitIsStrip, true);
    assert.deepEqual(splashMac.afterStrip, ["start_window_dragging", "toggle_window_maximize"]);
    assert.deepEqual(splashMac.afterRetry, ["start_window_dragging", "toggle_window_maximize"]);
  },
);
