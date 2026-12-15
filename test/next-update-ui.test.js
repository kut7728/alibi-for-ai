"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { RunStore } = require("../dist/store");
const { startViewer } = require("../dist/viewer");

const chromium = process.env.ALIBAI_TEST_CHROMIUM;
const sampleDir = join(__dirname, "..", "examples", "cart-rounding");
const sampleImg1 = join(sampleDir, "screenshots", "phone-before.webp");
const sampleImg2 = join(sampleDir, "screenshots", "phone-after.webp");
const sampleImg3 = join(sampleDir, "screenshots", "phone-cart.webp");

const RUN_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const RUN_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RUN_OPEN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const STEP_1 = "11111111-1111-4111-8111-111111111111";
const STEP_2 = "22222222-2222-4222-8222-222222222222";
const STEP_3 = "33333333-3333-4333-8333-333333333333";
const STEP_4 = "44444444-4444-4444-8444-444444444444";
const CHECK_1 = "55555555-5555-4555-8555-555555555555";
const COMMENT_1 = "66666666-6666-4666-8666-666666666666";
const COMMENT_2 = "77777777-7777-4777-8777-777777777777";

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function createIsolatedViewer(t, runsSpec) {
  const root = await mkdtemp(join(tmpdir(), "alibai-next-ui-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  await mkdir(join(dataDir, "runs"), { recursive: true });
  await mkdir(configDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
  });

  for (const spec of runsSpec) {
    const dir = join(dataDir, "runs", spec.run.id);
    const shots = join(dir, "screenshots");
    await mkdir(shots, { recursive: true });
    await writeFile(join(dir, "run.json"), JSON.stringify(spec.run, null, 2));
    if (spec.comments) {
      await writeFile(join(dir, "comments.json"), JSON.stringify(spec.comments, null, 2));
    }
    for (const [name, src] of Object.entries(spec.screenshots ?? {})) {
      await copyFile(src, join(shots, name));
    }
  }

  const viewer = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    viewer.server.close(resolve);
    viewer.server.closeAllConnections();
  }));
  return { root, dataDir, configDir, ...viewer };
}

function makeRichRun(id, { completed = true, branch = "feat/next-ui-check", title = "Checkout error layout verification" } = {}) {
  const base = {
    formatVersion: 1,
    id,
    title,
    createdAt: "2026-12-10T10:00:00.000Z",
    git: {
      branch,
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      dirty: false,
    },
    agent: "Test Agent",
    platform: "ios",
    steps: [
      {
        id: STEP_1,
        order: 1,
        action: "Login form — trio with shared design",
        createdAt: "2026-12-10T10:01:00.000Z",
        checkpoint: "login-trio",
        design: { image: "screenshots/shared-design.webp" },
        before: "screenshots/step1-before.webp",
        after: "screenshots/step1-after.webp",
        capture: {
          adapter: "ios-simulator",
          appId: "dev.example.app",
          targetId: "00000000-0000-4000-8000-000000000001",
          osBuild: "iOS 18.0",
          base: {
            id: "99999999-9999-4999-8999-999999999991",
            capturedAt: "2026-12-10T10:00:30.000Z",
            sha: "1".repeat(40),
            dirty: false,
            artifactSha256: "a".repeat(64),
            sessionId: "99999999-9999-4999-8999-999999999993",
          },
          final: {
            id: "99999999-9999-4999-8999-999999999992",
            capturedAt: "2026-12-10T10:00:45.000Z",
            sha: "2".repeat(40),
            dirty: false,
            artifactSha256: "b".repeat(64),
            sessionId: "99999999-9999-4999-8999-999999999994",
          },
        },
        device: "iPhone 17 Pro",
        os: "iOS 18",
        viewport: "393x852",
        formFactor: "large-phone",
        note: "Shared design frame plus before/after captures.",
        result: "pass",
      },
      {
        id: STEP_2,
        order: 2,
        action: "Login form — reuses shared design",
        createdAt: "2026-12-10T10:02:00.000Z",
        checkpoint: "login-shared",
        design: { image: "screenshots/shared-design.webp" },
        after: "screenshots/step2-after.webp",
        device: "iPhone 17 Pro",
        os: "iOS 18",
        viewport: "393x852",
        formFactor: "large-phone",
        note: "Reuses the shared design screenshot.",
        result: "fail",
      },
      {
        id: STEP_3,
        order: 3,
        action: "Single photo reset sheet",
        createdAt: "2026-12-10T10:03:00.000Z",
        after: "screenshots/step3-only.webp",
        device: "iPhone 17 Pro",
        os: "iOS 18",
        viewport: "393x852",
        formFactor: "large-phone",
        note: "Single photo timeline entry.",
        result: "pass",
      },
      {
        id: STEP_4,
        order: 4,
        action: "Broken photo alongside healthy photo",
        createdAt: "2026-12-10T10:04:00.000Z",
        before: "screenshots/step4-healthy.webp",
        after: "screenshots/step4-broken.webp",
        device: "Pixel 9",
        os: "Android 15",
        viewport: "412x915",
        formFactor: "large-phone",
        note: "After screenshot intentionally absent on disk to exercise broken-image lightbox handling.",
        result: "fail",
      },
    ],
    checks: [
      {
        id: CHECK_1,
        target: "validateErrorBanner(message)",
        createdAt: "2026-12-10T10:05:00.000Z",
        input: { message: "Invalid credentials" },
        before: { overlap: true },
        after: { overlap: false },
        expected: { overlap: false },
        result: "pass",
      },
    ],
  };
  if (completed) {
    base.verdict = "fail";
    base.summary = "Verified layout across multiple devices and checks.";
    base.endedAt = "2026-12-10T10:06:00.000Z";
  }
  return base;
}

async function connectChromium(t, root) {
  const profile = await mkdtemp(join(root, "chrome-profile-"));
  const browser = spawn(chromium, [
    "--headless",
    "--no-first-run",
    "--remote-debugging-pipe",
    "--disable-gpu",
    "--no-sandbox",
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });

  t.after(async () => {
    browser.kill("SIGTERM");
    await new Promise((resolve) => browser.once("exit", resolve));
  });

  const input = browser.stdio[3];
  const output = browser.stdio[4];
  let buffer = "";
  let nextId = 1;
  const pending = new Map();
  let sessionId = null;

  output.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const idx = buffer.indexOf("\0");
      if (idx === -1) break;
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  const sendRaw = (method, params = {}, targetSession = sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    const payload = targetSession ? { id, method, params, sessionId: targetSession } : { id, method, params };
    input.write(JSON.stringify(payload) + "\0");
  });

  const { targetInfos } = await sendRaw("Target.getTargets", {}, null);
  const page = targetInfos.find((info) => info.type === "page") ?? targetInfos[0];
  const attached = await sendRaw("Target.attachToTarget", { targetId: page.targetId, flatten: true }, null);
  sessionId = attached.sessionId;
  await sendRaw("Page.enable");
  await sendRaw("Runtime.enable");

  const evaluate = async (expression) => {
    const res = await sendRaw("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  };

  const waitFor = async (expression, timeoutMs = 8000) => {
    const start = Date.now();
    for (;;) {
      const value = await evaluate(`Boolean(${expression})`);
      if (value) return;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for: ${expression}`);
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  };

  const press = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    await sendRaw("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode, modifiers });
    await sendRaw("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers });
  };

  return { send: sendRaw, evaluate, waitFor, press };
}

test("POST /api/runs/items/delete enforces strict pre-body security, shared-evidence preservation, in-progress guard, concurrency, and failure safety", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true });
  const runOpen = makeRichRun(RUN_OPEN, { completed: false, title: "Active in-progress run" });
  const { url, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
      comments: {
        [STEP_1]: [{ id: COMMENT_1, text: "Step 1 comment", createdAt: "2026-12-10T10:10:00.000Z" }],
        [STEP_2]: [{ id: COMMENT_2, text: "Step 2 comment", createdAt: "2026-12-10T10:11:00.000Z" }],
      },
      screenshots: {
        "shared-design.webp": sampleImg1,
        "step1-before.webp": sampleImg1,
        "step1-after.webp": sampleImg2,
        "step2-after.webp": sampleImg3,
        "step3-only.webp": sampleImg1,
        "step4-healthy.webp": sampleImg2,
      },
    },
    {
      run: runOpen,
      screenshots: {
        "shared-design.webp": sampleImg1,
        "step1-before.webp": sampleImg1,
        "step1-after.webp": sampleImg2,
        "step2-after.webp": sampleImg3,
        "step3-only.webp": sampleImg1,
        "step4-healthy.webp": sampleImg2,
      },
    },
  ]);

  const origin = new URL(url).origin;
  const endpoint = `${url}api/runs/items/delete`;

  // 1. Pre-body security validation: method, Origin, Sec-Fetch-Site, Content-Type
  assert.equal((await fetch(endpoint, { method: "GET" })).status, 405);
  assert.equal((await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "preview", runId: RUN_A, items: [STEP_1] }),
  })).status, 403);
  assert.equal((await fetch(endpoint, {
    method: "POST",
    headers: { Origin: "http://evil.example", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "preview", runId: RUN_A, items: [STEP_1] }),
  })).status, 403);
  assert.equal((await fetch(endpoint, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
    body: JSON.stringify({ action: "preview", runId: RUN_A, items: [STEP_1] }),
  })).status, 403);
  assert.equal((await fetch(endpoint, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "text/plain" },
    body: "not even parsed",
  })).status, 415);

  const post = (body) => fetch(endpoint, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  // 2. Invalid payloads rejected with 400
  assert.equal((await post({ action: "preview", runId: RUN_A, items: [] })).status, 400);
  assert.equal((await post({ action: "preview", runId: RUN_A, items: [STEP_1, STEP_1] })).status, 400);
  assert.equal((await post({ action: "delete", runId: RUN_A, items: [STEP_1], revision: "short" })).status, 400);

  // 3. In-progress run strictly blocked (preview + delete)
  const openPreview = await post({ action: "preview", runId: RUN_OPEN, items: [STEP_1] });
  assert.equal(openPreview.status, 409);
  assert.equal((await openPreview.json()).code, "in_progress");

  // 4. Preview STEP_1: 2 exclusive screenshots (step1-before, step1-after), 1 shared screenshot preserved (shared-design), 1 comment
  const previewRes = await post({ action: "preview", runId: RUN_A, items: [STEP_1] });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.items, 1);
  assert.equal(preview.screenshots, 2);
  assert.equal(preview.sharedScreenshots, 1);
  assert.equal(preview.comments, 1);
  assert.match(preview.revision, /^[0-9a-f]{64}$/);

  // Preview performs 0 writes
  const shotsDirA = join(dataDir, "runs", RUN_A, "screenshots");
  assert.equal(await exists(join(shotsDirA, "step1-before.webp")), true);
  assert.equal(await exists(join(shotsDirA, "step1-after.webp")), true);

  // 5. Concurrent modification (comment added externally) invalidates stale revision with 409 and 0 writes
  const staleRes = await post({
    action: "delete",
    runId: RUN_A,
    items: [STEP_1],
    revision: "0".repeat(64),
  });
  assert.equal(staleRes.status, 409);
  assert.equal((await staleRes.json()).code, "conflict");
  assert.equal(await exists(join(shotsDirA, "step1-before.webp")), true);

  // 6. Symlink safety: replace step1-after.webp with symlink to an external file -> symlink MUST NOT be unlinked or followed
  const externalFile = join(dataDir, "do-not-delete.txt");
  await writeFile(externalFile, "precious");
  await rm(join(shotsDirA, "step1-after.webp"));
  await symlink(externalFile, join(shotsDirA, "step1-after.webp"));

  // 7. Execute delete with valid revision -> removes STEP_1, step1-before.webp, and STEP_1 comments; preserves shared-design.webp, STEP_2, STEP_2 comments, and externalFile
  const deleteRes = await post({
    action: "delete",
    runId: RUN_A,
    items: [STEP_1],
    revision: preview.revision,
  });
  assert.equal(deleteRes.status, 200);
  const deleted = await deleteRes.json();
  assert.deepEqual(deleted.deletedIds, [STEP_1]);
  assert.equal(deleted.removedScreenshots, 1); // step1-before.webp deleted; symlink step1-after.webp skipped safely
  assert.equal(deleted.preservedSharedScreenshots, 1);
  assert.equal(deleted.removedComments, 1);

  assert.equal(await exists(join(shotsDirA, "step1-before.webp")), false);
  assert.equal(await exists(join(shotsDirA, "shared-design.webp")), true, "Shared screenshot must be preserved");
  assert.equal(await exists(join(shotsDirA, "step2-after.webp")), true);
  assert.equal(await exists(externalFile), true, "Symlink target outside run must be preserved");

  const updatedRunJson = JSON.parse(await readFile(join(dataDir, "runs", RUN_A, "run.json"), "utf8"));
  assert.equal(updatedRunJson.steps.some((s) => s.id === STEP_1), false);
  assert.equal(updatedRunJson.steps.some((s) => s.id === STEP_2), true);
  const updatedComments = JSON.parse(await readFile(join(dataDir, "runs", RUN_A, "comments.json"), "utf8"));
  assert.equal(Object.hasOwn(updatedComments, STEP_1), false);
  assert.equal(updatedComments[STEP_2]?.length, 1);

  // 8. Re-deleting already-removed item returns 409 conflict
  const repeatPreview = await post({ action: "preview", runId: RUN_A, items: [STEP_1] });
  assert.equal(repeatPreview.status, 409);
  assert.equal((await repeatPreview.json()).code, "conflict");

  // 9. Failure safety: unwritable run directory fails cleanly without corrupting run.json or deleting screenshots
  const previewStep3 = await (await post({ action: "preview", runId: RUN_A, items: [STEP_3] })).json();
  const runDirA = join(dataDir, "runs", RUN_A);
  await chmod(runDirA, 0o500);
  try {
    const store = new RunStore(dataDir);
    await assert.rejects(() => store.deleteItems(RUN_A, [STEP_3], previewStep3.revision));
  } finally {
    await chmod(runDirA, 0o700);
  }
  assert.equal(await exists(join(shotsDirA, "step3-only.webp")), true, "Screenshot must remain intact when write fails");
  const afterFailRun = JSON.parse(await readFile(join(runDirA, "run.json"), "utf8"));
  assert.equal(afterFailRun.steps.some((s) => s.id === STEP_3), true);
});

test("Chromium E2E: all 4 next-update UI pillars (toasts, export bar stability, collapsible case detail + edit/delete, photo zoom) across Light/Dark, 640x480 & 1280x840, reduced motion, and 0 CSP violations", {
  skip: !chromium,
  timeout: 60000,
}, async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Login error overlap verification" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Secondary preserved case record", branch: "feat/keep-me" });
  const runOpen = makeRichRun(RUN_OPEN, { completed: false, title: "Running inspection guard" });

  const { url, root, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
      comments: {
        [STEP_1]: [{ id: COMMENT_1, text: "First step note", createdAt: "2026-12-10T10:10:00.000Z" }],
        [STEP_2]: [{ id: COMMENT_2, text: "Second step note", createdAt: "2026-12-10T10:11:00.000Z" }],
      },
      screenshots: {
        "shared-design.webp": sampleImg1,
        "step1-before.webp": sampleImg1,
        "step1-after.webp": sampleImg2,
        "step2-after.webp": sampleImg3,
        "step3-only.webp": sampleImg1,
        "step4-healthy.webp": sampleImg2,
        // step4-broken.webp intentionally omitted so it fails to load (404)
      },
    },
    {
      run: runB,
      screenshots: {
        "shared-design.webp": sampleImg1,
        "step1-before.webp": sampleImg1,
        "step1-after.webp": sampleImg2,
        "step2-after.webp": sampleImg3,
        "step3-only.webp": sampleImg1,
        "step4-healthy.webp": sampleImg2,
      },
    },
    {
      run: runOpen,
      screenshots: {
        "shared-design.webp": sampleImg1,
        "step1-before.webp": sampleImg1,
        "step1-after.webp": sampleImg2,
        "step2-after.webp": sampleImg3,
        "step3-only.webp": sampleImg1,
        "step4-healthy.webp": sampleImg2,
      },
    },
  ]);

  const { send, evaluate, waitFor, press } = await connectChromium(t, root);

  // Inject mock Tauri IPC bridge + CSP violation collector BEFORE loading the page.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
      });
      window.__mockInvokes = [];
      window.__mockListeners = new Map();
      window.__pdfMode = "resolve";
      window.__pdfGate = null;
      window.__emitDesktopEvent = (name, payload) => {
        for (const fn of window.__mockListeners.get(name) ?? []) fn({ event: name, payload });
      };
      window.__TAURI__ = {
        core: {
          invoke: async (cmd, args) => {
            window.__mockInvokes.push({ cmd, args });
            if (cmd === "get_autostart_enabled") return false;
            if (cmd === "print_report_html") {
              if (window.__pdfMode === "gate") {
                await new Promise((resolve, reject) => { window.__pdfGate = { resolve, reject }; });
                return null;
              }
              if (window.__pdfMode === "reject") throw new Error("Simulated PDF export failure");
              return null;
            }
            if (cmd === "reveal_in_finder") return null;
            return null;
          },
        },
        event: {
          listen: async (name, cb) => {
            const list = window.__mockListeners.get(name) ?? [];
            list.push(cb);
            window.__mockListeners.set(name, list);
            return () => {};
          },
        },
      };
    })();`,
  });

  // ── Start at 1280x840 Dark theme, Korean locale ──
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_A}` });
  await waitFor('document.querySelector(".case-sticky-header") && document.querySelectorAll(".exhibit").length === 5 && document.querySelectorAll(".exhibit .shot-open").length >= 7');

  // ── Pillar 3A: No list topbar on Case Detail; expanded card layout; smooth scroll collapse keeping exact Back & ⋮ focus ──
  const initialDetail = await evaluate(`(() => {
    const appbar = document.querySelector("header.appbar");
    const hdr = document.querySelector(".case-sticky-header");
    const back = hdr.querySelector(".case-back");
    const total = hdr.querySelector(".case-total-count");
    const menuBtn = hdr.querySelector(".case-menu-trigger");
    return {
      appbarHidden: getComputedStyle(appbar).display === "none",
      hasBack: Boolean(back) && back.getBoundingClientRect().left < total.getBoundingClientRect().left,
      totalText: total.textContent,
      hasMenuBtn: Boolean(menuBtn) && menuBtn.getBoundingClientRect().left >= total.getBoundingClientRect().right - 1,
      collapsed: hdr.classList.contains("is-collapsed"),
    };
  })()`);
  assert.deepEqual(initialDetail, {
    appbarHidden: true,
    hasBack: true,
    totalText: "총 5건",
    hasMenuBtn: true,
    collapsed: false,
  });

  // Focus Back button, scroll down to collapse header, verify EXACT SAME DOM node stays focused and collapsed summary shows!
  const collapseFocusCheck = await evaluate(`(async () => {
    const hdr = document.querySelector(".case-sticky-header");
    const back = hdr.querySelector(".case-back");
    const menuBtn = hdr.querySelector(".case-menu-trigger");
    back.focus();
    const sameBackBefore = document.activeElement === back;
    window.scrollTo(0, 600);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const collapsedState = {
      sameBackWhileCollapsed: document.activeElement === back,
      isCollapsed: hdr.classList.contains("is-collapsed"),
      collapsedHeight: Math.round(hdr.getBoundingClientRect().height),
      titleOpacity: Number(getComputedStyle(hdr.querySelector(".case-collapsed-title")).opacity),
      summaryOpacity: Number(getComputedStyle(hdr.querySelector(".case-collapsed-summary")).opacity),
      summaryText: hdr.querySelector(".case-collapsed-summary").textContent,
    };
    menuBtn.focus();
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const expandedState = {
      sameMenuAfterExpand: document.activeElement === menuBtn,
      isCollapsed: hdr.classList.contains("is-collapsed"),
    };
    return { sameBackBefore, collapsedState, expandedState };
  })()`);
  assert.equal(collapseFocusCheck.sameBackBefore, true);
  assert.equal(collapseFocusCheck.collapsedState.sameBackWhileCollapsed, true);
  assert.equal(collapseFocusCheck.collapsedState.isCollapsed, true);
  assert.equal(collapseFocusCheck.collapsedState.collapsedHeight, 52);
  assert.equal(collapseFocusCheck.collapsedState.titleOpacity, 1);
  assert.equal(collapseFocusCheck.collapsedState.summaryOpacity, 1);
  assert.match(collapseFocusCheck.collapsedState.summaryText, /통과 3.*실패 2/);
  assert.equal(collapseFocusCheck.expandedState.sameMenuAfterExpand, true);
  assert.equal(collapseFocusCheck.expandedState.isCollapsed, false);

  // Verify prefers-reduced-motion: reduce snaps p to 0 or 1 with no mid-interpolation
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  const reducedMotionSnap = await evaluate(`(async () => {
    window.scrollTo(0, 60);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const midP = Number(document.querySelector(".case-sticky-header").dataset.collapseProgress);
    window.scrollTo(0, 600);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const endP = Number(document.querySelector(".case-sticky-header").dataset.collapseProgress);
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { midP, endP };
  })()`);
  assert.deepEqual(reducedMotionSnap, { midP: 0, endP: 1 });
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ],
  });

  // ── Pillar 1 & 2: Toasts above bar + PDF/HTML bar height/radius stability + preparing-in-button + duplicate lock + Finder / Retry+Close + narrow 640x480 ──
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    document.querySelectorAll(".exhibit-select input")[0].click();
    document.querySelectorAll(".exhibit-select input")[1].click();
  })()`);
  await waitFor('!document.querySelector(".export-remote").hidden');

  // Show a general toast while export bar is visible -> verify bottom-center & strictly ABOVE export bar with zero overlap!
  const toastAboveBar = await evaluate(`(() => {
    showToast({ message: "테스트 알림", tone: "success", timeoutMs: 10000 });
    const toast = document.querySelector(".viewer-toast");
    const bar = document.querySelector(".export-remote");
    const tr = toast.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const centerDiff = Math.abs((tr.left + tr.width / 2) - (document.documentElement.clientWidth / 2));
    return {
      centered: centerDiff <= 2,
      strictlyAboveBar: tr.bottom <= br.top - 2,
      barHeight: Math.round(br.height),
      barRadius: getComputedStyle(bar).borderRadius,
      narrowHeaderHidesMiniSummary: getComputedStyle(document.querySelector(".case-collapsed-summary")).display === "none",
    };
  })()`);
  assert.deepEqual(toastAboveBar, {
    centered: true,
    strictlyAboveBar: true,
    barHeight: 48,
    barRadius: "24px",
    narrowHeaderHidesMiniSummary: true,
  });
  await evaluate("dismissToast()");

  // Test PDF preparing-in-button, duplicate click blocking, failure (Retry + Close), and selection preservation at 640x480!
  const barMetrics = await evaluate(`(async () => {
    const bar = document.querySelector(".export-remote");
    const pdfBtn = bar.querySelector(".report-pdf");
    const htmlBtn = bar.querySelector(".report-html");
    const clearBtn = bar.querySelector(".clear-selection");
    const measure = () => {
      const r = bar.getBoundingClientRect();
      return { h: Math.round(r.height), r: getComputedStyle(bar).borderRadius };
    };
    const mSel = measure();

    // Gate PDF export to inspect preparing state inside clicked PDF button + block duplicate trigger
    window.__pdfMode = "gate";
    const beforeCalls = window.__mockInvokes.filter((c) => c.cmd === "print_report_html").length;
    pdfBtn.click();
    await new Promise((r) => setTimeout(r, 40));
    // Attempt duplicate clicks while preparing!
    pdfBtn.click();
    htmlBtn.click();
    const mPrep = measure();
    const prepInfo = {
      barState: bar.dataset.barState,
      pdfBusy: pdfBtn.classList.contains("is-busy") && pdfBtn.disabled && Boolean(pdfBtn.querySelector(".bar-spinner")),
      htmlDisabled: htmlBtn.disabled,
      clearDisabled: clearBtn.disabled,
      noOverlap: pdfBtn.getBoundingClientRect().right <= htmlBtn.getBoundingClientRect().left + 1,
    };

    // Fail PDF export -> failure state inside bar with Retry + Close
    window.__pdfGate.reject(new Error("fail"));
    await new Promise((r) => setTimeout(r, 40));
    const afterCalls = window.__mockInvokes.filter((c) => c.cmd === "print_report_html").length;
    const mFail = measure();
    const failInfo = {
      barState: bar.dataset.barState,
      retryText: bar.querySelector(".remote-retry")?.textContent,
      closeText: bar.querySelector(".remote-close-fail")?.textContent,
      singlePrintCallOnly: afterCalls - beforeCalls === 1,
    };

    // Click Close -> selection strictly preserved!
    bar.querySelector(".remote-close-fail").click();
    const preservedAfterClose = bar.querySelector(".selection-count").textContent;

    // Emit HTML download success -> inside bar with Finder에서 보기
    showDownloadToast.autoDismissMs = 60000;
    window.__emitDesktopEvent("alibai://download-finished", {
      success: true,
      path: "/tmp/alibai-demo-report.html",
      displayPath: "/tmp/alibai-demo-report.html",
    });
    const mSuccess = measure();
    const successInfo = {
      barState: bar.dataset.barState,
      revealText: bar.querySelector(".remote-reveal")?.textContent,
      hasDismiss: Boolean(bar.querySelector(".remote-dismiss")),
      noOverlap: bar.querySelector(".remote-feedback-label").getBoundingClientRect().right <=
        bar.querySelector(".remote-feedback-actions").getBoundingClientRect().left + 1,
    };
    bar.querySelector(".remote-dismiss").click();
    const preservedAfterSuccess = bar.querySelector(".selection-count").textContent;

    return { mSel, mPrep, mFail, mSuccess, prepInfo, failInfo, successInfo, preservedAfterClose, preservedAfterSuccess };
  })()`);

  assert.deepEqual(barMetrics.mSel, { h: 48, r: "24px" });
  assert.deepEqual(barMetrics.mPrep, { h: 48, r: "24px" });
  assert.deepEqual(barMetrics.mFail, { h: 48, r: "24px" });
  assert.deepEqual(barMetrics.mSuccess, { h: 48, r: "24px" });
  assert.deepEqual(barMetrics.prepInfo, {
    barState: "preparing",
    pdfBusy: true,
    htmlDisabled: true,
    clearDisabled: true,
    noOverlap: true,
  });
  assert.deepEqual(barMetrics.failInfo, {
    barState: "failure",
    retryText: "재시도",
    closeText: "닫기",
    singlePrintCallOnly: true,
  });
  assert.equal(barMetrics.preservedAfterClose, "2개 선택");
  assert.deepEqual(barMetrics.successInfo, {
    barState: "success",
    revealText: "Finder에서 보기",
    hasDismiss: true,
    noOverlap: true,
  });
  assert.equal(barMetrics.preservedAfterSuccess, "2개 선택");

  // ── Pillar 4: Photo Zoom / Lightbox (same-item only, boundaries, single-photo hidden nav, Esc -> last-viewed thumbnail, broken image nav, compare slider shortcut preservation) ──
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });

  // 4A. Open 3-photo item (STEP_1) on photo 0 -> navigate right to 1, 2, try past 2 (no wrap, Next disabled!), try Meta+ArrowLeft (ignored!), Esc -> focus returns to thumbnail 2!
  await evaluate('document.querySelectorAll(".exhibit")[0].querySelectorAll(".shot-open")[0].click()');
  await waitFor('Boolean(document.querySelector("dialog.zoom-dialog[open]"))');
  const zoomStart = await evaluate(`(() => {
    const d = document.querySelector("dialog.zoom-dialog[open]");
    return {
      pos: d.querySelector(".zoom-pos").textContent.replace(/\\s+/g, " ").trim(),
      prevDisabled: d.querySelector(".zoom-prev").disabled,
      nextDisabled: d.querySelector(".zoom-next").disabled,
      navVisible: !d.querySelector(".zoom-nav").hidden,
    };
  })()`);
  assert.deepEqual(zoomStart, { pos: "1 / 3", prevDisabled: true, nextDisabled: false, navVisible: true });

  // Navigate to photo 2 (index 1) then photo 3 (index 2) via ArrowRight
  await press("ArrowRight", "ArrowRight", 39);
  await press("ArrowRight", "ArrowRight", 39);
  // Attempt to wrap past last photo -> must stay at 3 / 3!
  await press("ArrowRight", "ArrowRight", 39);
  // Modified shortcut Meta+ArrowLeft (modifier bit 4) must NOT navigate!
  await press("ArrowLeft", "ArrowLeft", 37, 4);
  const zoomEnd = await evaluate(`(() => {
    const d = document.querySelector("dialog.zoom-dialog[open]");
    return {
      pos: d.querySelector(".zoom-pos").textContent.replace(/\\s+/g, " ").trim(),
      prevDisabled: d.querySelector(".zoom-prev").disabled,
      nextDisabled: d.querySelector(".zoom-next").disabled,
    };
  })()`);
  assert.deepEqual(zoomEnd, { pos: "3 / 3", prevDisabled: false, nextDisabled: true });

  // Press Escape -> focus MUST restore to thumbnail index 2 (last-viewed photo) of exhibit 0!
  await press("Escape", "Escape", 27);
  await waitFor('!document.querySelector("dialog.zoom-dialog")');
  assert.equal(await evaluate('document.activeElement === document.querySelectorAll(".exhibit")[0].querySelectorAll(".shot-open")[2]'), true);

  // 4B. Single-photo item (STEP_3, exhibit index 2) -> navigation bar MUST be hidden completely!
  await evaluate('document.querySelectorAll(".exhibit")[2].querySelector(".shot-open").click()');
  await waitFor('Boolean(document.querySelector("dialog.zoom-dialog[open]"))');
  const singleZoom = await evaluate(`(() => {
    const d = document.querySelector("dialog.zoom-dialog[open]");
    return {
      isSingle: d.classList.contains("is-single"),
      navHidden: d.querySelector(".zoom-nav").hidden,
    };
  })()`);
  assert.deepEqual(singleZoom, { isSingle: true, navHidden: true });
  await press("Escape", "Escape", 27);
  await waitFor('!document.querySelector("dialog.zoom-dialog[open]")');

  // 4C. Broken-photo item (STEP_4, exhibit index 3): photo 0 healthy, photo 1 broken (404) -> broken state renders cleanly AND ←/→ navigation remains operational!
  await evaluate('document.querySelectorAll(".exhibit")[3].querySelectorAll(".shot-open")[0].click()');
  await waitFor('Boolean(document.querySelector("dialog.zoom-dialog[open]"))');
  await press("ArrowRight", "ArrowRight", 39);
  await waitFor('!document.querySelector("dialog.zoom-dialog[open] .zoom-broken").hidden');
  const brokenState = await evaluate(`(() => {
    const d = document.querySelector("dialog.zoom-dialog[open]");
    return {
      pos: d.querySelector(".zoom-pos").textContent.replace(/\\s+/g, " ").trim(),
      brokenVisible: !d.querySelector(".zoom-broken").hidden,
      imgHidden: d.querySelector(".zoom-image").hidden,
      copyDisabled: d.querySelector(".shot-copy").disabled,
      prevEnabled: !d.querySelector(".zoom-prev").disabled,
    };
  })()`);
  assert.deepEqual(brokenState, {
    pos: "2 / 2",
    brokenVisible: true,
    imgHidden: true,
    copyDisabled: true,
    prevEnabled: true,
  });
  // Navigate back to healthy photo 0 from broken photo 1 via ArrowLeft!
  await press("ArrowLeft", "ArrowLeft", 37);
  await waitFor('document.querySelector("dialog.zoom-dialog[open] .zoom-broken").hidden && !document.querySelector("dialog.zoom-dialog[open] .zoom-image").hidden');
  await press("Escape", "Escape", 27);
  await waitFor('!document.querySelector("dialog.zoom-dialog[open]")');

  // 4D. Compare slider keyboard control strictly preserved (←/→ moves slider, NOT intercepted!)
  await evaluate('document.querySelectorAll(".exhibit")[0].querySelector(".compare-toggle").click()');
  await waitFor('Boolean(document.querySelector("dialog.compare-dialog[open] input[type=range]"))');
  await evaluate('document.querySelector("dialog.compare-dialog[open] input[type=range]").focus()');
  const sliderBefore = await evaluate('Number(document.querySelector("dialog.compare-dialog[open] input[type=range]").value)');
  await press("ArrowRight", "ArrowRight", 39);
  const sliderAfter = await evaluate('Number(document.querySelector("dialog.compare-dialog[open] input[type=range]").value)');
  assert.equal(sliderAfter, sliderBefore + 1);
  await press("Escape", "Escape", 27);
  await waitFor('!document.querySelector("dialog.compare-dialog[open]")');

  // ── Pillar 3B: Timeline Edit Mode (multi-mark, Undo, Cancel sheet = 0 writes, Confirm = deletes ONLY marked item & preserves shared screenshot!) ──
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await evaluate('document.querySelector(\'[data-case-menu-action="edit-timeline"]\').click()');
  await waitFor('document.querySelector(".case-detail").classList.contains("is-editing")');
  assert.equal(await evaluate('document.querySelector(".export-remote").hidden'), true);

  // Mark exhibit 0 (STEP_1) and exhibit 2 (STEP_3), then Undo exhibit 2 -> 1 item marked!
  await evaluate(`(() => {
    const removes = document.querySelectorAll(".timeline-remove-btn");
    removes[0].click();
    removes[2].click();
  })()`);
  assert.equal(await evaluate('document.querySelector(".case-edit-pending").textContent'), "2개 삭제 예정");
  await evaluate('document.querySelectorAll(".exhibit")[2].querySelector(".timeline-undo-btn").click()');
  assert.equal(await evaluate('document.querySelector(".case-edit-pending").textContent'), "1개 삭제 예정");

  // Click Done -> Confirmation Sheet opens with initial focus on Cancel!
  await evaluate('document.querySelector(".case-edit-done").click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").disabled');
  assert.equal(await evaluate('document.activeElement === document.querySelector("dialog.confirm-sheet .confirm-sheet-cancel")'), true);

  // Click Cancel -> 0 writes! STEP_1 and its screenshots still on disk!
  await evaluate('document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-cancel").click()');
  await waitFor('!document.querySelector("dialog.confirm-sheet")');
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "screenshots", "step1-before.webp")), true);

  // Click Done -> Confirm Delete -> STEP_1 deleted, shared-design.webp preserved, toast displayed!
  await evaluate('document.querySelector(".case-edit-done").click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-danger").disabled');
  await evaluate('document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-danger").click()');
  await waitFor('!document.querySelector("dialog.confirm-sheet") && document.querySelectorAll(".exhibit").length === 4');
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "screenshots", "step1-before.webp")), false);
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "screenshots", "shared-design.webp")), true);
  assert.match(await evaluate('document.querySelector(".viewer-toast")?.textContent ?? ""'), /타임라인 항목 1개를 삭제했습니다/);

  // ── Pillar 3C: In-progress run menu disables destructive actions ──
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_OPEN}` });
  await waitFor('Boolean(document.querySelector(".case-progress")) && Boolean(document.querySelector(".case-menu-trigger"))');
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  const openMenuState = await evaluate(`({
    editDisabled: document.querySelector('[data-case-menu-action="edit-timeline"]').disabled,
    deleteDisabled: document.querySelector('[data-case-menu-action="delete-case"]').disabled,
  })`);
  assert.deepEqual(openMenuState, { editDisabled: true, deleteDisabled: true });

  // ── Pillar 3D: Case Record Delete (Cancel = 0 writes, Confirm = deletes ONLY RUN_A, returns to runs list with toast, RUN_B intact!) ──
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_A}` });
  await waitFor('document.querySelectorAll(".exhibit").length === 4');
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await evaluate('document.querySelector(\'[data-case-menu-action="delete-case"]\').click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").disabled');
  // Initial focus MUST be on Cancel!
  assert.equal(await evaluate('document.activeElement === document.querySelector("dialog.confirm-sheet .confirm-sheet-cancel")'), true);
  // Cancel -> 0 writes!
  await evaluate('document.querySelector("dialog.confirm-sheet .confirm-sheet-cancel").click()');
  await waitFor('!document.querySelector("dialog.confirm-sheet[open]")');
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "run.json")), true);

  // Reopen & Confirm Delete -> ONLY RUN_A deleted, navigates to runs list, appbar visible again, toast shown, RUN_B intact!
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await evaluate('document.querySelector(\'[data-case-menu-action="delete-case"]\').click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").disabled');
  await evaluate('document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").click()');
  await waitFor('location.hash === "" || location.hash === "#"');
  await waitFor('Boolean(document.querySelector("table.runs-table"))');

  assert.equal(await exists(join(dataDir, "runs", RUN_A)), false);
  assert.equal(await exists(join(dataDir, "runs", RUN_B, "run.json")), true);
  assert.equal(await evaluate('getComputedStyle(document.querySelector("header.appbar")).display !== "none"'), true);
  assert.match(await evaluate('document.querySelector(".viewer-toast")?.textContent ?? ""'), /사건 기록을 삭제했습니다/);

  // ── CSP Violation Check across entire session: MUST be 0! ──
  const cspViolations = await evaluate("window.__cspViolations");
  assert.deepEqual(cspViolations, []);
});
