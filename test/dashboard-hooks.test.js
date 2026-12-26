const assert = require("node:assert/strict");
const { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

const {
  ALIBAI_HOOK_MARKER,
  HookConfigError,
  inspectOptInHooks,
  installOptInHook,
  resolveHookConfigPath,
  uninstallOptInHook,
} = require("../dist/dashboard/hooks");

test("opt-in hook merge preserves sibling items in mixed groups, 0600 POSIX permissions, rejects incompatible JSON & concurrent conflicts (P1-2)", async (t) => {
  const fakeHome = await mkdtemp(join(tmpdir(), "alibai-hooks-test-"));
  t.after(() => rm(fakeHome, { recursive: true, force: true }));

  // Seed existing Orca-managed hooks in all 4 app configs inside tmpdir, including MIXED matcher group!
  await mkdir(join(fakeHome, ".claude"), { recursive: true });
  await mkdir(join(fakeHome, ".codex"), { recursive: true });
  await mkdir(join(fakeHome, ".cursor"), { recursive: true });
  await mkdir(join(fakeHome, ".gemini", "config"), { recursive: true });

  const claudePath = resolveHookConfigPath("claude", { homeDir: fakeHome });
  const codexPath = resolveHookConfigPath("codex", { homeDir: fakeHome });
  const cursorPath = resolveHookConfigPath("cursor", { homeDir: fakeHome });
  const agyPath = resolveHookConfigPath("antigravity", { homeDir: fakeHome });

  // Mixed matcher group: Orca command AND an existing Alibai command inside the SAME group!
  await writeFile(
    claudePath,
    JSON.stringify({
      hooks: {
        PermissionRequest: [
          {
            matcher: "*",
            hooks: [
              { type: "command", command: "orca-hook claude" },
              { type: "command", command: `${ALIBAI_HOOK_MARKER} claude` },
            ],
          },
        ],
      },
      customSetting: true,
    }, null, 2),
  );
  // Restrictive 0600 permissions must survive install/uninstall even under default umask 022
  await chmod(claudePath, 0o600);

  await writeFile(
    codexPath,
    JSON.stringify({
      hooks: {
        PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "orca-hook codex" }] }],
      },
    }, null, 2),
  );
  await chmod(codexPath, 0o600);

  await writeFile(
    cursorPath,
    JSON.stringify({
      version: 1,
      hooks: {
        stop: [{ command: "orca-hook cursor" }],
      },
    }, null, 2),
  );
  await writeFile(
    agyPath,
    JSON.stringify({
      hooks: {
        PreToolUse: { "orca-managed": { command: "orca-hook agy" } },
      },
    }, null, 2),
  );

  // 1. Inspect detects mixed group (both installed AND existing third-party) and configVersion
  const initial = await inspectOptInHooks({ homeDir: fakeHome });
  assert.equal(initial.length, 4);
  const claudeInit = initial.find((i) => i.app === "claude");
  assert.equal(claudeInit.installed, true);
  assert.equal(claudeInit.hasExistingThirdPartyHooks, true);
  assert.equal(claudeInit.compatible, true);
  assert.ok(claudeInit.configVersion && claudeInit.configVersion !== "ABSENT");

  // 2. Uninstalling Claude from a MIXED group removes ONLY Alibai item and preserves sibling Orca hook!
  const claudeUninstalled = await uninstallOptInHook("claude", {
    homeDir: fakeHome,
    expectedVersion: claudeInit.configVersion,
  });
  assert.equal(claudeUninstalled.installed, false);
  assert.equal(claudeUninstalled.hasExistingThirdPartyHooks, true);
  const claudeAfterUninstall = JSON.parse(await readFile(claudePath, "utf8"));
  assert.equal(claudeAfterUninstall.customSetting, true);
  assert.equal(claudeAfterUninstall.hooks.PermissionRequest.length, 1);
  assert.equal(claudeAfterUninstall.hooks.PermissionRequest[0].hooks.length, 1);
  assert.equal(claudeAfterUninstall.hooks.PermissionRequest[0].hooks[0].command, "orca-hook claude");
  // Mode 0600 preserved!
  assert.equal((await stat(claudePath)).mode & 0o777, 0o600);

  // 3. Install twice (idempotency) across all 4 apps and verify 0600 mode preserved
  for (const app of ["claude", "codex", "cursor", "antigravity"]) {
    const res1 = await installOptInHook(app, { homeDir: fakeHome });
    assert.equal(res1.installed, true);
    const res2 = await installOptInHook(app, { homeDir: fakeHome, expectedVersion: res1.configVersion });
    assert.equal(res2.installed, true);
  }
  assert.equal((await stat(claudePath)).mode & 0o777, 0o600);
  assert.equal((await stat(codexPath)).mode & 0o777, 0o600);

  // 4. Concurrent external modification conflict -> throws HookConfigError 409 without overwriting!
  const beforeConflict = (await inspectOptInHooks({ homeDir: fakeHome })).find((i) => i.app === "codex");
  const externalContent = JSON.stringify({
    hooks: { PermissionRequest: [{ matcher: "", hooks: [{ type: "command", command: "external-tool-hook" }] }] },
  }, null, 2);
  await writeFile(codexPath, externalContent);

  await assert.rejects(
    () => uninstallOptInHook("codex", { homeDir: fakeHome, expectedVersion: beforeConflict.configVersion }),
    (err) => err instanceof HookConfigError && err.status === 409 && err.code === "conflict",
  );
  // External content must remain untouched!
  assert.equal(await readFile(codexPath, "utf8"), externalContent);

  // 5. Incompatible JSON structure -> rejected with HookConfigError 422 without modifying file!
  const brokenHome = await mkdtemp(join(tmpdir(), "alibai-hooks-broken-"));
  t.after(() => rm(brokenHome, { recursive: true, force: true }));
  await mkdir(join(brokenHome, ".claude"), { recursive: true });
  const brokenPath = resolveHookConfigPath("claude", { homeDir: brokenHome });
  const incompatibleBody = JSON.stringify({ hooks: "not-an-object" });
  await writeFile(brokenPath, incompatibleBody);

  const brokenInspect = (await inspectOptInHooks({ homeDir: brokenHome })).find((i) => i.app === "claude");
  assert.equal(brokenInspect.compatible, false);
  assert.ok(brokenInspect.compatibilityError);

  await assert.rejects(
    () => installOptInHook("claude", { homeDir: brokenHome }),
    (err) => err instanceof HookConfigError && err.status === 422 && err.code === "incompatible",
  );
  assert.equal(await readFile(brokenPath, "utf8"), incompatibleBody);

  // 6. Newly created config file gets restrictive 0600 permissions
  const freshHome = await mkdtemp(join(tmpdir(), "alibai-hooks-fresh-"));
  t.after(() => rm(freshHome, { recursive: true, force: true }));
  await installOptInHook("codex", { homeDir: freshHome });
  const freshCodexPath = resolveHookConfigPath("codex", { homeDir: freshHome });
  assert.equal((await stat(freshCodexPath)).mode & 0o777, 0o600);
});
