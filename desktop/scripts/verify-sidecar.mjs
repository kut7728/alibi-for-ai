#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, "..");
const repoRoot = resolve(desktopDir, "..");
const tauriDir = join(desktopDir, "src-tauri");

function hostTargetTriple() {
  if (process.platform === "darwin" && process.arch === "arm64") return "aarch64-apple-darwin";
  if (process.platform === "darwin" && process.arch === "x64") return "x86_64-apple-darwin";
  if (process.platform === "linux" && process.arch === "x64") return "x86_64-unknown-linux-gnu";
  if (process.platform === "linux" && process.arch === "arm64") return "aarch64-unknown-linux-gnu";
  if (process.platform === "win32" && process.arch === "x64") return "x86_64-pc-windows-msvc";
  return "";
}

function parseCliArgs(argv) {
  let bin = process.env.ALIBAI_SIDECAR_BIN || "";
  let assetsDir = process.env.ALIBAI_ASSETS_DIR || "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--bin" && argv[i + 1]) {
      bin = argv[++i];
    } else if (argv[i] === "--assets" && argv[i + 1]) {
      assetsDir = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return { bin, assetsDir };
}

function resolveSidecarBin(explicitBin) {
  if (explicitBin) {
    const candidate = resolve(explicitBin);
    if (!existsSync(candidate)) throw new Error(`Sidecar binary not found: ${candidate}`);
    return candidate;
  }
  const binariesDir = join(tauriDir, "binaries");
  const triple = hostTargetTriple();
  const ext = process.platform === "win32" ? ".exe" : "";
  if (triple) {
    const expected = join(binariesDir, `alibai-sidecar-${triple}${ext}`);
    if (existsSync(expected)) return expected;
  }
  if (existsSync(binariesDir)) {
    const matches = readdirSync(binariesDir).filter((name) => name.startsWith("alibai-sidecar-"));
    if (matches.length === 1) return join(binariesDir, matches[0]);
  }
  throw new Error(
    `Could not locate built sidecar in ${binariesDir}. Run ./desktop/scripts/build-sidecar.sh first.`,
  );
}

const proofViewerAssets = [
  ["/tokens.css", "tokens.css", "text/css; charset=utf-8"],
  ["/symbol.svg", "symbol.svg", "image/svg+xml"],
  ["/favicon.svg", "favicon.svg", "image/svg+xml"],
  ["/favicon.ico", "favicon.ico", "image/x-icon"],
  ["/favicon-16x16.png", "favicon-16x16.png", "image/png"],
  ["/favicon-32x32.png", "favicon-32x32.png", "image/png"],
  ["/apple-touch-icon.png", "apple-touch-icon.png", "image/png"],
  ["/agent-claude.png", "agent-claude.png", "image/png"],
  ["/agent-codex.png", "agent-codex.png", "image/png"],
  ["/agent-cursor.svg", "agent-cursor.svg", "image/svg+xml"],
  ["/agent-antigravity.svg", "agent-antigravity.svg", "image/svg+xml"],
  ["/agent-opencode.png", "agent-opencode.png", "image/png"],
  ["/agent-copilot.svg", "agent-copilot.svg", "image/svg+xml"],
  ["/agent-gemini.png", "agent-gemini.png", "image/png"],
  ["/agent-cline.png", "agent-cline.png", "image/png"],
  ["/agent-kiro.svg", "agent-kiro.svg", "image/svg+xml"],
  ["/agent-pi.svg", "agent-pi.svg", "image/svg+xml"],
  ["/agent-grok.png", "agent-grok.png", "image/png"],
  ["/agent-kimi.png", "agent-kimi.png", "image/png"],
  ["/agent-hermes.png", "agent-hermes.png", "image/png"],
  ["/agent-qwen.png", "agent-qwen.png", "image/png"],
  ["/agent-dsh.png", "agent-dsh.png", "image/png"],
  ["/agent-muse.png", "agent-muse.png", "image/png"],
];

function resolveAssetsDir(explicitAssets) {
  const dir = resolve(explicitAssets || join(tauriDir, "resources"));
  const missing = [
    join("viewer", "index.html"),
    ...proofViewerAssets.map(([, file]) => join("viewer", file)),
    join("browser", "grouped-evidence.js"),
    join("skills", "alibai", "SKILL.md"),
  ].filter((rel) => !existsSync(join(dir, rel)));
  if (missing.length > 0) {
    throw new Error(
      `Staged viewer/browser/skill assets missing under ${dir}: ${missing.join(", ")}. Run ./desktop/scripts/build-sidecar.sh first.`,
    );
  }
  return dir;
}

function buildIsolatedEnv(baseEnv, { homeDir, localAppData, appData, dataDir, configDir, assetsDir, sessionToken }) {
  const env = {
    ...baseEnv,
    HOME: homeDir,
    ALIBAI_DATA_DIR: dataDir,
    ALIBAI_CONFIG_DIR: configDir,
  };
  if (process.platform === "win32") {
    env.USERPROFILE = homeDir;
    env.LOCALAPPDATA = localAppData;
    env.APPDATA = appData;
  }
  if (assetsDir) {
    env.ALIBAI_ASSETS_DIR = resolve(assetsDir);
  } else {
    delete env.ALIBAI_ASSETS_DIR;
  }
  if (sessionToken) {
    env.ALIBAI_DESKTOP_SESSION_TOKEN = sessionToken;
  }
  return env;
}

function runCli(command, args, { cwd, env }) {
  const isWindowsCmd = process.platform === "win32" && /\.cmd$/i.test(command);
  const execBin = isWindowsCmd ? process.env.ComSpec || "cmd.exe" : command;
  const execArgs = isWindowsCmd ? ["/d", "/s", "/c", command, ...args] : args;
  return execFileSync(execBin, execArgs, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

async function verifySymlinkedCli(sidecarBin, { tempRoot, samplePath, sample, pkgVersion, explicitAssets }) {
  const binDir = join(tempRoot, "bin");
  const cliHomeDir = join(tempRoot, "cli-home");
  const cliLocalAppData = join(tempRoot, "cli-local-app-data");
  const cliAppData = join(tempRoot, "cli-app-data");
  const cliRepo = join(tempRoot, "cli-repo");
  const cliDataDir = join(tempRoot, "cli-data");
  const cliConfigDir = join(tempRoot, "cli-config");
  const legacyDir = join(tempRoot, "legacy-runs");
  await Promise.all([
    mkdir(binDir, { recursive: true }),
    mkdir(cliHomeDir, { recursive: true }),
    mkdir(cliLocalAppData, { recursive: true }),
    mkdir(cliAppData, { recursive: true }),
    mkdir(cliRepo, { recursive: true }),
    mkdir(cliDataDir, { recursive: true }),
    mkdir(cliConfigDir, { recursive: true }),
    mkdir(legacyDir, { recursive: true }),
  ]);

  const symlinkPath = join(binDir, process.platform === "win32" ? "alibai.exe" : "alibai");
  let cliEntrypoint = symlinkPath;
  let serveEntrypoint = symlinkPath;
  try {
    await symlink(sidecarBin, symlinkPath);
  } catch (error) {
    if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) {
      // Standard non-admin Windows without Developer Mode cannot create file symlinks.
      // Verify CLI invocation via a .cmd shim and direct sidecar spawn for stdin-EOF shutdown.
      const shimPath = join(binDir, "alibai.cmd");
      const escapedSidecar = sidecarBin.replaceAll('"', '""');
      await writeFile(shimPath, `@echo off\r\n"${escapedSidecar}" %*\r\n`, "utf8");
      cliEntrypoint = shimPath;
      serveEntrypoint = sidecarBin;
    } else {
      throw error;
    }
  }

  // Build an environment explicitly WITHOUT ALIBAI_ASSETS_DIR unless the caller passed --assets.
  const cliEnv = buildIsolatedEnv(process.env, {
    homeDir: cliHomeDir,
    localAppData: cliLocalAppData,
    appData: cliAppData,
    dataDir: cliDataDir,
    configDir: cliConfigDir,
    assetsDir: explicitAssets,
  });

  // Initialize a minimal git repo for run start / check / run end / skill install --project.
  runCli("git", ["init", "-q"], { cwd: cliRepo, env: cliEnv });
  runCli("git", ["config", "user.name", "Alibai Test"], { cwd: cliRepo, env: cliEnv });
  runCli("git", ["config", "user.email", "alibai@example.com"], { cwd: cliRepo, env: cliEnv });
  await writeFile(join(cliRepo, "README.md"), "sidecar cli test\n", "utf8");
  runCli("git", ["add", "README.md"], { cwd: cliRepo, env: cliEnv });
  runCli("git", ["commit", "-q", "-m", "initial"], { cwd: cliRepo, env: cliEnv });

  // 1. --version & --help
  assert.equal(runCli(cliEntrypoint, ["--version"], { cwd: cliRepo, env: cliEnv }).trim(), pkgVersion);
  const versionJson = JSON.parse(runCli(cliEntrypoint, ["--version", "--json"], { cwd: cliRepo, env: cliEnv }));
  assert.equal(versionJson.version, pkgVersion);
  assert.match(runCli(cliEntrypoint, ["--help"], { cwd: cliRepo, env: cliEnv }), /^Usage/);

  // 2. skill path & skill install --agent antigravity --project
  const skillFile = runCli(cliEntrypoint, ["skill", "path"], { cwd: cliRepo, env: cliEnv }).trim();
  assert.ok(
    skillFile.endsWith(join("skills", "alibai", "SKILL.md")) && existsSync(skillFile),
    `Expected existing bundled SKILL.md, got: ${skillFile}`,
  );
  assert.ok(
    /[\\/](?:Resources|resources|lib[\\/](?:Alibai|alibai-desktop))[\\/]skills[\\/]alibai[\\/]SKILL\.md$/.test(skillFile),
    `Expected bundled resources SKILL.md (not repo checkout), got: ${skillFile}`,
  );
  const skillInstall = JSON.parse(
    runCli(cliEntrypoint, ["skill", "install", "--agent", "antigravity", "--project", "--json"], {
      cwd: cliRepo,
      env: cliEnv,
    }),
  );
  assert.equal(skillInstall.installed.length, 1);
  assert.equal(skillInstall.installed[0].status, "installed");
  assert.ok(existsSync(join(cliRepo, ".agents", "skills", "alibai", "SKILL.md")));

  // 3. devices --json
  const devices = JSON.parse(runCli(cliEntrypoint, ["devices", "--json"], { cwd: cliRepo, env: cliEnv }));
  assert.ok(Array.isArray(devices.targets));

  // 4. run start -> check -> run end -> list --json
  const started = JSON.parse(
    runCli(cliEntrypoint, ["run", "start", "--title", "Sidecar CLI check", "--platform", "web", "--json"], {
      cwd: cliRepo,
      env: cliEnv,
    }),
  );
  assert.ok(started.id && existsSync(started.path));

  runCli(
    cliEntrypoint,
    [
      "check",
      "--run",
      started.id,
      "--target",
      "sum(1, 2)",
      "--input",
      "[1,2]",
      "--before",
      "2",
      "--after",
      "3",
      "--expected",
      "3",
      "--result",
      "pass",
      "--json",
    ],
    { cwd: cliRepo, env: cliEnv },
  );

  runCli(
    cliEntrypoint,
    ["run", "end", "--run", started.id, "--verdict", "pass", "--summary", "All CLI checks passed", "--json"],
    { cwd: cliRepo, env: cliEnv },
  );

  const listed = JSON.parse(runCli(cliEntrypoint, ["list", "--json"], { cwd: cliRepo, env: cliEnv }));
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.runs[0].id, started.id);
  assert.equal(listed.runs[0].verdict, "pass");

  // 5. runs import --from <dir> --json
  await cp(samplePath, join(legacyDir, sample.id), { recursive: true });
  const imported = JSON.parse(
    runCli(cliEntrypoint, ["runs", "import", "--from", legacyDir, "--json"], { cwd: cliRepo, env: cliEnv }),
  );
  assert.equal(imported.imported.length, 1);
  assert.equal(imported.imported[0].id, sample.id);

  // 6. serve --port 0 --no-browser --json via symlink/direct sidecar WITHOUT ALIBAI_ASSETS_DIR
  let serveChild;
  let serveStderr = "";
  try {
    serveChild = spawn(serveEntrypoint, ["serve", "--port", "0", "--no-browser", "--json"], {
      cwd: cliRepo,
      env: cliEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    serveChild.stderr.setEncoding("utf8").on("data", (chunk) => {
      serveStderr += chunk;
    });
    const ready = JSON.parse(await readLine(serveChild.stdout));
    const [rootRes, browserRes, runsRes, plainSkillsGet, plainSkillsPost] = await Promise.all([
      fetch(`${ready.url}/`),
      fetch(`${ready.url}/grouped-evidence.js`),
      fetch(`${ready.url}/api/runs`),
      fetch(`${ready.url}/api/skills`),
      fetch(`${ready.url}/api/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: ready.url },
        body: JSON.stringify({ agents: ["claude"] }),
      }),
    ]);
    assert.equal(rootRes.status, 200);
    assert.equal(browserRes.status, 200);
    assert.equal(runsRes.status, 200);
    assert.equal(plainSkillsGet.status, 404, "Plain CLI serve must not expose /api/skills");
    assert.equal(plainSkillsPost.status, 404, "Plain CLI serve must not expose /api/skills/install");
    const runsBody = await runsRes.json();
    assert.equal(runsBody.totalCount, 2);

    serveChild.stdin.end();
    const [code, signal] = await waitForExit(serveChild, 5000);
    assert.equal(code, 0, `Expected symlink serve exit 0, got ${code}; stderr:\n${serveStderr}`);
    assert.equal(signal, null);
  } finally {
    if (serveChild && serveChild.exitCode === null) {
      serveChild.kill("SIGKILL");
      await once(serveChild, "exit").catch(() => {});
    }
  }
}

function readLine(stream, timeoutMs = 15000) {
  return new Promise((resolveLine, rejectLine) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      rejectLine(new Error(`Timed out waiting for sidecar ready JSON; received: ${JSON.stringify(buffer)}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        cleanup();
        resolveLine(buffer.slice(0, newline));
      }
    };
    const onEnd = () => {
      cleanup();
      rejectLine(new Error(`Sidecar stdout closed before emitting ready JSON; received: ${JSON.stringify(buffer)}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
    };
    stream.setEncoding("utf8");
    stream.on("data", onData);
    stream.on("end", onEnd);
  });
}

async function waitForExit(child, timeoutMs = 5000) {
  let timer;
  try {
    return await Promise.race([
      once(child, "exit"),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Sidecar did not exit within ${timeoutMs}ms after stdin EOF`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const { bin, assetsDir: explicitAssets } = parseCliArgs(process.argv.slice(2));
  const sidecarBin = resolveSidecarBin(bin);
  const assetsDir = resolveAssetsDir(explicitAssets);

  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const samplePath = join(repoRoot, "examples", "cart-rounding");
  const sample = JSON.parse(await readFile(join(samplePath, "run.json"), "utf8"));
  const exhibitId = sample.steps[0].id;

  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-sidecar-test-"));
  const homeDir = join(tempRoot, "home");
  const localAppDataDir = join(tempRoot, "local-app-data");
  const appDataDir = join(tempRoot, "app-data");
  const dataDir = join(tempRoot, "data");
  const configDir = join(tempRoot, "config");
  const runDir = join(dataDir, "runs", sample.id);

  let child;
  let stderr = "";
  try {
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await mkdir(localAppDataDir, { recursive: true });
    await mkdir(appDataDir, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await cp(samplePath, runDir, { recursive: true });

    const desktopSessionToken = randomBytes(32).toString("hex");
    child = spawn(sidecarBin, ["serve", "--port", "0", "--no-browser", "--json"], {
      cwd: tempRoot,
      env: buildIsolatedEnv(process.env, {
        homeDir,
        localAppData: localAppDataDir,
        appData: appDataDir,
        dataDir,
        configDir,
        assetsDir,
        sessionToken: desktopSessionToken,
      }),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });

    const readyLine = await readLine(child.stdout);
    const ready = JSON.parse(readyLine);
    assert.equal(typeof ready.port, "number");
    assert.ok(Number.isInteger(ready.port) && ready.port > 0 && ready.port <= 65535);
    assert.equal(ready.url, `http://127.0.0.1:${ready.port}`);
    const baseUrl = ready.url;

    // 1. Viewer HTML shell
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await rootRes.text(), /<main id="app"/);

    // 2. Staged static viewer & browser assets (loaded via ALIBAI_ASSETS_DIR)
    const staticChecks = [
      ["/viewer.js", /text\/javascript/],
      ["/desktop-ui.js", /text\/javascript/],
      ["/viewer.css", /text\/css/],
      ["/desktop-ui.css", /text\/css/],
      ["/tokens.css", /text\/css/],
      ["/grouped-evidence.js", /text\/javascript/],
      ["/device-state.js", /text\/javascript/],
    ];
    for (const [route, expectedType] of staticChecks) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      assert.match(res.headers.get("content-type") ?? "", expectedType, `Unexpected content-type for ${route}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.ok(bytes.length > 0, `Expected non-empty body for ${route}`);
    }

    // 2b. Official 05 Proof viewer brand assets (exact MIME type & byte match)
    for (const [route, file, expectedType] of proofViewerAssets) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      assert.equal(res.headers.get("content-type"), expectedType, `Unexpected content-type for ${route}`);
      const servedBytes = Buffer.from(await res.arrayBuffer());
      const sourceBytes = await readFile(join(repoRoot, "viewer", file));
      assert.ok(servedBytes.length > 0, `Expected non-empty body for ${route}`);
      assert.equal(
        Buffer.compare(servedBytes, sourceBytes),
        0,
        `Served bytes for ${route} did not match viewer/${file}`,
      );
    }

    // 3. GET /api/runs + ETag conditional 304
    const runsRes = await fetch(`${baseUrl}/api/runs`);
    assert.equal(runsRes.status, 200);
    const runsEtag = runsRes.headers.get("etag");
    assert.ok(runsEtag, "Expected ETag header on /api/runs");
    const runsBody = await runsRes.json();
    assert.equal(runsBody.totalCount, 1);
    assert.equal(runsBody.runs.length, 1);
    assert.equal(runsBody.runs[0].id, sample.id);
    assert.equal(runsBody.runs[0].title, sample.title);

    const runs304 = await fetch(`${baseUrl}/api/runs`, {
      headers: { "If-None-Match": runsEtag },
    });
    assert.equal(runs304.status, 304);

    // 4. Binary screenshot exhibit route
    const screenshotRes = await fetch(`${baseUrl}/screenshots/${sample.id}/phone-before.webp`);
    assert.equal(screenshotRes.status, 200);
    assert.equal(screenshotRes.headers.get("content-type"), "image/webp");
    assert.ok((await screenshotRes.arrayBuffer()).byteLength > 0);

    // 5. GET /api/usage
    const usageRes = await fetch(`${baseUrl}/api/usage`);
    assert.equal(usageRes.status, 200);
    const usageBody = await usageRes.json();
    assert.equal(usageBody.records, 1);
    assert.ok(usageBody.bytes > 0);

    // 5b. GET /api/skills & POST /api/skills/install (isolated temp HOME, desktop token + Origin guarded)
    assert.equal((await fetch(`${baseUrl}/api/skills`)).status, 403);
    assert.equal(
      (await fetch(`${baseUrl}/api/skills`, { headers: { "X-Alibai-Desktop-Token": "0".repeat(64) } })).status,
      403,
    );
    const skillsRes = await fetch(`${baseUrl}/api/skills`, {
      headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
    });
    assert.equal(skillsRes.status, 200);
    const skillsBody = await skillsRes.json();
    assert.equal(skillsBody.bundledVersion, pkg.version);
    const claudeBefore = skillsBody.agents.find((a) => a.id === "claude");
    assert.equal(claudeBefore?.detected, true);
    assert.equal(claudeBefore?.status, "not_installed");

    assert.equal(
      (await fetch(`${baseUrl}/api/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Alibai-Desktop-Token": desktopSessionToken },
        body: JSON.stringify({ agents: ["claude"] }),
      })).status,
      403,
      "Missing Origin header must be rejected on POST /api/skills/install",
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/skills/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://evil.example",
          "X-Alibai-Desktop-Token": desktopSessionToken,
        },
        body: JSON.stringify({ agents: ["claude"] }),
      })).status,
      403,
      "Cross-origin Origin header must be rejected on POST /api/skills/install",
    );

    const skillInstallRes = await fetch(`${baseUrl}/api/skills/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        "X-Alibai-Desktop-Token": desktopSessionToken,
      },
      body: JSON.stringify({ agents: ["claude"] }),
    });
    assert.equal(skillInstallRes.status, 200);
    const skillInstallBody = await skillInstallRes.json();
    assert.equal(skillInstallBody.installed.length, 1);
    assert.equal(skillInstallBody.failed.length, 0);
    assert.equal(
      skillInstallBody.snapshot.agents.find((a) => a.id === "claude")?.status,
      "up_to_date",
    );

    // 6. GET & POST /api/comments/:runId (add, verify persistence, edit, delete)
    const initialCommentsRes = await fetch(`${baseUrl}/api/comments/${sample.id}`);
    assert.equal(initialCommentsRes.status, 200);
    const initialComments = await initialCommentsRes.json();
    assert.equal(typeof initialComments, "object");
    assert.ok(Object.keys(initialComments).length >= 1);

    const commentId = randomUUID();
    const postComment = async (payload) =>
      fetch(`${baseUrl}/api/comments/${sample.id}/${exhibitId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: baseUrl,
        },
        body: JSON.stringify(payload),
      });

    const addRes = await postComment({
      id: commentId,
      action: "add",
      text: "Bun sidecar verification comment",
    });
    assert.equal(addRes.status, 200, `POST add comment failed: ${addRes.status}`);
    const addedThread = await addRes.json();
    assert.ok(Array.isArray(addedThread));
    assert.ok(addedThread.some((item) => item.id === commentId && item.text === "Bun sidecar verification comment"));

    const afterAddRes = await fetch(`${baseUrl}/api/comments/${sample.id}`);
    assert.equal(afterAddRes.status, 200);
    const afterAdd = await afterAddRes.json();
    assert.ok(afterAdd[exhibitId]?.some((item) => item.id === commentId));

    const editRes = await postComment({
      id: commentId,
      action: "edit",
      text: "Bun sidecar verification comment (edited)",
    });
    assert.equal(editRes.status, 200, `POST edit comment failed: ${editRes.status}`);
    const editedThread = await editRes.json();
    assert.ok(editedThread.some((item) => item.id === commentId && item.text === "Bun sidecar verification comment (edited)"));

    const deleteRes = await postComment({
      id: commentId,
      action: "delete",
    });
    assert.equal(deleteRes.status, 200, `POST delete comment failed: ${deleteRes.status}`);
    const afterDeleteThread = await deleteRes.json();
    assert.ok(!afterDeleteThread.some((item) => item.id === commentId));

    // 7. GET /api/devices
    const devicesRes = await fetch(`${baseUrl}/api/devices`);
    assert.equal(devicesRes.status, 200);
    const devicesBody = await devicesRes.json();
    assert.ok(Array.isArray(devicesBody.targets));
    assert.equal(typeof devicesBody.presets, "object");
    assert.match(devicesBody.revision ?? "", /^[a-f0-9]{64}$/);

    // 8. POST /api/runs/delete (preview only)
    const deletePreviewRes = await fetch(`${baseUrl}/api/runs/delete`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
      },
      body: JSON.stringify({ action: "preview", runs: [sample.id] }),
    });
    assert.equal(deletePreviewRes.status, 200);
    const previewBody = await deletePreviewRes.json();
    assert.equal(previewBody.results.length, 1);
    assert.equal(previewBody.results[0].id, sample.id);
    assert.equal(typeof previewBody.results[0].comments, "number");

    // 9. Unknown route returns 404
    const missingRes = await fetch(`${baseUrl}/does-not-exist`);
    assert.equal(missingRes.status, 404);

    // 10. Clean shutdown on stdin EOF
    child.stdin.end();
    const [code, signal] = await waitForExit(child, 5000);
    assert.equal(code, 0, `Expected exit code 0 on stdin EOF, got ${code}; stderr:\n${stderr}`);
    assert.equal(signal, null, `Expected null signal on stdin EOF, got ${signal}`);

    // 11. Full CLI commands via symlink WITHOUT ALIBAI_ASSETS_DIR
    await verifySymlinkedCli(sidecarBin, {
      tempRoot,
      samplePath,
      sample,
      pkgVersion: pkg.version,
      explicitAssets,
    });

    console.log(
      `Sidecar verification passed (${sidecarBin}): all viewer/API endpoints, symlinked CLI commands, & stdin EOF shutdown OK.`,
    );
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit").catch(() => {});
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
