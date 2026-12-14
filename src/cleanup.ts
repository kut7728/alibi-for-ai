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
  requiresReconfirm: boolean;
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
  failedSkillDigests: Map<SkillInstallTarget, string>;
  failedRunDigests: Map<string, string>;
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
    retryableRevision: null,
  };
}

export class DesktopCleanupManager {
  private readonly retrySessions = new Map<string, CleanupRetrySession>();

  private recordRetrySession(
    scope: CleanupScope,
    skills: SkillCleanupResult,
    runs: RunCleanupResult | null,
    presets: PresetsCleanupResult | null,
  ): { retryId: string | null; requiresReconfirm: boolean } {
    const failedSkillDigests = new Map<SkillInstallTarget, string>();
    let hasUnprovenFailure = false;
    for (const item of skills.failed) {
      if (item.digest) {
        failedSkillDigests.set(item.target, item.digest);
      } else {
        hasUnprovenFailure = true;
      }
    }

    const failedRunDigests = new Map<string, string>();
    for (const item of runs?.failed ?? []) {
      if (item.id !== "*" && item.digest) {
        failedRunDigests.set(item.id, item.digest);
      } else {
        hasUnprovenFailure = true;
      }
    }

    let presetConfigRevision: string | null = null;
    if (presets && presets.failed.length > 0) {
      if (presets.retryableRevision) {
        presetConfigRevision = presets.retryableRevision;
      } else {
        hasUnprovenFailure = true;
      }
    }

    const hasModifiedSinceInitial =
      skills.skipped.some((item) => item.reason === "modified_since_initial") ||
      (runs?.skipped.some((item) => item.reason === "modified_since_initial") ?? false) ||
      (presets?.skipped.some((item) => item.reason === "modified_since_initial") ?? false);

    // Whenever any failed target lacks a proven immutable digest/revision (e.g. unreadable runs
    // root, locked/unreadable config.json, unreadable skill/run) or a previously failed item was
    // replaced/edited after initial confirmation, NEVER mint a direct retry token: require explicit
    // fresh confirmation ("Review & Confirm Again" / "다시 확인") with zero writes before confirm.
    if (hasUnprovenFailure || hasModifiedSinceInitial) {
      return { retryId: null, requiresReconfirm: true };
    }

    if (failedSkillDigests.size === 0 && failedRunDigests.size === 0 && presetConfigRevision === null) {
      return { retryId: null, requiresReconfirm: false };
    }

    const retryId = randomBytes(16).toString("hex");
    if (this.retrySessions.size >= MAX_RETRY_SESSIONS) {
      const oldestKey = this.retrySessions.keys().next().value;
      if (oldestKey !== undefined) this.retrySessions.delete(oldestKey);
    }
    this.retrySessions.set(retryId, {
      retryId,
      scope,
      failedSkillDigests,
      failedRunDigests,
      presetConfigRevision,
    });
    return { retryId, requiresReconfirm: false };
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
      const { retryId, requiresReconfirm } = this.recordRetrySession(scope, skills, null, null);
      return {
        scope,
        isRetry: false,
        retryId,
        requiresReconfirm,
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
    const { retryId, requiresReconfirm } = this.recordRetrySession(scope, skills, runs, presets);
    const devicesSnapshot = await loadDeviceState(root).catch(() => null);

    return {
      scope,
      isRetry: false,
      retryId,
      requiresReconfirm,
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

    const skills = session.failedSkillDigests.size > 0
      ? uninstallVerifiedOfficialSkills({ expectedTargetDigests: session.failedSkillDigests })
      : emptySkillResult();

    if (session.scope === "skills") {
      const { retryId: nextRetryId, requiresReconfirm } = this.recordRetrySession(session.scope, skills, null, null);
      return {
        scope: session.scope,
        isRetry: true,
        retryId: nextRetryId,
        requiresReconfirm,
        skills,
        runs: null,
        presets: null,
        snapshots: {
          skills: inspectSkills(),
          devices: null,
        },
      };
    }

    const runs = session.failedRunDigests.size > 0
      ? await store.cleanupCompletedRuns({ expectedRunDigests: session.failedRunDigests })
      : emptyRunResult();

    const presets = session.presetConfigRevision !== null
      ? await clearSharedPresets({ expectedRevision: session.presetConfigRevision })
      : emptyPresetsResult();

    const { retryId: nextRetryId, requiresReconfirm } = this.recordRetrySession(session.scope, skills, runs, presets);
    const devicesSnapshot = await loadDeviceState(root).catch(() => null);

    return {
      scope: session.scope,
      isRetry: true,
      retryId: nextRetryId,
      requiresReconfirm,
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
