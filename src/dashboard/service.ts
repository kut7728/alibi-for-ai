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
import {
  applyOverrideActionWithStatus,
  backfillConfirmedAliases,
  loadOverrides,
  readRecentHookEvents,
  type ConfirmedRequestRootObservation,
  type ResolvedSessionOverrideTarget,
} from "./storage";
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

  private cachedSnapshot: { snapshot: DashboardSnapshot; etag: string; builtAtMs: number; generation: number } | null =
    null;
  private inFlight: { promise: Promise<{ snapshot: DashboardSnapshot; etag: string }>; generation: number } | null = null;
  private overrideGeneration = 0;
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
    const gen = this.overrideGeneration;
    const now = Date.now();
    if (
      !options.force &&
      this.cachedSnapshot &&
      this.cachedSnapshot.generation === gen &&
      now - this.cachedSnapshot.builtAtMs < this.cacheTtlMs
    ) {
      return { snapshot: this.cachedSnapshot.snapshot, etag: this.cachedSnapshot.etag };
    }
    if (this.inFlight && this.inFlight.generation === gen) {
      return this.inFlight.promise;
    }

    const run: { promise: Promise<{ snapshot: DashboardSnapshot; etag: string }>; generation: number } = {
      generation: gen,
      promise: Promise.resolve({} as { snapshot: DashboardSnapshot; etag: string }),
    };
    run.promise = this.collectAndBuild({ generation: gen })
      .then((res) => {
        // Never let an older in-flight snapshot started before an override write overwrite a newer cache!
        if (this.overrideGeneration === gen) {
          this.cachedSnapshot = { ...res, builtAtMs: Date.now(), generation: gen };
        }
        return res;
      })
      .finally(() => {
        if (this.inFlight === run) {
          this.inFlight = null;
        }
      });
    this.inFlight = run;
    return run.promise;
  }

  private async collectAndBuild(options: { skipBackfill?: boolean; generation?: number } = {}): Promise<{
    snapshot: DashboardSnapshot;
    etag: string;
  }> {
    const started = Date.now();
    const snapshotGeneration = options.generation ?? this.overrideGeneration;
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

    if (!options.skipBackfill) {
      // Backfill confirmed session and target root-session identity ONLY for existing overrides
      // into Alibai's own <dataDir>/dashboard/overrides.json when both IDs are observed together.
      const sessionGroups: string[][] = [];
      const requestGroups: string[][] = [];
      const requestRoots: ConfirmedRequestRootObservation[] = [];
      for (const req of requests) {
        if (!req.id.startsWith("req-item-") && !req.id.startsWith("req-del-")) {
          if (req.aliases && req.aliases.length > 0) {
            requestGroups.push([req.id, ...req.aliases]);
          }
          if (req.rootSessionKeys && req.rootSessionKeys.length > 0) {
            requestRoots.push({
              reqId: req.id,
              aliases: req.aliases ?? [],
              rootSessionKeys: req.rootSessionKeys,
            });
          }
        }
        for (const sess of req.activeSessions) {
          if (sess.aliases && sess.aliases.length > 0) {
            sessionGroups.push([sess.sessionKey, ...sess.aliases]);
          }
        }
      }
      if (sessionGroups.length > 0 || requestGroups.length > 0 || requestRoots.length > 0) {
        await backfillConfirmedAliases({ sessionGroups, requestGroups, requestRoots }, this.env).catch(() => {});
      }
    }

    const alerts = options.skipBackfill
      ? []
      : (() => {
          const diff = diffDashboardAlerts(this.transitionState, requests, nowIso);
          this.transitionState = diff.nextState;
          return diff.alerts;
        })();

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
      overrideGeneration: snapshotGeneration,
      connectedApps,
      requests,
      alerts,
      pollMs: Math.max(1, Date.now() - started),
    };

    // Stable ETag excluding volatile generatedAt/pollMs so 304 works when nothing changed
    const stableBody = JSON.stringify({
      overrideGeneration: snapshot.overrideGeneration,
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
    let targetRequestAliasKeys: string[] | undefined;
    let targetRootSessionKeys: string[] | undefined;
    if (targetRequestId) {
      const targetReq = snapshot.requests.find(
        (r) => r.id === targetRequestId || (r.aliases ?? []).includes(targetRequestId),
      );
      if (targetReq) {
        resolvedTarget = targetReq.id;
        if (!targetReq.id.startsWith("req-item-") && !targetReq.id.startsWith("req-del-")) {
          targetRequestAliasKeys = [...new Set([targetReq.id, ...(targetReq.aliases ?? [])])];
          if (targetReq.rootSessionKeys && targetReq.rootSessionKeys.length > 0) {
            targetRootSessionKeys = [...new Set(targetReq.rootSessionKeys)];
          }
        }
      }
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
            ...(targetRequestAliasKeys ? { targetRequestAliasKeys } : {}),
            ...(targetRootSessionKeys ? { targetRootSessionKeys } : {}),
          };
        }
      }
    }
    return resolvedTarget
      ? {
          canonicalKey: sessionKey,
          aliasKeys: [sessionKey],
          targetRequestId: resolvedTarget,
          ...(targetRequestAliasKeys ? { targetRequestAliasKeys } : {}),
          ...(targetRootSessionKeys ? { targetRootSessionKeys } : {}),
        }
      : undefined;
  }

  async applyOverride(action: DashboardOverrideAction): Promise<
    | { ok: true; changed: true; snapshot: DashboardSnapshot; etag: string }
    | { ok: false; changed: false; code: "no_matching_override"; error: string }
  > {
    let resolved: ResolvedSessionOverrideTarget | undefined;
    if (action.action === "merge" || action.action === "detach" || action.action === "reset") {
      let snap = this.cachedSnapshot?.snapshot;
      if (snap) {
        resolved = this.resolveSessionFromSnapshot(
          snap,
          action.sessionKey,
          action.action === "merge" ? action.targetRequestId : undefined,
        );
      }
      if (!snap || !resolved || resolved.aliasKeys.length <= 1) {
        // Pure read-only lookup (skipBackfill: true) so an unmatched 404 reset on a clean viewer
        // process NEVER rewrites overrides.json on disk!
        snap = (await this.collectAndBuild({ skipBackfill: true })).snapshot;
        resolved = this.resolveSessionFromSnapshot(
          snap,
          action.sessionKey,
          action.action === "merge" ? action.targetRequestId : undefined,
        );
      }
    }
    const { changed } = await applyOverrideActionWithStatus(action, this.env, resolved);
    if (!changed && action.action === "reset") {
      return {
        ok: false,
        changed: false,
        code: "no_matching_override",
        error: "이 세션과 확인된 수동 연결·분리 설정이 없어 초기화하지 않았습니다.",
      };
    }
    this.overrideGeneration += 1;
    this.invalidateCache();
    const { snapshot, etag } = await this.getSnapshot({ force: true });
    return { ok: true, changed: true, snapshot, etag };
  }

  inspectReadOnlyStatus(): ReadOnlyProviderInfo[] {
    return inspectDashboardReadOnlyStatus({ homeDir: this.homeDir });
  }
}
