import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type HookAppId = "claude" | "codex" | "cursor" | "antigravity";

export const ALIBAI_HOOK_MARKER = "alibai hook-event";

export type HookAppStatus = {
  app: HookAppId;
  configPath: string;
  configExists: boolean;
  installed: boolean;
  hasExistingThirdPartyHooks: boolean;
  note: string;
};

type HookPathOptions = {
  homeDir?: string;
  commandPath?: string;
};

function resolveHome(options?: HookPathOptions): string {
  return options?.homeDir ?? homedir();
}

export function resolveHookConfigPath(app: HookAppId, options?: HookPathOptions): string {
  const home = resolveHome(options);
  switch (app) {
    case "claude":
      return join(home, ".claude", "settings.json");
    case "codex":
      return join(home, ".codex", "hooks.json");
    case "cursor":
      return join(home, ".cursor", "hooks.json");
    case "antigravity":
      return join(home, ".gemini", "config", "hooks.json");
  }
}

function buildHookCommand(app: HookAppId, commandPath = "alibai"): string {
  return `${commandPath} hook-event ${app}`;
}

function containsAlibaiMarker(value: unknown): boolean {
  if (typeof value === "string") return value.includes(ALIBAI_HOOK_MARKER);
  if (Array.isArray(value)) return value.some(containsAlibaiMarker);
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(containsAlibaiMarker);
  }
  return false;
}

function hasNonAlibaiHooks(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0 && !value.includes(ALIBAI_HOOK_MARKER);
  }
  if (Array.isArray(value)) {
    return value.some((item) => !containsAlibaiMarker(item) && item !== null && item !== undefined);
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.command === "string") {
      return !rec.command.includes(ALIBAI_HOOK_MARKER);
    }
    return Object.entries(rec).some(([k, entry]) => k !== "alibai-dashboard" && hasNonAlibaiHooks(entry));
  }
  return false;
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new Error(`Expected JSON object in ${filePath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
    throw err;
  }
}

async function atomicWriteJson(filePath: string, data: Record<string, unknown>): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.alibai-hook.tmp.${process.pid}.${Date.now()}`);
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
}

const HOOK_NOTES: Record<HookAppId, string> = {
  claude: "순수 읽기 전용으로도 승인·질문 대기를 감지합니다. 훅을 켜면 ~65ms 실시간 이벤트를 보강합니다.",
  codex: "실시간 권한 승인 대기(waitingOnApproval) 감지를 위해 사용자 옵트인 훅 병합이 필요합니다.",
  cursor: "도구 실행·서브에이전트 이벤트를 보강합니다. 결정 대기는 구조상 확인할 수 없음으로 유지됩니다.",
  antigravity: "ask_question 및 도구 실행 실시간 이벤트를 보강합니다. 단독 명령 승인 대기는 구분할 수 없습니다.",
};

export async function inspectOptInHooks(options?: HookPathOptions): Promise<HookAppStatus[]> {
  const apps: HookAppId[] = ["claude", "codex", "cursor", "antigravity"];
  const results: HookAppStatus[] = [];
  for (const app of apps) {
    const configPath = resolveHookConfigPath(app, options);
    const configExists = existsSync(configPath);
    let installed = false;
    let hasExistingThirdPartyHooks = false;
    if (configExists) {
      try {
        const obj = await readJsonObject(configPath);
        const hooksNode = obj.hooks ?? obj;
        installed = containsAlibaiMarker(hooksNode);
        hasExistingThirdPartyHooks = hasNonAlibaiHooks(hooksNode);
      } catch {
        // Leave false if unreadable.
      }
    }
    results.push({
      app,
      configPath,
      configExists,
      installed,
      hasExistingThirdPartyHooks,
      note: HOOK_NOTES[app],
    });
  }
  return results;
}

function mergeArrayHookEntries(
  hooksObj: Record<string, unknown>,
  events: string[],
  entryBuilder: (event: string) => Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...hooksObj };
  for (const event of events) {
    const existing = Array.isArray(next[event]) ? [...(next[event] as unknown[])] : [];
    const filtered = existing.filter((item) => !containsAlibaiMarker(item));
    filtered.push(entryBuilder(event));
    next[event] = filtered;
  }
  return next;
}

function removeArrayHookEntries(hooksObj: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [event, value] of Object.entries(hooksObj)) {
    if (Array.isArray(value)) {
      const kept = value.filter((item) => !containsAlibaiMarker(item));
      if (kept.length > 0) next[event] = kept;
    } else if (value && typeof value === "object") {
      // Antigravity named-hook object preservation
      const sub: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!containsAlibaiMarker(v) && k !== "alibai-dashboard") {
          sub[k] = v;
        }
      }
      if (Object.keys(sub).length > 0) next[event] = sub;
    } else {
      next[event] = value;
    }
  }
  return next;
}

/**
 * Safely merges Alibai's opt-in hook receiver into an app's hook config without
 * overwriting existing entries (such as Orca-managed hooks).
 * NEVER invoked automatically during startup; only called on explicit user opt-in.
 */
export async function installOptInHook(app: HookAppId, options?: HookPathOptions): Promise<HookAppStatus> {
  const configPath = resolveHookConfigPath(app, options);
  const cmd = buildHookCommand(app, options?.commandPath ?? "alibai");
  const root = await readJsonObject(configPath);
  const currentHooks =
    root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)
      ? (root.hooks as Record<string, unknown>)
      : {};

  if (app === "claude") {
    root.hooks = mergeArrayHookEntries(
      currentHooks,
      ["SessionStart", "PermissionRequest", "Notification", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"],
      () => ({
        matcher: "",
        hooks: [{ type: "command", command: cmd }],
      }),
    );
  } else if (app === "codex") {
    root.hooks = mergeArrayHookEntries(
      currentHooks,
      ["SessionStart", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"],
      () => ({
        matcher: "",
        hooks: [{ type: "command", command: cmd }],
      }),
    );
  } else if (app === "cursor") {
    if (typeof root.version !== "number") root.version = 1;
    root.hooks = mergeArrayHookEntries(
      currentHooks,
      ["sessionStart", "sessionEnd", "preToolUse", "postToolUseFailure", "subagentStart", "subagentStop", "stop"],
      () => ({ command: cmd }),
    );
  } else if (app === "antigravity") {
    // Antigravity uses named hook objects or arrays per event; preserve existing keys intact.
    const nextHooks: Record<string, unknown> = { ...currentHooks };
    for (const event of ["SessionStart", "PreToolUse", "PostToolUse", "Stop"]) {
      const existing = nextHooks[event];
      if (Array.isArray(existing)) {
        const kept = existing.filter((item) => !containsAlibaiMarker(item));
        kept.push({ name: "alibai-dashboard", command: cmd });
        nextHooks[event] = kept;
      } else if (existing && typeof existing === "object") {
        nextHooks[event] = {
          ...(existing as Record<string, unknown>),
          "alibai-dashboard": { command: cmd },
        };
      } else {
        nextHooks[event] = {
          "alibai-dashboard": { command: cmd },
        };
      }
    }
    root.hooks = nextHooks;
  }

  await atomicWriteJson(configPath, root);
  const all = await inspectOptInHooks(options);
  return all.find((item) => item.app === app)!;
}

export async function uninstallOptInHook(app: HookAppId, options?: HookPathOptions): Promise<HookAppStatus> {
  const configPath = resolveHookConfigPath(app, options);
  if (existsSync(configPath)) {
    const root = await readJsonObject(configPath);
    if (root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks)) {
      root.hooks = removeArrayHookEntries(root.hooks as Record<string, unknown>);
      await atomicWriteJson(configPath, root);
    }
  }
  const all = await inspectOptInHooks(options);
  return all.find((item) => item.app === app)!;
}

export function isHookAppId(value: unknown): value is HookAppId {
  return value === "claude" || value === "codex" || value === "cursor" || value === "antigravity";
}
