import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { fstatSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { resolveAssetsDir } from "./assets";
import { parseCleanupRequest, runDesktopCleanup } from "./cleanup";
import { HookConfigError, isHookAppId } from "./dashboard/hooks";
import { DashboardService } from "./dashboard/service";
import { parseOverrideAction } from "./dashboard/storage";
import { buildDeepLinkUrl, launchDesktopDeepLink, resolveDesktopAppForOpen } from "./desktop-app";
import { isPresetChange } from "./device-state";
import { gitProject, optionalGitRoot } from "./git";
import { changeConfig, ConfigDirError, loadDeviceState, sharedConfigDir } from "./presets";
import { DataDirError, RunMutationError, RunStore, sharedDataDir, type CommentChange } from "./store";
import { runId, type ProjectMetadata, type Run } from "./report";
import { inspectSkills, installSkillsForAgents, isSkillInstallTarget, type SkillInstallTarget } from "./skill";

const host = "127.0.0.1";
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/favicon.ico", ["favicon.ico", "image/x-icon"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
  ["/favicon-16x16.png", ["favicon-16x16.png", "image/png"]],
  ["/favicon-32x32.png", ["favicon-32x32.png", "image/png"]],
  ["/apple-touch-icon.png", ["apple-touch-icon.png", "image/png"]],
  ["/symbol.svg", ["symbol.svg", "image/svg+xml"]],
  ["/agent-claude.png", ["agent-claude.png", "image/png"]],
  ["/agent-codex.png", ["agent-codex.png", "image/png"]],
  ["/agent-cursor.svg", ["agent-cursor.svg", "image/svg+xml"]],
  ["/agent-antigravity.svg", ["agent-antigravity.svg", "image/svg+xml"]],
  ["/agent-opencode.png", ["agent-opencode.png", "image/png"]],
  ["/agent-copilot.svg", ["agent-copilot.svg", "image/svg+xml"]],
  ["/agent-gemini.png", ["agent-gemini.png", "image/png"]],
  ["/agent-cline.png", ["agent-cline.png", "image/png"]],
  ["/agent-kiro.svg", ["agent-kiro.svg", "image/svg+xml"]],
  ["/agent-pi.svg", ["agent-pi.svg", "image/svg+xml"]],
  ["/agent-grok.png", ["agent-grok.png", "image/png"]],
  ["/agent-kimi.png", ["agent-kimi.png", "image/png"]],
  ["/agent-hermes.png", ["agent-hermes.png", "image/png"]],
  ["/agent-qwen.png", ["agent-qwen.png", "image/png"]],
  ["/agent-dsh.png", ["agent-dsh.png", "image/png"]],
  ["/agent-muse.png", ["agent-muse.png", "image/png"]],
  ["/tokens.css", ["tokens.css", "text/css; charset=utf-8"]],
  ["/viewer.css", ["viewer.css", "text/css; charset=utf-8"]],
  ["/desktop-ui.css", ["desktop-ui.css", "text/css; charset=utf-8"]],
  ["/dashboard.css", ["dashboard.css", "text/css; charset=utf-8"]],
  ["/grouped-view.js", ["grouped-view.js", "text/javascript; charset=utf-8"]],
  ["/viewer.js", ["viewer.js", "text/javascript; charset=utf-8"]],
  ["/desktop-ui.js", ["desktop-ui.js", "text/javascript; charset=utf-8"]],
  ["/dashboard.js", ["dashboard.js", "text/javascript; charset=utf-8"]],
  ["/messages.js", ["messages.js", "text/javascript; charset=utf-8"]],
  ["/evidence.js", ["evidence.js", "text/javascript; charset=utf-8"]],
  ["/devices.js", ["devices.js", "text/javascript; charset=utf-8"]],
  ["/targets.js", ["targets.js", "text/javascript; charset=utf-8"]],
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

const REVISION_PATTERN = /^[0-9a-f]{64}$/;

function isConfirmedRun(value: unknown): value is { id: string; revision: string; comments?: number } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length < 2 || keys.length > 3) return false;
  if (!keys.every((key) => key === "id" || key === "revision" || key === "comments")) return false;
  if (!isRunId(record.id)) return false;
  if (typeof record.revision !== "string" || !REVISION_PATTERN.test(record.revision)) return false;
  if (record.comments !== undefined &&
      (typeof record.comments !== "number" || !Number.isSafeInteger(record.comments) || record.comments < 0)) {
    return false;
  }
  return true;
}

function parseSkillInstall(value: unknown): { agents: SkillInstallTarget[]; force: boolean } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((key) => key === "agents" || key === "force")) return;
  if (!Array.isArray(record.agents) || record.agents.length === 0) return;
  if (!record.agents.every(isSkillInstallTarget)) return;
  if (record.force !== undefined && typeof record.force !== "boolean") return;
  return { agents: [...new Set(record.agents)], force: Boolean(record.force) };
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

function parseRunItemsDeletion(value: unknown):
  | { action: "preview"; runId: string; items: string[] }
  | { action: "delete"; runId: string; items: string[]; revision: string }
  | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const { action, runId: targetRunId, items, revision } = record;
  if (!isRunId(targetRunId)) return;
  if (!Array.isArray(items) || items.length === 0 || items.length > 250) return;
  if (!items.every(isRunId) || new Set(items).size !== items.length) return;
  if (action === "preview" && keys.length === 3 && keys.every((k) => k === "action" || k === "runId" || k === "items")) {
    return { action: "preview", runId: targetRunId, items };
  }
  if (action === "delete" && keys.length === 4 &&
      keys.every((k) => k === "action" || k === "runId" || k === "items" || k === "revision") &&
      typeof revision === "string" && REVISION_PATTERN.test(revision)) {
    return { action: "delete", runId: targetRunId, items, revision };
  }
}

type ProjectSummary = {
  key: string;
  name: string;
  commonDir: string;
  remote?: string;
  count: number;
};

function summarizeProjects(runs: Run[], defaultProject?: ProjectMetadata) {
  const byCommonDir = new Map<string, ProjectSummary>();
  let unassignedCount = 0;
  if (defaultProject) {
    byCommonDir.set(defaultProject.commonDir, {
      key: defaultProject.commonDir,
      name: defaultProject.name,
      commonDir: defaultProject.commonDir,
      ...(defaultProject.remote ? { remote: defaultProject.remote } : {}),
      count: 0,
    });
  }
  for (const run of runs) {
    if (!run.project) {
      unassignedCount++;
      continue;
    }
    const existing = byCommonDir.get(run.project.commonDir);
    if (existing) {
      existing.count++;
      if (!existing.remote && run.project.remote) existing.remote = run.project.remote;
    } else {
      byCommonDir.set(run.project.commonDir, {
        key: run.project.commonDir,
        name: run.project.name,
        commonDir: run.project.commonDir,
        ...(run.project.remote ? { remote: run.project.remote } : {}),
        count: 1,
      });
    }
  }
  const projects = [...byCommonDir.values()].sort((a, b) => {
    if (defaultProject) {
      if (a.commonDir === defaultProject.commonDir) return -1;
      if (b.commonDir === defaultProject.commonDir) return 1;
    }
    return a.name.localeCompare(b.name) || a.commonDir.localeCompare(b.commonDir);
  });
  return { projects, unassignedCount };
}

export type StartViewerOptions = {
  port?: number;
  assetsDir?: string;
  desktopSessionToken?: string;
  dashboardService?: DashboardService;
};

function readSeaAsset(key: string): Buffer | undefined {
  const sea = process.getBuiltinModule?.("node:sea");
  if (!sea?.isSea()) return undefined;
  try {
    return Buffer.from(sea.getRawAsset(key));
  } catch {
    return undefined;
  }
}

function resolveAssetReader(assetsDir?: string) {
  const resolvedRoot = resolveAssetsDir(assetsDir);
  return async (kind: "browser" | "viewer", relativePath: string): Promise<Buffer> => {
    if (resolvedRoot) {
      return readFile(join(resolvedRoot, kind, relativePath));
    }
    const embedded = readSeaAsset(`${kind}/${relativePath}`);
    if (embedded) return embedded;
    return readFile(kind === "browser" ? join(__dirname, "browser", relativePath) : join(__dirname, "..", "viewer", relativePath));
  };
}

export async function startViewer(root?: string, options: StartViewerOptions = {}) {
  sharedConfigDir();
  const dataDir = sharedDataDir();
  const store = new RunStore(dataDir);
  const dashboardService = options.dashboardService ?? new DashboardService();
  const readAsset = resolveAssetReader(options.assetsDir);
  const listenPort = options.port ?? 0;
  const rawDesktopToken = (options.desktopSessionToken ?? process.env.ALIBAI_DESKTOP_SESSION_TOKEN ?? "").trim();
  const desktopTokenBuffer = rawDesktopToken.length >= 32 ? Buffer.from(rawDesktopToken, "utf8") : null;
  let defaultProject: ProjectMetadata | undefined;
  if (root) {
    try {
      const worktree = optionalGitRoot(root);
      if (worktree) defaultProject = gitProject(worktree);
    } catch {
      // Non-Git directory or inaccessible repository: default to all projects.
    }
  }
  const snapshots = new WeakMap<object, Map<string, { body: string; etag: string }>>();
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
    const snapshot = (key: object, value: () => object = () => key, variant = "") => {
      let variants = snapshots.get(key);
      if (!variants) {
        variants = new Map();
        snapshots.set(key, variants);
      }
      let cached = variants.get(variant);
      if (!cached) {
        const body = JSON.stringify(value());
        cached = { body, etag: `"${createHash("sha256").update(body).digest("hex")}"` };
        variants.set(variant, cached);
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
    let requestUrl: URL;
    try {
      requestUrl = new URL(request.url ?? "/", `http://${host}`);
    } catch {
      return text(400, "Invalid request URL.");
    }
    const path = requestUrl.pathname;
    const site = request.headers["sec-fetch-site"];
    if (path !== "/" && site && site !== "same-origin" && site !== "none") return text(403, "Forbidden.");
    const sameOrigin = !request.headers.origin || request.headers.origin === `http://${request.headers.host}`;
    const hasStrictOrigin = typeof request.headers.origin === "string" &&
      request.headers.origin === `http://${request.headers.host}`;
    const hasValidDesktopToken = () => {
      if (!desktopTokenBuffer) return false;
      const provided = request.headers["x-alibai-desktop-token"];
      if (typeof provided !== "string") return false;
      const candidate = Buffer.from(provided.trim(), "utf8");
      return candidate.length === desktopTokenBuffer.length && timingSafeEqual(candidate, desktopTokenBuffer);
    };
    const contentType = () => request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
    const acceptsJson = () => {
      if (!sameOrigin) {
        text(403, "Forbidden.");
        return false;
      }
      if (contentType() !== "application/json") {
        text(415, "Expected application/json.");
        return false;
      }
      return true;
    };
    try {
      if (path === "/api/skills") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (!hasValidDesktopToken()) return text(403, "Forbidden.");
        if (request.method === "GET") return json(inspectSkills());
        response.setHeader("Allow", "GET");
        return text(405, "Method not allowed.");
      }
      if (path === "/api/skills/install") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!hasValidDesktopToken() || !hasStrictOrigin) return text(403, "Forbidden.");
        if (request.headers["content-type"]?.split(";", 1)[0].trim() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid skill install request.");
        }
        const parsed = parseSkillInstall(body.value);
        if (!parsed) return text(400, "Invalid skill install request.");
        return json(installSkillsForAgents(parsed.agents, parsed.force));
      }
      if (path === "/api/desktop/cleanup") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        const rawOrigin = request.headers.origin;
        const explicitSameOrigin = typeof rawOrigin === "string" &&
          rawOrigin.length > 0 &&
          rawOrigin !== "null" &&
          rawOrigin === `http://${request.headers.host}`;
        const explicitSameOriginSite = site === "same-origin";
        if (!hasValidDesktopToken() || !explicitSameOrigin || !explicitSameOriginSite) {
          return text(403, "Forbidden.");
        }
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid cleanup request.");
        }
        const parsed = parseCleanupRequest(body.value);
        if (!parsed) return text(400, "Invalid cleanup request.");
        if (parsed.scope === "skills" || parsed.scope === "skills_and_data") sharedConfigDir();
        if (parsed.scope === "skills_and_data" || parsed.scope === "pending_runs") sharedDataDir();
        return json(await runDesktopCleanup(store, parsed.scope, root));
      }
      if (path === "/api/dashboard/snapshot") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (!hasValidDesktopToken()) return text(403, "Forbidden.");
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          return text(405, "Method not allowed.");
        }
        const force = requestUrl.searchParams.get("force") === "1";
        const stalledRaw = requestUrl.searchParams.get("stalledMinutes");
        const stalledMinutes = stalledRaw && /^\d+$/.test(stalledRaw) ? Number(stalledRaw) : undefined;
        const { snapshot: dashSnap, etag } = await dashboardService.getSnapshot({ force, stalledMinutes });
        response.setHeader("ETag", etag);
        if (!force && request.headers["if-none-match"] === etag) return response.writeHead(304).end();
        return json(dashSnap);
      }
      if (path === "/api/dashboard/overrides") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!hasValidDesktopToken() || !hasStrictOrigin) return text(403, "Forbidden.");
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid dashboard override request.");
        }
        const parsed = parseOverrideAction(body.value);
        if (!parsed) return text(400, "Invalid dashboard override request.");
        const { snapshot: dashSnap, etag } = await dashboardService.applyOverride(parsed);
        response.setHeader("ETag", etag);
        return json(dashSnap);
      }
      if (path === "/api/dashboard/hooks") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (!hasValidDesktopToken()) return text(403, "Forbidden.");
        if (request.method !== "GET") {
          response.setHeader("Allow", "GET");
          return text(405, "Method not allowed.");
        }
        return json({ hooks: await dashboardService.inspectHooks() });
      }
      if (path === "/api/dashboard/hooks/toggle") {
        if (!desktopTokenBuffer) return text(404, "Not found.");
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!hasValidDesktopToken() || !hasStrictOrigin) return text(403, "Forbidden.");
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid hook toggle request.");
        }
        const rec = body.value as Record<string, unknown> | null;
        if (
          !rec ||
          typeof rec !== "object" ||
          Array.isArray(rec) ||
          !isHookAppId(rec.app) ||
          typeof rec.enabled !== "boolean" ||
          (rec.expectedVersion !== undefined && typeof rec.expectedVersion !== "string")
        ) {
          return text(400, "Invalid hook toggle request.");
        }
        try {
          const updated = await dashboardService.setOptInHook(rec.app, rec.enabled, rec.expectedVersion);
          return json({ hook: updated, hooks: await dashboardService.inspectHooks() });
        } catch (err) {
          if (err instanceof HookConfigError) {
            return json(
              { error: err.message, code: err.code, hooks: await dashboardService.inspectHooks() },
              err.status,
            );
          }
          return json({ error: err instanceof Error ? err.message : "Failed to update hook config.", code: "failed" }, 500);
        }
      }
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
        sharedDataDir();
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
        if (!hasStrictOrigin || (site !== undefined && site !== "same-origin")) {
          return text(403, "Forbidden.");
        }
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        sharedDataDir();
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid run deletion request.");
        }
        const change = parseRunDeletion(body.value);
        if (!change) return text(400, "Invalid run deletion request.");
        const results: Array<Record<string, unknown>> = [];
        for (const run of change.runs) {
          const id = typeof run === "string" ? run : run.id;
          try {
            if (typeof run === "string") {
              const { run: storedRun, comments, exhibits, screenshots, revision } = await store.deletionPreview(id);
              results.push({ id, title: storedRun.title, comments, exhibits, screenshots, revision });
            } else {
              await store.deleteRun(id, run);
              results.push({ id, deleted: true });
            }
          } catch (error) {
            if (error instanceof RunMutationError) {
              results.push({
                id,
                error: error.message,
                code: error.code,
                ...(error.pendingLeftover ? { pendingLeftover: error.pendingLeftover } : {}),
              });
            } else {
              results.push({ id, error: (error as Error).message, code: "failed" });
            }
          }
        }
        const status = change.action === "delete" &&
            results.length > 0 &&
            results.every((entry) => "error" in entry && (entry.code === "conflict" || entry.code === "in_progress"))
          ? 409
          : 200;
        return json({ results }, status);
      }
      if (path === "/api/runs/cleanup-pending") {
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!hasStrictOrigin || (site !== undefined && site !== "same-origin")) {
          return text(403, "Forbidden.");
        }
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        sharedDataDir();
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid pending cleanup request.");
        }
        if (!body.value || typeof body.value !== "object" || Array.isArray(body.value) || Object.keys(body.value).length !== 0) {
          return text(400, "Invalid pending cleanup request.");
        }
        return json(await store.cleanupPendingRuns());
      }
      if (path === "/api/runs/items/delete") {
        if (request.method !== "POST") {
          response.setHeader("Allow", "POST");
          return text(405, "Method not allowed.");
        }
        if (!hasStrictOrigin || (site !== undefined && site !== "same-origin")) {
          return text(403, "Forbidden.");
        }
        if (contentType() !== "application/json") {
          return text(415, "Expected application/json.");
        }
        sharedDataDir();
        const body = await readJson(request);
        if ("status" in body) {
          request.resume();
          return text(body.status, "Invalid timeline item deletion request.");
        }
        const change = parseRunItemsDeletion(body.value);
        if (!change) return text(400, "Invalid timeline item deletion request.");
        try {
          if (change.action === "preview") {
            return json(await store.previewDeleteItems(change.runId, change.items));
          }
          return json(await store.deleteItems(change.runId, change.items, change.revision));
        } catch (error) {
          if (error instanceof RunMutationError) {
            return json({ error: error.message, code: error.code }, error.status);
          }
          return json({ error: (error as Error).message, code: "failed" }, 500);
        }
      }
      if (request.method !== "GET") {
        response.setHeader("Allow", "GET");
        return text(405, "Method not allowed.");
      }
      if (path === "/device-state.js" || path === "/grouped-evidence.js") {
        return send(200, "text/javascript; charset=utf-8", await readAsset("browser", path.slice(1)));
      }
      const asset = assets.get(path);
      if (asset) {
        const [file, type] = asset;
        return send(200, type, await readAsset("viewer", file));
      }
      if (path === "/api/runs") {
        sharedDataDir();
        const listed = await store.list();
        const { runs, invalidRuns, pendingLeftovers } = listed;
        const rawProject = requestUrl.searchParams.get("project");
        const projectFilter = rawProject?.trim() ?? "";
        return snapshot(listed, () => {
          const allRuns = runs.map(({ run }) => run);
          const { projects, unassignedCount } = summarizeProjects(allRuns, defaultProject);
          const filtered = !projectFilter
            ? allRuns
            : projectFilter === "__unassigned__"
              ? allRuns.filter((run) => !run.project)
              : allRuns.filter((run) => run.project?.commonDir === projectFilter);
          return {
            project: defaultProject?.name ?? (root ? basename(root) : null),
            defaultProject: defaultProject?.commonDir ?? null,
            projects,
            unassignedCount,
            totalCount: allRuns.length,
            runs: filtered,
            invalidRuns,
            pendingLeftovers,
          };
        }, projectFilter);
      }
      if (path === "/api/usage") {
        sharedDataDir();
        if (!sameOrigin) return text(403, "Forbidden.");
        return json(await store.usage());
      }
      const screenshot = /^\/screenshots\/([0-9a-f-]+)\/([a-zA-Z0-9_-]+\.[a-zA-Z0-9]+)$/.exec(path);
      if (screenshot) {
        sharedDataDir();
        const [, id, name] = screenshot;
        const type = imageTypes.get(extname(name).toLowerCase());
        const data = type && await store.screenshot(id, name);
        if (type && data) return send(200, type, data);
      }
      return text(404, "Not found.");
    } catch (error) {
      if (error instanceof ConfigDirError || error instanceof DataDirError) return text(500, error.message);
      return text(500, "Could not load viewer data.");
    }
  });
  server.listen(listenPort, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not start the viewer.");
  return { server, port: address.port, url: `http://${host}:${address.port}/` };
}

function stdinIsParentPipe(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

export async function serveViewer(
  root: string | undefined,
  options: { port?: number; json: boolean; lang?: string; assetsDir?: string },
): Promise<void> {
  const viewer = await startViewer(root, { port: options.port, assetsDir: options.assetsDir });
  const baseUrl = `http://${host}:${viewer.port}`;
  const url = options.lang ? `${baseUrl}/?lang=${encodeURIComponent(options.lang)}` : baseUrl;
  console.log(options.json ? JSON.stringify({ url, port: viewer.port }) : `Alibi viewer: ${url}\nPress Ctrl+C to stop.`);

  await new Promise<void>((resolveShutdown) => {
    let closing = false;
    const watchStdin = stdinIsParentPipe();
    const shutdown = () => {
      if (closing) return;
      closing = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      if (watchStdin) {
        process.stdin.off("end", shutdown);
        process.stdin.off("close", shutdown);
        process.stdin.off("error", shutdown);
        process.stdin.pause();
        process.stdin.unref?.();
      }
      viewer.server.close(() => resolveShutdown());
      viewer.server.closeAllConnections();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    if (watchStdin) {
      process.stdin.on("end", shutdown);
      process.stdin.on("close", shutdown);
      process.stdin.on("error", shutdown);
      process.stdin.resume();
    }
  });
}

export type OpenViewerOptions = {
  json: boolean;
  lang?: string;
  run?: string;
  port?: number;
  browser?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  isAppBundle?: (path: string) => boolean;
  launchDeepLink?: (url: string) => Promise<boolean>;
  launchBrowser?: (url: string) => void;
};

export type OpenViewerResult =
  | { mode: "desktop"; url: string; app: string; run?: string }
  | { mode: "browser"; url: string; port: number; server: Server };

export async function openViewer(
  root: string | undefined,
  options: OpenViewerOptions,
): Promise<OpenViewerResult> {
  const deepLinkUrl = buildDeepLinkUrl(options.run);
  const appPath = resolveDesktopAppForOpen({
    browser: options.browser,
    port: options.port,
    lang: options.lang,
    env: options.env,
    platform: options.platform,
    homeDir: options.homeDir,
    isAppBundle: options.isAppBundle,
  });

  if (appPath) {
    const launch = options.launchDeepLink ?? launchDesktopDeepLink;
    if (await launch(deepLinkUrl)) {
      console.log(options.json
        ? JSON.stringify({
            url: deepLinkUrl,
            target: "desktop",
            app: appPath,
            ...(options.run ? { run: options.run } : {}),
          })
        : `Opened Alibai desktop app: ${deepLinkUrl}`);
      return {
        mode: "desktop",
        url: deepLinkUrl,
        app: appPath,
        ...(options.run ? { run: options.run } : {}),
      };
    }
    if (!options.json) {
      console.error(`alibai: Could not open Alibai desktop app (${deepLinkUrl}); falling back to browser.`);
    }
  }

  const viewer = await startViewer(root, { port: options.port });
  const query = options.lang ? `?lang=${encodeURIComponent(options.lang)}` : "";
  const hash = options.run ? `#case/${options.run}` : "";
  const url = `${viewer.url}${query}${hash}`;
  console.log(options.json ? JSON.stringify({ url }) : `Alibi viewer: ${url}\nPress Ctrl+C to stop.`);
  if (options.launchBrowser) {
    options.launchBrowser(url);
  } else {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
    const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
    const browser = spawn(command, args, { stdio: "ignore", windowsHide: true });
    const manual = () => console.error(options.json
      ? JSON.stringify({ warning: "Could not open the default browser.", url })
      : `Could not open the default browser. Open ${url} manually.`);
    browser.once("error", manual);
    browser.once("exit", (code) => { if (code !== 0) manual(); });
  }
  return { mode: "browser", url, port: viewer.port, server: viewer.server };
}
