import { clearSharedPresets, loadDeviceState, type PresetsCleanupResult } from "./presets";
import {
  inspectSkills,
  uninstallVerifiedOfficialSkills,
  type SkillCleanupResult,
  type SkillInspectionSnapshot,
} from "./skill";
import { type PendingCleanupLeftover, type RunCleanupResult, type RunStore } from "./store";

export type CleanupScope = "skills" | "skills_and_data" | "pending_runs";

export type CleanupRequest = { scope: CleanupScope };

export type DesktopCleanupResult = {
  scope: CleanupScope;
  skills: SkillCleanupResult | null;
  runs: RunCleanupResult | null;
  presets: PresetsCleanupResult | null;
  pendingLeftovers: PendingCleanupLeftover[];
  snapshots: {
    skills: SkillInspectionSnapshot | null;
    devices: Awaited<ReturnType<typeof loadDeviceState>> | null;
  };
};

/**
 * Strictly validates desktop cleanup payloads. Accepts ONLY
 * `{ scope: "skills" | "skills_and_data" | "pending_runs" }`, rejecting `retryId` and any
 * unknown keys so callers can never pass arbitrary filesystem paths or bypass explicit confirmation.
 */
export function parseCleanupRequest(value: unknown): CleanupRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "scope") return undefined;
  if (record.scope !== "skills" && record.scope !== "skills_and_data" && record.scope !== "pending_runs") {
    return undefined;
  }
  return { scope: record.scope };
}

export async function runDesktopCleanup(
  store: RunStore,
  scope: CleanupScope,
  root?: string,
): Promise<DesktopCleanupResult> {
  if (scope === "pending_runs") {
    const runs = await store.cleanupPendingRuns();
    return {
      scope,
      skills: null,
      runs,
      presets: null,
      pendingLeftovers: runs.pendingLeftovers,
      snapshots: {
        skills: null,
        devices: null,
      },
    };
  }

  const skills = uninstallVerifiedOfficialSkills();

  if (scope === "skills") {
    return {
      scope,
      skills,
      runs: null,
      presets: null,
      pendingLeftovers: [],
      snapshots: {
        skills: inspectSkills(),
        devices: null,
      },
    };
  }

  const runs = await store.cleanupCompletedRuns();
  const presets = await clearSharedPresets();
  const devicesSnapshot = await loadDeviceState(root).catch(() => null);

  return {
    scope,
    skills,
    runs,
    presets,
    pendingLeftovers: runs.pendingLeftovers,
    snapshots: {
      skills: inspectSkills(),
      devices: devicesSnapshot,
    },
  };
}
