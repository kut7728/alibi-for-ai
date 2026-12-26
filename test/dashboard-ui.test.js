const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdir, mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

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
