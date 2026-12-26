import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type HookAppId = "claude" | "codex" | "cursor" | "antigravity";

export type ReadOnlyProviderId = "orca" | HookAppId;

export type ReadOnlyProviderInfo = {
  app: ReadOnlyProviderId;
  label: string;
  readMode: "ro";
  detected: boolean;
  summary: string;
  limitation: string;
};

type InspectOptions = {
  homeDir?: string;
};

function resolveHome(options?: InspectOptions): string {
  return options?.homeDir ?? homedir();
}

export function resolveHookConfigPath(app: HookAppId, options?: InspectOptions): string {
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

/**
 * Pure read-only inspection of local dashboard providers and their explicit
 * observability limits. Alibai Dashboard NEVER writes, merges, deletes, or
 * auto-cleans any third-party app or Orca configuration files.
 */
export function inspectDashboardReadOnlyStatus(options?: InspectOptions): ReadOnlyProviderInfo[] {
  const home = resolveHome(options);
  const orcaDir = join(home, "Library", "Application Support", "orca");
  const claudeDir = join(home, ".claude");
  const codexDir = join(home, ".codex");
  const agyDirs = [
    join(home, ".gemini", "antigravity"),
    join(home, ".gemini", "antigravity-cli"),
  ];
  const cursorDir = join(home, "Library", "Application Support", "Cursor");

  return [
    {
      app: "orca",
      label: "Orca",
      readMode: "ro",
      detected: existsSync(orcaDir),
      summary: "로컬 DB 및 공식 읽기 전용 CLI로 Item·위임·워커 상태를 조회합니다.",
      limitation: "터미널 핸들이 없는 워커는 Orca 앱 열기 범위(app_only)로만 이동합니다.",
    },
    {
      app: "claude",
      label: "Claude Code / Desktop",
      readMode: "ro",
      detected: existsSync(claudeDir),
      summary: "세션 파일 및 JSONL 로그를 읽기 전용으로 확인해 질문·승인 대기를 감지합니다.",
      limitation: "Claude Desktop Cowork VM 세션은 메타 전용으로 내부 대화와 승인 대기를 직접 확인할 수 없습니다.",
    },
    {
      app: "codex",
      label: "Codex",
      readMode: "ro",
      detected: existsSync(codexDir),
      summary: "로컬 SQLite를 읽기 전용으로 조회해 턴 상태와 구조화된 질문을 확인합니다.",
      limitation: "실시간 권한 승인 대기(waitingOnApproval)는 읽기 전용 모드에서 확인할 수 없습니다.",
    },
    {
      app: "antigravity",
      label: "Antigravity",
      readMode: "ro",
      detected: agyDirs.some((d) => existsSync(d)),
      summary: "로컬 요약 DB와 트랜스크립트를 읽기 전용으로 확인해 ask_question 대기를 감지합니다.",
      limitation: "단독 run_command 권한 승인 대기는 읽기 전용 모드에서 실행 중과 구분할 수 없습니다.",
    },
    {
      app: "cursor",
      label: "Cursor",
      readMode: "ro",
      detected: existsSync(cursorDir) || existsSync(join(home, ".cursor")),
      summary: "로컬 DB를 인덱스 기반으로 읽기 전용 조회해 세션 목록을 표시합니다.",
      limitation: "결정 대기를 확인할 수 없음 (디스크에 승인 대기 신호가 기록되지 않습니다).",
    },
  ];
}

export function isHookAppId(value: unknown): value is HookAppId {
  return value === "claude" || value === "codex" || value === "cursor" || value === "antigravity";
}
