const assert = require("node:assert/strict");
const { createHash, randomBytes } = require("node:crypto");
const { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const hooksMod = require("../dist/dashboard/hooks");
const { DashboardService } = require("../dist/dashboard/service");
const { startViewer } = require("../dist/viewer");

test("dashboard is 100% read-only for third-party configs: zero hook write paths, rejected toggle endpoints, preserved 0600 + SHA-256, and /api/skills intact", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-ro-only-"));
  const fakeHome = join(root, "home");
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  await Promise.all([
    mkdir(join(fakeHome, ".claude"), { recursive: true }),
    mkdir(join(fakeHome, ".codex"), { recursive: true }),
    mkdir(join(fakeHome, ".cursor"), { recursive: true }),
    mkdir(join(fakeHome, ".gemini", "config"), { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
  ]);

  // 1. Assert NO write/install/uninstall hook exports exist
  assert.equal(hooksMod.installOptInHook, undefined);
  assert.equal(hooksMod.uninstallOptInHook, undefined);

  // 2. Seed third-party config files with restrictive 0600 permissions
  const files = [
    {
      path: join(fakeHome, ".claude", "settings.json"),
      content: JSON.stringify({ hooks: { PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "orca-claude" }] }] } }, null, 2),
    },
    {
      path: join(fakeHome, ".codex", "hooks.json"),
      content: JSON.stringify({ hooks: { PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "orca-codex" }] }] } }, null, 2),
    },
    {
      path: join(fakeHome, ".codex", "config.toml"),
      content: 'model = "o3"\n',
    },
    {
      path: join(fakeHome, ".cursor", "hooks.json"),
      content: JSON.stringify({ version: 1, hooks: { stop: [{ command: "orca-cursor" }] } }, null, 2),
    },
    {
      path: join(fakeHome, ".gemini", "config", "hooks.json"),
      content: JSON.stringify({ hooks: { PreToolUse: { "orca-managed": { command: "orca-agy" } } } }, null, 2),
    },
  ];

  const sha = async (p) => createHash("sha256").update(await readFile(p)).digest("hex");
  const before = new Map();
  for (const f of files) {
    await writeFile(f.path, f.content);
    await chmod(f.path, 0o600);
    before.set(f.path, { sha: await sha(f.path), mode: (await stat(f.path)).mode & 0o777 });
  }

  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;

  const desktopSessionToken = randomBytes(32).toString("hex");
  const dashboardService = new DashboardService({
    env: { ...process.env, ALIBAI_DATA_DIR: dataDir },
    homeDir: fakeHome,
  });

  const { server, url } = await startViewer(undefined, { desktopSessionToken, dashboardService });
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    await rm(root, { recursive: true, force: true });
  });

  const origin = new URL(url).origin;

  // 3. Snapshot and read-only status inspection succeed
  const snapResp = await fetch(`${url}api/dashboard/snapshot?force=1`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(snapResp.status, 200);

  const roResp = await fetch(`${url}api/dashboard/hooks`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(roResp.status, 200);
  const roData = await roResp.json();
  assert.equal(roData.readOnly, true);
  assert.equal(roData.providers.length, 5);
  for (const p of roData.providers) {
    assert.equal(p.readMode, "ro");
    assert.ok(p.limitation);
  }
  assert.match(roData.providers.find((p) => p.app === "codex").limitation, /waitingOnApproval/);
  assert.match(roData.providers.find((p) => p.app === "antigravity").limitation, /run_command/);
  assert.match(roData.providers.find((p) => p.app === "cursor").limitation, /결정 대기를 확인할 수 없음/);
  assert.match(roData.providers.find((p) => p.app === "claude").limitation, /Cowork VM/);

  // 4. All write/toggle/install/uninstall hook endpoints are rejected (404/405)
  for (const badPath of [
    "api/dashboard/hooks/toggle",
    "api/dashboard/hooks/install",
    "api/dashboard/hooks/uninstall",
  ]) {
    const res = await fetch(`${url}${badPath}`, {
      method: "POST",
      headers: {
        "X-Alibai-Desktop-Token": desktopSessionToken,
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ app: "codex", enabled: true }),
    });
    assert.ok(res.status === 404 || res.status === 405, `Expected 404/405 for ${badPath}, got ${res.status}`);
  }

  const postHooks = await fetch(`${url}api/dashboard/hooks`, {
    method: "POST",
    headers: {
      "X-Alibai-Desktop-Token": desktopSessionToken,
      Origin: origin,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ app: "codex", enabled: true }),
  });
  assert.equal(postHooks.status, 405);

  // 5. Existing /api/skills endpoint remains intact
  const skillsResp = await fetch(`${url}api/skills`, {
    headers: { "X-Alibai-Desktop-Token": desktopSessionToken },
  });
  assert.equal(skillsResp.status, 200);
  const skillsJson = await skillsResp.json();
  assert.ok(Array.isArray(skillsJson.agents));

  // 6. ALL third-party config files remain 100% byte-identical and keep 0600 permissions
  for (const f of files) {
    const prev = before.get(f.path);
    assert.equal(await sha(f.path), prev.sha, `${f.path} bytes must remain untouched`);
    assert.equal((await stat(f.path)).mode & 0o777, prev.mode, `${f.path} POSIX mode 0600 must remain untouched`);
  }
});
