import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyCliReleaseDir } from "./package-cli-release.mjs";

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
