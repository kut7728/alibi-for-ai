import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { runId } from "./report";
import { sharedDataDir } from "./store";

export type DetectDesktopAppOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  isAppBundle?: (path: string) => boolean;
};

export type DesktopHandoffCheckOptions = DetectDesktopAppOptions & {
  browser?: boolean;
  port?: number;
  lang?: string;
};

export function isTruthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  return /^(?:1|true|yes|on)$/i.test(value.trim());
}

export function buildDeepLinkUrl(run?: string): string {
  if (run === undefined) return "alibai://";
  if (run.length !== 36 || !runId.test(run)) {
    throw new Error("--run must be a valid run ID.");
  }
  return `alibai://run/${run}`;
}

function defaultIsAppBundle(candidate: string): boolean {
  return existsSync(join(candidate, "Contents", "Info.plist"));
}

export function detectDesktopApp(options: DetectDesktopAppOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const env = options.env ?? process.env;
  if (isTruthyEnv(env.ALIBAI_NO_DESKTOP_APP)) return null;

  const checkBundle = options.isAppBundle ?? defaultIsAppBundle;
  if (env.ALIBAI_DESKTOP_APP_PATH !== undefined) {
    const explicit = env.ALIBAI_DESKTOP_APP_PATH.trim();
    if (!explicit) return null;
    const resolved = resolve(explicit);
    return checkBundle(resolved) ? resolved : null;
  }

  const home = options.homeDir ?? homedir();
  for (const candidate of ["/Applications/Alibai.app", join(home, "Applications", "Alibai.app")]) {
    if (checkBundle(candidate)) return candidate;
  }
  return null;
}

export function resolveDesktopAppForOpen(options: DesktopHandoffCheckOptions = {}): string | null {
  const env = options.env ?? process.env;
  // Validate ALIBAI_DATA_DIR first so invalid values fail consistently whether or not Alibai.app is installed.
  sharedDataDir(env);

  if (options.browser === true || options.port !== undefined || options.lang !== undefined) {
    return null;
  }

  // Skip handoff to a global GUI Alibai.app when storage is isolated via ALIBAI_DATA_DIR
  // or a non-default XDG_DATA_HOME, because a running desktop app reads the default user store.
  if (env.ALIBAI_DATA_DIR !== undefined) return null;

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;

  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg && isAbsolute(xdg) && resolve(xdg) !== resolve(join(homedir(), ".local", "share"))) {
    return null;
  }

  return detectDesktopApp({
    platform,
    env,
    homeDir: options.homeDir,
    isAppBundle: options.isAppBundle,
  });
}

export function launchDesktopDeepLink(deepLinkUrl: string): Promise<boolean> {
  return new Promise((resolveResult) => {
    const child = spawn("open", [deepLinkUrl], { stdio: "ignore", windowsHide: true });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolveResult(ok);
    };
    child.once("error", () => finish(false));
    child.once("exit", (code, signal) => finish(code === 0 && signal === null));
  });
}
