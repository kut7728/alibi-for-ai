#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { recordCapture } from "./capture";
import { isHookAppId } from "./dashboard/hooks";
import { appendHookEvent } from "./dashboard/storage";
import { recordMobileCapture, startMobileCapture } from "./mobile-capture";
import { formFactors } from "./device-state";
import { importDevices, listDevices, pickDevices, saveDevices } from "./devices-cli";
import { gitChanges, gitCommonDir, gitMetadata, gitProject, gitRoot, optionalGitRoot } from "./git";
import { legacyConfigPath } from "./presets";
import { prune, pruneFilters } from "./prune";
import { parseJson, runId, type Platform, type Result, type Step } from "./report";
import { importRuns } from "./runs-import";
import { dimensionsMatch, logicalViewport, matchesViewportDimensions, type ImageDimensions } from "./screenshot";
import { detectAgents, installSkill, resolveSkillPath, skillAgents } from "./skill";
import { RunStore, type InvalidRun } from "./store";
import { openViewer, serveViewer } from "./viewer";
import { checkStepDuplicateGuard, recordDesign, recordReference } from "./visual-evidence";

const { version: cliVersion } = require("../package.json") as { version: string };

const targetFlags = ["form-factor", "device", "os", "viewport"] as const;
const flagNames = {
  "run start": ["title", "platform", "agent", "base", "preset"],
  step: ["run", "action", "before", "after", "note", "result", "dpr", ...targetFlags],
  capture: ["run", "checkpoint", "side", "source", "entry", "viewport", "chromium", "replay", "session", "mobile"],
  "capture start": ["run", "platform", "side", "source", "device", "artifact", "app-id", "aapt"],
  design: ["run", "checkpoint", "frame", "figma", "app", ...targetFlags],
  reference: ["run", "checkpoint", "image", ...targetFlags],
  check: ["run", "target", "input", "before", "after", "expected", "error", "result", ...targetFlags],
  "run end": ["run", "verdict", "summary"],
  "runs import": ["from"],
  list: ["all"],
  prune: ["keep", "older-than", "all", "dry-run", "yes"],
  devices: ["preset"],
  "devices pick": [],
  "devices save": ["name", "target", "web-width", "default", "force"],
  "devices import": ["from"],
  open: ["lang", "run", "port", "browser"],
  serve: ["port", "no-browser", "lang"],
  "skill install": ["agent", "project", "force"],
  "skill path": [],
} as const;
const usage = `Usage
  alibai run start --title <title> [--platform <platform>] [--agent <name>] [--base <ref>] [--preset <name>]
  alibai step --action <action> [--before <file>] [--after <file>] [--note <text>] [--result <result>] [--run <id>]
              [--form-factor <factor>] [--device <name>] [--os <name version>] [--viewport <WxH or label>] [--dpr <number>]
  alibai capture --checkpoint <name> --side <base|final> --entry <tracked.html> --viewport <WxH>
                 --chromium <executable> [--source <worktree>] [--replay <selectors.json>] [--mobile] [--run <id>]
  alibai capture start --platform <ios|android> --side <base|final> --device <id> --app-id <id>
                       --artifact <app-or-apk> [--source <worktree>] [--aapt <executable>] [--run <id>]
  alibai capture --session <id> --checkpoint <name> [--run <id>]
  alibai design --checkpoint <name> --frame <file> [--figma <frame-url>] [--app <file>] [--run <id>]
  alibai reference --checkpoint <name> --image <file> [--run <id>]
  alibai check --target <target> --input <json> --before <json> [--after <json>]
               [--expected <json>] [--error <text>] [--result <result>] [--run <id>]
               [--form-factor <factor>] [--device <name>] [--os <name version>] [--viewport <WxH or label>]
  alibai run end --verdict <result> [--summary <text>] [--run <id>]
  alibai runs import [--from <dir>] [--json]
  alibai list [--all] [--json]
  alibai prune [--keep <n>] [--older-than <duration>] [--all] [--dry-run] [--yes] [--json]
  alibai devices [--preset <name>] [--json]
  alibai devices pick
  alibai devices save --name <name> [--target <id|name>]... [--web-width <px>]... [--default] [--force] [--json]
  alibai devices import [--from <path>] [--json]
  alibai open [--lang <en|ko|ja>] [--run <id>] [--port <port>] [--browser]
  alibai serve [--port <port>] [--no-browser] [--lang <en|ko|ja>] [--json]
  alibai skill install [--agent <${skillAgents.join("|")}>] [--project] [--force]
  alibai skill path
  alibai --version

Provide at least one PNG, JPG, JPEG, or WebP screenshot for step.
Provide --after for check unless recording --error. Results and verdicts are pass, fail, or info.
Install the bundled skill for detected agents, or pass --agent repeatedly or as a comma-separated list.
Use --project to install in the Git working tree and --force to replace an unrecognized skill.
Add --json to any command for machine-readable output.`;

const platforms: readonly Platform[] = ["flutter", "ios", "android", "web"];
const results: readonly Result[] = ["pass", "fail", "info"];
const options: ParseArgsOptionsConfig = {
  ...Object.fromEntries(Object.values(flagNames).flat().map((flag) => [flag, { type: "string" }])),
  agent: { type: "string", multiple: true },
  all: { type: "boolean" },
  project: { type: "boolean" },
  force: { type: "boolean" },
  default: { type: "boolean" },
  mobile: { type: "boolean" },
  "no-browser": { type: "boolean" },
  browser: { type: "boolean" },
  "dry-run": { type: "boolean" },
  yes: { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

function textFlag(value: string | undefined, flag: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error(`--${flag} requires a non-empty value.`);
  return trimmed;
}

function dprFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new Error("--dpr must be a positive number up to 8.");
  }
  const dpr = Number(trimmed);
  if (!Number.isFinite(dpr) || dpr <= 0 || dpr > 8) {
    throw new Error("--dpr must be a positive number up to 8.");
  }
  return dpr;
}

function portFlag(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) throw new Error("--port must be an integer between 0 and 65535.");
  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error("--port must be an integer between 0 and 65535.");
  }
  return port;
}

function choice<T extends string>(value: string | undefined, flag: string, allowed: readonly T[]): T {
  const selected = allowed.find((option) => option === value);
  if (!selected) throw new Error(`--${flag} must be one of ${allowed.join(", ")}.`);
  return selected;
}

const args = process.argv.slice(2);
const terminator = args.indexOf("--");
const trailing = terminator === -1 ? [] : args.slice(terminator + 1);
const { values, positionals, tokens } = parseArgs({
  args: terminator === -1 ? args : args.slice(0, terminator),
  options,
  strict: false,
  allowPositionals: true,
  tokens: true,
});
const json = values.json === true;

async function handleHookEventCommand(rawApp: string | undefined): Promise<void> {
  if (!isHookAppId(rawApp)) {
    throw new Error("Usage: alibai hook-event <claude|codex|cursor|antigravity>");
  }
  const chunks: Buffer[] = [];
  if (!process.stdin.isTTY) {
    let total = 0;
    for await (const chunk of process.stdin) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.length;
      if (total > 65_536) break;
      chunks.push(buf);
    }
  }
  let payload: Record<string, unknown> = {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore non-JSON stdin.
    }
  }
  const eventName = String(payload.hook_event_name ?? payload.event ?? payload.hookEventName ?? "unknown");
  const sessionId =
    (typeof payload.session_id === "string" && payload.session_id) ||
    (typeof payload.sessionId === "string" && payload.sessionId) ||
    (typeof payload.thread_id === "string" && payload.thread_id) ||
    undefined;
  const conversationId =
    (typeof payload.conversationId === "string" && payload.conversationId) ||
    (typeof payload.conversation_id === "string" && payload.conversation_id) ||
    undefined;
  const toolObj = (payload.toolCall ?? payload.tool) as Record<string, unknown> | undefined;
  const toolName =
    (typeof payload.tool_name === "string" && payload.tool_name) ||
    (typeof toolObj?.name === "string" && toolObj.name) ||
    undefined;
  const notificationType =
    typeof payload.notification_type === "string" && payload.notification_type.trim()
      ? payload.notification_type.trim()
      : undefined;
  const message =
    (typeof payload.message === "string" && payload.message.slice(0, 240)) ||
    notificationType ||
    undefined;
  await appendHookEvent({
    app: rawApp,
    event: eventName,
    ...(notificationType ? { notificationType } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
    ...(toolName ? { toolName } : {}),
    ...(message ? { message } : {}),
    ...(typeof payload.status === "string" ? { status: payload.status } : {}),
    receivedAt: new Date().toISOString(),
  });
}

async function main(): Promise<void> {
  if (positionals[0] === "hook-event") {
    await handleHookEventCommand(positionals[1]);
    return;
  }
  for (const flag of ["json", "help", "version"]) {
    if (typeof values[flag] === "string") throw new Error(`--${flag} does not take a value.`);
  }
  const optionNames = Object.keys(values).filter((flag) => flag !== "json" && flag !== "help" && flag !== "version");
  if (values.version === true && values.help !== true && positionals.length === 0 && trailing.length === 0 && optionNames.length === 0) {
    console.log(json ? JSON.stringify({ version: cliVersion }) : cliVersion);
    return;
  }
  if (values.help === true || (positionals.length === 0 && trailing.length === 0 && optionNames.length === 0)) {
    console.log(json ? JSON.stringify({ usage }) : usage);
    return;
  }

  const [first, second] = positionals;
  const grouped = first === "run" || first === "runs" || first === "skill" || (first === "capture" && second === "start") ||
    (first === "devices" && (second === "pick" || second === "save" || second === "import"));
  const command = grouped ? `${first} ${second ?? ""}` : first;
  if (!command || !Object.hasOwn(flagNames, command)) {
    throw new Error(`Unknown command "${command?.trim()}". See alibai --help.`);
  }
  const allowed: readonly string[] = flagNames[command as keyof typeof flagNames];
  const agentValues = Array.isArray(values.agent) ? values.agent : undefined;
  const runAgent = agentValues?.at(-1);
  for (const flag of optionNames) {
    if (!allowed.includes(flag)) throw new Error(`Unknown option '--${flag}'.`);
    if (flag === "agent" && command === "skill install") continue;
    if (options[flag]?.type === "boolean") {
      if (values[flag] !== true) throw new Error(`--${flag} does not take a value.`);
    } else if (typeof (flag === "agent" ? runAgent : values[flag]) !== "string") {
      throw new Error(`--${flag} requires a value.`);
    }
  }
  const unexpected = positionals[grouped ? 2 : 1] ?? trailing[0];
  if (unexpected !== undefined) throw new Error(`Unexpected argument "${unexpected}".`);
  if (command === "skill path") {
    const resolvedSkillPath = resolveSkillPath();
    console.log(json ? JSON.stringify({ path: resolvedSkillPath }) : resolvedSkillPath);
    return;
  }
  if (command === "skill install") {
    const agents = agentValues?.flatMap((value) => {
      if (typeof value !== "string") throw new Error("--agent requires a value.");
      return value.split(",").map((name) => choice(name.trim(), "agent", skillAgents));
    }) ?? detectAgents();
    const root = values.project === true ? gitRoot() : undefined;
    const fallback = agents.length === 0;
    const { installed, failed, warnings } = installSkill(root, fallback ? ["codex"] : agents, values.force === true);
    if (fallback) console.error("No supported agent detected. Using the shared .agents skill directory.");
    for (const warning of warnings) console.error(`alibai: ${warning}`);
    if (json) {
      console.log(JSON.stringify({
        installed,
        ...(failed.length ? { failed } : {}),
        ...(warnings.length ? { warnings } : {}),
      }));
    } else {
      for (const { agent, path, status } of installed) console.log(`${agent}\t${path}\t${status}`);
      for (const { agent, path, error } of failed) console.error(`${agent}\t${path}\tfailed\t${error}`);
    }
    if (failed.length) process.exitCode = 1;
    return;
  }
  const flags = values as Record<string, string | undefined>;
  const evidenceTarget = () => ({
    formFactor: flags["form-factor"] === undefined ? undefined : choice(flags["form-factor"], "form-factor", formFactors),
    device: flags.device === undefined ? undefined : textFlag(flags.device, "device"),
    os: flags.os === undefined ? undefined : textFlag(flags.os, "os"),
    viewport: flags.viewport === undefined ? undefined : textFlag(flags.viewport, "viewport"),
  });
  const warnInvalid = (invalidRuns: InvalidRun[]) => {
    for (const { path, error } of invalidRuns) console.error(`alibai: Skipping invalid run at ${path} (${error}).`);
  };
  if (command === "open") {
    const lang = flags.lang === undefined ? undefined : choice(flags.lang, "lang", ["en", "ko", "ja"]);
    const run = flags.run === undefined ? undefined : textFlag(flags.run, "run");
    if (run !== undefined && (run.length !== 36 || !runId.test(run))) {
      throw new Error("--run must be a valid run ID.");
    }
    const port = portFlag(flags.port);
    await openViewer(optionalGitRoot(), {
      json,
      lang,
      run,
      port,
      browser: values.browser === true,
    });
    return;
  }
  if (command === "serve") {
    const lang = flags.lang === undefined ? undefined : choice(flags.lang, "lang", ["en", "ko", "ja"]);
    const port = portFlag(flags.port);
    await serveViewer(optionalGitRoot(), { port, json, lang });
    return;
  }
  if (command === "list") {
    const store = new RunStore();
    const repoRoot = optionalGitRoot();
    const commonDir = values.all === true || !repoRoot ? undefined : gitCommonDir(repoRoot);
    const { runs: stored, invalidRuns } = await store.list();
    const scoped = commonDir === undefined ? stored : stored.filter(({ run }) => run.project?.commonDir === commonDir);
    const runs = scoped.map(({ path, run }) => ({
      id: run.id,
      path,
      title: run.title,
      createdAt: run.createdAt,
      platform: run.platform,
      verdict: run.verdict ?? null,
      ...(run.project ? { project: run.project } : {}),
    }));
    if (json) console.log(JSON.stringify({ runs, invalidRuns }));
    else {
      warnInvalid(invalidRuns);
      if (runs.length === 0) console.log("No runs recorded.");
      else for (const run of runs) console.log(`${run.id}\t${run.verdict ?? "open"}\t${run.title}\t${run.path}`);
    }
    return;
  }
  if (command === "prune") {
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== "option" || !allowed.includes(token.name)) continue;
      if (seen.has(token.name)) throw new Error(`--${token.name} can only be specified once.`);
      seen.add(token.name);
    }
    const filters = pruneFilters(flags.keep, flags["older-than"]);
    const store = new RunStore();
    const repoRoot = optionalGitRoot();
    const commonDir = values.all === true || !repoRoot ? undefined : gitCommonDir(repoRoot);
    await prune(store, filters,
      { dryRun: values["dry-run"] === true, yes: values.yes === true, json, commonDir });
    return;
  }
  if (command === "runs import") {
    let fromCount = 0;
    for (const token of tokens) {
      if (token.kind === "option" && token.name === "from") {
        if (++fromCount > 1) throw new Error("--from can only be specified once.");
      }
    }
    const result = await importRuns({ from: flags.from === undefined ? undefined : textFlag(flags.from, "from") });
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      for (const { path, error } of result.invalid) {
        console.error(`alibai: Skipping invalid run at ${path} (${error}).`);
      }
      if (result.imported.length) {
        for (const entry of result.imported) console.log(`${entry.id}\timported\t${entry.path}`);
        const skippedNote = result.skipped.length ? ` (${result.skipped.length} duplicate(s) skipped)` : "";
        console.log(`Imported ${result.imported.length} run(s) into ${result.target}${skippedNote}. Original files preserved.`);
      } else if (result.skipped.length) {
        console.log(`All ${result.skipped.length} run(s) already exist in ${result.target}. No changes written.`);
      } else if (!result.invalid.length) {
        console.log("No runs found to import.");
      }
    }
    if (result.invalid.length) process.exitCode = 1;
    return;
  }
  if (command === "devices") {
    await listDevices(optionalGitRoot(), flags.preset === undefined ? undefined : textFlag(flags.preset, "preset"), json);
    return;
  }
  if (command === "devices pick") {
    await pickDevices(optionalGitRoot(), json);
    return;
  }
  if (command === "devices save") {
    const targets: string[] = [];
    const widths: string[] = [];
    const singular = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      if (token.name === "target" || token.name === "web-width") {
        if (!token.inlineValue && token.value?.startsWith("--")) throw new Error(`--${token.name} requires a value.`);
        (token.name === "target" ? targets : widths).push(textFlag(token.value, token.name));
      } else if (allowed.includes(token.name)) {
        if (singular.has(token.name)) throw new Error(`--${token.name} can only be specified once.`);
        singular.add(token.name);
      }
    }
    await saveDevices(optionalGitRoot(), textFlag(flags.name, "name"), targets, widths, values.default === true, values.force === true, json);
    return;
  }
  if (command === "devices import") {
    let fromCount = 0;
    for (const token of tokens) {
      if (token.kind === "option" && token.name === "from") {
        if (++fromCount > 1) throw new Error("--from can only be specified once.");
      }
    }
    let sourcePath: string;
    if (flags.from !== undefined) {
      sourcePath = resolve(textFlag(flags.from, "from"));
    } else {
      const repoRoot = optionalGitRoot();
      if (!repoRoot) throw new Error("Run alibai devices import from a Git working tree or pass --from <path>.");
      sourcePath = legacyConfigPath(repoRoot);
    }
    await importDevices(sourcePath, json);
    return;
  }
  const root = gitRoot();
  const currentWorktree = realpathSync(resolve(root));
  const store = new RunStore();
  const printMutation = ({ path, run }: { path: string; run: { id: string } }) => {
    console.log(json ? JSON.stringify({ id: run.id, path }) : `${run.id}\t${path}`);
  };
  const selectRun = async () => {
    if (flags.run !== undefined) return flags.run;
    const { runs, invalidRuns } = await store.list();
    warnInvalid(invalidRuns);
    const selected = runs.find(({ run }) => run.verdict === undefined && run.project?.worktree === currentWorktree);
    if (!selected) throw new Error("No open run. Start one with alibai run start.");
    return selected.run.id;
  };

  switch (command) {
    case "run start": {
      const title = textFlag(flags.title, "title");
      const platform = choice(flags.platform ?? "web", "platform", platforms);
      const agent = typeof runAgent === "string" ? textFlag(runAgent, "agent") : undefined;
      const base = flags.base === undefined ? undefined : textFlag(flags.base, "base");
      const preset = flags.preset === undefined ? undefined : textFlag(flags.preset, "preset");
      printMutation(await store.start({
        formatVersion: 2,
        id: randomUUID(),
        title,
        createdAt: new Date().toISOString(),
        platform,
        project: gitProject(root),
        git: gitMetadata(root, base),
        agent,
        preset,
        steps: [],
        checks: [],
      }));
      break;
    }
    case "step": {
      const action = textFlag(flags.action, "action");
      const result = choice(flags.result ?? "info", "result", results);
      const target = evidenceTarget();
      const { viewport } = target;
      const dpr = dprFlag(flags.dpr);
      if (flags.before === undefined && flags.after === undefined) {
        throw new Error("Provide at least one screenshot with --before or --after.");
      }
      for (const source of [flags.before, flags.after]) {
        if (source !== undefined && !/^\.(?:png|jpe?g|webp)$/i.test(extname(source))) {
          throw new Error(`Screenshot must use a PNG, JPG, JPEG, or WebP extension: ${source}`);
        }
      }
      let inferredWebWarning: string | undefined;
      let duplicateWarning: string | undefined;
      const saved = await store.mutate(await selectRun(), async (run, screenshot, screenshotDigest) => {
        const step: Step = {
          id: randomUUID(), order: run.steps.length + 1, action, createdAt: new Date().toISOString(),
          note: flags.note ?? "", result, ...target,
        };
        let beforeDimensions: ImageDimensions | undefined;
        let afterDimensions: ImageDimensions | undefined;
        let afterDigest: string | undefined;
        if (flags.before !== undefined) {
          const before = await screenshot(flags.before, `${step.id}-before`, true);
          step.before = before.path;
          beforeDimensions = before.dimensions;
        }
        if (flags.after !== undefined) {
          const after = await screenshot(flags.after, `${step.id}-after`, true);
          step.after = after.path;
          afterDimensions = after.dimensions;
          afterDigest = after.sha256;
        }
        if (beforeDimensions && afterDimensions && !dimensionsMatch(beforeDimensions, afterDimensions, viewport, dpr)) {
          throw new Error(
            `Screenshot dimensions do not match: --before is ${beforeDimensions.width}x${beforeDimensions.height}px ` +
            `and --after is ${afterDimensions.width}x${afterDimensions.height}px. Capture both sides at the same logical viewport.`,
          );
        }
        if (viewport !== undefined) {
          for (const [side, dims] of [["before", beforeDimensions], ["after", afterDimensions]] as const) {
            if (dims && !matchesViewportDimensions(dims, viewport, dpr)) {
              const dprNote = dpr !== undefined
                ? ` at --dpr ${dpr}`
                : dims.dpr !== undefined ? ` at ${dims.dpr}x (from PNG pHYs)` : "";
              throw new Error(
                `Screenshot --${side} is ${dims.width}x${dims.height}px, which does not match --viewport ${viewport}${dprNote}. ` +
                `Verify the capture viewport (use CDP emulation instead of --window-size on macOS) or pass the matching --viewport.`,
              );
            }
          }
        } else {
          const primary = beforeDimensions && afterDimensions
            ? (afterDimensions.dpr !== undefined ? afterDimensions
              : beforeDimensions.dpr !== undefined ? beforeDimensions
              : afterDimensions.width <= beforeDimensions.width ? afterDimensions : beforeDimensions)
            : (afterDimensions ?? beforeDimensions);
          if (primary) {
            const inferred = logicalViewport(primary, dpr);
            step.viewport = inferred.viewport;
            if (run.platform === "web" && dpr === undefined && !inferred.scaled) {
              inferredWebWarning = `alibai: Inferred --viewport ${step.viewport} from physical image pixels. ` +
                `For Retina/HiDPI web captures, pass explicit CSS --viewport (for example --viewport 375x812) or --dpr.`;
            }
          }
        }
        const guard = await checkStepDuplicateGuard(run, {
          action: step.action,
          target: { formFactor: step.formFactor, device: step.device, os: step.os, viewport: step.viewport },
          afterDigest,
          hasBefore: flags.before !== undefined,
        }, screenshotDigest);
        if (guard.action === "reject") throw new Error(guard.message);
        if (guard.action === "warn") duplicateWarning = guard.message;
        run.steps.push(step);
      });
      if (inferredWebWarning) console.error(inferredWebWarning);
      if (duplicateWarning) console.error(duplicateWarning);
      printMutation(saved);
      break;
    }
    case "capture start": {
      const platform = choice(flags.platform, "platform", ["ios", "android"]);
      const session = await startMobileCapture(store, await selectRun(), root, {
        adapter: platform === "ios" ? "ios-simulator" : "android-emulator",
        appId: textFlag(flags["app-id"], "app-id"), device: textFlag(flags.device, "device"),
        artifact: textFlag(flags.artifact, "artifact"), aapt: flags.aapt, source: flags.source,
        side: choice(flags.side, "side", ["base", "final"]),
      });
      console.log(json ? JSON.stringify(session) : session.session);
      break;
    }
    case "capture": {
      if (flags.session !== undefined) {
        if (optionNames.some((flag) => !["session", "run", "checkpoint"].includes(flag))) {
          throw new Error("A mobile capture uses only --session, --checkpoint and the optional --run.");
        }
        printMutation(await recordMobileCapture(store, await selectRun(), root, textFlag(flags.session, "session"), textFlag(flags.checkpoint, "checkpoint")));
        break;
      }
      printMutation(await recordCapture(store, await selectRun(), root, {
        checkpoint: textFlag(flags.checkpoint, "checkpoint"),
        side: choice(flags.side, "side", ["base", "final"]),
        source: flags.source,
        entry: textFlag(flags.entry, "entry"),
        viewport: textFlag(flags.viewport, "viewport"),
        chromium: textFlag(flags.chromium, "chromium"),
        replay: flags.replay,
        mobile: values.mobile === true,
      }));
      break;
    }
    case "design": {
      const saved = await recordDesign(store, await selectRun(), textFlag(flags.checkpoint, "checkpoint"), evidenceTarget(), {
        frame: textFlag(flags.frame, "frame"), figma: flags.figma, app: flags.app,
      });
      if (saved.warning) console.error(saved.warning);
      printMutation(saved);
      break;
    }
    case "reference": {
      const saved = await recordReference(store, await selectRun(), textFlag(flags.checkpoint, "checkpoint"),
        evidenceTarget(), textFlag(flags.image, "image"));
      if (saved.warning) console.error(saved.warning);
      printMutation(saved);
      break;
    }
    case "check": {
      const target = textFlag(flags.target, "target");
      const testTarget = evidenceTarget();
      const input = parseJson(textFlag(flags.input, "input"), "--input");
      const before = parseJson(textFlag(flags.before, "before"), "--before");
      const expected = flags.expected === undefined ? undefined : parseJson(flags.expected, "--expected");
      const error = flags.error === undefined ? undefined : textFlag(flags.error, "error");
      if (flags.after === undefined && error === undefined) {
        throw new Error("Provide --after with a JSON value or --error for an exception.");
      }
      const outcome = flags.after === undefined && error !== undefined
        ? { error }
        : { after: parseJson(textFlag(flags.after, "after"), "--after"), error };
      const result = choice(flags.result ?? "info", "result", results);
      printMutation(await store.mutate(await selectRun(), async (run) => {
        run.checks.push({ id: randomUUID(), target, createdAt: new Date().toISOString(), input, before, expected, result, ...outcome, ...testTarget });
      }));
      break;
    }
    case "run end": {
      const verdict = choice(flags.verdict, "verdict", results);
      const summary = flags.summary ?? `Verdict recorded as ${verdict}.`;
      if (!summary.trim() || /[\r\n\u2028\u2029]/u.test(summary)) {
        throw new Error("--summary requires one non-empty line.");
      }
      printMutation(await store.mutate(await selectRun(), async (run) => {
        run.verdict = verdict;
        run.summary = summary.trim();
        run.endedAt = new Date().toISOString();
        run.git.endChanges = gitChanges(root).changes;
      }));
      break;
    }
  }
}

main().catch((error: Error) => {
  console.error(json ? JSON.stringify({ error: error.message }) : `alibai: ${error.message}`);
  process.exitCode = 1;
});
