import { createHash } from "node:crypto";
import { collectAntigravity } from "./collectors/antigravity";
import { collectClaude } from "./collectors/claude";
import { collectCodex } from "./collectors/codex";
import { collectCursor } from "./collectors/cursor";
import { collectOrca } from "./collectors/orca";
import {
  appLabel,
  buildDashboardRequests,
  diffDashboardAlerts,
  type TransitionSnapshotState,
} from "./graph";
import { inspectDashboardReadOnlyStatus, type ReadOnlyProviderInfo } from "./hooks";
import { applyOverrideAction, loadOverrides, readRecentHookEvents, type ResolvedSessionOverrideTarget } from "./storage";
import type {
  AppId,
  CollectorBundle,
  ConnectedAppSummary,
  DashboardOverrideAction,
  DashboardSnapshot,
} from "./types";

export type DashboardServiceOptions = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cacheTtlMs?: number;
  stalledMinutes?: number;
  collectors?: Array<() => Promise<CollectorBundle>>;
};

export class DashboardService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir?: string;
  private readonly cacheTtlMs: number;
  private stalledMinutes: number;
  private readonly customCollectors?: Array<() => Promise<CollectorBundle>>;

  private cachedSnapshot: { snapshot: DashboardSnapshot; etag: string; builtAtMs: number } | null = null;
  private inFlight: Promise<{ snapshot: DashboardSnapshot; etag: string }> | null = null;
  private transitionState: TransitionSnapshotState | null = null;

  constructor(options: DashboardServiceOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir;
    this.cacheTtlMs = options.cacheTtlMs ?? 3000;
    this.stalledMinutes = options.stalledMinutes ?? 10;
    this.customCollectors = options.collectors;
  }

  setStalledMinutes(minutes: number): void {
    if (Number.isFinite(minutes) && minutes >= 1 && minutes <= 120) {
      this.stalledMinutes = Math.floor(minutes);
      this.invalidateCache();
    }
  }

  invalidateCache(): void {
    this.cachedSnapshot = null;
  }

  async getSnapshot(options: { force?: boolean; stalledMinutes?: number } = {}): Promise<{
    snapshot: DashboardSnapshot;
    etag: string;
  }> {
    if (options.stalledMinutes !== undefined && options.stalledMinutes !== this.stalledMinutes) {
      this.setStalledMinutes(options.stalledMinutes);
    }
    const now = Date.now();
    if (!options.force && this.cachedSnapshot && now - this.cachedSnapshot.builtAtMs < this.cacheTtlMs) {
      return { snapshot: this.cachedSnapshot.snapshot, etag: this.cachedSnapshot.etag };
    }
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.collectAndBuild()
      .then((res) => {
        this.cachedSnapshot = { ...res, builtAtMs: Date.now() };
        return res;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async collectAndBuild(): Promise<{ snapshot: DashboardSnapshot; etag: string }> {
    const started = Date.now();
    const [overrides, hookEvents] = await Promise.all([
      loadOverrides(this.env),
      readRecentHookEvents(this.env),
    ]);

    const defaultCollectorDefs: Array<{ app: AppId; fn: () => Promise<CollectorBundle> }> = [
      { app: "orca", fn: () => collectOrca({ homeDir: this.homeDir, env: this.env }) },
      { app: "claude", fn: () => collectClaude({ homeDir: this.homeDir, hookEvents }) },
      { app: "codex", fn: () => collectCodex({ homeDir: this.homeDir, hookEvents }) },
      { app: "antigravity", fn: () => collectAntigravity({ homeDir: this.homeDir, hookEvents }) },
      { app: "cursor", fn: () => collectCursor({ homeDir: this.homeDir, hookEvents }) },
    ];

    const collectorDefs = this.customCollectors
      ? this.customCollectors.map((fn, idx) => ({ app: defaultCollectorDefs[idx]?.app ?? ("orca" as AppId), fn }))
      : defaultCollectorDefs;

    const settled = await Promise.allSettled(collectorDefs.map((d) => d.fn()));
    const bundles: CollectorBundle[] = [];
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i];
      if (item.status === "fulfilled") {
        bundles.push(item.value);
      } else {
        const app = collectorDefs[i]?.app ?? "orca";
        bundles.push({
          app,
          detected: false,
          readMode: "ro",
          sessions: [],
          durationMs: 0,
          error: item.reason instanceof Error ? item.reason.message : String(item.reason ?? "Collector failed"),
        });
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const requests = buildDashboardRequests({
      bundles,
      overrides,
      stalledMinutes: this.stalledMinutes,
      nowMs,
    });

    const { alerts, nextState } = diffDashboardAlerts(this.transitionState, requests, nowIso);
    this.transitionState = nextState;

    const connectedApps: ConnectedAppSummary[] = bundles.map((b) => ({
      app: b.app,
      label: appLabel(b.app),
      detected: b.detected,
      sessionCount: b.sessions.length,
      readMode: b.readMode,
      ...(b.limitationNote ? { limitationNote: b.limitationNote } : {}),
      ...(b.error ? { error: b.error } : {}),
      ...(b.warning ? { warning: b.warning } : {}),
    }));

    const snapshot: DashboardSnapshot = {
      generatedAt: nowIso,
      connectedApps,
      requests,
      alerts,
      pollMs: Math.max(1, Date.now() - started),
    };

    // Stable ETag excluding volatile generatedAt/pollMs so 304 works when nothing changed
    const stableBody = JSON.stringify({
      connectedApps: snapshot.connectedApps,
      requests: snapshot.requests,
      alerts: snapshot.alerts,
    });
    const etag = `"${createHash("sha256").update(stableBody).digest("hex")}"`;
    return { snapshot, etag };
  }

  /**
   * Resolves a session key strictly against the server's current snapshot confirmed aliases
   * so clients can never pass arbitrary foreign session IDs to clear another session's overrides.
   */
  private resolveSessionFromSnapshot(
    snapshot: DashboardSnapshot,
    sessionKey: string,
    targetRequestId?: string,
  ): ResolvedSessionOverrideTarget | undefined {
    let resolvedTarget = targetRequestId;
    if (targetRequestId) {
      const targetReq = snapshot.requests.find(
        (r) => r.id === targetRequestId || (r.aliases ?? []).includes(targetRequestId),
      );
      if (targetReq) resolvedTarget = targetReq.id;
    }

    for (const req of snapshot.requests) {
      for (const sess of req.activeSessions) {
        if (
          sess.id === sessionKey ||
          sess.sessionKey === sessionKey ||
          (sess.aliases ?? []).includes(sessionKey)
        ) {
          const aliasSet = new Set<string>([sess.sessionKey, sess.id, ...(sess.aliases ?? [])]);
          return {
            canonicalKey: sess.sessionKey,
            aliasKeys: [...aliasSet],
            ...(resolvedTarget ? { targetRequestId: resolvedTarget } : {}),
          };
        }
      }
    }
    return resolvedTarget ? { canonicalKey: sessionKey, aliasKeys: [sessionKey], targetRequestId: resolvedTarget } : undefined;
  }

  async applyOverride(action: DashboardOverrideAction): Promise<{ snapshot: DashboardSnapshot; etag: string }> {
    let resolved: ResolvedSessionOverrideTarget | undefined;
    if (action.action === "merge" || action.action === "detach" || action.action === "reset") {
      // Refresh snapshot if cache is empty or doesn't contain this session key yet (e.g., wrapper just arrived)
      let snap = this.cachedSnapshot?.snapshot;
      if (snap) {
        resolved = this.resolveSessionFromSnapshot(
          snap,
          action.sessionKey,
          action.action === "merge" ? action.targetRequestId : undefined,
        );
      }
      if (!snap || !resolved || resolved.aliasKeys.length <= 1) {
        snap = (await this.getSnapshot({ force: true })).snapshot;
        resolved = this.resolveSessionFromSnapshot(
          snap,
          action.sessionKey,
          action.action === "merge" ? action.targetRequestId : undefined,
        );
      }
    }
    await applyOverrideAction(action, this.env, resolved);
    this.invalidateCache();
    return this.getSnapshot({ force: true });
  }

  inspectReadOnlyStatus(): ReadOnlyProviderInfo[] {
    return inspectDashboardReadOnlyStatus({ homeDir: this.homeDir });
  }
}
