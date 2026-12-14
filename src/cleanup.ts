import { randomBytes } from "node:crypto";
import { clearSharedPresets, loadDeviceState, sharedConfigPath, type PresetsCleanupResult } from "./presets";
import {
  inspectSkills,
  uninstallVerifiedOfficialSkills,
  type SkillCleanupResult,
  type SkillInspectionSnapshot,
  type SkillInstallTarget,
} from "./skill";
import { type RunCleanupResult, type RunStore } from "./store";

export type CleanupScope = "skills" | "skills_and_data";

export type CleanupRequest =
  | { kind: "initial"; scope: CleanupScope }
  | { kind: "retry"; retryId: string };

export class CleanupRequestError extends Error {}

export type DesktopCleanupResult = {
  scope: CleanupScope;
  isRetry: boolean;
  retryId: string | null;
  skills: SkillCleanupResult;
  runs: RunCleanupResult | null;
  presets: PresetsCleanupResult | null;
  snapshots: {
    skills: SkillInspectionSnapshot;
    devices: Awaited<ReturnType<typeof loadDeviceState>> | null;
  };
};

type CleanupRetrySession = {
  retryId: string;
  scope: CleanupScope;
  failedSkillTargets: SkillInstallTarget[];
  failedRunIds: string[];
  retryRunsDir: boolean;
  retryPresets: boolean;
  presetConfigRevision: string | null;
};

const RETRY_ID_PATTERN = /^[0-9a-f]{32}$/;
const MAX_RETRY_SESSIONS = 24;

/**
 * Strictly validates desktop cleanup payloads. Accepts ONLY `{ scope: "skills" | "skills_and_data" }`
 * OR `{ retryId: "<32 lowercase hex>" }`, rejecting any unknown keys so callers can never pass
 * arbitrary filesystem paths or target overrides.
 */
export function parseCleanupRequest(value: unknown): CleanupRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1) return undefined;
  if (keys[0] === "scope") {
    if (record.scope !== "skills" && record.scope !== "skills_and_data") return undefined;
    return { kind: "initial", scope: record.scope };
  }
  if (keys[0] === "retryId") {
    if (typeof record.retryId !== "string" || !RETRY_ID_PATTERN.test(record.retryId)) return undefined;
    return { kind: "retry", retryId: record.retryId };
  }
  return undefined;
}

function emptySkillResult(): SkillCleanupResult {
  return { removed: [], skipped: [], failed: [], alreadyAbsent: true };
}

function emptyRunResult(): RunCleanupResult {
  return { removed: [], skipped: [], failed: [], alreadyAbsent: true };
}

function emptyPresetsResult(): PresetsCleanupResult {
  return {
    path: sharedConfigPath(),
    removedPresets: [],
    defaultsCleared: false,
    alreadyAbsent: true,
    skipped: [],
    failed: [],
    revision: null,
  };
}

export class DesktopCleanupManager {
  private readonly retrySessions = new Map<string, CleanupRetrySession>();

  private recordRetrySession(
    scope: CleanupScope,
    skills: SkillCleanupResult,
    runs: RunCleanupResult | null,
    presets: PresetsCleanupResult | null,
  ): string | null {
    const failedSkillTargets = [...new Set(skills.failed.map((item) => item.target))];
    const failedRunIds = [...new Set((runs?.failed ?? []).map((item) => item.id).filter((id) => id !== "*"))];
    const retryRunsDir = Boolean(runs?.failed.some((item) => item.id === "*"));
    const retryPresets = Boolean(presets && presets.failed.length > 0);
    const presetConfigRevision = presets?.revision ?? null;

    if (failedSkillTargets.length === 0 && failedRunIds.length === 0 && !retryRunsDir && !retryPresets) {
      return null;
    }

    const retryId = randomBytes(16).toString("hex");
    if (this.retrySessions.size >= MAX_RETRY_SESSIONS) {
      const oldestKey = this.retrySessions.keys().next().value;
      if (oldestKey !== undefined) this.retrySessions.delete(oldestKey);
    }
    this.retrySessions.set(retryId, {
      retryId,
      scope,
      failedSkillTargets,
      failedRunIds,
      retryRunsDir,
      retryPresets,
      presetConfigRevision,
    });
    return retryId;
  }

  async execute(
    store: RunStore,
    request: CleanupRequest,
    root?: string,
  ): Promise<DesktopCleanupResult> {
    if (request.kind === "initial") {
      return this.executeInitial(store, request.scope, root);
    }
    return this.executeRetry(store, request.retryId, root);
  }

  private async executeInitial(
    store: RunStore,
    scope: CleanupScope,
    root?: string,
  ): Promise<DesktopCleanupResult> {
    const skills = uninstallVerifiedOfficialSkills();

    if (scope === "skills") {
      const retryId = this.recordRetrySession(scope, skills, null, null);
      return {
        scope,
        isRetry: false,
        retryId,
        skills,
        runs: null,
        presets: null,
        snapshots: {
          skills: inspectSkills(),
          devices: null,
        },
      };
    }

    const runs = await store.cleanupCompletedRuns();
    const presets = await clearSharedPresets();
    const retryId = this.recordRetrySession(scope, skills, runs, presets);
    const devicesSnapshot = await loadDeviceState(root).catch(() => null);

    return {
      scope,
      isRetry: false,
      retryId,
      skills,
      runs,
      presets,
      snapshots: {
        skills: inspectSkills(),
        devices: devicesSnapshot,
      },
    };
  }

  private async executeRetry(
    store: RunStore,
    retryId: string,
    root?: string,
  ): Promise<DesktopCleanupResult> {
    const session = this.retrySessions.get(retryId);
    if (!session) {
      throw new CleanupRequestError("Unknown or expired cleanup retry session.");
    }
    this.retrySessions.delete(retryId);

    const skills = session.failedSkillTargets.length > 0
      ? uninstallVerifiedOfficialSkills(session.failedSkillTargets)
      : emptySkillResult();

    if (session.scope === "skills") {
      const nextRetryId = this.recordRetrySession(session.scope, skills, null, null);
      return {
        scope: session.scope,
        isRetry: true,
        retryId: nextRetryId,
        skills,
        runs: null,
        presets: null,
        snapshots: {
          skills: inspectSkills(),
          devices: null,
        },
      };
    }

    let runs: RunCleanupResult;
    if (session.failedRunIds.length > 0) {
      runs = await store.cleanupCompletedRuns({ onlyRunIds: session.failedRunIds });
    } else if (session.retryRunsDir) {
      runs = await store.cleanupCompletedRuns();
    } else {
      runs = emptyRunResult();
    }

    const presets = session.retryPresets
      ? await clearSharedPresets({ expectedRevision: session.presetConfigRevision })
      : emptyPresetsResult();

    const nextRetryId = this.recordRetrySession(session.scope, skills, runs, presets);
    const devicesSnapshot = await loadDeviceState(root).catch(() => null);

    return {
      scope: session.scope,
      isRetry: true,
      retryId: nextRetryId,
      skills,
      runs,
      presets,
      snapshots: {
        skills: inspectSkills(),
        devices: devicesSnapshot,
      },
    };
  }
}

export async function runDesktopCleanup(
  store: RunStore,
  scope: CleanupScope,
  root?: string,
): Promise<DesktopCleanupResult> {
  const manager = new DesktopCleanupManager();
  return manager.execute(store, { kind: "initial", scope }, root);
}
