import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type HookAppId = "claude" | "codex" | "cursor" | "antigravity";

export const ALIBAI_HOOK_MARKER = "alibai hook-event";
const ALIBAI_OWNED_CMD_PATTERN = /(?:^|\s|\/|["'])alibai\s+hook-event\s+(?:claude|codex|cursor|antigravity)(?:\s|["']|$)/;

export class HookConfigError extends Error {
  readonly status: 409 | 422;
  readonly code: "conflict" | "incompatible";

  constructor(status: 409 | 422, code: "conflict" | "incompatible", message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type HookAppStatus = {
  app: HookAppId;
  configPath: string;
  configExists: boolean;
  installed: boolean;
  hasExistingThirdPartyHooks: boolean;
  configVersion: string;
  compatible: boolean;
  compatibilityError?: string;
  note: string;
};

type HookPathOptions = {
  homeDir?: string;
  commandPath?: string;
  expectedVersion?: string;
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

export function isOwnedAlibaiCommand(cmd: unknown): boolean {
  return typeof cmd === "string" && ALIBAI_OWNED_CMD_PATTERN.test(cmd.trim());
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hashContent(raw: Buffer | null): string {
  if (raw === null) return "ABSENT";
  return createHash("sha256").update(raw).digest("hex");
}

async function readVersionedFile(filePath: string): Promise<{
  exists: boolean;
  raw: Buffer | null;
  version: string;
  mode: number;
}> {
  try {
    const [raw, info] = await Promise.all([readFile(filePath), stat(filePath)]);
    return {
      exists: true,
      raw,
      version: hashContent(raw),
      mode: info.mode & 0o777,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { exists: false, raw: null, version: "ABSENT", mode: 0o600 };
    }
    throw err;
  }
}

function parseAndValidateConfig(
  app: HookAppId,
  filePath: string,
  raw: Buffer | null,
): Record<string, unknown> {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new HookConfigError(422, "incompatible", `설정 파일이 올바른 JSON 형식이 아닙니다: ${filePath}`);
  }
  if (!isPlainObject(parsed)) {
    throw new HookConfigError(422, "incompatible", `최상위 설정이 JSON 객체가 아닙니다: ${filePath}`);
  }
  if (parsed.hooks !== undefined) {
    if (!isPlainObject(parsed.hooks)) {
      throw new HookConfigError(422, "incompatible", `hooks 필드가 호환되지 않는 구조입니다: ${filePath}`);
    }
    for (const [ev, entry] of Object.entries(parsed.hooks)) {
      if (app === "claude" || app === "codex") {
        if (!Array.isArray(entry)) {
          throw new HookConfigError(422, "incompatible", `${app} hooks.${ev}는 배열이어야 합니다.`);
        }
        for (const group of entry) {
          if (!isPlainObject(group)) {
            throw new HookConfigError(422, "incompatible", `${app} hooks.${ev} 항목이 객체가 아닙니다.`);
          }
          if (group.hooks !== undefined && !Array.isArray(group.hooks)) {
            throw new HookConfigError(422, "incompatible", `${app} hooks.${ev}[].hooks는 배열이어야 합니다.`);
          }
        }
      } else if (app === "cursor") {
        if (!Array.isArray(entry)) {
          throw new HookConfigError(422, "incompatible", `cursor hooks.${ev}는 배열이어야 합니다.`);
        }
        for (const item of entry) {
          if (!isPlainObject(item)) {
            throw new HookConfigError(422, "incompatible", `cursor hooks.${ev} 항목이 객체가 아닙니다.`);
          }
        }
      } else if (app === "antigravity") {
        if (!Array.isArray(entry) && !isPlainObject(entry)) {
          throw new HookConfigError(422, "incompatible", `antigravity hooks.${ev}는 객체 또는 배열이어야 합니다.`);
        }
      }
    }
  }
  return parsed;
}

function inspectOwnedAndThirdParty(
  app: HookAppId,
  hooksObj: Record<string, unknown>,
): { installed: boolean; hasThirdParty: boolean } {
  let installed = false;
  let hasThirdParty = false;

  for (const value of Object.values(hooksObj)) {
    if (app === "claude" || app === "codex") {
      if (!Array.isArray(value)) continue;
      for (const group of value) {
        if (!isPlainObject(group)) continue;
        if (Array.isArray(group.hooks)) {
          for (const h of group.hooks) {
            if (isPlainObject(h) && isOwnedAlibaiCommand(h.command)) installed = true;
            else if (h !== null && h !== undefined) hasThirdParty = true;
          }
        } else if (typeof group.command === "string") {
          if (isOwnedAlibaiCommand(group.command)) installed = true;
          else hasThirdParty = true;
        } else {
          hasThirdParty = true;
        }
      }
    } else if (app === "cursor") {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (isPlainObject(item) && isOwnedAlibaiCommand(item.command)) installed = true;
        else if (item !== null && item !== undefined) hasThirdParty = true;
      }
    } else if (app === "antigravity") {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isPlainObject(item) && (item.name === "alibai-dashboard" || isOwnedAlibaiCommand(item.command))) {
            installed = true;
          } else if (item !== null && item !== undefined) {
            hasThirdParty = true;
          }
        }
      } else if (isPlainObject(value)) {
        for (const [k, v] of Object.entries(value)) {
          const isOwned = k === "alibai-dashboard" || (isPlainObject(v) && isOwnedAlibaiCommand(v.command));
          if (isOwned) installed = true;
          else hasThirdParty = true;
        }
      }
    }
  }

  return { installed, hasThirdParty };
}

/**
 * Strips ONLY Alibai-owned command items while strictly preserving all sibling commands
 * inside mixed matcher groups (e.g., Orca-managed hooks sharing a matcher group).
 */
function stripOwnedFromClaudeOrCodexEvent(groups: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const group of groups) {
    if (!isPlainObject(group)) {
      out.push(group);
      continue;
    }
    if (Array.isArray(group.hooks)) {
      let removedAny = false;
      const keptHooks = group.hooks.filter((h) => {
        if (isPlainObject(h) && isOwnedAlibaiCommand(h.command)) {
          removedAny = true;
          return false;
        }
        return true;
      });
      if (keptHooks.length > 0) {
        out.push(removedAny ? { ...group, hooks: keptHooks } : group);
      } else if (!removedAny) {
        // Original group was already empty without Alibai entries -> leave untouched
        out.push(group);
      }
      continue;
    }
    if (isOwnedAlibaiCommand(group.command)) {
      continue;
    }
    out.push(group);
  }
  return out;
}

function stripOwnedFromCursorEvent(items: unknown[]): unknown[] {
  return items.filter((item) => !(isPlainObject(item) && isOwnedAlibaiCommand(item.command)));
}

function stripOwnedFromAntigravityEvent(entry: unknown): unknown | undefined {
  if (Array.isArray(entry)) {
    const kept = entry.filter(
      (item) => !(isPlainObject(item) && (item.name === "alibai-dashboard" || isOwnedAlibaiCommand(item.command))),
    );
    return kept.length > 0 ? kept : undefined;
  }
  if (isPlainObject(entry)) {
    const kept: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (k === "alibai-dashboard" || (isPlainObject(v) && isOwnedAlibaiCommand(v.command))) continue;
      kept[k] = v;
    }
    return Object.keys(kept).length > 0 ? kept : undefined;
  }
  return entry;
}

async function atomicWriteJsonPreservingMode(
  filePath: string,
  data: Record<string, unknown>,
  expectedVersion: string,
  targetMode: number,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.alibai-hook.tmp.${process.pid}.${Date.now()}`);
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: targetMode });
  try {
    // Explicitly chmod to override process umask (e.g. 022) and preserve 0600 exactly
    await chmod(tmp, targetMode);
  } catch {
    // Ignore on filesystems without POSIX chmod.
  }

  // Re-verify original file version immediately before atomic rename to prevent clobbering concurrent edits
  const latest = await readVersionedFile(filePath);
  if (latest.version !== expectedVersion) {
    await unlink(tmp).catch(() => {});
    throw new HookConfigError(
      409,
      "conflict",
      "설정 파일이 외부에서 변경되었습니다. 상태를 새로고침한 뒤 다시 시도해 주세요.",
    );
  }

  try {
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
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
    const ver = await readVersionedFile(configPath);
    let installed = false;
    let hasExistingThirdPartyHooks = false;
    let compatible = true;
    let compatibilityError: string | undefined;

    if (ver.exists) {
      try {
        const obj = parseAndValidateConfig(app, configPath, ver.raw);
        const hooksNode = isPlainObject(obj.hooks) ? obj.hooks : {};
        const check = inspectOwnedAndThirdParty(app, hooksNode);
        installed = check.installed;
        hasExistingThirdPartyHooks = check.hasThirdParty;
      } catch (err) {
        compatible = false;
        compatibilityError = err instanceof Error ? err.message : String(err);
      }
    }

    results.push({
      app,
      configPath,
      configExists: ver.exists,
      installed,
      hasExistingThirdPartyHooks,
      configVersion: ver.version,
      compatible,
      ...(compatibilityError ? { compatibilityError } : {}),
      note: HOOK_NOTES[app],
    });
  }
  return results;
}

/**
 * Safely merges ONLY Alibai-owned hook items into an app's hook config,
 * preserving sibling commands in mixed groups and preserving original POSIX file mode.
 * NEVER invoked automatically during startup; only called on explicit user opt-in.
 */
export async function installOptInHook(app: HookAppId, options?: HookPathOptions): Promise<HookAppStatus> {
  const configPath = resolveHookConfigPath(app, options);
  const ver = await readVersionedFile(configPath);
  if (options?.expectedVersion !== undefined && options.expectedVersion !== ver.version) {
    throw new HookConfigError(
      409,
      "conflict",
      "설정 파일이 외부에서 변경되었습니다. 새로고침 후 다시 시도해 주세요.",
    );
  }

  const root = parseAndValidateConfig(app, configPath, ver.raw);
  const currentHooks: Record<string, unknown> = isPlainObject(root.hooks) ? { ...root.hooks } : {};
  const cmd = buildHookCommand(app, options?.commandPath ?? "alibai");

  if (app === "claude" || app === "codex") {
    const events =
      app === "claude"
        ? ["SessionStart", "PermissionRequest", "Notification", "SubagentStart", "SubagentStop", "Stop", "SessionEnd"]
        : ["SessionStart", "PermissionRequest", "SubagentStart", "SubagentStop", "Stop", "Interrupt"];
    for (const ev of events) {
      const existing = Array.isArray(currentHooks[ev]) ? (currentHooks[ev] as unknown[]) : [];
      const cleaned = stripOwnedFromClaudeOrCodexEvent(existing);
      cleaned.push({ matcher: "", hooks: [{ type: "command", command: cmd }] });
      currentHooks[ev] = cleaned;
    }
    root.hooks = currentHooks;
  } else if (app === "cursor") {
    if (typeof root.version !== "number") root.version = 1;
    for (const ev of ["sessionStart", "sessionEnd", "preToolUse", "postToolUseFailure", "subagentStart", "subagentStop", "stop"]) {
      const existing = Array.isArray(currentHooks[ev]) ? (currentHooks[ev] as unknown[]) : [];
      const cleaned = stripOwnedFromCursorEvent(existing);
      cleaned.push({ command: cmd });
      currentHooks[ev] = cleaned;
    }
    root.hooks = currentHooks;
  } else if (app === "antigravity") {
    for (const ev of ["SessionStart", "PreToolUse", "PostToolUse", "Stop"]) {
      const existing = currentHooks[ev];
      if (Array.isArray(existing)) {
        const cleaned = stripOwnedFromAntigravityEvent(existing);
        const arr = Array.isArray(cleaned) ? cleaned : [];
        arr.push({ name: "alibai-dashboard", command: cmd });
        currentHooks[ev] = arr;
      } else if (isPlainObject(existing)) {
        const cleaned = stripOwnedFromAntigravityEvent(existing);
        const obj = isPlainObject(cleaned) ? cleaned : {};
        currentHooks[ev] = { ...obj, "alibai-dashboard": { command: cmd } };
      } else {
        currentHooks[ev] = { "alibai-dashboard": { command: cmd } };
      }
    }
    root.hooks = currentHooks;
  }

  await atomicWriteJsonPreservingMode(configPath, root, ver.version, ver.exists ? ver.mode : 0o600);
  const all = await inspectOptInHooks(options);
  return all.find((item) => item.app === app)!;
}

export async function uninstallOptInHook(app: HookAppId, options?: HookPathOptions): Promise<HookAppStatus> {
  const configPath = resolveHookConfigPath(app, options);
  const ver = await readVersionedFile(configPath);
  if (options?.expectedVersion !== undefined && options.expectedVersion !== ver.version) {
    throw new HookConfigError(
      409,
      "conflict",
      "설정 파일이 외부에서 변경되었습니다. 새로고침 후 다시 시도해 주세요.",
    );
  }

  if (ver.exists) {
    const root = parseAndValidateConfig(app, configPath, ver.raw);
    if (isPlainObject(root.hooks)) {
      const nextHooks: Record<string, unknown> = {};
      for (const [ev, value] of Object.entries(root.hooks)) {
        if (app === "claude" || app === "codex") {
          const cleaned = Array.isArray(value) ? stripOwnedFromClaudeOrCodexEvent(value) : value;
          if (!Array.isArray(cleaned) || cleaned.length > 0) nextHooks[ev] = cleaned;
        } else if (app === "cursor") {
          const cleaned = Array.isArray(value) ? stripOwnedFromCursorEvent(value) : value;
          if (!Array.isArray(cleaned) || cleaned.length > 0) nextHooks[ev] = cleaned;
        } else if (app === "antigravity") {
          const cleaned = stripOwnedFromAntigravityEvent(value);
          if (cleaned !== undefined) nextHooks[ev] = cleaned;
        }
      }
      root.hooks = nextHooks;
      await atomicWriteJsonPreservingMode(configPath, root, ver.version, ver.mode);
    }
  } else if (existsSync(configPath)) {
    throw new HookConfigError(409, "conflict", "설정 파일이 외부에서 생성되었습니다.");
  }

  const all = await inspectOptInHooks(options);
  return all.find((item) => item.app === app)!;
}

export function isHookAppId(value: unknown): value is HookAppId {
  return value === "claude" || value === "codex" || value === "cursor" || value === "antigravity";
}
