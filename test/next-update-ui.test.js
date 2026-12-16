"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { chmod, copyFile, link: hardlink, lstat, mkdir, mkdtemp, readFile, readlink, rm, rmdir, stat, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { deflateSync } = require("node:zlib");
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
  const toastAboveBar = await evaluate(`(async () => {
    showToast({ message: "테스트 알림", tone: "success", timeoutMs: 10000 });
    const toast = document.querySelector(".viewer-toast");
    const bar = document.querySelector(".export-remote");
    const tr = toast.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const centerDiff = Math.abs((tr.left + tr.width / 2) - (document.documentElement.clientWidth / 2));
    const expandedShowsCounts = getComputedStyle(document.querySelector(".case-collapsed-summary")).display !== "none";
    window.scrollTo(0, 600);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const narrowCollapsedHidesMiniSummary = getComputedStyle(document.querySelector(".case-collapsed-summary")).display === "none";
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      centered: centerDiff <= 2,
      strictlyAboveBar: tr.bottom <= br.top - 2,
      barHeight: Math.round(br.height),
      barRadius: getComputedStyle(bar).borderRadius,
      expandedShowsCounts,
      narrowCollapsedHidesMiniSummary,
    };
  })()`);
  assert.deepEqual(toastAboveBar, {
    centered: true,
    strictlyAboveBar: true,
    barHeight: 48,
    barRadius: "24px",
    expandedShowsCounts: true,
    narrowCollapsedHidesMiniSummary: true,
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

    // Emit request-correlated HTML download success -> inside bar with Finder에서 보기
    showDownloadToast.autoDismissMs = 60000;
    const prevRegCount = window.__mockInvokes.filter((c) => c.cmd === "register_html_export").length;
    const origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origAnchorClick; };
    htmlBtn.click();
    for (let i = 0; i < 40; i++) {
      if (window.__mockInvokes.filter((c) => c.cmd === "register_html_export").length > prevRegCount) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const htmlReg = [...window.__mockInvokes].reverse().find((c) => c.cmd === "register_html_export");
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: htmlReg?.args?.requestId,
      success: true,
      path: "/tmp/alibai-demo-report.html",
      displayPath: "/tmp/alibai-demo-report.html",
    });
    await new Promise((r) => setTimeout(r, 40));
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
  await waitFor('!document.querySelector("dialog.compare-dialog")');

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
  await waitFor('Boolean(document.querySelector(".case-header .status-chip--live")) && !document.querySelector(".case-progress") && Boolean(document.querySelector(".case-menu-trigger"))');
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

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("Finding 1: deleteItems preserves run/comments/files on comment or run save failure and reports partial screenshot cleanup failures", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true });
  const initialComments = {
    [STEP_1]: [{ id: COMMENT_1, text: "Step 1 comment", createdAt: "2026-12-10T10:10:00.000Z" }],
    [STEP_2]: [{ id: COMMENT_2, text: "Step 2 comment", createdAt: "2026-12-10T10:11:00.000Z" }],
  };
  const { url, dataDir } = await createIsolatedViewer(t, [{
    run: runA,
    comments: initialComments,
    screenshots: {
      "shared-design.webp": sampleImg1,
      "step1-before.webp": sampleImg1,
      "step1-after.webp": sampleImg2,
      "step2-after.webp": sampleImg3,
      "step3-only.webp": sampleImg1,
      "step4-healthy.webp": sampleImg2,
    },
  }]);

  const runDir = join(dataDir, "runs", RUN_A);
  const shotsDir = join(runDir, "screenshots");

  // 1A: Comment save failure leaves run.json, comments.json, and all screenshots 100% consistent and untouched.
  class FailingCommentsStore extends RunStore {
    async saveCommentsFile() {
      throw new Error("Simulated comments.json write failure");
    }
  }
  const failingCommentsStore = new FailingCommentsStore(dataDir);
  const preview1 = await failingCommentsStore.previewDeleteItems(RUN_A, [STEP_1]);
  await assert.rejects(
    () => failingCommentsStore.deleteItems(RUN_A, [STEP_1], preview1.revision),
    /Simulated comments\.json write failure/,
  );
  const runAfterCommentFail = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  const commentsAfterCommentFail = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
  assert.equal(runAfterCommentFail.steps.some((s) => s.id === STEP_1), true, "run.json must remain intact when comments save fails");
  assert.deepEqual(commentsAfterCommentFail, initialComments, "comments.json must remain intact");
  assert.equal(await exists(join(shotsDir, "step1-before.webp")), true, "exclusive screenshot must remain intact");
  assert.equal(await exists(join(shotsDir, "step1-after.webp")), true, "exclusive screenshot must remain intact");

  // 1B: run.json save failure after comments.json write rolls back comments.json cleanly so both stay consistent.
  class FailingRunStore extends RunStore {
    async saveRunFile() {
      throw new Error("Simulated run.json write failure");
    }
  }
  const failingRunStore = new FailingRunStore(dataDir);
  await assert.rejects(
    () => failingRunStore.deleteItems(RUN_A, [STEP_1], preview1.revision),
    /Simulated run\.json write failure/,
  );
  const runAfterRunFail = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
  const commentsAfterRunFail = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
  assert.equal(runAfterRunFail.steps.some((s) => s.id === STEP_1), true);
  assert.deepEqual(commentsAfterRunFail, initialComments, "comments.json must be rolled back when run.json save fails");
  assert.equal(await exists(join(shotsDir, "step1-before.webp")), true);

  // 1C: Exclusive screenshot unlink failure (unwritable screenshots/ dir) returns explicit partialCleanupFailure + warning details.
  if (process.platform !== "win32") {
    const origin = new URL(url).origin;
    const post = (body) => fetch(`${url}api/runs/items/delete`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const previewRes = await (await post({ action: "preview", runId: RUN_A, items: [STEP_3] })).json();
    await chmod(shotsDir, 0o500);
    let deleteBody;
    try {
      const res = await post({ action: "delete", runId: RUN_A, items: [STEP_3], revision: previewRes.revision });
      assert.equal(res.status, 200);
      deleteBody = await res.json();
    } finally {
      await chmod(shotsDir, 0o700);
    }
    assert.equal(deleteBody.partialCleanupFailure, true);
    assert.deepEqual(deleteBody.failedScreenshots, ["screenshots/step3-only.webp"]);
    assert.equal(deleteBody.failedScreenshotDetails.length, 1);
    assert.equal(deleteBody.failedScreenshotDetails[0].path, "screenshots/step3-only.webp");
    assert.match(deleteBody.warning, /step3-only\.webp/);
  }
});

test("Finding 2: full case deletion uses content-sensitive revision (rejects same-count comment body & run detail edits with 409)", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Original case title" });
  const { url, dataDir } = await createIsolatedViewer(t, [{
    run: runA,
    comments: {
      [STEP_1]: [{ id: COMMENT_1, text: "Original comment body", createdAt: "2026-12-10T10:10:00.000Z" }],
    },
    screenshots: {
      "shared-design.webp": sampleImg1,
      "step1-before.webp": sampleImg1,
      "step1-after.webp": sampleImg2,
      "step2-after.webp": sampleImg3,
      "step3-only.webp": sampleImg1,
      "step4-healthy.webp": sampleImg2,
    },
  }]);

  const origin = new URL(url).origin;
  const delPost = (body) => fetch(`${url}api/runs/delete`, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  // 1. Preview returns content-sensitive 64-hex revision.
  const preview1Res = await delPost({ action: "preview", runs: [RUN_A] });
  assert.equal(preview1Res.status, 200);
  const preview1 = (await preview1Res.json()).results[0];
  assert.equal(preview1.comments, 1);
  assert.match(preview1.revision, /^[0-9a-f]{64}$/);

  // 2. Edit ONLY the comment body in-place (count stays 1 -> 1!) -> delete with stale revision MUST return 409 conflict!
  const editRes = await fetch(`${url}api/comments/${RUN_A}/${STEP_1}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ id: COMMENT_1, action: "edit", text: "Updated important comment body" }),
  });
  assert.equal(editRes.status, 200);

  const conflict1 = await delPost({
    action: "delete",
    runs: [{ id: RUN_A, comments: 1, revision: preview1.revision }],
  });
  assert.equal(conflict1.status, 409, "Same-count comment body change must reject with 409");
  const conflict1Body = await conflict1.json();
  assert.equal(conflict1Body.results[0].code, "conflict");
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "run.json")), true, "Case must be preserved on conflict");
  const preservedComments = JSON.parse(await readFile(join(dataDir, "runs", RUN_A, "comments.json"), "utf8"));
  assert.equal(preservedComments[STEP_1][0].text, "Updated important comment body");

  // 3. Re-preview gets new revision; now edit ONLY run.json summary/title (same counts!) -> MUST also reject with 409!
  const preview2 = (await (await delPost({ action: "preview", runs: [RUN_A] })).json()).results[0];
  assert.notEqual(preview2.revision, preview1.revision);
  const runPath = join(dataDir, "runs", RUN_A, "run.json");
  const latestRun = JSON.parse(await readFile(runPath, "utf8"));
  latestRun.summary = "Updated summary details after review";
  await writeFile(runPath, JSON.stringify(latestRun, null, 2));

  const conflict2 = await delPost({
    action: "delete",
    runs: [{ id: RUN_A, comments: 1, revision: preview2.revision }],
  });
  assert.equal(conflict2.status, 409, "Run detail change with identical counts must reject with 409");
  assert.equal((await conflict2.json()).results[0].code, "conflict");
  assert.equal(JSON.parse(await readFile(runPath, "utf8")).summary, "Updated summary details after review");

  // 4. Re-preview against latest content and confirm -> succeeds!
  const preview3 = (await (await delPost({ action: "preview", runs: [RUN_A] })).json()).results[0];
  assert.notEqual(preview3.revision, preview2.revision);
  const confirmOk = await delPost({
    action: "delete",
    runs: [{ id: RUN_A, comments: 1, revision: preview3.revision }],
  });
  assert.equal(confirmOk.status, 200);
  assert.deepEqual((await confirmOk.json()).results, [{ id: RUN_A, deleted: true }]);
  assert.equal(await exists(join(dataDir, "runs", RUN_A)), false);
});

test("Finding 3: full case deletion preserves intact case or exposes verified retry path when an exclusive photo fails to delete", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Protected delete target" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Unrelated healthy run", branch: "feat/keep-b" });
  const { url, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
      comments: {
        [STEP_1]: [{ id: COMMENT_1, text: "Keep if delete fails", createdAt: "2026-12-10T10:10:00.000Z" }],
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
  ]);

  const origin = new URL(url).origin;
  const runDirA = join(dataDir, "runs", RUN_A);
  const shotsDirA = join(runDirA, "screenshots");

  // 3A: Unwritable screenshots/ directory -> reversible pre-check rolls back cleanly; case remains 100% intact & visible in /api/runs!
  if (process.platform !== "win32") {
    const preview = (await (await fetch(`${url}api/runs/delete`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({ action: "preview", runs: [RUN_A] }),
    })).json()).results[0];

    await chmod(shotsDirA, 0o500);
    let deleteResult;
    try {
      const res = await fetch(`${url}api/runs/delete`, {
        method: "POST",
        headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", runs: [{ id: RUN_A, comments: preview.comments, revision: preview.revision }] }),
      });
      deleteResult = (await res.json()).results[0];
    } finally {
      await chmod(shotsDirA, 0o700);
    }
    assert.ok(deleteResult.error, "Delete must fail when exclusive screenshot cannot be moved/removed");
    assert.equal(await exists(join(runDirA, "run.json")), true, "run.json must remain intact in runs/");
    assert.equal(await exists(join(runDirA, "comments.json")), true, "comments.json must remain intact in runs/");
    assert.equal(await exists(join(shotsDirA, "step1-before.webp")), true, "Screenshots must all remain intact");
    assert.equal(await exists(join(shotsDirA, "step3-only.webp")), true);

    const listed = await (await fetch(`${url}api/runs`)).json();
    assert.equal(listed.runs.some((r) => r.id === RUN_A), true, "Failed delete must NOT drop case from runs list");
    assert.equal(listed.runs.some((r) => r.id === RUN_B), true, "Other runs remain untouched");
  }

  // 3B: Unlink failure AFTER staging -> tracked in .cleanup-pending/manifest.json, surfaced via /api/runs pendingLeftovers, and retryable via POST /api/runs/cleanup-pending!
  class FailingUnlinkStore extends RunStore {
    async unlinkFile(path) {
      if (path.endsWith("step3-only.webp")) {
        throw Object.assign(new Error("EPERM: simulated locked photo"), { code: "EPERM" });
      }
      return super.unlinkFile(path);
    }
  }
  const failStore = new FailingUnlinkStore(dataDir);
  const preview = await failStore.deletionPreview(RUN_A);
  await assert.rejects(
    () => failStore.deleteRun(RUN_A, { revision: preview.revision, comments: preview.comments }),
    (err) => err.code === "pending_leftover" && err.pendingLeftover?.id === RUN_A,
  );
  const afterLeftover = await (await fetch(`${url}api/runs`)).json();
  assert.equal(afterLeftover.pendingLeftovers.length, 1);
  assert.equal(afterLeftover.pendingLeftovers[0].id, RUN_A);
  // run.json is deleted LAST so it is still inside .cleanup-pending/<RUN_A> while step3-only.webp failed before it.
  assert.equal(await exists(join(dataDir, "runs", ".cleanup-pending", RUN_A, "run.json")), true);

  // Retry via POST /api/runs/cleanup-pending completes cleanup cleanly while preserving RUN_B!
  const retryRes = await fetch(`${url}api/runs/cleanup-pending`, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.removed.length, 1);
  assert.equal(retryBody.removed[0].id, RUN_A);
  assert.equal(retryBody.pendingLeftovers.length, 0);

  const finalListed = await (await fetch(`${url}api/runs`)).json();
  assert.equal(finalListed.pendingLeftovers.length, 0);
  assert.equal(finalListed.runs.some((r) => r.id === RUN_B), true, "Other runs must remain untouched");
  assert.equal(await exists(join(dataDir, "runs", RUN_B, "run.json")), true);
});

test("Chromium E2E: Findings 1B, 2, 4, 5, 6, 7 regressions (375x667 portrait zoom at 640x480 Light/Dark, collapsed body focus, menu Tab lock + Back focus, HTML timeout/browser no fake success, conflict re-confirm, partial cleanup warning toast)", {
  skip: !chromium,
  timeout: 60000,
}, async (t) => {
  const portraitDir = await mkdtemp(join(tmpdir(), "alibai-portrait-375x667-"));
  t.after(() => rm(portraitDir, { recursive: true, force: true }));
  const portraitA = join(portraitDir, "portrait-a.png");
  const portraitB = join(portraitDir, "portrait-b.png");
  const portraitC = join(portraitDir, "portrait-c.png");
  await writeFile(portraitA, makeSolidPng(375, 667, [38, 120, 220]));
  await writeFile(portraitB, makeSolidPng(375, 667, [220, 90, 56]));
  await writeFile(portraitC, makeSolidPng(375, 667, [48, 175, 110]));

  const runA = makeRichRun(RUN_A, { completed: true, title: "Portrait & Focus Regression Run A" });
  // Use genuine 375x667 portrait PNGs for multi-photo (STEP_1) and single-photo (STEP_3)
  runA.steps[0].design = { image: "screenshots/portrait-design.png" };
  runA.steps[0].before = "screenshots/portrait-before.png";
  runA.steps[0].after = "screenshots/portrait-after.png";
  runA.steps[1].design = { image: "screenshots/portrait-design.png" };
  runA.steps[1].after = "screenshots/portrait-b.png";
  runA.steps[2].after = "screenshots/portrait-single.png";

  const runB = makeRichRun(RUN_B, { completed: true, title: "Second Row Focus Target Run B", branch: "feat/row-b" });

  const { url, root, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
      comments: {
        [STEP_1]: [{ id: COMMENT_1, text: "Initial comment body", createdAt: "2026-12-10T10:10:00.000Z" }],
      },
      screenshots: {
        "portrait-design.png": portraitA,
        "portrait-before.png": portraitB,
        "portrait-after.png": portraitC,
        "portrait-b.png": portraitB,
        "portrait-single.png": portraitA,
        "step4-healthy.webp": sampleImg2,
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
  ]);

  const { send, evaluate, waitFor, press } = await connectChromium(t, root);

  // Inject mock Tauri IPC bridge (toggleable to test both desktop timeout and browser mode).
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
      });
      if (!location.search.includes("mode=browser")) {
        window.__mockInvokes = [];
        window.__mockListeners = new Map();
        window.__emitDesktopEvent = (name, payload) => {
          for (const fn of window.__mockListeners.get(name) ?? []) fn({ event: name, payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__mockInvokes.push({ cmd, args });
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
      }
    })();`,
  });

  // ── Finding 6B: Runs list -> click specific case row (RUN_B) -> Back restores focus to EXACT clicked link! ──
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor(`Boolean(document.querySelector('tr[data-run-id="${RUN_B}"] .case-title a'))`);

  await evaluate(`document.querySelector('tr[data-run-id="${RUN_B}"] .case-title a').click()`);
  await waitFor('Boolean(document.querySelector(".case-sticky-header .case-back"))');
  await evaluate('document.querySelector(".case-sticky-header .case-back").click()');
  await waitFor(`Boolean(document.querySelector('tr[data-run-id="${RUN_B}"] .case-title a'))`);
  const exactRowLinkFocused = await evaluate(`document.activeElement === document.querySelector('tr[data-run-id="${RUN_B}"] .case-title a')`);
  assert.equal(exactRowLinkFocused, true, "Back from Case Detail must restore focus to the exact clicked case link in runs list");

  // Direct URL entry (no list click) -> Back falls back cleanly to list heading (h1)
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_A}` });
  await waitFor('document.querySelectorAll(".exhibit").length === 5 && document.querySelectorAll(".exhibit .shot-open").length >= 7');
  await evaluate('document.querySelector(".case-sticky-header .case-back").click()');
  await waitFor('Boolean(document.querySelector("table.runs-table"))');
  assert.equal(await evaluate('document.activeElement?.tagName === "H1"'), true, "Direct URL entry Back should fall back to list heading");

  // Re-open RUN_A from runs list for the remaining checks at 640x480!
  await evaluate(`document.querySelector('tr[data-run-id="${RUN_A}"] .case-title a').click()`);
  await waitFor('document.querySelectorAll(".exhibit").length === 5 && document.querySelectorAll(".exhibit .shot-open").length >= 7');

  // ── Finding 4: 375x667 portrait photo fits 100% inside 640x480 zoom stage in BOTH Light and Dark (1-photo + multi-photo + after switch) ──
  const verifyZoomFit = async (label) => {
    const metrics = await evaluate(`(() => {
      const dialog = document.querySelector("dialog.zoom-dialog[open]");
      const stage = dialog.querySelector(".zoom-viewport");
      const img = dialog.querySelector(".zoom-image");
      const sr = stage.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      return {
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        stage: { top: sr.top, bottom: sr.bottom, left: sr.left, right: sr.right, w: sr.width, h: sr.height },
        img: { top: ir.top, bottom: ir.bottom, left: ir.left, right: ir.right, w: ir.width, h: ir.height },
        fitsStage: ir.width > 0 && ir.height > 0 &&
          ir.top >= sr.top - 0.5 && ir.bottom <= sr.bottom + 0.5 &&
          ir.left >= sr.left - 0.5 && ir.right <= sr.right + 0.5,
        fitsViewport: ir.top >= 0 && ir.bottom <= 480.5 && ir.left >= 0 && ir.right <= 640.5,
      };
    })()`);
    assert.equal(metrics.naturalWidth, 375, `${label}: naturalWidth`);
    assert.equal(metrics.naturalHeight, 667, `${label}: naturalHeight`);
    assert.equal(metrics.fitsStage, true, `${label}: portrait image must fit 100% inside zoom stage: ${JSON.stringify(metrics)}`);
    assert.equal(metrics.fitsViewport, true, `${label}: portrait image must fit 100% inside 640x480 viewport: ${JSON.stringify(metrics)}`);
  };

  for (const themeName of ["light", "dark"]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: themeName }] });
    // Single-photo item (STEP_3, exhibit 2)
    await evaluate('document.querySelectorAll(".exhibit")[2].querySelector(".shot-open").click()');
    await waitFor('Boolean(document.querySelector("dialog.zoom-dialog[open] .zoom-image")) && document.querySelector("dialog.zoom-dialog[open] .zoom-image").naturalHeight === 667');
    assert.equal(await evaluate('document.querySelector("dialog.zoom-dialog[open] .zoom-nav").hidden'), true);
    await verifyZoomFit(`${themeName}-single-375x667`);
    await press("Escape", "Escape", 27);
    await waitFor('!document.querySelector("dialog.zoom-dialog")');

    // Multi-photo item (STEP_1, exhibit 0): photo 1 -> ArrowRight -> photo 2 -> ArrowLeft -> photo 1
    await evaluate('document.querySelectorAll(".exhibit")[0].querySelectorAll(".shot-open")[0].click()');
    await waitFor('Boolean(document.querySelector("dialog.zoom-dialog[open] .zoom-image")) && document.querySelector("dialog.zoom-dialog[open] .zoom-image").naturalHeight === 667');
    assert.equal(await evaluate('document.querySelector("dialog.zoom-dialog[open] .zoom-nav").hidden'), false);
    await verifyZoomFit(`${themeName}-multi-photo1-375x667`);
    await press("ArrowRight", "ArrowRight", 39);
    await waitFor('document.querySelector("dialog.zoom-dialog[open] .zoom-pos").textContent.includes("2") && !document.querySelector("dialog.zoom-dialog[open] .zoom-image").classList.contains("is-swapping")');
    await verifyZoomFit(`${themeName}-multi-photo2-375x667`);
    await press("ArrowLeft", "ArrowLeft", 37);
    await waitFor('document.querySelector("dialog.zoom-dialog[open] .zoom-pos").textContent.includes("1") && !document.querySelector("dialog.zoom-dialog[open] .zoom-image").classList.contains("is-swapping")');
    await verifyZoomFit(`${themeName}-multi-back-photo1-375x667`);
    await press("Escape", "Escape", 27);
    await waitFor('!document.querySelector("dialog.zoom-dialog")');
  }

  // ── Finding 5: Collapsed Case Detail body unreachable via Tab at mid-scroll & handles active focus inside body during collapse ──
  await evaluate(`(async () => {
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    document.querySelector(".case-header-clip details > summary").focus();
  })()`);
  assert.equal(await evaluate('document.querySelector(".case-header-clip").contains(document.activeElement)'), true);

  // Scroll to mid-collapse where body becomes visually hidden (0.45 <= p < 1) -> focus MUST move to visible sticky control!
  const midCollapseFocus = await evaluate(`(async () => {
    const spacer = document.querySelector(".case-header-spacer");
    const midY = Math.round((spacer?.offsetHeight || 260) * 0.7);
    window.scrollTo(0, midY);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hdr = document.querySelector(".case-sticky-header");
    const clip = hdr.querySelector(".case-header-clip");
    return {
      progress: Number(hdr.dataset.collapseProgress),
      clipInert: Boolean(clip.inert),
      clipVisibility: getComputedStyle(clip).visibility,
      clipAriaHidden: clip.getAttribute("aria-hidden"),
      activeInsideClip: clip.contains(document.activeElement),
      activeIsBack: document.activeElement === hdr.querySelector(".case-back"),
    };
  })()`);
  assert.ok(midCollapseFocus.progress >= 0.45 && midCollapseFocus.progress < 1, `Expected mid-scroll collapse progress in [0.45, 1), got ${midCollapseFocus.progress}`);
  assert.equal(midCollapseFocus.clipInert, true);
  assert.equal(midCollapseFocus.clipVisibility, "hidden");
  assert.equal(midCollapseFocus.clipAriaHidden, "true");
  assert.equal(midCollapseFocus.activeInsideClip, false, "Focus must not stay trapped inside hidden collapsed body");
  assert.equal(midCollapseFocus.activeIsBack, true, "Focus must move gracefully to sticky header control (.case-back)");

  // Press Tab & Shift+Tab while mid-scrolled -> whenever header body is hidden (p >= 0.45), focus MUST NEVER land inside .case-header-clip!
  for (let i = 0; i < 6; i++) {
    await press("Tab", "Tab", 9);
    const step = await evaluate(`(() => {
      const hdr = document.querySelector(".case-sticky-header");
      const clip = hdr.querySelector(".case-header-clip");
      return { p: Number(hdr.dataset.collapseProgress), inClip: clip.contains(document.activeElement) };
    })()`);
    if (step.p >= 0.45) assert.equal(step.inClip, false, `Tab #${i + 1} must never land inside hidden .case-header-clip (p=${step.p})`);
  }
  // Verify at 1280x840 where sticky .case-navigation stays mid-viewport so scrollY stays locked at mid-scroll across Tab & Shift+Tab!
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  const desktopMid = await evaluate(`(async () => {
    const spacer = document.querySelector(".case-header-spacer");
    window.scrollTo(0, Math.round((spacer?.offsetHeight || 220) * 0.72));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hdr = document.querySelector(".case-sticky-header");
    hdr.querySelector(".case-back").focus();
    return Number(hdr.dataset.collapseProgress);
  })()`);
  assert.ok(desktopMid >= 0.45 && desktopMid < 1, `Expected desktop mid-scroll p in [0.45, 1), got ${desktopMid}`);
  for (let i = 0; i < 5; i++) {
    await press("Tab", "Tab", 9);
    const step = await evaluate(`(() => {
      const hdr = document.querySelector(".case-sticky-header");
      return { p: Number(hdr.dataset.collapseProgress), inClip: hdr.querySelector(".case-header-clip").contains(document.activeElement) };
    })()`);
    assert.ok(step.p >= 0.45, `Desktop Tab #${i + 1} stayed mid-scrolled (p=${step.p})`);
    assert.equal(step.inClip, false, `Desktop Tab #${i + 1} must never land inside hidden .case-header-clip`);
  }
  for (let i = 0; i < 5; i++) {
    await press("Tab", "Tab", 9, 8);
    const step = await evaluate(`(() => {
      const hdr = document.querySelector(".case-sticky-header");
      return { p: Number(hdr.dataset.collapseProgress), inClip: hdr.querySelector(".case-header-clip").contains(document.activeElement) };
    })()`);
    assert.ok(step.p >= 0.45, `Desktop Shift+Tab #${i + 1} stayed mid-scrolled (p=${step.p})`);
    assert.equal(step.inClip, false, `Desktop Shift+Tab #${i + 1} must never land inside hidden .case-header-clip`);
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(async () => {
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`);

  // ── Finding 6A: ⋮ menu Tab closes menu & releases scroll-lock; Escape & outside-click restore focus to ⋮ trigger ──
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  assert.equal(await evaluate('document.documentElement.classList.contains("is-case-menu-open")'), true);
  await press("Tab", "Tab", 9);
  const afterMenuTab = await evaluate(`({
    menuStillOpen: Boolean(document.querySelector(".case-menu")),
    scrollLockActive: document.documentElement.classList.contains("is-case-menu-open"),
    expanded: document.querySelector(".case-menu-trigger").getAttribute("aria-expanded"),
  })`);
  assert.deepEqual(afterMenuTab, { menuStillOpen: false, scrollLockActive: false, expanded: "false" });

  // Escape restores focus to ⋮ trigger
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await press("Escape", "Escape", 27);
  assert.deepEqual(await evaluate(`({
    menuOpen: Boolean(document.querySelector(".case-menu")),
    scrollLock: document.documentElement.classList.contains("is-case-menu-open"),
    focusedTrigger: document.activeElement === document.querySelector(".case-menu-trigger"),
  })`), { menuOpen: false, scrollLock: false, focusedTrigger: true });

  // Outside click on empty background restores focus to ⋮ trigger and releases scroll-lock
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 240, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 10, y: 240, button: "left", clickCount: 1 });
  assert.deepEqual(await evaluate(`({
    menuOpen: Boolean(document.querySelector(".case-menu")),
    scrollLock: document.documentElement.classList.contains("is-case-menu-open"),
    focusedTrigger: document.activeElement === document.querySelector(".case-menu-trigger"),
  })`), { menuOpen: false, scrollLock: false, focusedTrigger: true });

  // ── Finding 7 & Re-Review Finding 3 (Desktop mode): requestId-correlated HTML export completion ──
  // 1) Idle state (no pending request) receiving stray completion events MUST NOT mutate UI state!
  await evaluate(`(() => {
    document.querySelectorAll(".exhibit-select input")[0].click();
    document.querySelectorAll(".exhibit-select input")[1].click();
  })()`);
  await waitFor('!document.querySelector(".export-remote").hidden');
  const idleStrayResult = await evaluate(`(async () => {
    const bar = document.querySelector(".export-remote");
    window.__emitDesktopEvent("alibai://download-finished", {
      success: true,
      path: "/tmp/stray-no-id.html",
      displayPath: "/tmp/stray-no-id.html",
    });
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: "stray-unrequested-id",
      success: true,
      path: "/tmp/stray-with-id.html",
      displayPath: "/tmp/stray-with-id.html",
    });
    await new Promise((r) => setTimeout(r, 40));
    return {
      barState: bar.dataset.barState,
      hasReveal: Boolean(bar.querySelector(".remote-reveal")),
      hasToast: Boolean(document.querySelector(".viewer-toast")),
      selection: bar.querySelector(".selection-count").textContent,
    };
  })()`);
  assert.deepEqual(idleStrayResult, {
    barState: "selection",
    hasReveal: false,
    hasToast: false,
    selection: "2개 선택",
  }, "Idle state must completely ignore stray HTML export completion events");

  // 2) Same selection -> attempt #1 times out (selection preserved) -> stale completion for req #1 arrives while idle AND during Retry attempt #2 (req #2) -> MUST NOT settle attempt #2! Only req #2 settles attempt #2 cleanly!
  await evaluate(`(() => {
    exportReport.desktopDownloadTimeoutMs = 150;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origClick; };
  })()`);
  await evaluate('document.querySelector(".export-remote .report-html").click()');
  await waitFor('document.querySelector(".export-remote").dataset.barState === "failure"', 3000);
  const desktopTimeoutState = await evaluate(`(() => {
    const bar = document.querySelector(".export-remote");
    const regs = window.__mockInvokes.filter((c) => c.cmd === "register_html_export");
    return {
      barState: bar.dataset.barState,
      failureReason: bar.dataset.failureReason,
      hasRetry: Boolean(bar.querySelector(".remote-retry")),
      hasClose: Boolean(bar.querySelector(".remote-close-fail")),
      requestId1: regs.at(-1)?.args?.requestId || "",
    };
  })()`);
  assert.equal(desktopTimeoutState.barState, "failure");
  assert.equal(desktopTimeoutState.failureReason, "timeout");
  assert.equal(desktopTimeoutState.hasRetry, true);
  assert.equal(desktopTimeoutState.hasClose, true);
  assert.ok(desktopTimeoutState.requestId1.length > 0, "Attempt #1 must register a unique requestId");

  // Stray late event for timed-out attempt #1 while sitting on timeout failure screen must be ignored!
  const staleDuringFailure = await evaluate(`(async () => {
    const bar = document.querySelector(".export-remote");
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: ${JSON.stringify(desktopTimeoutState.requestId1)},
      success: true,
      path: "/tmp/stale-after-timeout.html",
      displayPath: "/tmp/stale-after-timeout.html",
    });
    await new Promise((r) => setTimeout(r, 40));
    return { barState: bar.dataset.barState, hasToast: Boolean(document.querySelector(".viewer-toast")) };
  })()`);
  assert.deepEqual(staleDuringFailure, { barState: "failure", hasToast: false });

  // Click Retry -> starts attempt #2 with a fresh requestId #2; give it enough timeout to test stale req #1 arrival mid-flight!
  await evaluate(`(() => {
    exportReport.desktopDownloadTimeoutMs = 4000;
    window.__prevRegCount = window.__mockInvokes.filter((c) => c.cmd === "register_html_export").length;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origClick; };
    document.querySelector(".export-remote .remote-retry").click();
  })()`);
  await waitFor('window.__mockInvokes.filter((c) => c.cmd === "register_html_export").length > window.__prevRegCount');
  const retryRaceCheck = await evaluate(`(async () => {
    const bar = document.querySelector(".export-remote");
    const regs = window.__mockInvokes.filter((c) => c.cmd === "register_html_export");
    const req2 = regs.at(-1)?.args?.requestId || "";
    // Late stale completion for attempt #1 arrives while attempt #2 is in-flight!
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: ${JSON.stringify(desktopTimeoutState.requestId1)},
      success: true,
      path: "/tmp/stale-attempt-1.html",
      displayPath: "/tmp/stale-attempt-1.html",
    });
    await new Promise((r) => setTimeout(r, 60));
    const afterStale = {
      barState: bar.dataset.barState,
      hasReveal: Boolean(bar.querySelector(".remote-reveal")),
      hasToast: Boolean(document.querySelector(".viewer-toast")),
    };
    // Now matching completion for attempt #2 arrives -> settles attempt #2 cleanly!
    showDownloadToast.autoDismissMs = 60000;
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: req2,
      success: true,
      path: "/tmp/fresh-attempt-2.html",
      displayPath: "/tmp/fresh-attempt-2.html",
    });
    await new Promise((r) => setTimeout(r, 60));
    const afterMatch = {
      barState: bar.dataset.barState,
      shortPath: bar.querySelector(".remote-feedback-path")?.textContent || "",
      hasReveal: Boolean(bar.querySelector(".remote-reveal")),
    };
    bar.querySelector(".remote-dismiss")?.click();
    return {
      req2,
      afterStale,
      afterMatch,
      preservedSelection: bar.querySelector(".selection-count").textContent,
    };
  })()`);
  assert.ok(retryRaceCheck.req2.length > 0);
  assert.notEqual(retryRaceCheck.req2, desktopTimeoutState.requestId1, "Retry must allocate a brand-new requestId");
  assert.deepEqual(retryRaceCheck.afterStale, { barState: "preparing", hasReveal: false, hasToast: false },
    "Stale requestId #1 completion must NOT flip attempt #2 to success");
  assert.deepEqual(retryRaceCheck.afterMatch, { barState: "success", shortPath: "fresh-attempt-2.html", hasReveal: true },
    "Matching requestId #2 completion must settle attempt #2 cleanly");
  assert.equal(retryRaceCheck.preservedSelection, "2개 선택", "Selection must remain preserved after retry completion");

  // ── Finding 1B UI: Partial timeline delete when exclusive screenshot fails MUST NOT render full-success toast ──
  if (process.platform !== "win32") {
    const shotsDirA = join(dataDir, "runs", RUN_A, "screenshots");
    await evaluate('document.querySelector(".case-menu-trigger").click()');
    await waitFor('Boolean(document.querySelector(".case-menu"))');
    await evaluate('document.querySelector(\'[data-case-menu-action="edit-timeline"]\').click()');
    await waitFor('document.querySelector(".case-detail").classList.contains("is-editing")');
    await evaluate('document.querySelectorAll(".timeline-remove-btn")[2].click()');
    await evaluate('document.querySelector(".case-edit-done").click()');
    await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").disabled');
    await chmod(shotsDirA, 0o500);
    try {
      await evaluate('document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").click()');
      await waitFor('!document.querySelector("dialog.confirm-sheet") && Boolean(document.querySelector(".viewer-toast"))');
    } finally {
      await chmod(shotsDirA, 0o700);
    }
    const partialToast = await evaluate(`(() => {
      const toast = document.querySelector(".viewer-toast");
      return {
        isSuccess: toast.classList.contains("is-success"),
        isWarning: toast.classList.contains("is-warning"),
        role: toast.getAttribute("role"),
        text: toast.textContent,
      };
    })()`);
    assert.equal(partialToast.isSuccess, false, "Exclusive photo cleanup failure must NEVER render full-success toast");
    assert.equal(partialToast.isWarning, true, "Exclusive photo cleanup failure must render warning toast");
    assert.equal(partialToast.role, "alert");
    assert.match(partialToast.text, /portrait-single\.png/);
    // Re-Review Finding 1 UI: Warning toast AND case pending banner provide Retry cleanup; clicking Retry after unlocking removes the leftover file!
    assert.equal(await evaluate('Boolean(document.querySelector(".viewer-toast .viewer-toast-action"))'), true);
    await waitFor('Boolean(document.querySelector(".case-detail .pending-cleanup-banner:not([hidden])"))');
    await evaluate('document.querySelector(".viewer-toast .viewer-toast-action").click()');
    await waitFor('!document.querySelector(".case-detail .pending-cleanup-banner")');
    assert.equal(await exists(join(shotsDirA, "portrait-single.png")), false, "UI retry cleanup must remove unlocked leftover exclusive screenshot");
    await evaluate("dismissToast()");
  }

  // ── Finding 2 UI: Full case delete sheet rejects same-count comment edit with 409, preserves newer content, refreshes preview, and allows explicit re-confirm! ──
  await evaluate('document.querySelector(".case-menu-trigger").click()');
  await waitFor('Boolean(document.querySelector(".case-menu"))');
  await evaluate('document.querySelector(\'[data-case-menu-action="delete-case"]\').click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open]")) && !document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").disabled');

  // Edit comment body externally while sheet is open (comment count stays 1!)
  const origin = new URL(url).origin;
  assert.equal((await fetch(`${url}api/comments/${RUN_A}/${STEP_1}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ id: COMMENT_1, action: "edit", text: "Brand-new review comment body" }),
  })).status, 200);

  // First confirm -> rejected with 409, sheet stays open with conflict message AND re-enabled Delete button!
  await evaluate('document.querySelector("dialog.confirm-sheet .confirm-sheet-danger").click()');
  await waitFor('Boolean(document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-error:not([hidden])")) && !document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-danger").disabled');
  assert.equal(await exists(join(dataDir, "runs", RUN_A, "run.json")), true, "Newer case must remain untouched on 409 conflict");
  assert.equal(JSON.parse(await readFile(join(dataDir, "runs", RUN_A, "comments.json"), "utf8"))[STEP_1][0].text, "Brand-new review comment body");
  assert.equal(await evaluate('document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-danger").hidden'), false, "Delete button must remain visible for explicit re-confirm");

  // Explicitly re-confirm against refreshed preview -> now deletes cleanly!
  await evaluate('document.querySelector("dialog.confirm-sheet[open] .confirm-sheet-danger").click()');
  await waitFor('Boolean(document.querySelector("table.runs-table"))');
  assert.equal(await exists(join(dataDir, "runs", RUN_A)), false);
  assert.equal(await exists(join(dataDir, "runs", RUN_B, "run.json")), true);

  // ── Finding 7 (Browser mode, no __TAURI__): HTML export does NOT show fake "saved" success and preserves selection ──
  await send("Page.navigate", { url: `${url}?lang=ko&mode=browser#case/${RUN_B}` });
  await waitFor('Boolean(document.querySelector(".case-sticky-header")) && document.querySelectorAll(".exhibit-select input").length >= 2');
  await evaluate(`(() => {
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origClick; };
    document.querySelectorAll(".exhibit-select input")[0].click();
  })()`);
  await waitFor('!document.querySelector(".export-remote").hidden');
  await evaluate('document.querySelector(".export-remote .report-html").click()');
  await waitFor('!document.querySelector(".export-remote .report-html").disabled');
  const browserHtmlState = await evaluate(`({
    barState: document.querySelector(".export-remote").dataset.barState,
    selection: document.querySelector(".export-remote .selection-count").textContent,
  })`);
  assert.deepEqual(browserHtmlState, { barState: "selection", selection: "1개 선택" });

  assert.deepEqual(await evaluate("window.__cspViolations"), []);
});

test("Re-Review Finding 1: leftover exclusive screenshots after partial timeline deletion are persisted, retryable immediately & after restart, idempotent on duplicate retry, and preserved if later referenced by any item or run", async (t) => {
  if (process.platform === "win32") return;
  const runA = makeRichRun(RUN_A, { completed: true, title: "Leftover Screenshot Retry Target" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Cross-Run Reference Holder", branch: "feat/cross-ref" });
  const { root, url, dataDir, server } = await createIsolatedViewer(t, [
    {
      run: runA,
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
  ]);

  const shotsDirA = join(dataDir, "runs", RUN_A, "screenshots");
  const runJsonPathA = join(dataDir, "runs", RUN_A, "run.json");
  const shotsDirB = join(dataDir, "runs", RUN_B, "screenshots");
  const runJsonPathB = join(dataDir, "runs", RUN_B, "run.json");

  const apiPost = (baseUrl, path, body) => {
    const origin = new URL(baseUrl).origin;
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  // ── 1A: Immediate retry after unlocking deletes leftover exclusive file cleanly ──
  const prev3 = await (await apiPost(url, "api/runs/items/delete", { action: "preview", runId: RUN_A, items: [STEP_3] })).json();
  await chmod(shotsDirA, 0o500);
  let del3;
  try {
    const res = await apiPost(url, "api/runs/items/delete", {
      action: "delete",
      runId: RUN_A,
      items: [STEP_3],
      revision: prev3.revision,
    });
    assert.equal(res.status, 200);
    del3 = await res.json();
  } finally {
    await chmod(shotsDirA, 0o700);
  }
  assert.equal(del3.partialCleanupFailure, true);
  assert.deepEqual(del3.failedScreenshots, ["screenshots/step3-only.webp"]);
  assert.equal(await exists(join(shotsDirA, "step3-only.webp")), true);

  const listedBeforeImmediate = await (await fetch(`${url}api/runs`)).json();
  assert.equal(listedBeforeImmediate.pendingLeftovers.length, 1);
  assert.equal(listedBeforeImmediate.pendingLeftovers[0].kind, "screenshot");
  assert.equal(listedBeforeImmediate.pendingLeftovers[0].relPath, "screenshots/step3-only.webp");

  const immediateRetry = await (await apiPost(url, "api/runs/cleanup-pending", {})).json();
  assert.equal(immediateRetry.removed.length, 1);
  assert.equal(immediateRetry.failed.length, 0);
  assert.equal(immediateRetry.pendingLeftovers.length, 0);
  assert.equal(await exists(join(shotsDirA, "step3-only.webp")), false, "Immediate retry must delete unlocked leftover screenshot");

  // ── 1B: Duplicate retry is completely idempotent (no error/crash) ──
  const dupRes = await apiPost(url, "api/runs/cleanup-pending", {});
  assert.equal(dupRes.status, 200);
  const dupBody = await dupRes.json();
  assert.equal(dupBody.alreadyAbsent, true);
  assert.deepEqual(dupBody.removed, []);
  assert.deepEqual(dupBody.failed, []);
  assert.deepEqual(dupBody.pendingLeftovers, []);

  // ── 1C: Retry after simulated app/server restart succeeds cleanly ──
  const prev2 = await (await apiPost(url, "api/runs/items/delete", { action: "preview", runId: RUN_A, items: [STEP_2] })).json();
  await chmod(shotsDirA, 0o500);
  try {
    const res = await apiPost(url, "api/runs/items/delete", {
      action: "delete",
      runId: RUN_A,
      items: [STEP_2],
      revision: prev2.revision,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).partialCleanupFailure, true);
  } finally {
    await chmod(shotsDirA, 0o700);
  }
  assert.equal(await exists(join(shotsDirA, "step2-after.webp")), true);

  // Close initial server and start a brand-new server instance (fresh RunStore, fresh caches)
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  const restarted = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    restarted.server.close(resolve);
    restarted.server.closeAllConnections();
  }));

  const listedAfterRestart = await (await fetch(`${restarted.url}api/runs`)).json();
  assert.equal(listedAfterRestart.pendingLeftovers.length, 1);
  assert.equal(listedAfterRestart.pendingLeftovers[0].relPath, "screenshots/step2-after.webp");

  const restartRetry = await (await apiPost(restarted.url, "api/runs/cleanup-pending", {})).json();
  assert.equal(restartRetry.removed.length, 1);
  assert.equal(restartRetry.failed.length, 0);
  assert.equal(restartRetry.pendingLeftovers.length, 0);
  assert.equal(await exists(join(shotsDirA, "step2-after.webp")), false, "Post-restart retry must delete leftover screenshot");

  // ── 1D: Later-referenced photo (by another timeline item in same run AND by another run) is PRESERVED on retry! ──
  const prev1 = await (await apiPost(restarted.url, "api/runs/items/delete", { action: "preview", runId: RUN_A, items: [STEP_1] })).json();
  await chmod(shotsDirA, 0o500);
  try {
    const res = await apiPost(restarted.url, "api/runs/items/delete", {
      action: "delete",
      runId: RUN_A,
      items: [STEP_1],
      revision: prev1.revision,
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.partialCleanupFailure, true);
    assert.ok(body.failedScreenshots.includes("screenshots/step1-before.webp"));
    assert.ok(body.failedScreenshots.includes("screenshots/step1-after.webp"));
  } finally {
    await chmod(shotsDirA, 0o700);
  }

  // Re-reference `step1-before.webp` from another remaining timeline item (STEP_4) in the SAME run!
  const latestRunA = JSON.parse(await readFile(runJsonPathA, "utf8"));
  const step4 = latestRunA.steps.find((s) => s.id === STEP_4);
  step4.after = "screenshots/step1-before.webp";
  await writeFile(runJsonPathA, JSON.stringify(latestRunA, null, 2));

  // Re-reference `step1-after.webp` from ANOTHER run (`RUN_B`) via hardlink to the exact same file on disk!
  const crossRefFile = join(shotsDirB, "linked-from-run-a.webp");
  await hardlink(join(shotsDirA, "step1-after.webp"), crossRefFile);
  const latestRunB = JSON.parse(await readFile(runJsonPathB, "utf8"));
  const runBStep3 = latestRunB.steps.find((s) => s.id === STEP_3);
  runBStep3.after = "screenshots/linked-from-run-a.webp";
  await writeFile(runJsonPathB, JSON.stringify(latestRunB, null, 2));

  const preserveRetry = await (await apiPost(restarted.url, "api/runs/cleanup-pending", {})).json();
  assert.equal(preserveRetry.failed.length, 0);
  assert.equal(preserveRetry.pendingLeftovers.length, 0, "Preserved files must be cleared from pending list");
  assert.equal(preserveRetry.skipped.filter((s) => s.reason === "still_referenced").length >= 2, true);
  assert.equal(await exists(join(shotsDirA, "step1-before.webp")), true, "Same-run later-referenced screenshot must be preserved on disk");
  assert.equal(await exists(join(shotsDirA, "step1-after.webp")), true, "Cross-run later-referenced screenshot must be preserved on disk");
  assert.equal(await exists(crossRefFile), true);

  // Also ensure subsequent duplicate retry stays clean & idempotent without touching preserved files
  const finalDup = await (await apiPost(restarted.url, "api/runs/cleanup-pending", {})).json();
  assert.equal(finalDup.alreadyAbsent, true);
  assert.equal(await exists(join(shotsDirA, "step1-before.webp")), true);
  assert.equal(await exists(join(shotsDirA, "step1-after.webp")), true);
});

test("Re-Review Finding 2: full case deletion pre-check rollback failure preserves staged file, surfaces honest recovery record, and recovers cleanly once permissions return", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Fault-Injected Rollback Recovery Run" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Unrelated Healthy Run", branch: "feat/untouched" });
  const { url, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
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
  ]);

  const firstSortedOriginal = join(dataDir, "runs", RUN_A, "screenshots", "shared-design.webp");
  const originalBytes = await readFile(firstSortedOriginal);

  // Deterministic fault injection:
  // 1) Moving file #1 into `.delete-check-*` SUCCEEDS.
  // 2) Moving file #2 into `.delete-check-*` FAILS with EACCES.
  // 3) Restoring file #1 from `.delete-check-*` back to original path ALSO FAILS with EACCES!
  class FaultInjectingRollbackStore extends RunStore {
    constructor(dir) {
      super(dir);
      this.stageMoveCount = 0;
      this.blockRestores = true;
    }

    async renamePath(from, to) {
      const movingIntoStage = to.includes(".delete-check-");
      const restoringFromStage = from.includes(".delete-check-");
      if (movingIntoStage) {
        this.stageMoveCount++;
        if (this.stageMoveCount === 2) {
          throw Object.assign(new Error("EACCES: simulated failure on file #2 move"), { code: "EACCES" });
        }
      }
      if (restoringFromStage && this.blockRestores) {
        throw Object.assign(new Error("EACCES: simulated rollback restore failure on file #1"), { code: "EACCES" });
      }
      return super.renamePath(from, to);
    }
  }

  const faultStore = new FaultInjectingRollbackStore(dataDir);
  const preview = await faultStore.deletionPreview(RUN_A);

  let caughtError = null;
  try {
    await faultStore.deleteRun(RUN_A, { revision: preview.revision, comments: preview.comments });
  } catch (error) {
    caughtError = error;
  }

  // Assert honest error (NEVER claims case is untouched/intact!) and tracked recovery metadata.
  assert.ok(caughtError, "deleteRun must reject when move and rollback restore both fail");
  assert.equal(caughtError.code, "pending_leftover");
  assert.doesNotMatch(caughtError.message, /preserved intact|untouched/i, "Error must NEVER claim the case is intact when a file remains displaced");
  assert.match(caughtError.message, /NOT intact|displaced/i);
  assert.ok(caughtError.pendingLeftover, "Must attach tracked pendingLeftover recovery info");
  assert.equal(caughtError.pendingLeftover.kind, "displaced_recovery");
  assert.equal(caughtError.pendingLeftover.runId, RUN_A);
  assert.equal(caughtError.pendingLeftover.originalPath, firstSortedOriginal);
  assert.ok(caughtError.pendingLeftover.stagedPath.includes(".delete-check-"));

  const stagedCopyPath = caughtError.pendingLeftover.stagedPath;
  // 1. Staged copy of file #1 MUST still exist intact on disk with exact original bytes!
  assert.equal(await exists(firstSortedOriginal), false, "Original path was moved and failed to restore");
  assert.equal(await exists(stagedCopyPath), true, "Staged copy of file #1 MUST NOT be deleted when rollback restore fails!");
  assert.deepEqual(await readFile(stagedCopyPath), originalBytes, "Staged copy bytes must be 100% intact");

  // 2. Tracked recovery record is persisted in `.cleanup-pending/manifest.json` and surfaced via `/api/runs`!
  const manifest = JSON.parse(await readFile(join(dataDir, "runs", ".cleanup-pending", "manifest.json"), "utf8"));
  assert.equal(manifest.version, 2);
  assert.ok(manifest.displaced?.[caughtError.pendingLeftover.id], "Manifest must persist displaced recovery entry");

  const listedWhileDisplaced = await (await fetch(`${url}api/runs`)).json();
  const surfaced = listedWhileDisplaced.pendingLeftovers.find((item) => item.id === caughtError.pendingLeftover.id);
  assert.ok(surfaced, "/api/runs must surface displaced recovery entry in pendingLeftovers");
  assert.equal(surfaced.kind, "displaced_recovery");
  assert.equal(surfaced.stagedPath, stagedCopyPath);
  assert.equal(surfaced.originalPath, firstSortedOriginal);

  // Attempting recovery while permissions are STILL blocked MUST preserve stagedCopyPath (NEVER delete it)!
  const blockedRetry = await faultStore.cleanupPendingRuns();
  assert.equal(blockedRetry.failed.length, 1);
  assert.equal(blockedRetry.pendingLeftovers.length, 1);
  assert.equal(await exists(stagedCopyPath), true, "Failed recovery retry must still preserve staged file on disk");

  // 3. Once permissions recover, calling POST /api/runs/cleanup-pending restores file #1 cleanly back to its original path!
  const origin = new URL(url).origin;
  const recoverRes = await fetch(`${url}api/runs/cleanup-pending`, {
    method: "POST",
    headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(recoverRes.status, 200);
  const recoverBody = await recoverRes.json();
  assert.equal(recoverBody.failed.length, 0);
  assert.equal(recoverBody.pendingLeftovers.length, 0);
  assert.equal(recoverBody.restored.length, 1);
  assert.equal(recoverBody.restored[0].originalPath, firstSortedOriginal);
  assert.equal(recoverBody.restored[0].stagedPath, stagedCopyPath);

  assert.equal(await exists(firstSortedOriginal), true, "File #1 must be restored to its exact original path");
  assert.deepEqual(await readFile(firstSortedOriginal), originalBytes, "Restored file bytes must match original 100%");
  assert.equal(await exists(stagedCopyPath), false, "Staged file should be moved back out of staging dir");
  assert.equal(await exists(caughtError.pendingLeftover.path), false, "Empty staging dir should be removed after recovery");

  const listedAfterRecovery = await (await fetch(`${url}api/runs`)).json();
  assert.equal(listedAfterRecovery.pendingLeftovers.length, 0);
  assert.equal(listedAfterRecovery.runs.some((r) => r.id === RUN_A), true);
  assert.equal(listedAfterRecovery.runs.some((r) => r.id === RUN_B), true);
});

test("Concurrent partial timeline deletions register both locked screenshots cleanly across lock contention and registration errors never silently drop leftovers", async (t) => {
  if (process.platform === "win32") return;

  const runA = makeRichRun(RUN_A, { completed: true, title: "Concurrent Partial Delete Run A" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Concurrent Partial Delete Run B", branch: "feat/concurrent-b" });
  const initialCommentsA = {
    [STEP_2]: [{ id: COMMENT_1, text: "Run A step 2 comment", createdAt: "2026-12-10T10:10:00.000Z" }],
  };
  const { server, url, root, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
      comments: initialCommentsA,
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
  ]);

  const shotsDirA = join(dataDir, "runs", RUN_A, "screenshots");
  const shotsDirB = join(dataDir, "runs", RUN_B, "screenshots");
  const pendingRoot = join(dataDir, "runs", ".cleanup-pending");
  const manifestPath = join(pendingRoot, "manifest.json");
  const manifestLockPath = join(pendingRoot, ".manifest.lock");

  const apiPost = (baseUrl, path, body) => {
    const origin = new URL(baseUrl).origin;
    return fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  // ── Part 1: Two concurrent partial timeline deletions on Run A & Run B contending on `.cleanup-pending/.manifest.lock` ──
  const [prevA, prevB] = await Promise.all([
    apiPost(url, "api/runs/items/delete", { action: "preview", runId: RUN_A, items: [STEP_3] }).then((r) => r.json()),
    apiPost(url, "api/runs/items/delete", { action: "preview", runId: RUN_B, items: [STEP_3] }).then((r) => r.json()),
  ]);

  // Simulate an external writer briefly holding `.cleanup-pending/.manifest.lock` while BOTH partial deletions run concurrently.
  await mkdir(manifestLockPath, { recursive: true });
  const releaseLockTimer = setTimeout(() => {
    void rmdir(manifestLockPath).catch(() => {});
  }, 80);

  await chmod(shotsDirA, 0o500);
  await chmod(shotsDirB, 0o500);
  let resA;
  let resB;
  try {
    [resA, resB] = await Promise.all([
      apiPost(url, "api/runs/items/delete", {
        action: "delete",
        runId: RUN_A,
        items: [STEP_3],
        revision: prevA.revision,
      }),
      apiPost(url, "api/runs/items/delete", {
        action: "delete",
        runId: RUN_B,
        items: [STEP_3],
        revision: prevB.revision,
      }),
    ]);
  } finally {
    clearTimeout(releaseLockTimer);
    await rmdir(manifestLockPath).catch(() => {});
    await chmod(shotsDirA, 0o700);
    await chmod(shotsDirB, 0o700);
  }

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const bodyA = await resA.json();
  const bodyB = await resB.json();
  assert.equal(bodyA.partialCleanupFailure, true);
  assert.equal(bodyB.partialCleanupFailure, true);
  assert.deepEqual(bodyA.failedScreenshots, ["screenshots/step3-only.webp"]);
  assert.deepEqual(bodyB.failedScreenshots, ["screenshots/step3-only.webp"]);
  assert.equal(bodyA.pendingLeftovers.length, 1);
  assert.equal(bodyB.pendingLeftovers.length, 1);

  // Immediately after concurrent completion, BOTH pending screenshot entries MUST exist in `.cleanup-pending/manifest.json`.
  const keyA = `${RUN_A}/screenshots/step3-only.webp`;
  const keyB = `${RUN_B}/screenshots/step3-only.webp`;
  const manifestImmediate = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifestImmediate.version, 2);
  assert.ok(manifestImmediate.screenshots?.[keyA], "Run A locked screenshot must be registered in manifest.json");
  assert.ok(manifestImmediate.screenshots?.[keyB], "Run B locked screenshot must be registered in manifest.json");
  assert.equal(await exists(join(shotsDirA, "step3-only.webp")), true);
  assert.equal(await exists(join(shotsDirB, "step3-only.webp")), true);

  // Simulate a full server restart and verify BOTH entries remain tracked in manifest.json and `/api/runs`.
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  const restarted = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    restarted.server.close(resolve);
    restarted.server.closeAllConnections();
  }));

  const listedAfterRestart = await (await fetch(`${restarted.url}api/runs`)).json();
  const leftoverIds = listedAfterRestart.pendingLeftovers.map((item) => item.id).sort();
  assert.deepEqual(leftoverIds, [keyA, keyB].sort(), "Both concurrent leftovers must survive restart");

  // Permissions are now unlocked: calling POST /api/runs/cleanup-pending MUST remove BOTH leftover files cleanly.
  const retryRes = await apiPost(restarted.url, "api/runs/cleanup-pending", {});
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.failed.length, 0);
  assert.equal(retryBody.pendingLeftovers.length, 0);
  assert.equal(retryBody.removed.length, 2);
  assert.deepEqual(retryBody.removed.map((item) => item.id).sort(), [keyA, keyB].sort());
  assert.equal(await exists(join(shotsDirA, "step3-only.webp")), false, "Run A leftover screenshot must be removed");
  assert.equal(await exists(join(shotsDirB, "step3-only.webp")), false, "Run B leftover screenshot must be removed");
  assert.equal(await exists(join(shotsDirA, "step4-healthy.webp")), true, "Unrelated Run A screenshot must remain intact");
  assert.equal(await exists(join(shotsDirB, "step4-healthy.webp")), true, "Unrelated Run B screenshot must remain intact");
  assert.equal(await exists(pendingRoot), false, "Empty .cleanup-pending directory should be pruned after cleanup");

  // ── Part 2: Registration-failure boundary NEVER silently drops a leftover file into an untrackable state ──
  const runJsonPathA = join(dataDir, "runs", RUN_A, "run.json");
  const commentsJsonPathA = join(dataDir, "runs", RUN_A, "comments.json");
  const prevStep2 = await (await apiPost(restarted.url, "api/runs/items/delete", {
    action: "preview",
    runId: RUN_A,
    items: [STEP_2],
  })).json();

  // 2A: Real filesystem manifest error (corrupt `.cleanup-pending/manifest.json`) via HTTP endpoint.
  await mkdir(pendingRoot, { recursive: true });
  await writeFile(manifestPath, "{corrupt-manifest-json", "utf8");
  await chmod(shotsDirA, 0o500);
  try {
    const failedRegRes = await apiPost(restarted.url, "api/runs/items/delete", {
      action: "delete",
      runId: RUN_A,
      items: [STEP_2],
      revision: prevStep2.revision,
    });
    assert.equal(failedRegRes.status, 500, "Manifest registration failure must fail the request instead of silently continuing");
    const errBody = await failedRegRes.json();
    assert.equal(errBody.code, "failed");
    assert.match(errBody.error, /no timeline items were deleted/i);
  } finally {
    await chmod(shotsDirA, 0o700);
    await rm(pendingRoot, { recursive: true, force: true });
  }

  // Verify run.json, comments.json, and step2-after.webp were NOT diverged or silently orphaned!
  const runAfterHttpRegFail = JSON.parse(await readFile(runJsonPathA, "utf8"));
  const commentsAfterHttpRegFail = JSON.parse(await readFile(commentsJsonPathA, "utf8"));
  assert.equal(runAfterHttpRegFail.steps.some((s) => s.id === STEP_2), true, "STEP_2 must remain in run.json when manifest registration fails");
  assert.deepEqual(commentsAfterHttpRegFail, initialCommentsA, "comments.json must remain untouched when manifest registration fails");
  assert.equal(await exists(join(shotsDirA, "step2-after.webp")), true, "Exclusive screenshot must remain intact and referenced");

  // 2B: Fault-injected manifest registration failure on RunStore subclass.
  class FailingManifestStore extends RunStore {
    async updatePendingCleanupManifest() {
      throw new Error("Simulated pending manifest registration failure");
    }
  }
  const faultStore = new FailingManifestStore(dataDir);
  await chmod(shotsDirA, 0o500);
  try {
    await assert.rejects(
      () => faultStore.deleteItems(RUN_A, [STEP_2], prevStep2.revision),
      (err) => err.code === "failed" && err.status === 500 && /Simulated pending manifest registration failure/.test(err.message),
    );
  } finally {
    await chmod(shotsDirA, 0o700);
  }

  const runAfterSubRegFail = JSON.parse(await readFile(runJsonPathA, "utf8"));
  const commentsAfterSubRegFail = JSON.parse(await readFile(commentsJsonPathA, "utf8"));
  assert.equal(runAfterSubRegFail.steps.some((s) => s.id === STEP_2), true, "STEP_2 must remain in run.json after fault-injected registration failure");
  assert.deepEqual(commentsAfterSubRegFail, initialCommentsA, "comments.json must remain untouched after fault-injected registration failure");
  assert.equal(await exists(join(shotsDirA, "step2-after.webp")), true, "Exclusive screenshot must never be silently orphaned");
});

test("Displaced-file restoration preserves staged original and tracking entry when original path is occupied by a directory or file, then restores cleanly once cleared", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Displaced Path Conflict Run A" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Untouched Neighbor Run B", branch: "feat/untouched-b" });
  const { url, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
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
  ]);

  const firstSortedOriginal = join(dataDir, "runs", RUN_A, "screenshots", "shared-design.webp");
  const originalBytes = await readFile(firstSortedOriginal);
  const runBSharedPath = join(dataDir, "runs", RUN_B, "screenshots", "shared-design.webp");
  const runBRunJsonPath = join(dataDir, "runs", RUN_B, "run.json");
  const runBSharedBytes = await readFile(runBSharedPath);
  const runBRunJsonBytes = await readFile(runBRunJsonPath);
  const manifestPath = join(dataDir, "runs", ".cleanup-pending", "manifest.json");

  const apiPost = (path, body) => {
    const origin = new URL(url).origin;
    return fetch(`${url}${path}`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  // Trigger a displaced file recovery entry via deterministic fault injection.
  class DisplacedFaultStore extends RunStore {
    constructor(dir) {
      super(dir);
      this.stageMoveCount = 0;
    }

    async renamePath(from, to) {
      if (to.includes(".delete-check-")) {
        this.stageMoveCount++;
        if (this.stageMoveCount === 2) {
          throw Object.assign(new Error("EACCES: simulated failure on file #2 move"), { code: "EACCES" });
        }
      }
      if (from.includes(".delete-check-")) {
        throw Object.assign(new Error("EACCES: simulated rollback restore failure on file #1"), { code: "EACCES" });
      }
      return super.renamePath(from, to);
    }
  }

  const faultStore = new DisplacedFaultStore(dataDir);
  const preview = await faultStore.deletionPreview(RUN_A);
  let caughtError = null;
  try {
    await faultStore.deleteRun(RUN_A, { revision: preview.revision, comments: preview.comments });
  } catch (error) {
    caughtError = error;
  }
  assert.ok(caughtError);
  assert.equal(caughtError.code, "pending_leftover");
  const recoveryId = caughtError.pendingLeftover.id;
  const stagedCopyPath = caughtError.pendingLeftover.stagedPath;
  const stageDir = caughtError.pendingLeftover.path;
  assert.equal(await exists(firstSortedOriginal), false);
  assert.equal(await exists(stagedCopyPath), true);

  // ── Case 1: Original path is occupied by a DIRECTORY (with a nested sentinel file) ──
  const sentinelInDir = join(firstSortedOriginal, "keep-me.txt");
  await mkdir(firstSortedOriginal, { recursive: true });
  await writeFile(sentinelInDir, "do-not-delete-occupying-directory", "utf8");

  const dirConflictRes = await apiPost("api/runs/cleanup-pending", {});
  assert.equal(dirConflictRes.status, 200);
  const dirConflictBody = await dirConflictRes.json();
  assert.equal(dirConflictBody.restored.length, 0);
  assert.equal(dirConflictBody.removed.length, 0);
  assert.equal(dirConflictBody.failed.length, 1, "Occupied directory must be reported as a conflict failure");
  assert.equal(dirConflictBody.failed[0].id, recoveryId);
  assert.equal(dirConflictBody.failed[0].code, "conflict");
  assert.equal(dirConflictBody.failed[0].path, firstSortedOriginal);
  assert.match(dirConflictBody.failed[0].error, /occupied.*directory|conflict/i);
  assert.equal(dirConflictBody.pendingLeftovers.length, 1, "Pending leftover must remain tracked on directory conflict");
  assert.equal(dirConflictBody.pendingLeftovers[0].id, recoveryId);
  assert.equal(dirConflictBody.pendingLeftovers[0].kind, "displaced_recovery");

  // Staged original, manifest entry, AND the occupying directory must all stay completely intact!
  assert.equal(await exists(stagedCopyPath), true, "Staged original file must remain intact on directory conflict");
  assert.deepEqual(await readFile(stagedCopyPath), originalBytes);
  assert.equal(await exists(sentinelInDir), true, "Occupying directory and its contents must NOT be overwritten or removed");
  assert.equal(await readFile(sentinelInDir, "utf8"), "do-not-delete-occupying-directory");
  const manifestAfterDirConflict = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(manifestAfterDirConflict.displaced?.[recoveryId], "displaced entry must stay intact in manifest.json after directory conflict");
  const listedAfterDirConflict = await (await fetch(`${url}api/runs`)).json();
  assert.ok(listedAfterDirConflict.pendingLeftovers.some((item) => item.id === recoveryId && item.kind === "displaced_recovery"));

  // ── Case 2: Original path is occupied by an EXISTING FILE (different bytes, AND identical bytes) ──
  await rm(firstSortedOriginal, { recursive: true, force: true });
  const occupyingBytes = Buffer.from("existing-file-must-not-be-overwritten");
  await writeFile(firstSortedOriginal, occupyingBytes);

  const fileConflictRes = await apiPost("api/runs/cleanup-pending", {});
  assert.equal(fileConflictRes.status, 200);
  const fileConflictBody = await fileConflictRes.json();
  assert.equal(fileConflictBody.restored.length, 0);
  assert.equal(fileConflictBody.removed.length, 0);
  assert.equal(fileConflictBody.failed.length, 1, "Occupied file must be reported as a conflict failure");
  assert.equal(fileConflictBody.failed[0].id, recoveryId);
  assert.equal(fileConflictBody.failed[0].code, "conflict");
  assert.equal(fileConflictBody.failed[0].path, firstSortedOriginal);
  assert.match(fileConflictBody.failed[0].error, /occupied.*file|conflict/i);
  assert.equal(fileConflictBody.pendingLeftovers.length, 1);
  assert.equal(fileConflictBody.pendingLeftovers[0].id, recoveryId);

  assert.equal(await exists(stagedCopyPath), true, "Staged original file must remain intact on file conflict");
  assert.deepEqual(await readFile(stagedCopyPath), originalBytes);
  assert.deepEqual(await readFile(firstSortedOriginal), occupyingBytes, "Occupying file must NOT be overwritten");
  const manifestAfterFileConflict = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(manifestAfterFileConflict.displaced?.[recoveryId], "displaced entry must stay intact in manifest.json after file conflict");

  // Also verify an occupying file with identical bytes still reports conflict and does NOT delete the staged copy or entry.
  await writeFile(firstSortedOriginal, originalBytes);
  const sameBytesConflictBody = await (await apiPost("api/runs/cleanup-pending", {})).json();
  assert.equal(sameBytesConflictBody.restored.length, 0);
  assert.equal(sameBytesConflictBody.removed.length, 0);
  assert.equal(sameBytesConflictBody.failed.length, 1);
  assert.equal(sameBytesConflictBody.failed[0].code, "conflict");
  assert.equal(sameBytesConflictBody.pendingLeftovers.length, 1);
  assert.equal(await exists(stagedCopyPath), true, "Staged original must NOT be deleted even when occupying file has identical bytes");
  const manifestAfterSameBytes = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(manifestAfterSameBytes.displaced?.[recoveryId]);

  // Verify Run B's files were NEVER touched throughout all conflict attempts!
  assert.deepEqual(await readFile(runBSharedPath), runBSharedBytes, "Other run screenshot must remain 100% untouched");
  assert.deepEqual(await readFile(runBRunJsonPath), runBRunJsonBytes, "Other run run.json must remain 100% untouched");

  // ── Case 3: Restore occupying directory, then clear it -> exact same POST /api/runs/cleanup-pending restores original byte-for-byte ──
  await rm(firstSortedOriginal, { force: true });
  await mkdir(firstSortedOriginal, { recursive: true });
  const secondDirConflict = await (await apiPost("api/runs/cleanup-pending", {})).json();
  assert.equal(secondDirConflict.failed.length, 1);
  assert.equal(secondDirConflict.failed[0].code, "conflict");
  assert.equal(await exists(stagedCopyPath), true);

  // Clear the occupying directory and call the exact same endpoint.
  await rm(firstSortedOriginal, { recursive: true, force: true });
  const recoverRes = await apiPost("api/runs/cleanup-pending", {});
  assert.equal(recoverRes.status, 200);
  const recoverBody = await recoverRes.json();
  assert.equal(recoverBody.failed.length, 0);
  assert.equal(recoverBody.pendingLeftovers.length, 0);
  assert.equal(recoverBody.restored.length, 1);
  assert.equal(recoverBody.restored[0].id, recoveryId);
  assert.equal(recoverBody.restored[0].originalPath, firstSortedOriginal);
  assert.equal(recoverBody.restored[0].stagedPath, stagedCopyPath);

  // Original file is restored byte-for-byte, staged copy & empty staging dir are gone, and manifest entry is cleared!
  assert.equal(await exists(firstSortedOriginal), true);
  assert.deepEqual(await readFile(firstSortedOriginal), originalBytes, "Restored file must match original bytes 100%");
  assert.equal(await exists(stagedCopyPath), false);
  assert.equal(await exists(stageDir), false);
  assert.equal(await exists(manifestPath), false, "Empty pending manifest should be cleared after final recovery");
  assert.deepEqual(await readFile(runBSharedPath), runBSharedBytes);
  assert.deepEqual(await readFile(runBRunJsonPath), runBRunJsonBytes);

  const listedAfterRestore = await (await fetch(`${url}api/runs`)).json();
  assert.equal(listedAfterRestore.pendingLeftovers.length, 0);
  assert.equal(listedAfterRestore.runs.some((r) => r.id === RUN_A), true);
  assert.equal(listedAfterRestore.runs.some((r) => r.id === RUN_B), true);
});

test("Initial rollback on pre-check failure never overwrites an occupying file, symlink, or directory, persists displaced recovery, and restores cleanly on retry", async (t) => {
  const runA = makeRichRun(RUN_A, { completed: true, title: "Initial Rollback Race Target Run A" });
  const runB = makeRichRun(RUN_B, { completed: true, title: "Untouched Neighbor Run B", branch: "feat/untouched-rollback-b" });
  const { url, dataDir } = await createIsolatedViewer(t, [
    {
      run: runA,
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
  ]);

  const firstSortedOriginal = join(dataDir, "runs", RUN_A, "screenshots", "shared-design.webp");
  const originalBytes = await readFile(firstSortedOriginal);
  const runBSharedPath = join(dataDir, "runs", RUN_B, "screenshots", "shared-design.webp");
  const runBRunJsonPath = join(dataDir, "runs", RUN_B, "run.json");
  const runBSharedBytes = await readFile(runBSharedPath);
  const runBRunJsonBytes = await readFile(runBRunJsonPath);
  const pendingRoot = join(dataDir, "runs", ".cleanup-pending");
  const manifestPath = join(pendingRoot, "manifest.json");

  const apiPost = (path, body) => {
    const origin = new URL(url).origin;
    return fetch(`${url}${path}`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  };

  // Race harness: photo #1 stages cleanly into `.delete-check-*`; right before photo #2 fails
  // (triggering initial rollback), `occupyOriginalPath` populates photo #1's original path!
  class InitialRollbackRaceStore extends RunStore {
    constructor(dir, occupyOriginalPath) {
      super(dir);
      this.stageMoveCount = 0;
      this.occupyOriginalPath = occupyOriginalPath;
    }

    async renamePath(from, to) {
      if (to.includes(".delete-check-")) {
        this.stageMoveCount++;
        if (this.stageMoveCount === 2) {
          await this.occupyOriginalPath();
          throw Object.assign(new Error("EACCES: simulated failure on photo #2 staging move"), { code: "EACCES" });
        }
      }
      return super.renamePath(from, to);
    }
  }

  // ── Race 1: New FILE (distinct bytes) occupies photo #1's original path before step #2 fails ──
  const occupyingFileBytes = Buffer.from("newly-arrived-occupant-bytes-must-not-be-overwritten");
  const fileRaceStore = new InitialRollbackRaceStore(dataDir, async () => {
    await writeFile(firstSortedOriginal, occupyingFileBytes);
  });
  const preview1 = await fileRaceStore.deletionPreview(RUN_A);
  let fileRaceErr = null;
  try {
    await fileRaceStore.deleteRun(RUN_A, { revision: preview1.revision, comments: preview1.comments });
  } catch (error) {
    fileRaceErr = error;
  }

  // 1A. Honest error & tracked displaced metadata (NEVER claims record is untouched/intact!)
  assert.ok(fileRaceErr, "deleteRun must reject when initial rollback hits an occupied target path");
  assert.equal(fileRaceErr.code, "pending_leftover");
  assert.equal(fileRaceErr.status, 500);
  assert.doesNotMatch(fileRaceErr.message, /preserved intact|untouched/i);
  assert.match(fileRaceErr.message, /NOT intact|displaced/i);
  assert.match(fileRaceErr.message, /Path conflict|occupied/i);
  assert.ok(fileRaceErr.pendingLeftover, "Must attach tracked pendingLeftover recovery info");
  assert.equal(fileRaceErr.pendingLeftover.kind, "displaced_recovery");
  assert.equal(fileRaceErr.pendingLeftover.runId, RUN_A);
  assert.equal(fileRaceErr.pendingLeftover.originalPath, firstSortedOriginal);
  assert.ok(fileRaceErr.pendingLeftover.stagedPath.includes(".delete-check-"));
  assert.equal(fileRaceErr.pendingLeftover.files.length, 1);
  assert.match(fileRaceErr.pendingLeftover.files[0].restoreError, /occupied.*file|conflict/i);

  const recoveryId1 = fileRaceErr.pendingLeftover.id;
  const stagedPath1 = fileRaceErr.pendingLeftover.stagedPath;
  const stageDir1 = fileRaceErr.pendingLeftover.path;

  // 1B. BOTH occupying file bytes AND staged original bytes survive 100% intact (0 overwrites!)
  assert.deepEqual(await readFile(firstSortedOriginal), occupyingFileBytes, "Occupying file must NOT be overwritten during initial rollback");
  assert.equal(await exists(stagedPath1), true, "Staged original photo #1 must survive intact during initial rollback conflict");
  assert.deepEqual(await readFile(stagedPath1), originalBytes, "Staged original photo #1 bytes must match 100%");

  // 1C. `.cleanup-pending/manifest.json` persists the `displaced` entry and API surfaces honest state
  const manifest1 = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest1.version, 2);
  assert.ok(manifest1.displaced?.[recoveryId1], "manifest.json must persist displaced entry on initial rollback conflict");
  assert.equal(manifest1.displaced[recoveryId1].files.length, 1);
  assert.equal(manifest1.displaced[recoveryId1].files[0].originalRelPath, `${RUN_A}/screenshots/shared-design.webp`);
  assert.match(manifest1.displaced[recoveryId1].files[0].restoreError, /occupied.*file|conflict/i);

  const listed1 = await (await fetch(`${url}api/runs`)).json();
  const surfaced1 = listed1.pendingLeftovers.find((item) => item.id === recoveryId1);
  assert.ok(surfaced1, "/api/runs must surface initial-rollback displaced entry in pendingLeftovers");
  assert.equal(surfaced1.kind, "displaced_recovery");
  assert.equal(surfaced1.stagedPath, stagedPath1);
  assert.equal(surfaced1.originalPath, firstSortedOriginal);

  // Attempting another full delete via HTTP while displaced must also fail honestly with pending_leftover
  const blockedDeleteRes = await apiPost("api/runs/delete", {
    action: "delete",
    runs: [{ id: RUN_A, comments: preview1.comments, revision: preview1.revision }],
  });
  assert.equal(blockedDeleteRes.status, 200);
  const blockedDeleteBody = await blockedDeleteRes.json();
  assert.equal(blockedDeleteBody.results[0].code, "pending_leftover");
  assert.equal(blockedDeleteBody.results[0].pendingLeftover?.id, recoveryId1);

  // Retrying cleanup-pending BEFORE removing the occupying file still reports conflict and preserves BOTH files!
  const stillOccupiedRes = await apiPost("api/runs/cleanup-pending", {});
  assert.equal(stillOccupiedRes.status, 200);
  const stillOccupiedBody = await stillOccupiedRes.json();
  assert.equal(stillOccupiedBody.restored.length, 0);
  assert.equal(stillOccupiedBody.failed.length, 1);
  assert.equal(stillOccupiedBody.failed[0].id, recoveryId1);
  assert.equal(stillOccupiedBody.failed[0].code, "conflict");
  assert.equal(stillOccupiedBody.failed[0].path, firstSortedOriginal);
  assert.equal(stillOccupiedBody.pendingLeftovers.length, 1);
  assert.deepEqual(await readFile(firstSortedOriginal), occupyingFileBytes);
  assert.deepEqual(await readFile(stagedPath1), originalBytes);

  // 1D. Remove the occupying file and call POST /api/runs/cleanup-pending -> restores photo #1 byte-for-byte & clears pending entry!
  await rm(firstSortedOriginal, { force: true });
  const recover1Res = await apiPost("api/runs/cleanup-pending", {});
  assert.equal(recover1Res.status, 200);
  const recover1Body = await recover1Res.json();
  assert.equal(recover1Body.failed.length, 0);
  assert.equal(recover1Body.pendingLeftovers.length, 0);
  assert.equal(recover1Body.restored.length, 1);
  assert.equal(recover1Body.restored[0].id, recoveryId1);
  assert.equal(recover1Body.restored[0].originalPath, firstSortedOriginal);
  assert.equal(recover1Body.restored[0].stagedPath, stagedPath1);

  assert.equal(await exists(firstSortedOriginal), true);
  assert.deepEqual(await readFile(firstSortedOriginal), originalBytes, "Photo #1 must be restored byte-for-byte");
  assert.equal(await exists(stagedPath1), false);
  assert.equal(await exists(stageDir1), false);
  assert.equal(await exists(manifestPath), false);

  // ── Race 2: Occupying SYMLINK (dangling) at photo #1's original path during initial rollback ──
  if (process.platform !== "win32") {
    const danglingTarget = join(dataDir, "nonexistent-symlink-target.webp");
    const symlinkRaceStore = new InitialRollbackRaceStore(dataDir, async () => {
      await symlink(danglingTarget, firstSortedOriginal);
    });
    const preview2 = await symlinkRaceStore.deletionPreview(RUN_A);
    let symErr = null;
    try {
      await symlinkRaceStore.deleteRun(RUN_A, { revision: preview2.revision, comments: preview2.comments });
    } catch (error) {
      symErr = error;
    }
    assert.ok(symErr);
    assert.equal(symErr.code, "pending_leftover");
    assert.match(symErr.pendingLeftover.files[0].restoreError, /occupied.*symlink|conflict/i);

    const symStat = await lstat(firstSortedOriginal);
    assert.equal(symStat.isSymbolicLink(), true, "Occupying dangling symlink must NOT be overwritten during initial rollback");
    assert.equal(await readlink(firstSortedOriginal), danglingTarget);
    assert.deepEqual(await readFile(symErr.pendingLeftover.stagedPath), originalBytes);

    // Clear occupying symlink and recover via POST /api/runs/cleanup-pending
    await rm(firstSortedOriginal, { force: true });
    const recover2Body = await (await apiPost("api/runs/cleanup-pending", {})).json();
    assert.equal(recover2Body.failed.length, 0);
    assert.equal(recover2Body.pendingLeftovers.length, 0);
    assert.equal(recover2Body.restored.length, 1);
    assert.equal((await lstat(firstSortedOriginal)).isFile(), true);
    assert.deepEqual(await readFile(firstSortedOriginal), originalBytes);
    assert.equal(await exists(manifestPath), false);
  }

  // ── Race 3: Occupying DIRECTORY (with nested sentinel file) at photo #1's original path during initial rollback ──
  const sentinelPath = join(firstSortedOriginal, "keep-initial-dir.txt");
  const dirRaceStore = new InitialRollbackRaceStore(dataDir, async () => {
    await mkdir(firstSortedOriginal, { recursive: true });
    await writeFile(sentinelPath, "occupying-dir-sentinel", "utf8");
  });
  const preview3 = await dirRaceStore.deletionPreview(RUN_A);
  let dirErr = null;
  try {
    await dirRaceStore.deleteRun(RUN_A, { revision: preview3.revision, comments: preview3.comments });
  } catch (error) {
    dirErr = error;
  }
  assert.ok(dirErr);
  assert.equal(dirErr.code, "pending_leftover");
  assert.match(dirErr.pendingLeftover.files[0].restoreError, /occupied.*directory|conflict/i);
  assert.equal(await readFile(sentinelPath, "utf8"), "occupying-dir-sentinel", "Occupying directory contents must survive untouched");
  assert.deepEqual(await readFile(dirErr.pendingLeftover.stagedPath), originalBytes);

  // Clear occupying directory and recover via POST /api/runs/cleanup-pending
  await rm(firstSortedOriginal, { recursive: true, force: true });
  const recover3Body = await (await apiPost("api/runs/cleanup-pending", {})).json();
  assert.equal(recover3Body.failed.length, 0);
  assert.equal(recover3Body.pendingLeftovers.length, 0);
  assert.equal(recover3Body.restored.length, 1);
  assert.deepEqual(await readFile(firstSortedOriginal), originalBytes);
  assert.equal(await exists(dirErr.pendingLeftover.path), false);
  assert.equal(await exists(manifestPath), false);

  // Neighbor run B was NEVER touched across any race!
  assert.deepEqual(await readFile(runBSharedPath), runBSharedBytes);
  assert.deepEqual(await readFile(runBRunJsonPath), runBRunJsonBytes);
  const listedFinal = await (await fetch(`${url}api/runs`)).json();
  assert.equal(listedFinal.pendingLeftovers.length, 0);
  assert.equal(listedFinal.runs.some((r) => r.id === RUN_A), true);
  assert.equal(listedFinal.runs.some((r) => r.id === RUN_B), true);
});

test("Chromium E2E: case summary layout, matched Before/After shot pairs, and timeline comments across ko/en/ja, Light/Dark, 1280x840 & 640x480", {
  skip: !chromium,
  timeout: 45000,
}, async (t) => {
  const RUN_DETAIL = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const S_AFTER_PORTRAIT = "10000000-0000-4000-8000-000000000001";
  const S_BEFORE_PORTRAIT = "10000000-0000-4000-8000-000000000002";
  const S_BOTH_PORTRAIT = "10000000-0000-4000-8000-000000000003";
  const S_AFTER_LANDSCAPE = "10000000-0000-4000-8000-000000000004";
  const S_BEFORE_LANDSCAPE = "10000000-0000-4000-8000-000000000005";
  const S_TRIO = "10000000-0000-4000-8000-000000000006";

  const portraitPng = makeSolidPng(375, 667, [233, 178, 11]);
  const portraitPng2 = makeSolidPng(375, 667, [39, 174, 159]);
  const landscapePng = makeSolidPng(800, 450, [62, 132, 224]);
  const landscapePng2 = makeSolidPng(800, 450, [215, 76, 110]);

  const run = {
    formatVersion: 1,
    id: RUN_DETAIL,
    title: "Case detail summary, shot pair alignment, and comments verification",
    summary: "Verifies top-right counts, leftmost details toggle, rightmost device info, matched empty frames, centered pairs, and collapsible comments.",
    createdAt: "2026-12-15T06:00:00.000Z",
    endedAt: "2026-12-15T06:10:00.000Z",
    verdict: "fail",
    git: {
      branch: "feat/case-detail-summary-comments-check",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      dirty: false,
    },
    agent: "QA Agent",
    platform: "ios",
    steps: [
      {
        id: S_AFTER_PORTRAIT,
        order: 1,
        action: "After-only portrait capture (0 comments)",
        createdAt: "2026-12-15T06:01:00.000Z",
        after: "screenshots/after-portrait.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single portrait image on right.",
      },
      {
        id: S_BEFORE_PORTRAIT,
        order: 2,
        action: "Before-only portrait capture (2 comments)",
        createdAt: "2026-12-15T06:02:00.000Z",
        before: "screenshots/before-portrait.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single portrait image on left.",
      },
      {
        id: S_BOTH_PORTRAIT,
        order: 3,
        action: "Both portrait photos (4 comments)",
        createdAt: "2026-12-15T06:03:00.000Z",
        before: "screenshots/both-before.png",
        after: "screenshots/both-after.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "fail",
        note: "Both portrait images present.",
      },
      {
        id: S_AFTER_LANDSCAPE,
        order: 4,
        action: "After-only landscape capture",
        createdAt: "2026-12-15T06:04:00.000Z",
        after: "screenshots/after-landscape.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single landscape image on right.",
      },
      {
        id: S_BEFORE_LANDSCAPE,
        order: 5,
        action: "Before-only landscape capture",
        createdAt: "2026-12-15T06:05:00.000Z",
        before: "screenshots/before-landscape.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single landscape image on left.",
      },
      {
        id: S_TRIO,
        order: 6,
        action: "Three-shot design + before + after",
        createdAt: "2026-12-15T06:06:00.000Z",
        checkpoint: "trio-check",
        design: { image: "screenshots/trio-design.png" },
        before: "screenshots/trio-before.png",
        after: "screenshots/trio-after.png",
        capture: {
          adapter: "ios-simulator",
          appId: "dev.example.app",
          targetId: "00000000-0000-4000-8000-000000000001",
          osBuild: "iOS 18",
          base: {
            id: "99999999-9999-4999-8999-999999999981",
            capturedAt: "2026-12-15T06:05:30.000Z",
            sha: "a".repeat(40),
            dirty: false,
            artifactSha256: "a".repeat(64),
            sessionId: "99999999-9999-4999-8999-999999999983",
          },
          final: {
            id: "99999999-9999-4999-8999-999999999982",
            capturedAt: "2026-12-15T06:05:45.000Z",
            sha: "b".repeat(40),
            dirty: false,
            artifactSha256: "b".repeat(64),
            sessionId: "99999999-9999-4999-8999-999999999983",
          },
        },
        device: "iPhone SE",
        os: "iOS 18",
        viewport: "375x667",
        formFactor: "small-phone",
        result: "pass",
        note: "Trio capture check.",
      },
    ],
    checks: [],
  };

  const comments = {
    [S_BEFORE_PORTRAIT]: [
      { id: "20000000-0000-4000-8000-000000000001", text: "First comment on before-only step.", createdAt: "2026-12-15T06:05:00.000Z" },
      { id: "20000000-0000-4000-8000-000000000002", text: "Second comment confirming frame alignment.", createdAt: "2026-12-15T06:06:00.000Z" },
    ],
    [S_BOTH_PORTRAIT]: [
      { id: "30000000-0000-4000-8000-000000000001", text: "Older comment #1", createdAt: "2026-12-15T06:01:00.000Z" },
      { id: "30000000-0000-4000-8000-000000000002", text: "Older comment #2", createdAt: "2026-12-15T06:02:00.000Z" },
      { id: "30000000-0000-4000-8000-000000000003", text: "Recent comment #3", createdAt: "2026-12-15T06:03:00.000Z" },
      { id: "30000000-0000-4000-8000-000000000004", text: "Recent comment #4", createdAt: "2026-12-15T06:04:00.000Z" },
    ],
  };

  const { root, dataDir, url } = await createIsolatedViewer(t, [{ run, comments }]);
  const shotsDir = join(dataDir, "runs", RUN_DETAIL, "screenshots");
  await Promise.all([
    writeFile(join(shotsDir, "after-portrait.png"), portraitPng),
    writeFile(join(shotsDir, "before-portrait.png"), portraitPng2),
    writeFile(join(shotsDir, "both-before.png"), portraitPng),
    writeFile(join(shotsDir, "both-after.png"), portraitPng2),
    writeFile(join(shotsDir, "after-landscape.png"), landscapePng),
    writeFile(join(shotsDir, "before-landscape.png"), landscapePng2),
    writeFile(join(shotsDir, "trio-design.png"), portraitPng),
    writeFile(join(shotsDir, "trio-before.png"), portraitPng2),
    writeFile(join(shotsDir, "trio-after.png"), portraitPng),
  ]);

  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
      });`,
  });

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_DETAIL}` });
  await waitFor('document.querySelector(".case-sticky-header") && document.querySelectorAll(".exhibit").length === 6 && [...document.querySelectorAll(".exhibit img.shot")].length === 9 && [...document.querySelectorAll(".exhibit img.shot")].every((img) => img.complete && img.naturalWidth > 0) && document.querySelector(".comment-trigger:not(:disabled)")');

  // ── Requirements 1, 2, 3: Case summary top-right counts on one line, leftmost details arrow, rightmost device info ──
  const summaryAudit = await evaluate(`(async () => {
    const hdr = document.querySelector(".case-sticky-header");
    const total = hdr.querySelector(".case-total-count");
    const pass = hdr.querySelector(".case-collapsed-summary .mini-pass");
    const fail = hdr.querySelector(".case-collapsed-summary .mini-fail");
    const menu = hdr.querySelector(".case-menu-trigger");
    const [tr, pr, fr, mr] = [total, pass, fail, menu].map((el) => el.getBoundingClientRect());
    const oneLineCounts =
      Math.abs(tr.top + tr.height / 2 - (pr.top + pr.height / 2)) <= 2 &&
      Math.abs(pr.top + pr.height / 2 - (fr.top + fr.height / 2)) <= 2 &&
      Math.abs(fr.top + fr.height / 2 - (mr.top + mr.height / 2)) <= 2 &&
      tr.right <= pr.left + 1 && pr.right <= fr.left + 1 && fr.right <= mr.left + 1;

    const details = hdr.querySelector("details.case-metadata");
    const summaryEl = details.querySelector(":scope > summary.case-meta-row");
    const chevron = summaryEl.querySelector(".case-meta-chevron");
    const device = summaryEl.querySelector(".case-meta-device");
    const items = [...summaryEl.querySelectorAll(".case-meta-item")];
    const sr = summaryEl.getBoundingClientRect();
    const cr = chevron.getBoundingClientRect();
    const dr = device.getBoundingClientRect();
    const chevronFirst = items.every((item) => cr.left < item.getBoundingClientRect().left);
    const deviceRightmost = Math.abs(dr.right - sr.right) <= 2 &&
      items.filter((i) => i !== device).every((i) => i.getBoundingClientRect().right <= dr.left + 1);

    // Toggle details open & close while preserving focus on summary, then test inert safety when collapsed.
    summaryEl.focus();
    const openBefore = details.open;
    summaryEl.click();
    const openAfterClick = details.open;
    const focusedOnSummary = document.activeElement === summaryEl;
    window.scrollTo(0, 600);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const clip = hdr.querySelector(".case-header-clip");
    const inertWhenCollapsed = Boolean(clip.inert) && !clip.contains(document.activeElement);
    window.scrollTo(0, 0);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    summaryEl.click();
    const closedAfterSecondClick = !details.open;

    return {
      totalText: total.textContent,
      passText: pass.textContent,
      failText: fail.textContent,
      noLegacyCountsRow: !hdr.querySelector(".case-card-counts"),
      oneLineCounts,
      chevronFirst,
      deviceRightmost,
      deviceText: device.textContent,
      openBefore,
      openAfterClick,
      focusedOnSummary,
      inertWhenCollapsed,
      closedAfterSecondClick,
    };
  })()`);
  assert.deepEqual(summaryAudit, {
    totalText: "총 6건",
    passText: "통과 5",
    failText: "실패 1",
    noLegacyCountsRow: true,
    oneLineCounts: true,
    chevronFirst: true,
    deviceRightmost: true,
    deviceText: "기기 iPhone SE · iOS 18",
    openBefore: false,
    openAfterClick: true,
    focusedOnSummary: true,
    inertWhenCollapsed: true,
    closedAfterSecondClick: true,
  });

  // ── Requirements 4 & 5: Empty frame exact width & height match (Before-only & After-only, Portrait & Landscape) + centered pair geometry ──
  const inspectShotPairs = async (label) => {
    const data = await evaluate(`(() => {
      const cards = [...document.querySelectorAll(".timeline .exhibit")];
      const checkPair = (cardIndex) => {
        const card = cards[cardIndex];
        const body = card.querySelector(".exhibit-body");
        const pair = card.querySelector(".screenshot-pair");
        const figs = [...pair.querySelectorAll("figure")];
        const bodyR = body.getBoundingClientRect();
        const pairR = pair.getBoundingClientRect();
        const t0 = figs[0].querySelector(".thumb").getBoundingClientRect();
        const t1 = figs[1].querySelector(".thumb").getBoundingClientRect();
        const c0 = figs[0].querySelector("figcaption").getBoundingClientRect();
        const c1 = figs[1].querySelector("figcaption").getBoundingClientRect();
        const pairCenterDiff = Math.abs((pairR.left + pairR.width / 2) - (bodyR.left + bodyR.width / 2));
        return {
          figCount: figs.length,
          sameWidth: Math.abs(t0.width - t1.width) <= 1,
          sameHeight: Math.abs(t0.height - t1.height) <= 1,
          sameTop: Math.abs(t0.top - t1.top) <= 1,
          captionsAligned: Math.abs(c0.top - c1.top) <= 1,
          centeredInCard: pairCenterDiff <= 2,
          inBounds: pairR.left >= bodyR.left - 1 && pairR.right <= bodyR.right + 1,
          w0: Math.round(t0.width),
          h0: Math.round(t0.height),
          w1: Math.round(t1.width),
          h1: Math.round(t1.height),
        };
      };
      const trioCard = cards[5];
      const trioFigs = [...trioCard.querySelectorAll(".screenshot-pair figure")];
      return {
        afterPortrait: checkPair(0),
        beforePortrait: checkPair(1),
        bothPortrait: checkPair(2),
        afterLandscape: checkPair(3),
        beforeLandscape: checkPair(4),
        trioCount: trioFigs.length,
        trioCompareBtn: Boolean(trioCard.querySelector(".compare-toggle")),
        bothPortraitCompareBtn: Boolean(cards[2].querySelector(".compare-toggle")),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`);
    for (const key of ["afterPortrait", "beforePortrait", "bothPortrait", "afterLandscape", "beforeLandscape"]) {
      const m = data[key];
      assert.equal(m.figCount, 2, `${label} ${key}: figCount`);
      assert.equal(m.sameWidth, true, `${label} ${key}: width mismatch ${m.w0} vs ${m.w1}`);
      assert.equal(m.sameHeight, true, `${label} ${key}: height mismatch ${m.h0} vs ${m.h1}`);
      assert.equal(m.sameTop, true, `${label} ${key}: top misaligned`);
      assert.equal(m.captionsAligned, true, `${label} ${key}: captions misaligned`);
      assert.equal(m.centeredInCard, true, `${label} ${key}: pair not centered`);
      assert.equal(m.inBounds, true, `${label} ${key}: out of card bounds`);
    }
    assert.equal(data.trioCount, 3, `${label}: 3-shot trio preserved`);
    assert.equal(data.trioCompareBtn, true, `${label}: trio compare slider preserved`);
    assert.equal(data.bothPortraitCompareBtn, true, `${label}: pair compare slider preserved`);
    assert.equal(data.overflow, false, `${label}: zero horizontal overflow`);
  };

  await inspectShotPairs("1280x840 dark");

  // Resize to narrow 640x480 and verify BOTH metadata wrapping AND shot pair resize equality!
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
  await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  const narrowSummary = await evaluate(`(() => {
    const hdr = document.querySelector(".case-sticky-header");
    const summaryEl = hdr.querySelector("summary.case-meta-row");
    const sr = summaryEl.getBoundingClientRect();
    const hdrR = hdr.getBoundingClientRect();
    const deviceR = summaryEl.querySelector(".case-meta-device").getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > 640,
      deviceInsideCard: deviceR.left >= hdrR.left && deviceR.right <= hdrR.right + 1,
      summaryInsideCard: sr.right <= hdrR.right + 1,
      countsVisibleExpanded: getComputedStyle(hdr.querySelector(".case-collapsed-summary")).display !== "none",
    };
  })()`);
  assert.deepEqual(narrowSummary, {
    overflow: false,
    deviceInsideCard: true,
    summaryInsideCard: true,
    countsVisibleExpanded: true,
  });
  await inspectShotPairs("640x480 dark");

  // Resize back to 1280x840 and test Light theme + full Requirement 6 (Timeline Comments UI)
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  await inspectShotPairs("1280x840 light");

  const commentsCheck = await evaluate(`(async () => {
    const cards = [...document.querySelectorAll(".timeline .exhibit")];
    const [c0, c2, c4] = [cards[0], cards[1], cards[2]];

    // No comment icon SVG inside action buttons across all cards
    const anyCommentActionIcon = [...document.querySelectorAll(".comment-actions svg")].length > 0;

    // 0 comments card: ONLY left-aligned "댓글 달기", thread toggle hidden
    const c0Actions = c0.querySelector(".comment-actions");
    const c0Trigger = c0.querySelector(".comment-trigger");
    const c0Toggle = c0.querySelector(".comment-thread-toggle");
    const c0ZeroState = {
      toggleHidden: c0Toggle.hidden,
      triggerVisible: !c0Trigger.hidden,
      triggerText: c0Trigger.textContent,
      triggerOnLeft: Math.abs(c0Trigger.getBoundingClientRect().left - c0Actions.getBoundingClientRect().left) <= 2,
      composerHidden: c0.querySelector(".comment-composer").hidden,
      threadHidden: c0.querySelector(".comment-thread").hidden,
    };

    // 2 comments card: collapsed by default, left "댓글 2개 보기" + right "댓글 달기" on same row
    const c2Actions = c2.querySelector(".comment-actions");
    const c2Toggle = c2.querySelector(".comment-thread-toggle");
    const c2Trigger = c2.querySelector(".comment-trigger");
    const c2ToggleR = c2Toggle.getBoundingClientRect();
    const c2TriggerR = c2Trigger.getBoundingClientRect();
    const c2ActionsR = c2Actions.getBoundingClientRect();
    const c2CollapsedState = {
      toggleText: c2Toggle.textContent,
      toggleAriaExpanded: c2Toggle.getAttribute("aria-expanded"),
      triggerText: c2Trigger.textContent,
      sameRow: Math.abs(c2ToggleR.top - c2TriggerR.top) <= 2,
      toggleOnLeft: Math.abs(c2ToggleR.left - c2ActionsR.left) <= 2,
      triggerOnRight: Math.abs(c2TriggerR.right - c2ActionsR.right) <= 2,
      threadHidden: c2.querySelector(".comment-thread").hidden,
    };

    // Toggle 2 comments open & closed
    c2Toggle.click();
    const c2ExpandedState = {
      toggleText: c2Toggle.textContent,
      toggleAriaExpanded: c2Toggle.getAttribute("aria-expanded"),
      threadVisible: !c2.querySelector(".comment-thread").hidden,
      itemCount: c2.querySelectorAll(".comment").length,
      hasAuthorAndTime: Boolean(c2.querySelector(".comment-author")?.textContent && c2.querySelector(".comment time")),
      noOlderDetails: !c2.querySelector("details.comment-older"),
    };
    c2Toggle.click();
    const c2ReCollapsed = c2.querySelector(".comment-thread").hidden && c2Toggle.getAttribute("aria-expanded") === "false";

    // Click "댓글 달기" on 0-comment card -> opens composer & focuses textarea; submit -> auto-expands thread!
    c0Trigger.click();
    const c0Field = c0.querySelector(".comment-composer textarea");
    const composerFocused = !c0.querySelector(".comment-composer").hidden && document.activeElement === c0Field;
    c0Field.value = "Newly posted timeline comment";
    c0Field.dispatchEvent(new Event("input", { bubbles: true }));
    c0.querySelector(".comment-composer .comment-submit").click();
    await new Promise((resolve) => {
      const check = () => {
        if (c0.querySelectorAll(".comment").length === 1 && !c0.querySelector(".comment-thread").hidden) resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    const postSubmitState = {
      threadAutoExpanded: !c0.querySelector(".comment-thread").hidden,
      toggleAriaExpanded: c0Toggle.getAttribute("aria-expanded"),
      toggleText: c0Toggle.textContent,
      composerClosed: c0.querySelector(".comment-composer").hidden,
      bodyText: c0.querySelector(".comment-body").textContent,
      authorText: c0.querySelector(".comment-author").textContent,
    };

    // 4+ comments card: collapsed by default -> expand -> shows "이전 댓글 2개 보기" + 2 recent comments -> open older shows all 4!
    const c4Toggle = c4.querySelector(".comment-thread-toggle");
    const c4InitialToggle = c4Toggle.textContent;
    c4Toggle.click();
    const olderDetails = c4.querySelector("details.comment-older");
    const olderSummaryText = olderDetails?.querySelector("summary")?.textContent ?? null;
    const olderInitiallyClosed = olderDetails ? !olderDetails.open : false;
    const recentCount = c4.querySelectorAll(".comment-thread > .comment-list > .comment").length;
    const olderCount = c4.querySelectorAll(".comment-older-list > .comment").length;
    olderDetails?.querySelector("summary")?.click();
    const olderOpened = Boolean(olderDetails?.open);

    // Edit & Delete permissions preserved on newly posted comment
    c0.querySelector(".comment-menu-button").click();
    c0.querySelector('[data-action="edit"]').click();
    const editInput = c0.querySelector(".comment-edit-form textarea");
    editInput.value = "Edited timeline comment";
    editInput.dispatchEvent(new Event("input", { bubbles: true }));
    c0.querySelector(".comment-edit-form .comment-submit").click();
    await new Promise((resolve) => {
      const check = () => {
        if (c0.querySelector(".comment-body")?.textContent === "Edited timeline comment") resolve();
        else setTimeout(check, 20);
      };
      check();
    });
    const editedVisible = c0.querySelector(".comment-body").textContent === "Edited timeline comment";

    // Zero inline style attributes on comment & shot-pair DOM nodes
    const inlineStyleCount = document.querySelectorAll(".comments [style], .screenshot-pair [style], .case-metadata [style]").length;

    return {
      anyCommentActionIcon,
      c0ZeroState,
      c2CollapsedState,
      c2ExpandedState,
      c2ReCollapsed,
      composerFocused,
      postSubmitState,
      c4InitialToggle,
      olderSummaryText,
      olderInitiallyClosed,
      recentCount,
      olderCount,
      olderOpened,
      editedVisible,
      inlineStyleCount,
    };
  })()`);

  assert.deepEqual(commentsCheck, {
    anyCommentActionIcon: false,
    c0ZeroState: {
      toggleHidden: true,
      triggerVisible: true,
      triggerText: "댓글 달기",
      triggerOnLeft: true,
      composerHidden: true,
      threadHidden: true,
    },
    c2CollapsedState: {
      toggleText: "댓글 2개 보기",
      toggleAriaExpanded: "false",
      triggerText: "댓글 달기",
      sameRow: true,
      toggleOnLeft: true,
      triggerOnRight: true,
      threadHidden: true,
    },
    c2ExpandedState: {
      toggleText: "댓글 접기",
      toggleAriaExpanded: "true",
      threadVisible: true,
      itemCount: 2,
      hasAuthorAndTime: true,
      noOlderDetails: true,
    },
    c2ReCollapsed: true,
    composerFocused: true,
    postSubmitState: {
      threadAutoExpanded: true,
      toggleAriaExpanded: "true",
      toggleText: "댓글 접기",
      composerClosed: true,
      bodyText: "Newly posted timeline comment",
      authorText: "나",
    },
    c4InitialToggle: "댓글 4개 보기",
    olderSummaryText: "이전 댓글 2개 보기",
    olderInitiallyClosed: true,
    recentCount: 2,
    olderCount: 2,
    olderOpened: true,
    editedVisible: true,
    inlineStyleCount: 0,
  });

  // Verify en and ja localizations of the new comment buttons & older summary
  for (const [lang, expected] of [
    ["en", { add: "Add comment", toggle2: "View 2 comments", toggle4: "View 4 comments", older: "View 2 older comments" }],
    ["ja", { add: "コメントを追加", toggle2: "コメント2件を見る", toggle4: "コメント4件を見る", older: "以前のコメント2件を見る" }],
  ]) {
    await send("Page.navigate", { url: `${url}?lang=${lang}#case/${RUN_DETAIL}` });
    await waitFor('document.querySelectorAll(".exhibit").length === 6 && document.querySelector(".comment-trigger:not(:disabled)")');
    const locData = await evaluate(`(() => {
      const cards = [...document.querySelectorAll(".timeline .exhibit")];
      const toggle4 = cards[2].querySelector(".comment-thread-toggle").textContent;
      cards[2].querySelector(".comment-thread-toggle").click();
      return {
        add: cards[0].querySelector(".comment-trigger").textContent,
        toggle2: cards[1].querySelector(".comment-thread-toggle").textContent,
        toggle4,
        older: cards[2].querySelector("details.comment-older summary").textContent,
      };
    })()`);
    assert.equal(locData.add, expected.add, `${lang} addComment`);
    assert.equal(locData.toggle2, expected.toggle2, `${lang} viewComments (2)`);
    assert.equal(locData.toggle4, expected.toggle4, `${lang} viewComments (4)`);
    assert.equal(locData.older, expected.older, `${lang} viewOlderComments`);
  }

  assert.deepEqual(await evaluate("window.__cspViolations"), []);
});

test("Chromium E2E regression: mixed shot-pair centering, composer Escape/focus-out behavior, and comment delete focus restoration", {
  skip: !chromium,
  timeout: 45000,
}, async (t) => {
  const RUN_REG = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const S_MIXED_PL = "11000000-0000-4000-8000-000000000001";
  const S_MIXED_LP = "11000000-0000-4000-8000-000000000002";
  const S_PORTRAIT_ONLY = "11000000-0000-4000-8000-000000000003";
  const S_LANDSCAPE_ONLY = "11000000-0000-4000-8000-000000000004";

  const portraitPng = makeSolidPng(375, 667, [233, 178, 11]);
  const landscapePng = makeSolidPng(800, 450, [62, 132, 224]);

  const run = {
    formatVersion: 1,
    id: RUN_REG,
    title: "Regression check for mixed shot pairs, composer UX, and delete focus",
    summary: "Verifies mixed portrait/landscape centering, composer Escape and blur semantics, and visible focus after deleting comments.",
    createdAt: "2026-12-16T01:00:00.000Z",
    endedAt: "2026-12-16T01:10:00.000Z",
    verdict: "pass",
    git: {
      branch: "feat/viewer-case-detail-summary-comments",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      dirty: false,
    },
    agent: "QA Agent",
    platform: "ios",
    steps: [
      {
        id: S_MIXED_PL,
        order: 1,
        action: "Mixed Portrait Before + Landscape After (5 comments)",
        createdAt: "2026-12-16T01:01:00.000Z",
        before: "screenshots/pl-before.png",
        after: "screenshots/pl-after.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Portrait before, landscape after.",
      },
      {
        id: S_MIXED_LP,
        order: 2,
        action: "Mixed Landscape Before + Portrait After (1 comment)",
        createdAt: "2026-12-16T01:02:00.000Z",
        before: "screenshots/lp-before.png",
        after: "screenshots/lp-after.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Landscape before, portrait after.",
      },
      {
        id: S_PORTRAIT_ONLY,
        order: 3,
        action: "Portrait Before-only (2 comments)",
        createdAt: "2026-12-16T01:03:00.000Z",
        before: "screenshots/p-only.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single portrait capture.",
      },
      {
        id: S_LANDSCAPE_ONLY,
        order: 4,
        action: "Landscape After-only (0 comments)",
        createdAt: "2026-12-16T01:04:00.000Z",
        after: "screenshots/l-only.png",
        device: "iPhone SE",
        os: "iOS 18",
        result: "pass",
        note: "Single landscape capture.",
      },
    ],
    checks: [],
  };

  const comments = {
    [S_MIXED_PL]: [
      { id: "41000000-0000-4000-8000-000000000001", text: "Comment 1 (older)", createdAt: "2026-12-16T01:01:00.000Z" },
      { id: "41000000-0000-4000-8000-000000000002", text: "Comment 2 (older)", createdAt: "2026-12-16T01:02:00.000Z" },
      { id: "41000000-0000-4000-8000-000000000003", text: "Comment 3 (older)", createdAt: "2026-12-16T01:03:00.000Z" },
      { id: "41000000-0000-4000-8000-000000000004", text: "Comment 4 (recent)", createdAt: "2026-12-16T01:04:00.000Z" },
      { id: "41000000-0000-4000-8000-000000000005", text: "Comment 5 (latest)", createdAt: "2026-12-16T01:05:00.000Z" },
    ],
    [S_MIXED_LP]: [
      { id: "42000000-0000-4000-8000-000000000001", text: "Only comment on reversed mixed card", createdAt: "2026-12-16T01:06:00.000Z" },
    ],
    [S_PORTRAIT_ONLY]: [
      { id: "43000000-0000-4000-8000-000000000001", text: "First note", createdAt: "2026-12-16T01:07:00.000Z" },
      { id: "43000000-0000-4000-8000-000000000002", text: "Second note", createdAt: "2026-12-16T01:08:00.000Z" },
    ],
  };

  const { root, dataDir, url } = await createIsolatedViewer(t, [{ run, comments }]);
  const shotsDir = join(dataDir, "runs", RUN_REG, "screenshots");
  await Promise.all([
    writeFile(join(shotsDir, "pl-before.png"), portraitPng),
    writeFile(join(shotsDir, "pl-after.png"), landscapePng),
    writeFile(join(shotsDir, "lp-before.png"), landscapePng),
    writeFile(join(shotsDir, "lp-after.png"), portraitPng),
    writeFile(join(shotsDir, "p-only.png"), portraitPng),
    writeFile(join(shotsDir, "l-only.png"), landscapePng),
  ]);

  const { send, evaluate, waitFor, press } = await connectChromium(t, root);
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__cspViolations = [];
      window.addEventListener("securitypolicyviolation", (e) => {
        window.__cspViolations.push({ directive: e.violatedDirective, blocked: e.blockedURI });
      });`,
  });

  const mouseClick = async (selectorExpr) => {
    const pt = await evaluate(`(() => {
      const target = ${selectorExpr};
      target.scrollIntoView({ block: "center", inline: "nearest" });
      const r = target.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  };

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_REG}` });
  await waitFor('document.querySelectorAll(".exhibit").length === 4 && [...document.querySelectorAll(".exhibit img.shot")].length === 6 && [...document.querySelectorAll(".exhibit img.shot")].every((img) => img.complete && img.naturalWidth > 0) && document.querySelector(".comment-trigger:not(:disabled)")');

  // ── Must-Fix 1: Mixed portrait + landscape AND reversed landscape + portrait outer-frame centering + one-sided empty frames ──
  const verifyPairsAtViewport = async (width, height) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const metrics = await evaluate(`(() => {
      const cards = [...document.querySelectorAll(".timeline .exhibit")];
      const measure = (index) => {
        const card = cards[index];
        const body = card.querySelector(".exhibit-body");
        const pair = card.querySelector(".screenshot-pair");
        const figs = [...pair.querySelectorAll("figure")];
        const bodyR = body.getBoundingClientRect();
        const t0 = figs[0].querySelector(".thumb").getBoundingClientRect();
        const t1 = figs[1].querySelector(".thumb").getBoundingClientRect();
        const c0 = figs[0].querySelector("figcaption").getBoundingClientRect();
        const c1 = figs[1].querySelector("figcaption").getBoundingClientRect();
        const minLeft = Math.min(t0.left, t1.left);
        const maxRight = Math.max(t0.right, t1.right);
        const outerMid = (minLeft + maxRight) / 2;
        const cardCenter = bodyR.left + bodyR.width / 2;
        return {
          centerDiff: Math.abs(outerMid - cardCenter),
          inBounds: minLeft >= bodyR.left - 1 && maxRight <= bodyR.right + 1,
          sameTop: Math.abs(t0.top - t1.top) <= 1,
          captionsAligned: Math.abs(c0.top - c1.top) <= 1,
          w0: Math.round(t0.width),
          h0: Math.round(t0.height),
          imgH0: Math.round(figs[0].querySelector("img.shot")?.getBoundingClientRect().height ?? 0),
          w1: Math.round(t1.width),
          h1: Math.round(t1.height),
          imgH1: Math.round(figs[1].querySelector("img.shot")?.getBoundingClientRect().height ?? 0),
          classes: [...pair.classList],
        };
      };
      return {
        mixedPL: measure(0),
        mixedLP: measure(1),
        portraitOnly: measure(2),
        landscapeOnly: measure(3),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        inlineStyles: document.querySelectorAll(".screenshot-pair [style], .comments [style]").length,
      };
    })()`);

    assert.equal(metrics.overflow, false, `${width}x${height}: zero horizontal overflow`);
    assert.equal(metrics.inlineStyles, 0, `${width}x${height}: zero inline styles`);
    for (const key of ["mixedPL", "mixedLP", "portraitOnly", "landscapeOnly"]) {
      const m = metrics[key];
      assert.ok(m.centerDiff <= 2, `${width}x${height} ${key}: outer frame center diff ${m.centerDiff}px > 2px`);
      assert.equal(m.inBounds, true, `${width}x${height} ${key}: frames clipped or out of card bounds`);
      assert.equal(m.sameTop, true, `${width}x${height} ${key}: frame tops misaligned`);
      assert.equal(m.captionsAligned, true, `${width}x${height} ${key}: caption tops misaligned`);
      if (m.imgH0 > 0) assert.ok(Math.abs(m.h0 - m.imgH0) <= 4, `${width}x${height} ${key}: thumb0 height ${m.h0} vs img0 ${m.imgH0}`);
      if (m.imgH1 > 0) assert.ok(Math.abs(m.h1 - m.imgH1) <= 4, `${width}x${height} ${key}: thumb1 height ${m.h1} vs img1 ${m.imgH1}`);
    }
    assert.ok(metrics.mixedPL.classes.includes("is-mixed-portrait-first"), `${width}x${height}: mixedPL class`);
    assert.ok(metrics.mixedLP.classes.includes("is-mixed-portrait-last"), `${width}x${height}: mixedLP class`);
    assert.ok(metrics.mixedPL.w0 < metrics.mixedPL.w1, `${width}x${height}: portrait narrower than landscape in PL`);
    assert.ok(metrics.mixedLP.w0 > metrics.mixedLP.w1, `${width}x${height}: landscape wider than portrait in LP`);
    for (const key of ["portraitOnly", "landscapeOnly"]) {
      const m = metrics[key];
      assert.ok(Math.abs(m.w0 - m.w1) <= 1, `${width}x${height} ${key}: empty frame width mismatch ${m.w0} vs ${m.w1}`);
      assert.ok(Math.abs(m.h0 - m.h1) <= 1, `${width}x${height} ${key}: empty frame height mismatch ${m.h0} vs ${m.h1}`);
    }
  };

  await verifyPairsAtViewport(1280, 840);
  await verifyPairsAtViewport(640, 480);
  await verifyPairsAtViewport(320, 640);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

  // ── Must-Fix 2: Comment composer Escape & focus-out (blur) semantics, plus Submit & explicit Cancel ──
  // 2A. Open composer on card 2 (S_PORTRAIT_ONLY, 2 comments), type draft -> Escape MUST keep open, keep draft & textarea focus
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await evaluate(`(() => {
    const field = document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer textarea");
    field.value = "Draft must stay on Escape";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  })()`);
  await press("Escape", "Escape", 27);
  const escapeWithDraft = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    const form = card.querySelector(".comment-composer");
    const field = form.querySelector("textarea");
    return {
      open: !form.hidden,
      draft: field.value,
      focusedOnTextarea: document.activeElement === field,
    };
  })()`);
  assert.deepEqual(escapeWithDraft, {
    open: true,
    draft: "Draft must stay on Escape",
    focusedOnTextarea: true,
  });

  // 2B. Click explicit Cancel with draft present -> closes composer, clears draft, restores focus to 댓글 달기
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer .comment-cancel")');
  const afterExplicitCancel = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      closed: card.querySelector(".comment-composer").hidden,
      draft: card.querySelector(".comment-composer textarea").value,
      focusedOnTrigger: document.activeElement === card.querySelector(".comment-trigger"),
    };
  })()`);
  assert.deepEqual(afterExplicitCancel, {
    closed: true,
    draft: "",
    focusedOnTrigger: true,
  });

  // 2C. Whitespace-only + Escape -> collapses and returns focus to 댓글 달기
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await evaluate(`(() => {
    const field = document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer textarea");
    field.value = "   \\n  ";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
  })()`);
  await press("Escape", "Escape", 27);
  const escapeWhitespace = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      closed: card.querySelector(".comment-composer").hidden,
      draft: card.querySelector(".comment-composer textarea").value,
      focusedOnTrigger: document.activeElement === card.querySelector(".comment-trigger"),
    };
  })()`);
  assert.deepEqual(escapeWhitespace, {
    closed: true,
    draft: "",
    focusedOnTrigger: true,
  });

  // 2D. Empty input + Escape -> collapses and returns focus to 댓글 달기
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await press("Escape", "Escape", 27);
  const escapeEmpty = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      closed: card.querySelector(".comment-composer").hidden,
      focusedOnTrigger: document.activeElement === card.querySelector(".comment-trigger"),
    };
  })()`);
  assert.deepEqual(escapeEmpty, {
    closed: true,
    focusedOnTrigger: true,
  });

  // 2E. Clicking inside composer chrome (hint/footer) while empty must NOT prematurely collapse before actions
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer .comment-hint")');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(await evaluate('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer").hidden'), false);
  // Explicit Cancel click while empty still closes & restores focus to 댓글 달기
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-composer .comment-cancel")');
  assert.deepEqual(await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      closed: card.querySelector(".comment-composer").hidden,
      focusedOnTrigger: document.activeElement === card.querySelector(".comment-trigger"),
    };
  })()`), { closed: true, focusedOnTrigger: true });

  // 2F. Empty composer + moving focus to another button (댓글 2개 보기 via mouse click) -> collapses & preserves focus on toggle!
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-thread-toggle")');
  await new Promise((r) => setTimeout(r, 40));
  const blurToToggle = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      closed: card.querySelector(".comment-composer").hidden,
      threadExpanded: !card.querySelector(".comment-thread").hidden,
      focusedOnToggle: document.activeElement === card.querySelector(".comment-thread-toggle"),
    };
  })()`);
  assert.deepEqual(blurToToggle, {
    closed: true,
    threadExpanded: true,
    focusedOnToggle: true,
  });

  // 2G. Empty composer + keyboard Tab (textarea -> Cancel stays open -> Tab past Cancel collapses & preserves focus on next control!)
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await press("Tab", "Tab", 9);
  assert.deepEqual(await evaluate(`(() => {
    const c2 = document.querySelectorAll(".timeline .exhibit")[2];
    return {
      stillOpenOnCancel: !c2.querySelector(".comment-composer").hidden,
      focusedOnCancel: document.activeElement === c2.querySelector(".comment-composer .comment-cancel"),
    };
  })()`), { stillOpenOnCancel: true, focusedOnCancel: true });
  await press("Tab", "Tab", 9);
  await new Promise((r) => setTimeout(r, 20));
  const tabPastComposer = await evaluate(`(() => {
    const c2 = document.querySelectorAll(".timeline .exhibit")[2];
    const active = document.activeElement;
    return {
      c2Closed: c2.querySelector(".comment-composer").hidden,
      notStolenToC2Trigger: active !== c2.querySelector(".comment-trigger"),
      movedOutsideC2: Boolean(active && active !== document.body && !c2.querySelector(".comment-composer").contains(active)),
    };
  })()`);
  assert.deepEqual(tabPastComposer, {
    c2Closed: true,
    notStolenToC2Trigger: true,
    movedOutsideC2: true,
  });

  // 2G2. Empty composer + moving focus directly to another card's control via mouse click (below the card!)
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-trigger")');
  await new Promise((r) => setTimeout(r, 40));
  const clickOtherCardBelow = await evaluate(`(() => {
    const c2 = document.querySelectorAll(".timeline .exhibit")[2];
    const c3 = document.querySelectorAll(".timeline .exhibit")[3];
    return {
      c2Closed: c2.querySelector(".comment-composer").hidden,
      c3Open: !c3.querySelector(".comment-composer").hidden,
      focusedOnC3Textarea: document.activeElement === c3.querySelector(".comment-composer textarea"),
    };
  })()`);
  assert.deepEqual(clickOtherCardBelow, {
    c2Closed: true,
    c3Open: true,
    focusedOnC3Textarea: true,
  });
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-composer .comment-cancel")');

  // 2G3. Empty composer + programmatic focus move to another card's control -> collapses & preserves focus on target control!
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[2].querySelector(".comment-trigger")');
  await evaluate(`document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-trigger").focus()`);
  await new Promise((r) => setTimeout(r, 20));
  const blurToOtherCard = await evaluate(`(() => {
    const c2 = document.querySelectorAll(".timeline .exhibit")[2];
    const c3 = document.querySelectorAll(".timeline .exhibit")[3];
    return {
      c2Closed: c2.querySelector(".comment-composer").hidden,
      focusedOnC3Trigger: document.activeElement === c3.querySelector(".comment-trigger"),
    };
  })()`);
  assert.deepEqual(blurToOtherCard, {
    c2Closed: true,
    focusedOnC3Trigger: true,
  });

  // 2H. Explicit Submit on card 3 (0 comments) -> saves, clears draft, auto-expands thread, restores sensible focus
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-trigger")');
  await evaluate(`(() => {
    const field = document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-composer textarea");
    field.value = "Submitted comment check";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[3].querySelector(".comment-composer .comment-submit")');
  await waitFor('document.querySelectorAll(".timeline .exhibit")[3].querySelectorAll(".comment").length === 1');
  const submitState = await evaluate(`(() => {
    const card = document.querySelectorAll(".timeline .exhibit")[3];
    return {
      composerClosed: card.querySelector(".comment-composer").hidden,
      draft: card.querySelector(".comment-composer textarea").value,
      threadExpanded: !card.querySelector(".comment-thread").hidden,
      text: card.querySelector(".comment-body").textContent,
      focusedOnTrigger: document.activeElement === card.querySelector(".comment-trigger"),
    };
  })()`);
  assert.deepEqual(submitState, {
    composerClosed: true,
    draft: "",
    threadExpanded: true,
    text: "Submitted comment check",
    focusedOnTrigger: true,
  });

  // ── Must-Fix 3: Comment delete focus restoration (5→4 with older collapsed, 4→3, 1→0) ──
  const inspectActiveElement = () => evaluate(`(() => {
    const el = document.activeElement;
    const closedDetails = el?.closest?.("details:not([open])");
    const insideClosedDetails = Boolean(closedDetails && !(el.tagName === "SUMMARY" && el.parentElement === closedDetails));
    return {
      tag: el?.tagName ?? null,
      className: el?.className ?? "",
      ariaLabel: el?.getAttribute?.("aria-label") ?? null,
      isBody: !el || el === document.body,
      rectCount: el ? el.getClientRects().length : 0,
      insideHidden: Boolean(el?.closest?.("[hidden], [inert]")),
      insideClosedDetails,
    };
  })()`);

  // 3A. 5 → 4 (older comments collapsed inside <details class="comment-older">)
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-thread-toggle")');
  await waitFor('!document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-thread").hidden');
  assert.equal(await evaluate('document.querySelectorAll(".timeline .exhibit")[0].querySelector("details.comment-older").open'), false);
  // Delete the 5th (latest visible) comment
  await mouseClick('[...document.querySelectorAll(".timeline .exhibit")[0].querySelectorAll(".comment-thread > .comment-list > .comment .comment-menu-button")].at(-1)');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-menu:not([hidden]) [data-action=\\"delete\\"]")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-confirm .danger")');
  await waitFor('document.querySelectorAll(".timeline .exhibit")[0].querySelectorAll(".comment").length === 4');
  const focus5to4 = await inspectActiveElement();
  assert.equal(focus5to4.isBody, false, `5->4 focus fell to BODY: ${JSON.stringify(focus5to4)}`);
  assert.ok(focus5to4.rectCount > 0, `5->4 activeElement not visible: ${JSON.stringify(focus5to4)}`);
  assert.equal(focus5to4.insideHidden, false, `5->4 activeElement inside [hidden]: ${JSON.stringify(focus5to4)}`);
  assert.equal(focus5to4.insideClosedDetails, false, `5->4 activeElement inside closed details: ${JSON.stringify(focus5to4)}`);
  assert.match(focus5to4.className, /comment-menu-button/);
  assert.equal(await evaluate('document.querySelectorAll(".timeline .exhibit")[0].querySelector("details.comment-older").open'), false);

  // 3B. 4 → 3 (older collapse control disappears, all 3 comments become visible)
  await mouseClick('[...document.querySelectorAll(".timeline .exhibit")[0].querySelectorAll(".comment-thread > .comment-list > .comment .comment-menu-button")].at(-1)');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-menu:not([hidden]) [data-action=\\"delete\\"]")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[0].querySelector(".comment-confirm .danger")');
  await waitFor('document.querySelectorAll(".timeline .exhibit")[0].querySelectorAll(".comment").length === 3');
  const focus4to3 = await inspectActiveElement();
  assert.equal(await evaluate('!document.querySelectorAll(".timeline .exhibit")[0].querySelector("details.comment-older")'), true);
  assert.equal(focus4to3.isBody, false, `4->3 focus fell to BODY: ${JSON.stringify(focus4to3)}`);
  assert.ok(focus4to3.rectCount > 0, `4->3 activeElement not visible: ${JSON.stringify(focus4to3)}`);
  assert.equal(focus4to3.insideHidden, false, `4->3 activeElement inside [hidden]: ${JSON.stringify(focus4to3)}`);
  assert.equal(focus4to3.insideClosedDetails, false, `4->3 activeElement inside closed details: ${JSON.stringify(focus4to3)}`);
  assert.match(focus4to3.className, /comment-menu-button/);

  // 3C. 1 → 0 (deleting the last remaining comment returns focus to visible 댓글 달기 button)
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-thread-toggle")');
  await waitFor('!document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-thread").hidden');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-menu-button")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-menu:not([hidden]) [data-action=\\"delete\\"]")');
  await mouseClick('document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-confirm .danger")');
  await waitFor('document.querySelectorAll(".timeline .exhibit")[1].querySelectorAll(".comment").length === 0');
  const focus1to0 = await inspectActiveElement();
  assert.equal(focus1to0.isBody, false, `1->0 focus fell to BODY: ${JSON.stringify(focus1to0)}`);
  assert.ok(focus1to0.rectCount > 0, `1->0 activeElement not visible: ${JSON.stringify(focus1to0)}`);
  assert.equal(focus1to0.insideHidden, false, `1->0 activeElement inside [hidden]: ${JSON.stringify(focus1to0)}`);
  assert.equal(await evaluate('document.activeElement === document.querySelectorAll(".timeline .exhibit")[1].querySelector(".comment-trigger")'), true);

  assert.deepEqual(await evaluate("window.__cspViolations"), []);
});

test("case detail live testing chip, header spacing polish, centered 0-evidence empty state, live transitions, and static export", {
  skip: !chromium,
  timeout: 60000,
}, async (t) => {
  const RUN_LIVE = "11111111-1111-4111-8111-111111111101";
  const RUN_FIN_ZERO = "11111111-1111-4111-8111-111111111102";
  const RUN_LIVE_TO_FIN_ZERO = "11111111-1111-4111-8111-111111111103";
  const RUN_REDUCED = "11111111-1111-4111-8111-111111111104";
  const STEP_1 = "22222222-2222-4222-8222-222222222201";
  const STEP_2 = "22222222-2222-4222-8222-222222222202";
  const STEP_3 = "22222222-2222-4222-8222-222222222203";
  const STEP_R = "22222222-2222-4222-8222-222222222204";

  const makeBaseRun = (id, title, createdAt, extra = {}) => ({
    formatVersion: 1,
    id,
    title,
    createdAt,
    git: { branch: "feat/checkout-flow", baseSha: "1".repeat(40), headSha: "2".repeat(40), dirty: false },
    agent: "Test Agent",
    platform: "flutter",
    steps: [],
    checks: [],
    ...extra,
  });

  const liveRun = makeBaseRun(RUN_LIVE, "결제 화면 레이아웃 및 버튼 상태 검수", "2026-12-15T10:00:00.000Z");
  const finZeroRun = makeBaseRun(RUN_FIN_ZERO, "종료된 빈 사건 검수", "2026-12-15T09:00:00.000Z", {
    verdict: "pass",
    summary: "증거 없이 정상 종료됨",
    endedAt: "2026-12-15T09:05:00.000Z",
  });
  const liveToFinZeroRun = makeBaseRun(RUN_LIVE_TO_FIN_ZERO, "진행 중 종료 빈 사건", "2026-12-15T08:00:00.000Z");
  const reducedRun = makeBaseRun(RUN_REDUCED, "동작 축소 전환 검수", "2026-12-15T07:00:00.000Z");

  const { root, dataDir, url } = await createIsolatedViewer(t, [
    { run: liveRun, screenshots: { "before.webp": sampleImg1, "after.webp": sampleImg2 } },
    { run: finZeroRun },
    { run: liveToFinZeroRun },
    { run: reducedRun, screenshots: { "before.webp": sampleImg1, "after.webp": sampleImg2 } },
  ]);

  const writeRun = async (run) => {
    const dir = join(dataDir, "runs", run.id);
    await mkdir(join(dir, "screenshots"), { recursive: true });
    await writeFile(join(dir, "run.json"), JSON.stringify(run, null, 2));
  };

  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__cspViolations = []; document.addEventListener("securitypolicyviolation", (e) => window.__cspViolations.push(e.violatedDirective + ":" + e.blockedURI));`,
  });

  // 1. Wide 1280x840 Dark + Light: Coral chip, header spacing polish, centered 0-evidence empty card
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_LIVE}` });
  await waitFor('Boolean(document.querySelector(".case-header .status-chip--live")) && Boolean(document.querySelector(".evidence .empty-state"))');

  const wideAudit = await evaluate(`(() => {
    const hdr = document.querySelector(".case-sticky-header");
    const body = hdr.querySelector(".case-header-body");
    const meta = hdr.querySelector("details.case-metadata");
    const metaRow = meta.querySelector(":scope > summary.case-meta-row");
    const chip = hdr.querySelector(".case-header .status-chip.status-chip--live");
    const dot = chip.querySelector(".live-dot");
    const dotAfter = getComputedStyle(dot, "::after");
    const empty = document.querySelector(".evidence .empty-state");
    const mascot = empty.querySelector(".empty-mascot");
    const hdrR = hdr.getBoundingClientRect();
    const emptyR = empty.getBoundingClientRect();
    const mascotR = mascot.getBoundingClientRect();
    const metaRowR = metaRow.getBoundingClientRect();
    const remainingTop = hdrR.bottom;
    const remainingCenterY = remainingTop + (window.innerHeight - remainingTop) / 2;
    const emptyCenterY = emptyR.top + emptyR.height / 2;
    const emptyCenterX = emptyR.left + emptyR.width / 2;
    const inlineStyledNew = [...document.querySelectorAll(".status-chip, .live-dot, .empty-state, .empty-state *")].filter((n) => n.hasAttribute("style")).length;

    const collapsedPadBottom = parseFloat(getComputedStyle(body).paddingBottom);
    const metaPadTop = parseFloat(getComputedStyle(meta).paddingTop);
    meta.open = true;
    const expandedPadBottom = parseFloat(getComputedStyle(body).paddingBottom);
    meta.open = false;

    const emptyChildCount = [...body.children].filter((n) => !n.textContent.trim()).length;

    return {
      hasOldBanner: Boolean(document.querySelector(".case-progress")),
      hasTimelineHeading: Boolean(document.querySelector(".evidence-head, .evidence > h2")),
      hasTimelineList: Boolean(document.querySelector(".evidence .timeline")),
      chipText: chip.textContent,
      chipHeight: Math.round(chip.getBoundingClientRect().height),
      dotW: Math.round(dot.getBoundingClientRect().width),
      dotH: Math.round(dot.getBoundingClientRect().height),
      dotAnimName: dotAfter.animationName,
      collapsedChipText: hdr.querySelector(".case-collapsed-status .status-chip--live")?.textContent,
      collapsedPadBottom,
      expandedPadBottom,
      metaPadTop,
      emptyChildCount,
      metaRowHeight: Math.round(metaRowR.height),
      cardWidth: Math.round(emptyR.width),
      mascotW: Math.round(mascotR.width),
      mascotH: Math.round(mascotR.height),
      centeredX: Math.abs(emptyCenterX - window.innerWidth / 2) <= 2,
      centeredY: Math.abs(emptyCenterY - remainingCenterY) <= 24,
      belowHeader: emptyR.top >= hdrR.bottom,
      emptyTitle: empty.querySelector("h2").textContent,
      emptyBody: empty.querySelector("p").textContent,
      hasNavArrows: document.querySelectorAll(".case-navigation .icon-control").length === 2,
      inlineStyledNew,
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  })()`);
  assert.deepEqual(wideAudit, {
    hasOldBanner: false,
    hasTimelineHeading: false,
    hasTimelineList: false,
    chipText: "테스트 중",
    chipHeight: 23,
    dotW: 7,
    dotH: 7,
    dotAnimName: "live-dot-pulse",
    collapsedChipText: "테스트 중",
    collapsedPadBottom: 8,
    expandedPadBottom: 14,
    metaPadTop: 6,
    emptyChildCount: 0,
    metaRowHeight: 34,
    cardWidth: 440,
    mascotW: 128,
    mascotH: 128,
    centeredX: true,
    centeredY: true,
    belowHeader: true,
    emptyTitle: "아직 기록된 증거가 없어요",
    emptyBody: "테스트가 진행 중이에요. 증거가 기록되면 여기에 자동으로 표시돼요.",
    hasNavArrows: true,
    inlineStyledNew: 0,
    overflowX: false,
  });

  // 2. WCAG AA contrast >= 4.5:1 in BOTH Light and Dark themes for coral Testing chip
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}";`);
    const contrast = await evaluate(`(() => {
      const parseRgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
      const chip = document.querySelector(".case-header .status-chip--live");
      const st = getComputedStyle(chip);
      const l1 = lum(parseRgb(st.color));
      const l2 = lum(parseRgb(st.backgroundColor));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    })()`);
    assert.ok(contrast >= 4.5, `${theme} live testing chip contrast ${contrast.toFixed(2)} < 4.5`);
  }
  await evaluate(`delete document.documentElement.dataset.theme;`);

  // 3. prefers-reduced-motion: reduce -> static dot & instant 0 -> 1 transition
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "reduce" },
    ],
  });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_REDUCED}` });
  await waitFor('Boolean(document.querySelector(".case-header .status-chip--live")) && Boolean(document.querySelector(".evidence .empty-state"))');
  const reducedDotAnim = await evaluate('getComputedStyle(document.querySelector(".case-header .status-chip--live .live-dot"), "::after").animationName');
  assert.equal(reducedDotAnim, "none");
  await evaluate(`window.__reducedSawEntering = false;
    const obs = new MutationObserver(() => {
      if (document.querySelector(".evidence.is-entering")) window.__reducedSawEntering = true;
    });
    obs.observe(document.querySelector(".evidence"), { attributes: true, attributeFilter: ["class"] });`);
  reducedRun.steps = [
    { id: STEP_R, order: 1, action: "즉시 전환 확인", before: "screenshots/before.webp", after: "screenshots/after.webp", note: "모션 없음", result: "pass", createdAt: "2026-12-15T07:01:00.000Z" },
  ];
  await writeRun(reducedRun);
  await waitFor('document.querySelectorAll(".timeline .exhibit").length === 1 && !document.querySelector(".evidence .empty-state")');
  assert.equal(await evaluate("window.__reducedSawEntering"), false);

  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ],
  });

  // 4. Narrow 390x844 and Short 800x460 & 390x480 viewports: 96px mascot at <= 520px, zero clipping/overlap, natural scroll, nav preserved
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_LIVE}` });
  await waitFor('Boolean(document.querySelector(".evidence .empty-state"))');
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  const narrowAudit = await evaluate(`(() => {
    const hdrR = document.querySelector(".case-sticky-header").getBoundingClientRect();
    const navR = document.querySelector(".case-navigation").getBoundingClientRect();
    const emptyR = document.querySelector(".evidence .empty-state").getBoundingClientRect();
    const mascotR = document.querySelector(".evidence .empty-mascot").getBoundingClientRect();
    return {
      mascotW: Math.round(mascotR.width),
      mascotH: Math.round(mascotR.height),
      cardFits: emptyR.width <= 440 && emptyR.left >= 0 && emptyR.right <= 390 + 1,
      navAboveHeader: navR.bottom <= hdrR.top + 1,
      emptyBelowHeader: emptyR.top >= hdrR.bottom - 1,
      overflowX: document.documentElement.scrollWidth > 390,
    };
  })()`);
  assert.deepEqual(narrowAudit, {
    mascotW: 96,
    mascotH: 96,
    cardFits: true,
    navAboveHeader: true,
    emptyBelowHeader: true,
    overflowX: false,
  });

  for (const [w, h] of [[800, 460], [640, 480], [390, 480]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w <= 520 });
    for (const scheme of ["dark", "light"]) {
      for (const motion of ["reduce", "no-preference"]) {
        await send("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: scheme },
            { name: "prefers-reduced-motion", value: motion },
          ],
        });
        const sweep = await evaluate(`(async () => {
          const parseRgba = (value) => {
            const parts = value.match(/[\\d.]+/g)?.map(Number) ?? [0, 0, 0, 1];
            return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
          };
          const blend = (fg, bg) => {
            const a = fg[3];
            return [
              fg[0] * a + bg[0] * (1 - a),
              fg[1] * a + bg[1] * (1 - a),
              fg[2] * a + bg[2] * (1 - a),
              1,
            ];
          };
          const lum = ([r, g, b]) => [r, g, b].map((c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
          const contrastRatio = (c1, c2) => {
            const l1 = lum(c1);
            const l2 = lum(c2);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          };
          const effectiveOpacity = (node) => {
            let op = 1;
            let cur = node;
            while (cur && cur.nodeType === 1) {
              const st = getComputedStyle(cur);
              if (st.display === "none" || st.visibility === "hidden") return 0;
              op *= Number(st.opacity);
              cur = cur.parentElement;
            }
            return op;
          };
          const isUnclippedIn = (rect, box) =>
            rect.width > 0 && rect.height > 0 &&
            rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 &&
            rect.left >= box.left - 1 && rect.right <= box.right + 1;

          window.scrollTo(0, 0);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
          const positions = [...new Set([
            0,
            Math.min(1, maxScroll),
            Math.min(2, maxScroll),
            Math.min(12, maxScroll),
            Math.round(maxScroll * 0.25),
            Math.round(maxScroll * 0.5),
            Math.round(maxScroll * 0.75),
            maxScroll,
          ])].sort((a, b) => a - b);

          const samples = [];
          const bodyBg = parseRgba(getComputedStyle(document.body).backgroundColor);
          for (const y of positions) {
            window.scrollTo(0, y);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const hdr = document.querySelector(".case-sticky-header");
            const clip = hdr.querySelector(".case-header-clip");
            const empty = document.querySelector(".evidence .empty-state");
            const mascot = empty.querySelector(".empty-mascot");
            const title = empty.querySelector("h2");
            const copy = empty.querySelector("p");
            const hdrR = hdr.getBoundingClientRect();
            const clipR = clip.getBoundingClientRect();
            const emptyR = empty.getBoundingClientRect();
            const mascotR = mascot.getBoundingClientRect();
            const titleR = title.getBoundingClientRect();
            const copyR = copy.getBoundingClientRect();
            const vpBox = { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
            const hdrBg = blend(parseRgba(getComputedStyle(hdr).backgroundColor), bodyBg);

            const chips = [
              { kind: "expanded", node: hdr.querySelector(".case-header-meta-top .status-chip--live"), clipBox: clipR },
              { kind: "collapsed", node: hdr.querySelector(".case-collapsed-status .status-chip--live"), clipBox: hdrR },
            ].map(({ kind, node, clipBox }) => {
              const effOp = node ? effectiveOpacity(node) : 0;
              const rect = node ? node.getBoundingClientRect() : null;
              const unclipped = Boolean(rect && effOp > 0 && isUnclippedIn(rect, clipBox) && isUnclippedIn(rect, hdrR) && isUnclippedIn(rect, vpBox));
              let contrast = 0;
              if (node && effOp > 0) {
                const st = getComputedStyle(node);
                const chipBgRaw = parseRgba(st.backgroundColor);
                const chipFgRaw = parseRgba(st.color);
                const compBg = blend([chipBgRaw[0], chipBgRaw[1], chipBgRaw[2], chipBgRaw[3] * effOp], hdrBg);
                const compFg = blend([chipFgRaw[0], chipFgRaw[1], chipFgRaw[2], chipFgRaw[3] * effOp], compBg);
                contrast = contrastRatio(compFg, compBg);
              }
              return { kind, effOp, unclipped, contrast };
            });

            const visibleChips = chips.filter((c) => c.effOp > 0.01);
            const bestChip = visibleChips.find((c) => c.unclipped) ?? null;
            const fullCardVisible =
              emptyR.top >= hdrR.bottom - 1 &&
              emptyR.bottom <= window.innerHeight + 1 &&
              mascotR.top >= hdrR.bottom - 1 &&
              mascotR.bottom <= window.innerHeight + 1 &&
              titleR.top >= hdrR.bottom - 1 &&
              titleR.bottom <= window.innerHeight + 1 &&
              copyR.top >= hdrR.bottom - 1 &&
              copyR.bottom <= window.innerHeight + 1;

            samples.push({
              y,
              scrollY: Math.round(window.scrollY),
              progress: Number(hdr.dataset.collapseProgress),
              hdrBottom: Math.round(hdrR.bottom),
              emptyTop: Math.round(emptyR.top),
              emptyBottom: Math.round(emptyR.bottom),
              noOverlapWithHeader: emptyR.top >= hdrR.bottom - 1,
              fullCardVisible,
              visibleChipCount: visibleChips.length,
              bestChipKind: bestChip?.kind ?? null,
              bestChipOpacity: bestChip ? Number(bestChip.effOp.toFixed(3)) : 0,
              bestChipContrast: bestChip ? Number(bestChip.contrast.toFixed(2)) : 0,
              overflowX: document.documentElement.scrollWidth > window.innerWidth,
            });
          }
          window.scrollTo(0, 0);
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return { maxScroll, samples };
        })()`);

        assert.ok(sweep.maxScroll > 0, `${w}x${h} ${scheme} ${motion} should be scrollable`);
        for (const s of sweep.samples) {
          const ctx = `${w}x${h} ${scheme} ${motion} y=${s.y} (p=${s.progress})`;
          assert.equal(s.overflowX, false, `${ctx}: horizontal overflow`);
          assert.equal(s.noOverlapWithHeader, true, `${ctx}: headerBottom=${s.hdrBottom} > emptyTop=${s.emptyTop}`);
          assert.equal(s.visibleChipCount, 1, `${ctx}: expected exactly 1 visible testing chip, got ${s.visibleChipCount}`);
          assert.ok(s.bestChipKind !== null, `${ctx}: visible testing chip must be unclipped`);
          assert.ok(s.bestChipContrast >= 4.5, `${ctx}: effective contrast ${s.bestChipContrast} < 4.5 (opacity=${s.bestChipOpacity})`);
        }
        const atBottom = sweep.samples.at(-1);
        assert.equal(
          atBottom.fullCardVisible,
          true,
          `${w}x${h} ${scheme} ${motion} at maxScroll=${sweep.maxScroll}: full empty card + mascot + title + body must be visible unobstructed (hdrBottom=${atBottom.hdrBottom}, emptyTop=${atBottom.emptyTop}, emptyBottom=${atBottom.emptyBottom})`,
        );
      }
    }
  }
  await send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: "no-preference" },
    ],
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });

  // 5. i18n coverage (ko / en / ja) for live 0-item, finished 0-item, and static HTML export (buildReport)
  const expectedLocales = [
    ["ko", "테스트 중", "아직 기록된 증거가 없어요", "테스트가 진행 중이에요. 증거가 기록되면 여기에 자동으로 표시돼요.", "내보낸 시점에는 테스트가 진행 중이었어요.", "기록된 증거가 없어요", "이 사건에는 저장된 증거가 없어요."],
    ["en", "Testing", "No evidence yet", "Testing is in progress. Evidence will appear here automatically as it is recorded.", "Testing was in progress when this report was exported.", "No evidence recorded", "No evidence was saved for this case."],
    ["ja", "テスト中", "まだ記録された証拠がありません", "テストが進行中です。証拠が記録されると、ここに自動で表示されます。", "書き出した時点ではテストが進行中でした。", "記録された証拠がありません", "この事件には保存された証拠がありません。"],
  ];
  for (const [loc, chipLabel, liveTitle, liveBody, staticBody, finTitle, finBody] of expectedLocales) {
    await send("Page.navigate", { url: `${url}?lang=${loc}#case/${RUN_LIVE}` });
    await waitFor(`document.documentElement.lang === "${loc}" && document.querySelector(".case-header .status-chip--live")?.textContent === ${JSON.stringify(chipLabel)}`);
    const liveTexts = await evaluate(`(async () => {
      const html = await buildReport(files.runs.find((r) => r.id === ${JSON.stringify(RUN_LIVE)}), [], new Set());
      const doc = new DOMParser().parseFromString(html, "text/html");
      return {
        chip: document.querySelector(".case-header .status-chip--live")?.textContent,
        liveTitle: document.querySelector(".evidence .empty-state h2")?.textContent,
        liveBody: document.querySelector(".evidence .empty-state p")?.textContent,
        exportHasBanner: Boolean(doc.querySelector(".case-progress")),
        exportHasHeading: Boolean(doc.querySelector(".report-evidence > h2")),
        exportChip: doc.querySelector(".case-header .status-chip--live")?.textContent,
        exportMascot: Boolean(doc.querySelector(".report-evidence .empty-mascot svg")),
        exportTitle: doc.querySelector(".report-evidence .empty-state h2")?.textContent,
        exportBody: doc.querySelector(".report-evidence .empty-state p")?.textContent,
      };
    })()`);
    assert.deepEqual(liveTexts, {
      chip: chipLabel,
      liveTitle,
      liveBody,
      exportHasBanner: false,
      exportHasHeading: false,
      exportChip: chipLabel,
      exportMascot: true,
      exportTitle: liveTitle,
      exportBody: staticBody,
    }, `locale ${loc} live & static export`);

    await send("Page.navigate", { url: `${url}?lang=${loc}#case/${RUN_FIN_ZERO}` });
    await waitFor(`document.documentElement.lang === "${loc}" && Boolean(document.querySelector(".case-header .badge.pass")) && document.querySelector(".evidence .empty-state h2")?.textContent === ${JSON.stringify(finTitle)}`);
    const finTexts = await evaluate(`({
      hasLiveChip: Boolean(document.querySelector(".status-chip--live")),
      finTitle: document.querySelector(".evidence .empty-state h2")?.textContent,
      finBody: document.querySelector(".evidence .empty-state p")?.textContent,
    })`);
    assert.deepEqual(finTexts, { hasLiveChip: false, finTitle, finBody }, `locale ${loc} finished 0`);
  }

  // 6. Live in-progress 0 -> finished 0: chip swaps in same slot AND empty card copy updates in-place while preserving focus
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_LIVE_TO_FIN_ZERO}` });
  await waitFor('document.querySelector(".case-header .status-chip--live")?.textContent === "테스트 중" && document.querySelector(".evidence .empty-state h2")?.textContent === "아직 기록된 증거가 없어요"');
  await evaluate('window.__metaRow = document.querySelector("summary.case-meta-row"); window.__metaRow.focus();');
  await writeRun({ ...liveToFinZeroRun, verdict: "pass", summary: "증거 없이 완료", endedAt: "2026-12-15T08:10:00.000Z" });
  await waitFor('Boolean(document.querySelector(".case-header .badge.pass")) && document.querySelector(".evidence .empty-state h2")?.textContent === "기록된 증거가 없어요"');
  const finZeroLive = await evaluate(`({
    sameFocus: document.activeElement === window.__metaRow,
    noLiveChip: !document.querySelector(".status-chip--live"),
    collapsedBadge: Boolean(document.querySelector(".case-collapsed-status .badge.pass")),
    emptyBody: document.querySelector(".evidence .empty-state p")?.textContent,
    announced: document.querySelector('.case-detail [role="status"]')?.textContent,
  })`);
  assert.deepEqual(finZeroLive, {
    sameFocus: true,
    noLiveChip: true,
    collapsedBadge: true,
    emptyBody: "이 사건에는 저장된 증거가 없어요.",
    announced: "통과",
  });

  // 7. Live 0 -> first evidence (with transition & focus preservation) -> collapsed sticky header chip -> run completes (verdict badge in same slot)
  await send("Page.navigate", { url: `${url}?lang=ko#case/${RUN_LIVE}` });
  await waitFor('document.querySelector(".case-header .status-chip--live")?.textContent === "테스트 중" && Boolean(document.querySelector(".evidence .empty-state"))');
  await evaluate('window.__backLink = document.querySelector(".case-sticky-header .case-back"); window.__backLink.focus();');
  await evaluate(`window.__sawEntering = false;
    const obs = new MutationObserver(() => {
      if (document.querySelector(".evidence.is-entering")) {
        window.__sawEntering = true;
        obs.disconnect();
      }
    });
    obs.observe(document.querySelector(".evidence"), { attributes: true, attributeFilter: ["class"] });`);

  liveRun.steps = [
    { id: STEP_1, order: 1, action: "결제 화면 열기", before: "screenshots/before.webp", after: "screenshots/after.webp", note: "버튼 확인", result: "pass", createdAt: "2026-12-15T10:01:00.000Z" },
    { id: STEP_2, order: 2, action: "카드 선택", before: "screenshots/before.webp", after: "screenshots/after.webp", note: "포커스 확인", result: "pass", createdAt: "2026-12-15T10:02:00.000Z" },
    { id: STEP_3, order: 3, action: "결제 승인", before: "screenshots/before.webp", after: "screenshots/after.webp", note: "완료 확인", result: "pass", createdAt: "2026-12-15T10:03:00.000Z" },
  ];
  await writeRun(liveRun);
  await waitFor('document.querySelectorAll(".timeline .exhibit").length === 3 && !document.querySelector(".evidence .empty-state") && [...document.querySelectorAll(".exhibit img.shot")].length === 6 && [...document.querySelectorAll(".exhibit img.shot")].every((img) => img.complete && img.naturalWidth > 0)');

  const afterFirstEvidence = await evaluate(`(async () => {
    const focusPreserved = document.activeElement === window.__backLink;
    window.scrollTo(0, 700);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hdr = document.querySelector(".case-sticky-header");
    const collapsedChip = hdr.querySelector(".case-collapsed-status .status-chip--live");
    return {
      focusPreserved,
      sawEntering: window.__sawEntering,
      hasTimelineHeading: Boolean(document.querySelector(".evidence-head h2")),
      isCollapsed: hdr.classList.contains("is-collapsed"),
      collapsedChipText: collapsedChip?.textContent,
      collapsedStatusOpacity: Number(getComputedStyle(hdr.querySelector(".case-collapsed-status")).opacity),
    };
  })()`);
  assert.deepEqual(afterFirstEvidence, {
    focusPreserved: true,
    sawEntering: true,
    hasTimelineHeading: true,
    isCollapsed: true,
    collapsedChipText: "테스트 중",
    collapsedStatusOpacity: 1,
  });

  // Verify tall/wide 1280x840 intermediate scroll status handoff (no dead zone) & next/prev case navigation
  const tallMidCheck = await evaluate(`(async () => {
    window.scrollTo(0, 45);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hdr = document.querySelector(".case-sticky-header");
    const p = Number(hdr.dataset.collapseProgress);
    const collapsedOp = Number(getComputedStyle(hdr.querySelector(".case-collapsed-status")).opacity);
    window.scrollTo(0, 700);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return { p, collapsedOp, reCollapsed: hdr.classList.contains("is-collapsed") };
  })()`);
  assert.ok(tallMidCheck.p > 0 && tallMidCheck.p < 1, `Expected tall mid-scroll p in (0, 1), got ${tallMidCheck.p}`);
  assert.equal(tallMidCheck.collapsedOp, 1, "Collapsed live chip must stay at full opacity during tall mid-scroll");
  assert.equal(tallMidCheck.reCollapsed, true);

  // Now complete the run live -> BOTH header & collapsed sticky header swap to Passed badge in same slot
  await writeRun({ ...liveRun, verdict: "pass", summary: "모든 결제 검수 완료", endedAt: "2026-12-15T10:05:00.000Z" });
  await waitFor('Boolean(document.querySelector(".case-header .badge.pass")) && Boolean(document.querySelector(".case-collapsed-status .badge.pass"))');
  const afterComplete = await evaluate(`({
    noLiveChip: !document.querySelector(".status-chip--live"),
    headerBadge: document.querySelector(".case-header .badge.pass")?.textContent,
    collapsedBadge: document.querySelector(".case-collapsed-status .badge.pass")?.textContent,
    focusPreserved: document.activeElement === window.__backLink,
  })`);
  assert.deepEqual(afterComplete, {
    noLiveChip: true,
    headerBadge: "통과",
    collapsedBadge: "통과",
    focusPreserved: true,
  });

  // Verify prev/next case navigation remains intact after collapse
  await evaluate('document.querySelectorAll(".case-navigation a.icon-control")[0].click()');
  await waitFor(`location.hash === "#case/${RUN_FIN_ZERO}" && Boolean(document.querySelector(".evidence .empty-state"))`);
  await evaluate('document.querySelectorAll(".case-navigation a.icon-control")[0].click()');
  await waitFor(`location.hash === "#case/${RUN_LIVE}" && document.querySelectorAll(".timeline .exhibit").length === 3`);

  assert.deepEqual(await evaluate("window.__cspViolations"), []);
});
