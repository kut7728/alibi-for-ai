import { clearSharedPresets, loadDeviceState, type PresetsCleanupResult } from "./presets";
import { inspectSkills, uninstallVerifiedOfficialSkills, type SkillCleanupResult, type SkillInspectionSnapshot } from "./skill";
import { type RunCleanupResult, type RunStore } from "./store";

export type CleanupScope = "skills" | "skills_and_data";

export type DesktopCleanupResult = {
  scope: CleanupScope;
  skills: SkillCleanupResult;
  runs: RunCleanupResult | null;
  presets: PresetsCleanupResult | null;
  snapshots: {
    skills: SkillInspectionSnapshot;
    devices: Awaited<ReturnType<typeof loadDeviceState>> | null;
  };
};

/**
 * Strictly validates desktop cleanup payloads. Rejects any unknown fields so
 * callers can never pass arbitrary filesystem paths or target overrides.
 */
export function parseCleanupRequest(value: unknown): { scope: CleanupScope } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "scope") return undefined;
  if (record.scope !== "skills" && record.scope !== "skills_and_data") return undefined;
  return { scope: record.scope };
}

export async function runDesktopCleanup(
  store: RunStore,
  scope: CleanupScope,
  root?: string,
): Promise<DesktopCleanupResult> {
  const skills = uninstallVerifiedOfficialSkills();

  if (scope === "skills") {
    return {
      scope,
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
  const devicesSnapshot = await loadDeviceState(root).catch(() => null);

  return {
    scope,
    skills,
    runs,
    presets,
    snapshots: {
      skills: inspectSkills(),
      devices: devicesSnapshot,
    },
  };
}
