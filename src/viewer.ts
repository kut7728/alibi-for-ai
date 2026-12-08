import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { basename, extname, join } from "node:path";
import { isPresetChange } from "./device-state";
import { changeConfig, ConfigDirError, loadDeviceState, sharedConfigDir } from "./presets";
import { RunStore, type CommentChange } from "./store";
import { runId } from "./report";

const host = "127.0.0.1";
const fonts = [
  "IBMPlexSans-Regular-Latin1.woff2", "IBMPlexSans-SemiBold-Latin1.woff2",
  "IBMPlexSansCondensed-Bold-Latin1.woff2",
  "IBMPlexMono-Regular-Latin1.woff2", "IBMPlexMono-SemiBold-Latin1.woff2", "IBMPlexMono-Bold-Latin1.woff2",
];
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/tokens.css", ["tokens.css", "text/css; charset=utf-8"]],
  ["/viewer.css", ["viewer.css", "text/css; charset=utf-8"]],
  ["/grouped-view.js", ["grouped-view.js", "text/javascript; charset=utf-8"]],
  ["/viewer.js", ["viewer.js", "text/javascript; charset=utf-8"]],
  ["/messages.js", ["messages.js", "text/javascript; charset=utf-8"]],
  ["/evidence.js", ["evidence.js", "text/javascript; charset=utf-8"]],
  ["/devices.js", ["devices.js", "text/javascript; charset=utf-8"]],
  ["/targets.js", ["targets.js", "text/javascript; charset=utf-8"]],
  ...fonts.map((file): [string, string[]] => [`/fonts/${file}`, [`fonts/${file}`, "font/woff2"]]),
]);
const imageTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
]);

async function readJson(request: IncomingMessage): Promise<{ value: unknown } | { status: 400 | 413 }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 32768) return { status: 413 };
    chunks.push(chunk);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { status: 400 };
  }
}

function parseComment(value: unknown): CommentChange | undefined {
  const { id, action, text: raw } = (value ?? {}) as { id?: unknown; action?: unknown; text?: unknown };
  if (typeof id !== "string" || id.length !== 36 || !runId.test(id)) return;
  if (action === "delete") return { id, action };
  if ((action === "add" || action === "edit") && typeof raw === "string") {
    const text = raw.trim();
    if (text.length > 0 && text.length <= 4000) return { id, action, text };
  }
}

function isRunId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && runId.test(value);
}

function isConfirmedRun(value: unknown): value is { id: string; comments: number } {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
  const { id, comments } = value as { id?: unknown; comments?: number };
  return isRunId(id) && typeof comments === "number" && Number.isSafeInteger(comments) && comments >= 0;
}

function parseRunDeletion(value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return;
  const { action, runs } = value as { action?: unknown; runs?: unknown[] };
  if (!Array.isArray(runs) || !runs.length) return;
  if (action === "preview" && runs.every(isRunId) && new Set(runs).size === runs.length) return { action, runs };
  if (action === "delete" && runs.every(isConfirmedRun) && new Set(runs.map(({ id }) => id)).size === runs.length) {
    return { action, runs };
  }
}

export async function startViewer(root: string) {
  sharedConfigDir();
  const store = new RunStore(root);
  const snapshots = new WeakMap<object, { body: string; etag: string }>();
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    const send = (status: number, type: string, body: string | Buffer) => {
      response.writeHead(status, { "Content-Type": type });
      response.end(body);
    };
    const text = (status: number, message: string) => send(status, "text/plain; charset=utf-8", message);
    const json = (value: unknown, status = 200) => send(status, "application/json; charset=utf-8", JSON.stringify(value));
    const snapshot = (key: object, value: () => object = () => key) => {
      let cached = snapshots.get(key);
      if (!cached) {
        const body = JSON.stringify(value());
        cached = { body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
        snapshots.set(key, cached);
      }
      response.setHeader("ETag", cached.etag);
      if (request.headers["if-none-match"] === cached.etag) return response.writeHead(304).end();
      return send(200, "application/json; charset=utf-8", cached.body);
    };
    const address = server.address();
    if (!address || typeof address === "string" ||
        ![host, "localhost", "[::1]"].some((name) => request.headers.host === `${name}:${address.port}`)) {
      return text(403, "Forbidden. Open the 127.0.0.1 URL printed by alibai open.");
    }
    const path = request.url?.split("?", 1)[0] ?? "";
    const site = request.headers["sec-fetch-site"];
    if (path !== "/" && site && site !== "same-origin" && site !== "none") return text(403, "Forbidden.");
    const sameOrigin = !request.headers.origin || request.headers.origin === `http://${request.headers.host}`;
    const acceptsJson = () => {
      if (!sameOrigin) {
        text(403, "Forbidden.");
        return false;
      }
      if (request.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") {
        text(415, "Expected application/json.");
        return false;
      }
      return true;
    };
    try {
      if (path === "/api/devices") {
        if (request.method === "GET") return json(await loadDeviceState(root));
        if (request.method === "PUT") {
          if (!acceptsJson()) return;
          const body = await readJson(request);
          if ("status" in body) {
            request.resume();
            return text(body.status, "Invalid preset change.");
          }
          if (!isPresetChange(body.value)) return text(400, "Invalid preset change.");
          const match = /^"([a-f0-9]{64})"$/.exec(request.headers["if-match"] ?? "");
          if (!match) return text(400, "Expected the preset config revision in If-Match.");
          const snapshot = await changeConfig(body.value, match[1], root);
          if (snapshot !== null) {
            return json({ ...snapshot.config, revision: snapshot.revision }, snapshot.stale ? 409 : 200);
          }
          if (body.value.action === "rename" || (body.value.action === "save" && body.value.createOnly)) {
            return text(409, "Preset name conflicts with the current config.");
          }
          return text(404, "Preset not found.");
        }
        response.setHeader("Allow", "GET, PUT");
        return text(405, "Method not allowed.");
      }
      if (path.startsWith("/api/comments/")) {
        const [, , , id, exhibit, ...rest] = path.split("/");
        if (!runId.test(id) || (exhibit !== undefined && !runId.test(exhibit)) || rest.length) {
          return text(400, "Invalid run or exhibit id.");
        }
        if (request.method === "GET" && !exhibit) {
          const comments = await store.comments(id);
          return comments === undefined ? text(404, "Run not found.") : snapshot(comments);
        }
        if (request.method === "POST" && exhibit) {
          if (!acceptsJson()) return;
          const body = await readJson(request);
          if ("status" in body) {
            request.resume();
            return text(body.status, "Invalid comment.");
          }
          const comment = parseComment(body.value);
          if (!comment) return text(400, "Invalid comment.");
          const thread = await store.changeComment(id, exhibit, comment);
          if (thread === null) return text(409, "Comment changed.");
          return thread === undefined ? text(404, "Run or exhibit not found.") : json(thread);
        }
        response.setHeader("Allow", exhibit ? "POST" : "GET");
        return text(405, "Method not allowed.");
      }
      if (path === "/api/runs/delete") {
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!acceptsJson()) return;
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid run deletion request.");
        }
        const change = parseRunDeletion(body.value);
        if (!change) return text(400, "Invalid run deletion request.");
        const results = [];
        for (const run of change.runs) {
          const id = typeof run === "string" ? run : run.id;
          try {
            if (typeof run === "string") {
              const { comments } = await store.deletionPreview(id);
              results.push({ id, comments });
            } else {
              await store.deleteRun(id, run);
              results.push({ id, deleted: true });
            }
          } catch (error) {
            results.push({ id, error: (error as Error).message });
          }
        }
        return json({ results });
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return text(405, "Method not allowed.");
      }
      if (path === "/device-state.js" || path === "/grouped-evidence.js") {
        return send(200, "text/javascript; charset=utf-8", await readFile(join(__dirname, "browser", path.slice(1))));
      }
      const asset = assets.get(path);
      if (asset) {
        const [file, type] = asset;
        return send(200, type, await readFile(join(__dirname, "..", "viewer", file)));
      }
      if (path === "/api/runs") {
        const listed = await store.list();
        const { runs, invalidRuns } = listed;
        return snapshot(listed, () => ({
          project: basename(root), runs: runs.map(({ run }) => run), invalidRuns,
        }));
      }
      if (path === "/api/usage") {
        if (!sameOrigin) return text(403, "Forbidden.");
        return json(await store.usage());
      }
      const screenshot = /^\/screenshots\/([0-9a-f-]+)\/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)$/.exec(path);
      if (screenshot) {
        const [, id, name] = screenshot;
        const type = imageTypes.get(extname(name).toLowerCase());
        const data = type && await store.screenshot(id, name);
        if (type && data) return send(200, type, data);
      }
      return text(404, "Not found.");
    } catch (error) {
      if (error instanceof ConfigDirError) return text(500, error.message);
      return text(500, "Could not load viewer data.");
    }
  });
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not start the viewer.");
  return { server, url: `http://${host}:${address.port}/` };
}

export async function openViewer(root: string, json: boolean, lang?: string): Promise<void> {
  const viewer = await startViewer(root);
  const url = lang ? `${viewer.url}?lang=${encodeURIComponent(lang)}` : viewer.url;
  console.log(json ? JSON.stringify({ url }) : `Alibi viewer: ${url}\nPress Ctrl+C to stop.`);
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const browser = spawn(command, args, { stdio: "ignore", windowsHide: true });
  const manual = () => console.error(json
    ? JSON.stringify({ warning: "Could not open the default browser.", url })
    : `Could not open the default browser. Open ${url} manually.`);
  browser.once("error", manual);
  browser.once("exit", (code) => { if (code !== 0) manual(); });
}
