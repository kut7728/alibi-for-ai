import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertStrictMacosVersion,
  assertStrictStableVersion,
  verifyCliReleaseDir,
} from "./package-cli-release.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(__dirname, "package-cli-release.mjs");

test("package-cli-release.mjs packages, signs, and self-verifies in ephemeral dry-run mode and rejects tampering", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-cli-pkg-test-"));
  const fakeResources = join(tempRoot, "resources");
  const outDir = join(tempRoot, "out");
  const fakeBin = join(tempRoot, "alibai-fake");

  try {
    await mkdir(join(fakeResources, "viewer"), { recursive: true });
    await mkdir(join(fakeResources, "browser"), { recursive: true });
    await mkdir(join(fakeResources, "skills", "alibai"), { recursive: true });
    await writeFile(join(fakeResources, "viewer", "index.html"), "<!doctype html><main id=\"app\"></main>\n");
    await writeFile(join(fakeResources, "browser", "grouped-evidence.js"), "export const ok = true;\n");
    await writeFile(join(fakeResources, "skills", "alibai", "SKILL.md"), "---\nname: alibai\n---\n");
    await writeFile(fakeBin, "#!/bin/sh\necho 0.11.0\n", "utf8");
    await chmod(fakeBin, 0o755);

    execFileSync(
      process.execPath,
      [
        scriptPath,
        "--bin",
        fakeBin,
        "--resources",
        fakeResources,
        "--out-dir",
        outDir,
        "--version",
        "0.11.0",
        "--min-app-version",
        "0.2.1",
        "--ephemeral-test-key",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );

    const pubkey = (await readFile(join(outDir, "test-pubkey.b64"), "utf8")).trim();
    const manifest = await verifyCliReleaseDir(outDir, pubkey);
    assert.equal(manifest.version, "0.11.0");
    assert.equal(manifest.minAppVersion, "0.2.1");
    assert.equal(manifest.minMacosVersion, "12.0");
    assert.equal(manifest.platforms["darwin-universal"].platform, "darwin");
    assert.equal(manifest.platforms["darwin-universal"].arch, "universal");
    assert.match(
      manifest.platforms["darwin-universal"].url,
      /^https:\/\/github\.com\/kut7728\/alibi-for-ai\/releases\/download\/cli-v0\.11\.0\/alibai-cli-0\.11\.0-darwin-universal\.tar\.gz$/,
    );

    // Tamper with cli-latest.json and verify signature check fails!
    const rawManifest = await readFile(join(outDir, "cli-latest.json"), "utf8");
    await writeFile(join(outDir, "cli-latest.json"), rawManifest.replace("0.11.0", "0.11.1"), "utf8");
    await assert.rejects(() => verifyCliReleaseDir(outDir, pubkey), /signature verification failed/i);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("package-cli-release.mjs enforces strict stable MAJOR.MINOR.PATCH version policy aligned with Rust and exact --version output", async () => {
  // 1. Direct validator checks aligned with Rust `parse_strict_stable_version`
  for (const valid of ["0.10.0", "0.11.0", "1.2.3", "10.20.30"]) {
    assert.equal(assertStrictStableVersion(valid, "version"), valid);
  }
  for (const invalid of [
    "",
    "0.11",
    "0.11.0.1",
    "v0.11.0",
    "0.11.0-rc.1",
    "0.11.0-alpha",
    "0.11.0+build.1",
    "01.11.0",
    "0.01.0",
    "0.11.0 extra",
  ]) {
    assert.throws(
      () => assertStrictStableVersion(invalid, "version"),
      /strict stable MAJOR\.MINOR\.PATCH/i,
      `expected '${invalid}' to be rejected`,
    );
  }

  for (const validOs of ["12.0", "14.5", "15.3.1"]) {
    assert.equal(assertStrictMacosVersion(validOs), validOs);
  }
  for (const invalidOs of ["", "12", "12.0.0.1", "12.foo", "v12.0", "012.0"]) {
    assert.throws(
      () => assertStrictMacosVersion(invalidOs),
      /strict macOS version/i,
      `expected '${invalidOs}' to be rejected`,
    );
  }

  // 2. CLI invocation rejects prerelease --version and non-exact binary --version outputs
  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-cli-pkg-ver-test-"));
  const fakeResources = join(tempRoot, "resources");
  const outDir = join(tempRoot, "out");
  const fakeBin = join(tempRoot, "alibai-fake");

  try {
    await mkdir(join(fakeResources, "viewer"), { recursive: true });
    await mkdir(join(fakeResources, "browser"), { recursive: true });
    await mkdir(join(fakeResources, "skills", "alibai"), { recursive: true });
    await writeFile(join(fakeResources, "viewer", "index.html"), "<!doctype html><main id=\"app\"></main>\n");
    await writeFile(join(fakeResources, "browser", "grouped-evidence.js"), "export const ok = true;\n");
    await writeFile(join(fakeResources, "skills", "alibai", "SKILL.md"), "---\nname: alibai\n---\n");
    await writeFile(fakeBin, "#!/bin/sh\necho 0.11.0-rc.1\n", "utf8");
    await chmod(fakeBin, 0o755);

    // Prerelease manifest version rejected
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          "--bin",
          fakeBin,
          "--resources",
          fakeResources,
          "--out-dir",
          outDir,
          "--version",
          "0.11.0-rc.1",
          "--min-app-version",
          "0.2.1",
          "--ephemeral-test-key",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    });

    // Binary printing prerelease/v-prefixed/mismatched version rejected against stable manifest 0.11.0
    for (const badOutput of ["0.11.0-rc.1", "v0.11.0", "alibai 0.11.0", "0.11.1"]) {
      await writeFile(fakeBin, `#!/bin/sh\necho '${badOutput}'\n`, "utf8");
      await chmod(fakeBin, 0o755);
      assert.throws(() => {
        execFileSync(
          process.execPath,
          [
            scriptPath,
            "--bin",
            fakeBin,
            "--resources",
            fakeResources,
            "--out-dir",
            join(tempRoot, `out-${badOutput.replace(/[^a-z0-9]/gi, "-")}`),
            "--version",
            "0.11.0",
            "--min-app-version",
            "0.2.1",
            "--ephemeral-test-key",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      });
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
