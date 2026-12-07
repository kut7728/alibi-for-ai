import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { imageViewport } from "./screenshot";

type Paused = { requestId: string; request: { url: string }; resourceType: string };
type Reply = {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number };
};

export async function captureBrowser(
  chromium: string, html: Buffer, clicks: string[], width: number, height: number, mobile = false,
) {
  const profile = await mkdtemp(join(tmpdir(), "alibai-chromium-"));
  const browser = spawn(chromium, ["--headless", "--disable-background-networking", "--no-first-run",
    "--no-default-browser-check", "--remote-debugging-pipe", `--user-data-dir=${profile}`, "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const stopped = new Promise<void>((resolve) => browser.once("close", () => resolve()));
  const input = browser.stdio[3] as Writable;
  const output = browser.stdio[4] as Readable;
  const pending = new Map<number, (reply: Reply) => void>();
  let serial = 0;
  const url = "https://alibai-capture.invalid/";
  const formatBlockedUrl = (raw: string) => raw.startsWith(url) ? `/${raw.slice(url.length)}` : raw;
  let sessionId: string | undefined;
  let paused: ((params: Paused) => void) | undefined;
  let unboundRequest = false;
  let blockedRequest: string | undefined;
  const timeout = AbortSignal.timeout(20_000);
  const exit = new AbortController();
  const signal = AbortSignal.any([timeout, exit.signal]);
  const disconnected = () => exit.abort(new Error("Could not communicate with Chromium. Check --chromium and its sandbox setup."));
  input.on("error", disconnected);
  output.on("error", disconnected);
  browser.on("error", disconnected);
  void stopped.then(disconnected);

  function send<T = unknown>(method: string, params = {}, session?: string): Promise<T> {
    signal.throwIfAborted();
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const abort = () => {
        pending.delete(id);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      pending.set(id, (reply) => {
        signal.removeEventListener("abort", abort);
        if (reply.error) reject(new Error(`Chromium ${method} failed (${reply.error.code}).`));
        else resolve(reply.result as T);
      });
      input.write(JSON.stringify({ id, method, params, sessionId: session }) + "\0");
    });
  }
  const page = <T = unknown>(method: string, params = {}) => send<T>(method, params, sessionId);
  let received = "";
  output.setEncoding("utf8").on("data", (chunk: string) => {
    const messages = (received + chunk).split("\0");
    received = messages.pop()!;
    for (const message of messages) {
      const reply: Reply = JSON.parse(message);
      if (reply.id !== undefined) {
        const callback = pending.get(reply.id);
        pending.delete(reply.id);
        callback?.(reply);
      } else if (reply.method === "Fetch.requestPaused") paused?.(reply.params as Paused);
      else if (reply.method === "Log.entryAdded") {
        const { entry } = reply.params as { entry: { source: string; text: string } };
        if (entry.source === "security" && /Content Security Policy/i.test(entry.text)) {
          unboundRequest = true;
          const quoted = /'([^']+)'/.exec(entry.text)?.[1];
          blockedRequest ??= quoted ? formatBlockedUrl(quoted) : entry.text.replace(/\.$/, "");
        }
      }
    }
  });

  try {
    const { product } = await send<{ product: string }>("Browser.getVersion");
    if (!/^(?:Chrome|HeadlessChrome)\/\d+(?:\.\d+){3}$/.test(product)) throw new Error("Expected a Chromium browser.");
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }));
    await page("Page.enable");
    await page("Log.enable");
    await page("Emulation.setDeviceMetricsOverride", {
      width, height, deviceScaleFactor: 1, mobile, screenWidth: width, screenHeight: height,
    });
    if (mobile) await page("Emulation.setTouchEmulationEnabled", { enabled: true });
    await page("Fetch.enable");

    let served = false;
    paused = ({ requestId, request, resourceType }) => {
      if (!served && request.url === url && resourceType === "Document") {
        served = true;
        void page("Fetch.fulfillRequest", {
          requestId, responseCode: 200, body: html.toString("base64"), responseHeaders: [
            { name: "Content-Type", value: "text/html; charset=utf-8" },
            { name: "Content-Security-Policy", value: "default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:" },
          ],
        }).catch((error: unknown) => exit.abort(error));
      } else {
        if (request.url !== `${url}favicon.ico` || resourceType !== "Other") {
          unboundRequest = true;
          blockedRequest ??= formatBlockedUrl(request.url);
        }
        void page("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch((error: unknown) => exit.abort(error));
      }
    };
    const navigation = await page<{ loaderId?: string; errorText?: string }>("Page.navigate", { url });
    if (!served || !navigation.loaderId || navigation.errorText) throw new Error("Chromium did not load the capture artifact.");

    async function verifyPage() {
      const { frameTree } = await page<{ frameTree: { frame: { loaderId: string; url: string }; childFrames?: unknown[] } }>("Page.getFrameTree");
      if (frameTree.frame.loaderId !== navigation.loaderId || frameTree.frame.url !== url ||
          frameTree.childFrames?.length || unboundRequest) {
        const detail = blockedRequest ? ` Blocked request: ${blockedRequest}.` : "";
        throw new Error(
          `Capture left the original self-contained app document.${detail} ` +
          `For server-backed or multi-file web apps, capture screenshots from your running app and register them with alibai step.`,
        );
      }
    }
    async function evaluate(expression: string) {
      const reply = await page<{ result: { value?: unknown }; exceptionDetails?: unknown }>("Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true });
      if (reply.exceptionDetails) throw new Error("The browser replay failed. Check the replay script and app state.");
      return reply.result.value;
    }
    await verifyPage();
    while (await evaluate("document.readyState") !== "complete") await delay(25, undefined, { signal });
    for (const selector of clicks) {
      await verifyPage();
      if (await evaluate(`(() => {
        const matches = document.querySelectorAll(${JSON.stringify(selector)});
        if (matches.length !== 1 || !matches[0].getClientRects().length ||
            matches[0].matches(':disabled') || typeof matches[0].click !== 'function') return false;
        matches[0].click();
        return true;
      })()`) !== true) throw new Error(`Replay click must match one visible, enabled element: ${selector}`);
    }
    await evaluate("document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))");
    await verifyPage();
    const { data } = await page<{ data: string }>("Page.captureScreenshot", { format: "png" });
    await verifyPage();
    const image = Buffer.from(data, "base64");
    if (imageViewport(image) !== `${width}x${height}`) throw new Error("Chromium captured an unexpected viewport.");
    return { image, product };
  } finally {
    browser.kill("SIGKILL");
    await stopped;
    await rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
  }
}
