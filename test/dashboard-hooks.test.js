const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const {
  ALIBAI_HOOK_MARKER,
  inspectOptInHooks,
  installOptInHook,
  resolveHookConfigPath,
  uninstallOptInHook,
} = require("../dist/dashboard/hooks");

test("opt-in hook merge preserves pre-existing Orca hooks and uninstalls cleanly in isolated tmpdir", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-hooks-test-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  // Seed existing Orca-managed hooks in all 4 app configs inside tmpdir
  await mkdir(join(fakeHome, ".claude"), { recursive: true });
  await mkdir(join(fakeHome, ".codex"), { recursive: true });
  await mkdir(join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(join(fakeHome, ".gemini", "config"), { recursive: true });

  await writeFile(
    resolveHookConfigPath("claude", { homeDir: fakeHome }),
    JSON.stringify({
      hooks: {
        PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "orca-hook claude" }] }],
      },
      customSetting: true,
    }, null, 2),
  );
  await writeFile(
    resolveHookConfigPath("codex", { homeDir: fakeHome }),
    JSON.stringify({
      hooks: {
        PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "orca-hook codex" }] }],
      },
    }, null, 2),
  );
  await writeFile(
    resolveHookConfigPath("cursor", { homeDir: fakeHome }),
    JSON.stringify({
      version: 1,
      hooks: {
        stop: [{ command: "orca-hook cursor" }],
      },
    }, null, 2),
  );
  await writeFile(
    resolveHookConfigPath("antigravity", { homeDir: fakeHome }),
    JSON.stringify({
      hooks: {
        PreToolUse: { "orca-managed": { command: "orca-hook agy" } },
      },
    }, null, 2),
  );

  // Initial inspect: read-only, none installed, existing third-party hooks detected
  const initial = await inspectOptInHooks({ homeDir: fakeHome });
  assert.equal(initial.length, 4);
  for (const item of initial) {
    assert.equal(item.installed, false);
    assert.equal(item.hasExistingThirdPartyHooks, true);
  }

  // Install twice (idempotency) and verify Orca entries preserved
  for (const app of ["claude", "codex", "cursor", "antigravity"]) {
    const res1 = await installOptInHook(app, { homeDir: fakeHome });
    assert.equal(res1.installed, true);
    const res2 = await installOptInHook(app, { homeDir: fakeHome });
    assert.equal(res2.installed, true);
  }

  const claudeAfter = JSON.parse(await readFile(resolveHookConfigPath("claude", { homeDir: fakeHome }), "utf8"));
  assert.equal(claudeAfter.customSetting, true);
  assert.equal(claudeAfter.hooks.PermissionRequest.length, 2);
  assert.ok(JSON.stringify(claudeAfter.hooks.PermissionRequest).includes("orca-hook claude"));
  assert.ok(JSON.stringify(claudeAfter.hooks.PermissionRequest).includes(ALIBAI_HOOK_MARKER));

  const codexAfter = JSON.parse(await readFile(resolveHookConfigPath("codex", { homeDir: fakeHome }), "utf8"));
  assert.equal(codexAfter.hooks.PermissionRequest.length, 2);
  assert.ok(JSON.stringify(codexAfter.hooks.PermissionRequest).includes("orca-hook codex"));

  const cursorAfter = JSON.parse(await readFile(resolveHookConfigPath("cursor", { homeDir: fakeHome }), "utf8"));
  assert.equal(cursorAfter.version, 1);
  assert.equal(cursorAfter.hooks.stop.length, 2);
  assert.ok(JSON.stringify(cursorAfter.hooks.stop).includes("orca-hook cursor"));

  const agyAfter = JSON.parse(await readFile(resolveHookConfigPath("antigravity", { homeDir: fakeHome }), "utf8"));
  assert.equal(agyAfter.hooks.PreToolUse["orca-managed"].command, "orca-hook agy");
  assert.ok(agyAfter.hooks.PreToolUse["alibai-dashboard"].command.includes(ALIBAI_HOOK_MARKER));

  // Uninstall removes ONLY Alibai entries and preserves Orca entries 100%
  for (const app of ["claude", "codex", "cursor", "antigravity"]) {
    const res = await uninstallOptInHook(app, { homeDir: fakeHome });
    assert.equal(res.installed, false);
    assert.equal(res.hasExistingThirdPartyHooks, true);
  }

  const agyFinal = JSON.parse(await readFile(resolveHookConfigPath("antigravity", { homeDir: fakeHome }), "utf8"));
  assert.equal(agyFinal.hooks.PreToolUse["orca-managed"].command, "orca-hook agy");
  assert.equal(agyFinal.hooks.PreToolUse["alibai-dashboard"], undefined);
});
