import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(__dirname, "..", "frontend", "index.html"), "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "desktop/frontend/index.html must contain an inline startup script");
const inlineScript = scriptMatch[1];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeElement(id, initial = {}) {
  const listeners = new Map();
  const attributes = new Map(Object.entries(initial.attributes ?? {}));
  return {
    id,
    dataset: { ...(initial.dataset ?? {}) },
    hidden: Boolean(initial.hidden),
    disabled: Boolean(initial.disabled),
    textContent: initial.textContent ?? "",
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async click() {
      for (const fn of listeners.get("click") ?? []) {
        await fn({ preventDefault() {} });
      }
    },
  };
}

function mountShell({ listen, invoke, manualRaf = true }) {
  const elements = new Map([
    ["shell", makeElement("shell", { dataset: { state: "starting" }, attributes: { "aria-busy": "true" } })],
    ["status-text", makeElement("status-text", { textContent: "Starting Alibai viewer…" })],
    ["error-detail", makeElement("error-detail", { hidden: true })],
    ["actions", makeElement("actions", { hidden: true })],
    ["retry-btn", makeElement("retry-btn", { textContent: "Retry" })],
    ["quit-btn", makeElement("quit-btn", { textContent: "Quit Alibai" })],
  ]);

  const rafQueue = [];
  const context = {
    document: {
      getElementById(id) {
        return elements.get(id) ?? null;
      },
    },
    window: {
      __TAURI__: {
        core: { invoke },
        event: { listen },
      },
    },
    setTimeout,
    clearTimeout,
    requestAnimationFrame(cb) {
      if (manualRaf) {
        rafQueue.push(cb);
      } else {
        setTimeout(() => cb(Date.now()), 0);
      }
      return rafQueue.length;
    },
  };

  vm.runInNewContext(inlineScript, context, { filename: "desktop/frontend/index.html" });

  return {
    el(id) {
      return elements.get(id);
    },
    flushRaf() {
      const queued = rafQueue.splice(0, rafQueue.length);
      for (const cb of queued) cb(Date.now());
    },
  };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

test("waits for listen subscription before get_startup_state and first paint before mark_startup_shell_ready", async () => {
  const events = [];
  const listenDef = deferred();
  const stateDef = deferred();

  const harness = mountShell({
    listen(eventName, handler) {
      events.push(`listen:start:${eventName}`);
      return listenDef.promise.then(() => {
        events.push(`listen:done:${eventName}`);
        return () => handler;
      });
    },
    invoke(command) {
      events.push(`invoke:${command}`);
      if (command === "get_startup_state") return stateDef.promise;
      if (command === "mark_startup_shell_ready") return Promise.resolve();
      throw new Error(`unexpected command ${command}`);
    },
  });

  await flushMicrotasks();
  assert.deepEqual(events, ["listen:start:alibai://startup-state"]);

  listenDef.resolve();
  await flushMicrotasks();
  assert.deepEqual(events, [
    "listen:start:alibai://startup-state",
    "listen:done:alibai://startup-state",
    "invoke:get_startup_state",
  ]);

  stateDef.resolve({ status: "starting", attempt: 1 });
  await flushMicrotasks();
  // First paint has not completed yet -> mark_startup_shell_ready must not fire yet.
  assert.ok(!events.includes("invoke:mark_startup_shell_ready"));

  // Complete double-rAF first paint.
  harness.flushRaf();
  await flushMicrotasks();
  assert.ok(!events.includes("invoke:mark_startup_shell_ready"));

  harness.flushRaf();
  await flushMicrotasks();
  assert.deepEqual(events, [
    "listen:start:alibai://startup-state",
    "listen:done:alibai://startup-state",
    "invoke:get_startup_state",
    "invoke:mark_startup_shell_ready",
  ]);
});

test("displays Retry and Quit Alibai when failure happens before listen finishes subscribing", async () => {
  const listenDef = deferred();
  let backendState = { status: "starting", attempt: 1 };

  const harness = mountShell({
    listen() {
      return listenDef.promise.then(() => () => {});
    },
    invoke(command) {
      if (command === "get_startup_state") return Promise.resolve(backendState);
      if (command === "mark_startup_shell_ready") return Promise.resolve();
      throw new Error(`unexpected command ${command}`);
    },
  });

  await flushMicrotasks();
  // Sidecar fails before listen() finishes resolving, so the emitted event is missed.
  backendState = { status: "failed", attempt: 1, message: "Sidecar missing" };

  listenDef.resolve();
  await flushMicrotasks();
  harness.flushRaf();
  harness.flushRaf();
  await flushMicrotasks();

  assert.equal(harness.el("shell").dataset.state, "failed");
  assert.equal(harness.el("shell").getAttribute("aria-busy"), "false");
  assert.equal(harness.el("error-detail").hidden, false);
  assert.equal(harness.el("error-detail").textContent, "Sidecar missing");
  assert.equal(harness.el("actions").hidden, false);
  assert.equal(harness.el("retry-btn").disabled, false);
});

test("stale get_startup_state starting response never overwrites a failed event for the same attempt", async () => {
  const stateDef = deferred();
  let emit = null;

  const harness = mountShell({
    listen(_eventName, handler) {
      emit = (payload) => handler({ payload });
      return Promise.resolve(() => {});
    },
    invoke(command) {
      if (command === "get_startup_state") return stateDef.promise;
      if (command === "mark_startup_shell_ready") return Promise.resolve();
      throw new Error(`unexpected command ${command}`);
    },
  });

  await flushMicrotasks();
  assert.ok(emit, "listener should be subscribed before get_startup_state resolves");

  // Failure event arrives while get_startup_state is still in flight.
  emit({ status: "failed", attempt: 1, message: "Port bind failed" });
  assert.equal(harness.el("shell").dataset.state, "failed");
  assert.equal(harness.el("actions").hidden, false);

  // Stale starting response for the same attempt resolves afterwards -> must be ignored.
  stateDef.resolve({ status: "starting", attempt: 1 });
  await flushMicrotasks();

  assert.equal(harness.el("shell").dataset.state, "failed");
  assert.equal(harness.el("error-detail").hidden, false);
  assert.equal(harness.el("error-detail").textContent, "Port bind failed");
  assert.equal(harness.el("actions").hidden, false);
});

test("ignores stale attempt payloads after Retry advances attempt and handles Quit safely", async () => {
  let emit = null;
  const invoked = [];

  const harness = mountShell({
    listen(_eventName, handler) {
      emit = (payload) => handler({ payload });
      return Promise.resolve(() => {});
    },
    invoke(command) {
      invoked.push(command);
      if (command === "get_startup_state") {
        return Promise.resolve({ status: "failed", attempt: 1, message: "Attempt 1 failed" });
      }
      if (command === "retry_sidecar_startup") {
        return Promise.resolve({ status: "starting", attempt: 2 });
      }
      if (command === "mark_startup_shell_ready" || command === "quit_desktop_app") {
        return Promise.resolve();
      }
      throw new Error(`unexpected command ${command}`);
    },
  });

  await flushMicrotasks();
  assert.equal(harness.el("shell").dataset.state, "failed");
  assert.equal(harness.el("actions").hidden, false);

  // Click Retry -> moves to attempt 2 starting.
  await harness.el("retry-btn").click();
  await flushMicrotasks();
  assert.equal(harness.el("shell").dataset.state, "starting");
  assert.equal(harness.el("actions").hidden, true);
  assert.equal(harness.el("error-detail").hidden, true);

  // Stale attempt 1 failed or ready payload arriving late must be ignored.
  emit({ status: "failed", attempt: 1, message: "Late attempt 1 failure" });
  assert.equal(harness.el("shell").dataset.state, "starting");
  assert.equal(harness.el("actions").hidden, true);

  // Attempt 2 fails -> error and actions reappear cleanly.
  emit({ status: "failed", attempt: 2, message: "Attempt 2 failed" });
  assert.equal(harness.el("shell").dataset.state, "failed");
  assert.equal(harness.el("error-detail").textContent, "Attempt 2 failed");
  assert.equal(harness.el("actions").hidden, false);

  // Quit invokes quit_desktop_app once.
  await harness.el("quit-btn").click();
  assert.ok(invoked.includes("quit_desktop_app"));
  assert.equal(harness.el("quit-btn").disabled, true);
});

test("does not call mark_startup_shell_ready when requestAnimationFrame never fires even after >150ms", async () => {
  const invoked = [];

  const harness = mountShell({
    listen() {
      return Promise.resolve(() => {});
    },
    invoke(command) {
      invoked.push(command);
      if (command === "get_startup_state") {
        return Promise.resolve({ status: "starting", attempt: 1 });
      }
      if (command === "mark_startup_shell_ready") {
        return Promise.resolve();
      }
      throw new Error(`unexpected command ${command}`);
    },
    manualRaf: true,
  });

  await flushMicrotasks();
  assert.deepEqual(invoked, ["get_startup_state"]);

  // Wait > 150ms without firing any requestAnimationFrame callbacks:
  // shell must NOT signal readiness early via any timer fallback.
  await new Promise((resolve) => setTimeout(resolve, 220));
  await flushMicrotasks();
  assert.deepEqual(invoked, ["get_startup_state"]);

  // One rAF is still not enough (requires two frames to confirm paint).
  harness.flushRaf();
  await flushMicrotasks();
  assert.deepEqual(invoked, ["get_startup_state"]);

  // Second rAF confirms paint and finally invokes mark_startup_shell_ready.
  harness.flushRaf();
  await flushMicrotasks();
  assert.deepEqual(invoked, ["get_startup_state", "mark_startup_shell_ready"]);
});
