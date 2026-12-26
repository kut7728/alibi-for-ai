import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sharedDataDir } from "../store";
import type { CustomSubtask, DashboardOverrideAction, HookEventRecord, ManualOverrides } from "./types";

const OVERRIDES_FILE = "overrides.json";
const HOOK_EVENTS_FILE = "hook-events.jsonl";
const MAX_HOOK_EVENTS_BYTES = 2 * 1024 * 1024;
const MAX_HOOK_EVENTS_READ = 400;

const overridesLocks = new Map<string, Promise<void>>();

/**
 * Serializes all read-modify-write operations on a given `overrides.json` path
 * so background alias backfills can never race with or overwrite user override changes.
 */
async function withOverridesLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const prev = overridesLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => current);
  overridesLocks.set(key, tail);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (overridesLocks.get(key) === tail) {
      overridesLocks.delete(key);
    }
  }
}

/**
 * Physically isolated local-only directory for agent dashboard state.
 * Stored as a sibling of `<dataDir>/runs/` so RunStore, `/api/runs`,
 * and report/evidence exports can never read or include dashboard data.
 */
export function dashboardDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(sharedDataDir(env), "dashboard");
}

export function dashboardOverridesPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dashboardDataDir(env), OVERRIDES_FILE);
}

export function dashboardHookEventsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dashboardDataDir(env), HOOK_EVENTS_FILE);
}

export function emptyOverrides(): ManualOverrides {
  return {
    version: 1,
    merges: {},
    detaches: [],
    customSubtasks: {},
  };
}

function isValidKey(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 240;
}

function isValidSubtaskStatus(value: unknown): value is NonNullable<CustomSubtask["status"]> {
  return value === "running" || value === "completed" || value === "failed" || value === "needs_decision";
}

function sanitizeOverrides(raw: unknown): ManualOverrides {
  const out = emptyOverrides();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  if (obj.merges && typeof obj.merges === "object" && !Array.isArray(obj.merges)) {
    for (const [k, v] of Object.entries(obj.merges as Record<string, unknown>)) {
      if (isValidKey(k) && isValidKey(v)) out.merges[k] = v;
    }
  }
  if (Array.isArray(obj.detaches)) {
    const seen = new Set<string>();
    for (const entry of obj.detaches) {
      if (isValidKey(entry) && !seen.has(entry)) {
        seen.add(entry);
        out.detaches.push(entry);
      }
    }
  }
  if (obj.customSubtasks && typeof obj.customSubtasks === "object" && !Array.isArray(obj.customSubtasks)) {
    for (const [reqId, list] of Object.entries(obj.customSubtasks as Record<string, unknown>)) {
      if (!isValidKey(reqId) || !Array.isArray(list)) continue;
      const cleaned: CustomSubtask[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        if (!isValidKey(rec.id) || !isValidKey(rec.title)) continue;
        cleaned.push({
          id: rec.id.trim(),
          title: rec.title.trim().slice(0, 200),
          ...(isValidSubtaskStatus(rec.status) ? { status: rec.status } : {}),
          source: rec.source === "confirmed" ? "confirmed" : "user",
          ...(typeof rec.evidence === "string" && rec.evidence.trim() ? { evidence: rec.evidence.trim().slice(0, 200) } : {}),
          createdAt: typeof rec.createdAt === "string" && rec.createdAt ? rec.createdAt : new Date().toISOString(),
        });
      }
      if (cleaned.length > 0) out.customSubtasks[reqId] = cleaned;
    }
  }
  if (Array.isArray(obj.aliasGroups)) {
    const groups: string[][] = [];
    for (const rawGroup of obj.aliasGroups) {
      if (!Array.isArray(rawGroup)) continue;
      const cleanGroup = [...new Set(rawGroup.filter(isValidKey).map((k) => k.trim()))];
      if (cleanGroup.length >= 2) groups.push(cleanGroup);
    }
    if (groups.length > 0) out.aliasGroups = groups;
  }
  if (Array.isArray(obj.requestAliasGroups)) {
    const reqGroups: string[][] = [];
    for (const rawGroup of obj.requestAliasGroups) {
      if (!Array.isArray(rawGroup)) continue;
      const cleanGroup = [...new Set(rawGroup.filter(isValidKey).map((k) => k.trim()))];
      if (cleanGroup.length >= 2) reqGroups.push(cleanGroup);
    }
    if (reqGroups.length > 0) out.requestAliasGroups = reqGroups;
  }
  if (
    obj.mergeTargetSessions &&
    typeof obj.mergeTargetSessions === "object" &&
    !Array.isArray(obj.mergeTargetSessions)
  ) {
    const targetMap: Record<string, string[]> = {};
    for (const [reqId, rawKeys] of Object.entries(obj.mergeTargetSessions as Record<string, unknown>)) {
      if (!isValidKey(reqId) || !Array.isArray(rawKeys)) continue;
      const cleanKeys = [...new Set(rawKeys.filter(isValidKey).map((k) => k.trim()))].sort();
      if (cleanKeys.length > 0) targetMap[reqId.trim()] = cleanKeys;
    }
    if (Object.keys(targetMap).length > 0) out.mergeTargetSessions = targetMap;
  }
  return out;
}

function expandGroups(groups: string[][] | undefined, seedKeys: Iterable<string>): Set<string> {
  const expanded = new Set<string>();
  for (const k of seedKeys) {
    if (isValidKey(k)) expanded.add(k.trim());
  }
  if (!Array.isArray(groups) || groups.length === 0) return expanded;

  let changed = true;
  while (changed) {
    changed = false;
    for (const group of groups) {
      if (group.some((k) => expanded.has(k))) {
        for (const k of group) {
          if (!expanded.has(k)) {
            expanded.add(k);
            changed = true;
          }
        }
      }
    }
  }
  return expanded;
}

/**
 * Expands a session's seed keys with any confirmed alias groups persisted in `overrides.aliasGroups`.
 * Strictly scoped to groups intersecting `seedKeys` so unrelated sessions' overrides are never touched.
 */
export function expandSessionAliasKeys(overrides: ManualOverrides, seedKeys: Iterable<string>): Set<string> {
  return expandGroups(overrides.aliasGroups, seedKeys);
}

/**
 * Expands a target request ID with any confirmed request alias groups persisted in `overrides.requestAliasGroups`.
 * Strictly scoped to groups intersecting `seedKeys` so unrelated requests are never matched.
 */
export function expandRequestAliasKeys(overrides: ManualOverrides, seedKeys: Iterable<string>): Set<string> {
  return expandGroups(overrides.requestAliasGroups, seedKeys);
}

function upsertAliasGroup(existing: string[][] | undefined, keys: Set<string>): string[][] | undefined {
  const remaining = (existing ?? []).filter((g) => !g.some((k) => keys.has(k)));
  if (keys.size >= 2) {
    return [...remaining, [...keys].sort()];
  }
  return remaining.length > 0 ? remaining : undefined;
}

function pruneUnreferencedRequestAliasGroups(overrides: ManualOverrides): void {
  const referencedTargets = new Set(Object.values(overrides.merges));
  if (overrides.requestAliasGroups?.length) {
    const kept = overrides.requestAliasGroups.filter((g) => g.some((reqId) => referencedTargets.has(reqId)));
    if (kept.length > 0) overrides.requestAliasGroups = kept;
    else delete overrides.requestAliasGroups;
  } else {
    delete overrides.requestAliasGroups;
  }

  if (overrides.mergeTargetSessions) {
    const keptMap: Record<string, string[]> = {};
    for (const [reqId, keys] of Object.entries(overrides.mergeTargetSessions)) {
      if (referencedTargets.has(reqId) && keys.length > 0) {
        keptMap[reqId] = keys;
      }
    }
    if (Object.keys(keptMap).length > 0) overrides.mergeTargetSessions = keptMap;
    else delete overrides.mergeTargetSessions;
  }
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
}

export async function loadOverrides(env: NodeJS.ProcessEnv = process.env): Promise<ManualOverrides> {
  const filePath = dashboardOverridesPath(env);
  try {
    const raw = await readFile(filePath, "utf8");
    return sanitizeOverrides(JSON.parse(raw));
  } catch {
    return emptyOverrides();
  }
}

async function writeOverridesUnlocked(overrides: ManualOverrides, filePath: string): Promise<ManualOverrides> {
  const clean = sanitizeOverrides(overrides);
  const dir = dirname(filePath);
  await ensurePrivateDir(dir);
  const tmp = join(dir, `.overrides.json.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`);
  await writeFile(tmp, `${JSON.stringify(clean, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(tmp, 0o600);
  } catch {
    // Ignore on platforms that do not support chmod.
  }
  await rename(tmp, filePath);
  return clean;
}

export async function saveOverrides(overrides: ManualOverrides, env: NodeJS.ProcessEnv = process.env): Promise<ManualOverrides> {
  const filePath = dashboardOverridesPath(env);
  return withOverridesLock(filePath, () => writeOverridesUnlocked(overrides, filePath));
}

export function parseOverrideAction(value: unknown): DashboardOverrideAction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  switch (rec.action) {
    case "merge":
      if (isValidKey(rec.sessionKey) && isValidKey(rec.targetRequestId)) {
        return { action: "merge", sessionKey: rec.sessionKey.trim(), targetRequestId: rec.targetRequestId.trim() };
      }
      return undefined;
    case "detach":
      if (isValidKey(rec.sessionKey)) {
        return { action: "detach", sessionKey: rec.sessionKey.trim() };
      }
      return undefined;
    case "reset":
      if (isValidKey(rec.sessionKey)) {
        return { action: "reset", sessionKey: rec.sessionKey.trim() };
      }
      return undefined;
    case "add_subtask":
      if (isValidKey(rec.requestId) && isValidKey(rec.title)) {
        if (rec.status !== undefined && !isValidSubtaskStatus(rec.status)) return undefined;
        return {
          action: "add_subtask",
          requestId: rec.requestId.trim(),
          title: rec.title.trim().slice(0, 200),
          ...(rec.status ? { status: rec.status } : {}),
        };
      }
      return undefined;
    case "update_subtask":
      if (isValidKey(rec.requestId) && isValidKey(rec.subtaskId)) {
        if (rec.status !== undefined && !isValidSubtaskStatus(rec.status)) return undefined;
        if (rec.title !== undefined && !isValidKey(rec.title)) return undefined;
        return {
          action: "update_subtask",
          requestId: rec.requestId.trim(),
          subtaskId: rec.subtaskId.trim(),
          ...(rec.status ? { status: rec.status } : {}),
          ...(typeof rec.title === "string" ? { title: rec.title.trim().slice(0, 200) } : {}),
        };
      }
      return undefined;
    case "remove_subtask":
      if (isValidKey(rec.requestId) && isValidKey(rec.subtaskId)) {
        return { action: "remove_subtask", requestId: rec.requestId.trim(), subtaskId: rec.subtaskId.trim() };
      }
      return undefined;
    default:
      return undefined;
  }
}

export type ResolvedSessionOverrideTarget = {
  canonicalKey: string;
  aliasKeys: string[];
  targetRequestId?: string;
  targetRequestAliasKeys?: string[];
  /** Confirmed root session identity keys (`[root.id, ...root.aliases]`) for a standalone/detached merge target. */
  targetRootSessionKeys?: string[];
};

export type OverrideApplyResult = {
  overrides: ManualOverrides;
  changed: boolean;
};

export type ConfirmedRequestRootObservation = {
  reqId: string;
  aliases: string[];
  rootSessionKeys: string[];
};

function sessionKeyToRequestId(key: string): string {
  return `req-${key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * Backfills confirmed session and target root-session identity into Alibai's own `overrides.json`
 * ONLY for sessions/targets that ALREADY have an existing manual override (e.g. legacy v1
 * `overrides.json` without `aliasGroups`/`mergeTargetSessions`) when both IDs are observed together.
 * Also sanitizes any legacy polluted `requestAliasGroups` entries for observed targets so non-root
 * member IDs are stripped. Never mutates `merges`, `detaches`, other sessions, or any third-party files.
 */
export async function backfillConfirmedAliases(
  observations: {
    sessionGroups: string[][];
    requestGroups: string[][];
    requestRoots?: ConfirmedRequestRootObservation[];
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const filePath = dashboardOverridesPath(env);
  return withOverridesLock(filePath, async () => {
    const current = await loadOverrides(env);
    const overriddenSessionKeys = new Set<string>([
      ...Object.keys(current.merges),
      ...current.detaches,
    ]);
    const overriddenTargetReqIds = new Set<string>(Object.values(current.merges));

    if (overriddenSessionKeys.size === 0 && overriddenTargetReqIds.size === 0) {
      return false;
    }

    let dirty = false;

    for (const rawGroup of observations.sessionGroups) {
      const clean = [...new Set(rawGroup.filter(isValidKey).map((k) => k.trim()))];
      if (clean.length < 2) continue;
      const expandedExisting = expandSessionAliasKeys(current, clean);
      const touchesExistingOverride = [...expandedExisting].some((k) => overriddenSessionKeys.has(k));
      if (!touchesExistingOverride) continue;

      const alreadyCovered = (current.aliasGroups ?? []).some(
        (g) => clean.every((k) => g.includes(k)),
      );
      if (!alreadyCovered) {
        current.aliasGroups = upsertAliasGroup(current.aliasGroups, expandedExisting);
        dirty = true;
      }
    }

    const handledTargetReqIds = new Set<string>();
    for (const rr of observations.requestRoots ?? []) {
      const cleanRootKeys = [...new Set(rr.rootSessionKeys.filter(isValidKey).map((k) => k.trim()))];
      if (cleanRootKeys.length === 0) continue;
      const expandedRootKeys = expandSessionAliasKeys(current, cleanRootKeys);
      const rootDerivedReqIds = new Set<string>([
        rr.reqId,
        ...rr.aliases.filter(isValidKey).map((k) => k.trim()),
        ...[...expandedRootKeys].map(sessionKeyToRequestId),
      ]);

      const matchingTargets = [...overriddenTargetReqIds].filter((tid) => rootDerivedReqIds.has(tid));
      if (matchingTargets.length === 0) continue;

      const sortedRootKeys = [...expandedRootKeys].sort();
      for (const tid of matchingTargets) {
        handledTargetReqIds.add(tid);
        const existingKeys = current.mergeTargetSessions?.[tid] ?? [];
        const mergedKeys = [...new Set([...existingKeys, ...sortedRootKeys])].sort();
        if (
          existingKeys.length !== mergedKeys.length ||
          mergedKeys.some((k, idx) => existingKeys[idx] !== k)
        ) {
          current.mergeTargetSessions = {
            ...(current.mergeTargetSessions ?? {}),
            [tid]: mergedKeys,
          };
          dirty = true;
        }
      }

      // Sanitize requestAliasGroups for this confirmed root so any legacy polluted non-root member IDs
      // are replaced strictly by confirmed root-derived request IDs.
      const cleanReqGroup = [...rootDerivedReqIds].sort();
      const existingMatchingGroups = (current.requestAliasGroups ?? []).filter((g) =>
        g.some((id) => rootDerivedReqIds.has(id)),
      );
      const alreadyExact =
        cleanReqGroup.length >= 2 &&
        existingMatchingGroups.length === 1 &&
        existingMatchingGroups[0].length === cleanReqGroup.length &&
        cleanReqGroup.every((id) => existingMatchingGroups[0].includes(id));

      if (!alreadyExact && (cleanReqGroup.length >= 2 || existingMatchingGroups.length > 0)) {
        const remaining = (current.requestAliasGroups ?? []).filter(
          (g) => !g.some((id) => rootDerivedReqIds.has(id)),
        );
        if (cleanReqGroup.length >= 2) {
          current.requestAliasGroups = [...remaining, cleanReqGroup];
        } else if (remaining.length > 0) {
          current.requestAliasGroups = remaining;
        } else {
          delete current.requestAliasGroups;
        }
        dirty = true;
      }
    }

    for (const rawReqGroup of observations.requestGroups) {
      const clean = [...new Set(rawReqGroup.filter(isValidKey).map((k) => k.trim()))];
      if (clean.length < 2) continue;
      if (clean.some((id) => handledTargetReqIds.has(id))) continue;
      const expandedExisting = expandRequestAliasKeys(current, clean);
      const touchesExistingTarget = [...expandedExisting].some((k) => overriddenTargetReqIds.has(k));
      if (!touchesExistingTarget) continue;

      const alreadyCovered = (current.requestAliasGroups ?? []).some(
        (g) => clean.every((k) => g.includes(k)),
      );
      if (!alreadyCovered) {
        current.requestAliasGroups = upsertAliasGroup(current.requestAliasGroups, expandedExisting);
        dirty = true;
      }
    }

    if (!dirty) return false;
    await writeOverridesUnlocked(current, filePath);
    return true;
  });
}

export async function applyOverrideActionWithStatus(
  action: DashboardOverrideAction,
  env: NodeJS.ProcessEnv = process.env,
  resolved?: ResolvedSessionOverrideTarget,
): Promise<OverrideApplyResult> {
  const filePath = dashboardOverridesPath(env);
  return withOverridesLock(filePath, async () => {
    const current = await loadOverrides(env);
    if (action.action === "merge" || action.action === "detach" || action.action === "reset") {
      const canonicalKey = resolved?.canonicalKey ?? action.sessionKey;
      const seedKeys = [action.sessionKey, canonicalKey, ...(resolved?.aliasKeys ?? [])];
      // Union of input key + server snapshot confirmed aliases + persisted aliasGroups for THIS session only
      const keySet = expandSessionAliasKeys(current, seedKeys);
      const remainingGroups = (current.aliasGroups ?? []).filter((g) => !g.some((k) => keySet.has(k)));

      if (action.action === "merge") {
        const targetReqId = resolved?.targetRequestId ?? action.targetRequestId;
        current.detaches = current.detaches.filter((k) => !keySet.has(k));
        for (const k of keySet) delete current.merges[k];
        current.merges[canonicalKey] = targetReqId;
        current.aliasGroups = upsertAliasGroup(remainingGroups, keySet);
        if (!current.aliasGroups) delete current.aliasGroups;

        if (resolved?.targetRootSessionKeys && resolved.targetRootSessionKeys.length > 0) {
          const expandedTargetRoots = expandSessionAliasKeys(current, [
            ...(current.mergeTargetSessions?.[targetReqId] ?? []),
            ...resolved.targetRootSessionKeys,
          ]);
          const sortedTargetRoots = [...expandedTargetRoots].sort();
          if (sortedTargetRoots.length > 0) {
            current.mergeTargetSessions = {
              ...(current.mergeTargetSessions ?? {}),
              [targetReqId]: sortedTargetRoots,
            };
          }
          // Replace any requestAliasGroups entry for targetReqId strictly with root-derived request IDs
          const rootDerivedReqIds = new Set<string>([
            targetReqId,
            ...(resolved.targetRequestAliasKeys ?? []),
            ...sortedTargetRoots.map(sessionKeyToRequestId),
          ]);
          const otherReqGroups = (current.requestAliasGroups ?? []).filter(
            (g) => !g.some((id) => rootDerivedReqIds.has(id)),
          );
          if (rootDerivedReqIds.size >= 2) {
            current.requestAliasGroups = [...otherReqGroups, [...rootDerivedReqIds].sort()];
          } else if (otherReqGroups.length > 0) {
            current.requestAliasGroups = otherReqGroups;
          } else {
            delete current.requestAliasGroups;
          }
        } else if (resolved?.targetRequestAliasKeys && resolved.targetRequestAliasKeys.length >= 2) {
          const targetReqAliasSet = expandRequestAliasKeys(current, [
            targetReqId,
            ...resolved.targetRequestAliasKeys,
          ]);
          if (targetReqAliasSet.size >= 2) {
            current.requestAliasGroups = upsertAliasGroup(current.requestAliasGroups, targetReqAliasSet);
          }
        }
        pruneUnreferencedRequestAliasGroups(current);
      } else if (action.action === "detach") {
        for (const k of keySet) delete current.merges[k];
        current.detaches = current.detaches.filter((k) => !keySet.has(k));
        current.detaches.push(canonicalKey);
        current.aliasGroups = upsertAliasGroup(remainingGroups, keySet);
        if (!current.aliasGroups) delete current.aliasGroups;
        // Strip detached session's own request IDs from any pre-existing requestAliasGroups
        // so a detached child/member can never alias another request.
        const detachedReqIds = new Set([...keySet].map((k) => `req-${k.replace(/[^a-zA-Z0-9_-]/g, "-")}`));
        if (current.requestAliasGroups) {
          const cleaned = current.requestAliasGroups
            .map((g) => g.filter((id) => !detachedReqIds.has(id)))
            .filter((g) => g.length >= 2);
          if (cleaned.length > 0) current.requestAliasGroups = cleaned;
          else delete current.requestAliasGroups;
        }
        pruneUnreferencedRequestAliasGroups(current);
      } else if (action.action === "reset") {
        const hadMerge = [...keySet].some((k) => Object.prototype.hasOwnProperty.call(current.merges, k));
        const hadDetach = current.detaches.some((k) => keySet.has(k));
        if (!hadMerge && !hadDetach) {
          // Never pretend an unmatched reset succeeded and never mutate disk!
          return { overrides: current, changed: false };
        }
        for (const k of keySet) delete current.merges[k];
        current.detaches = current.detaches.filter((k) => !keySet.has(k));
        if (remainingGroups.length > 0) {
          current.aliasGroups = remainingGroups;
        } else {
          delete current.aliasGroups;
        }
        pruneUnreferencedRequestAliasGroups(current);
      }
    } else if (action.action === "add_subtask") {
      const list = current.customSubtasks[action.requestId] ?? [];
      list.push({
        id: `sub_${randomUUID().slice(0, 12)}`,
        title: action.title,
        ...(action.status ? { status: action.status } : {}),
        source: "user",
        evidence: "사용자 지정",
        createdAt: new Date().toISOString(),
      });
      current.customSubtasks[action.requestId] = list.slice(-50);
    } else if (action.action === "update_subtask") {
      const list = current.customSubtasks[action.requestId] ?? [];
      const target = list.find((s) => s.id === action.subtaskId);
      if (target) {
        if (action.status) target.status = action.status;
        if (action.title) target.title = action.title;
      }
    } else if (action.action === "remove_subtask") {
      const list = (current.customSubtasks[action.requestId] ?? []).filter((s) => s.id !== action.subtaskId);
      if (list.length > 0) current.customSubtasks[action.requestId] = list;
      else delete current.customSubtasks[action.requestId];
    }
    const saved = await writeOverridesUnlocked(current, filePath);
    return { overrides: saved, changed: true };
  });
}

export async function applyOverrideAction(
  action: DashboardOverrideAction,
  env: NodeJS.ProcessEnv = process.env,
  resolved?: ResolvedSessionOverrideTarget,
): Promise<ManualOverrides> {
  const res = await applyOverrideActionWithStatus(action, env, resolved);
  return res.overrides;
}

export async function appendHookEvent(record: HookEventRecord, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const filePath = dashboardHookEventsPath(env);
  await ensurePrivateDir(dirname(filePath));
  try {
    const info = await stat(filePath);
    if (info.size > MAX_HOOK_EVENTS_BYTES) {
      const content = await readFile(filePath, "utf8");
      const lines = content.split("\n").filter(Boolean).slice(-200);
      await writeFile(filePath, lines.length ? `${lines.join("\n")}\n` : "", { encoding: "utf8", mode: 0o600 });
    }
  } catch {
    // File does not exist yet.
  }
  await appendFile(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function readRecentHookEvents(
  env: NodeJS.ProcessEnv = process.env,
  maxAgeMs = 24 * 60 * 60 * 1000,
): Promise<HookEventRecord[]> {
  const filePath = dashboardHookEventsPath(env);
  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.split("\n").filter(Boolean).slice(-MAX_HOOK_EVENTS_READ);
    const cutoff = Date.now() - maxAgeMs;
    const out: HookEventRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as HookEventRecord;
        if (!parsed || typeof parsed !== "object" || typeof parsed.app !== "string" || typeof parsed.event !== "string") {
          continue;
        }
        const ts = Date.parse(parsed.receivedAt ?? "");
        if (Number.isFinite(ts) && ts < cutoff) continue;
        out.push(parsed);
      } catch {
        // Ignore malformed line.
      }
    }
    return out;
  } catch {
    return [];
  }
}
