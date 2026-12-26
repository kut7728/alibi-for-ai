import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sharedDataDir } from "../store";
import type { CustomSubtask, DashboardOverrideAction, HookEventRecord, ManualOverrides } from "./types";

const OVERRIDES_FILE = "overrides.json";
const HOOK_EVENTS_FILE = "hook-events.jsonl";
const MAX_HOOK_EVENTS_BYTES = 2 * 1024 * 1024;
const MAX_HOOK_EVENTS_READ = 400;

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
  return out;
}

/**
 * Expands a session's seed keys with any confirmed alias groups persisted in `overrides.aliasGroups`.
 * Strictly scoped to groups intersecting `seedKeys` so unrelated sessions' overrides are never touched.
 */
export function expandSessionAliasKeys(overrides: ManualOverrides, seedKeys: Iterable<string>): Set<string> {
  const expanded = new Set<string>();
  for (const k of seedKeys) {
    if (isValidKey(k)) expanded.add(k.trim());
  }
  const groups = overrides.aliasGroups;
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

export async function saveOverrides(overrides: ManualOverrides, env: NodeJS.ProcessEnv = process.env): Promise<ManualOverrides> {
  const clean = sanitizeOverrides(overrides);
  const filePath = dashboardOverridesPath(env);
  const dir = dirname(filePath);
  await ensurePrivateDir(dir);
  const tmp = join(dir, `.overrides.json.tmp.${process.pid}.${Date.now()}`);
  await writeFile(tmp, `${JSON.stringify(clean, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(tmp, 0o600);
  } catch {
    // Ignore on platforms that do not support chmod.
  }
  await rename(tmp, filePath);
  return clean;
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
};

export async function applyOverrideAction(
  action: DashboardOverrideAction,
  env: NodeJS.ProcessEnv = process.env,
  resolved?: ResolvedSessionOverrideTarget,
): Promise<ManualOverrides> {
  const current = await loadOverrides(env);
  if (action.action === "merge" || action.action === "detach" || action.action === "reset") {
    const canonicalKey = resolved?.canonicalKey ?? action.sessionKey;
    const seedKeys = [action.sessionKey, canonicalKey, ...(resolved?.aliasKeys ?? [])];
    // Union of input key + server snapshot confirmed aliases + persisted aliasGroups for THIS session only
    const keySet = expandSessionAliasKeys(current, seedKeys);
    const remainingGroups = (current.aliasGroups ?? []).filter((g) => !g.some((k) => keySet.has(k)));

    if (action.action === "merge") {
      current.detaches = current.detaches.filter((k) => !keySet.has(k));
      for (const k of keySet) delete current.merges[k];
      current.merges[canonicalKey] = resolved?.targetRequestId ?? action.targetRequestId;
      if (keySet.size >= 2) {
        current.aliasGroups = [...remainingGroups, [...keySet].sort()];
      } else if (remainingGroups.length > 0) {
        current.aliasGroups = remainingGroups;
      } else {
        delete current.aliasGroups;
      }
    } else if (action.action === "detach") {
      for (const k of keySet) delete current.merges[k];
      current.detaches = current.detaches.filter((k) => !keySet.has(k));
      current.detaches.push(canonicalKey);
      if (keySet.size >= 2) {
        current.aliasGroups = [...remainingGroups, [...keySet].sort()];
      } else if (remainingGroups.length > 0) {
        current.aliasGroups = remainingGroups;
      } else {
        delete current.aliasGroups;
      }
    } else if (action.action === "reset") {
      for (const k of keySet) delete current.merges[k];
      current.detaches = current.detaches.filter((k) => !keySet.has(k));
      if (remainingGroups.length > 0) {
        current.aliasGroups = remainingGroups;
      } else {
        delete current.aliasGroups;
      }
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
  return saveOverrides(current, env);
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
