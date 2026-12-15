import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertStrictMacosVersion,
  assertStrictStableVersion,
  inspectMachoSlicesMinMacos,
  validateMachoSlicesForRelease,
  verifyCliReleaseDir,
} from "./package-cli-release.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(__dirname, "package-cli-release.mjs");

const CPU_TYPE_ARM64 = 0x0100000c;
const CPU_TYPE_X86_64 = 0x01000007;

function buildSyntheticThinMacho64Le(cputype, minosTuple, { legacyVersionMin = false } = {}) {
  let cmds = Buffer.alloc(0);
  let ncmds = 0;
  if (minosTuple) {
    const [maj, min, pat] = minosTuple;
    const packed = ((maj & 0xffff) << 16) | ((min & 0xff) << 8) | (pat & 0xff);
    if (legacyVersionMin) {
      cmds = Buffer.alloc(16);
      cmds.writeUInt32LE(0x00000024, 0); // LC_VERSION_MIN_MACOSX
      cmds.writeUInt32LE(16, 4);
      cmds.writeUInt32LE(packed >>> 0, 8);
      cmds.writeUInt32LE(packed >>> 0, 12);
    } else {
      cmds = Buffer.alloc(24);
      cmds.writeUInt32LE(0x00000032, 0); // LC_BUILD_VERSION
      cmds.writeUInt32LE(24, 4);
      cmds.writeUInt32LE(1, 8); // PLATFORM_MACOS
      cmds.writeUInt32LE(packed >>> 0, 12);
      cmds.writeUInt32LE(packed >>> 0, 16);
      cmds.writeUInt32LE(0, 20);
    }
    ncmds = 1;
  }
  const hdr = Buffer.alloc(32);
  // MH_MAGIC_64 little-endian: cf fa ed fe
  hdr[0] = 0xcf;
  hdr[1] = 0xfa;
  hdr[2] = 0xed;
  hdr[3] = 0xfe;
  hdr.writeUInt32LE(cputype >>> 0, 4);
  hdr.writeUInt32LE(0, 8);
  hdr.writeUInt32LE(2, 12); // MH_EXECUTE
  hdr.writeUInt32LE(ncmds, 16);
  hdr.writeUInt32LE(cmds.length, 20);
  hdr.writeUInt32LE(0, 24);
  hdr.writeUInt32LE(0, 28);
  return Buffer.concat([hdr, cmds]);
}

function buildSyntheticUniversalMacho(slices) {
  const headerLen = 8 + slices.length * 20;
  const header = Buffer.alloc(headerLen);
  // FAT_MAGIC big-endian: ca fe ba be
  header[0] = 0xca;
  header[1] = 0xfe;
  header[2] = 0xba;
  header[3] = 0xbe;
  header.writeUInt32BE(slices.length, 4);

  let offset = headerLen;
  slices.forEach(([cputype, data], idx) => {
    const base = 8 + idx * 20;
    header.writeUInt32BE(cputype >>> 0, base);
    header.writeUInt32BE(0, base + 4);
    header.writeUInt32BE(offset, base + 8);
    header.writeUInt32BE(data.length, base + 12);
    header.writeUInt32BE(12, base + 16);
    offset += data.length;
  });

  return Buffer.concat([header, ...slices.map(([, data]) => data)]);
}

async function createFakeResources(fakeResources) {
  await mkdir(join(fakeResources, "viewer"), { recursive: true });
  await mkdir(join(fakeResources, "browser"), { recursive: true });
  await mkdir(join(fakeResources, "skills", "alibai"), { recursive: true });
  await writeFile(join(fakeResources, "viewer", "index.html"), "<!doctype html><main id=\"app\"></main>\n");
  await writeFile(join(fakeResources, "browser", "grouped-evidence.js"), "export const ok = true;\n");
  await writeFile(join(fakeResources, "skills", "alibai", "SKILL.md"), "---\nname: alibai\n---\n");
}

test("package-cli-release.mjs packages, signs, and self-verifies in ephemeral dry-run mode and rejects tampering", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-cli-pkg-test-"));
  const fakeResources = join(tempRoot, "resources");
  const outDir = join(tempRoot, "out");
  const fakeBin = join(tempRoot, "alibai-fake");

  try {
    await createFakeResources(fakeResources);
    await writeFile(fakeBin, "#!/bin/sh\necho 0.11.0\n", "utf8");
    await chmod(fakeBin, 0o755);

    // By default (without --allow-non-macho-test-bin), non-Mach-O script binaries must be rejected!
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
          join(tempRoot, "out-reject-non-macho"),
          "--version",
          "0.11.0",
          "--min-app-version",
          "0.2.1",
          "--ephemeral-test-key",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    });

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
        "--allow-non-macho-test-bin",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );

    const pubkey = (await readFile(join(outDir, "test-pubkey.b64"), "utf8")).trim();
    const manifest = await verifyCliReleaseDir(outDir, pubkey, { allowNonMachoTestBin: true });
    assert.equal(manifest.version, "0.11.0");
    assert.equal(manifest.minAppVersion, "0.2.1");
    assert.equal(manifest.minMacosVersion, "13.0");
    assert.equal(manifest.platforms["darwin-universal"].platform, "darwin");
    assert.equal(manifest.platforms["darwin-universal"].arch, "universal");
    assert.match(
      manifest.platforms["darwin-universal"].url,
      /^https:\/\/github\.com\/kut7728\/alibi-for-ai\/releases\/download\/cli-v0\.11\.0\/alibai-cli-0\.11\.0-darwin-universal\.tar\.gz$/,
    );

    // Tamper with cli-latest.json and verify signature check fails!
    const rawManifest = await readFile(join(outDir, "cli-latest.json"), "utf8");
    await writeFile(join(outDir, "cli-latest.json"), rawManifest.replace("0.11.0", "0.11.1"), "utf8");
    await assert.rejects(
      () => verifyCliReleaseDir(outDir, pubkey, { allowNonMachoTestBin: true }),
      /signature verification failed/i,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("package-cli-release.mjs derives and enforces Mach-O per-slice minos >= manifest minMacosVersion", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-cli-pkg-macho-test-"));
  const fakeResources = join(tempRoot, "resources");

  try {
    await createFakeResources(fakeResources);

    // 1. Universal Mach-O with arm64=12.0 (LC_VERSION_MIN_MACOSX) & x86_64=13.5.1 (LC_BUILD_VERSION)
    const arm12 = buildSyntheticThinMacho64Le(CPU_TYPE_ARM64, [12, 0, 0], { legacyVersionMin: true });
    const x64_13_5_1 = buildSyntheticThinMacho64Le(CPU_TYPE_X86_64, [13, 5, 1]);
    const uniBin = join(tempRoot, "alibai-universal");
    await writeFile(uniBin, buildSyntheticUniversalMacho([[CPU_TYPE_ARM64, arm12], [CPU_TYPE_X86_64, x64_13_5_1]]));
    await chmod(uniBin, 0o755);

    const inspected = await inspectMachoSlicesMinMacos(uniBin);
    assert.equal(inspected.length, 2);
    assert.equal(inspected[0].arch, "arm64");
    assert.equal(inspected[0].minMacosString, "12.0");
    assert.equal(inspected[1].arch, "x86_64");
    assert.equal(inspected[1].minMacosString, "13.5.1");

    // Auto-derive minMacosVersion = max(12.0, 13.5.1) = 13.5.1!
    const outDerived = join(tempRoot, "out-derived");
    execFileSync(
      process.execPath,
      [
        scriptPath,
        "--bin",
        uniBin,
        "--resources",
        fakeResources,
        "--out-dir",
        outDerived,
        "--version",
        "0.11.0",
        "--min-app-version",
        "0.2.1",
        "--arch",
        "universal",
        "--ephemeral-test-key",
        "--skip-smoke-probe",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const pubkey = (await readFile(join(outDerived, "test-pubkey.b64"), "utf8")).trim();
    const derivedManifest = await verifyCliReleaseDir(outDerived, pubkey, { skipSmokeProbe: true });
    assert.equal(derivedManifest.minMacosVersion, "13.5.1");

    // 2. Explicitly declaring --min-macos-version 12.0 (lower than x86_64 slice 13.5.1) MUST FAIL!
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [
          scriptPath,
          "--bin",
          uniBin,
          "--resources",
          fakeResources,
          "--out-dir",
          join(tempRoot, "out-mismatch"),
          "--version",
          "0.11.0",
          "--min-app-version",
          "0.2.1",
          "--min-macos-version",
          "12.0",
          "--arch",
          "universal",
          "--ephemeral-test-key",
          "--skip-smoke-probe",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
    });

    await assert.rejects(
      () => validateMachoSlicesForRelease(uniBin, "universal", "13.0"),
      /lower than Mach-O x86_64 slice minos '13\.5\.1'/i,
    );

    // 3. Thin arm64-only binary rejected when --arch universal!
    const thinArmBin = join(tempRoot, "alibai-arm64");
    await writeFile(thinArmBin, buildSyntheticThinMacho64Le(CPU_TYPE_ARM64, [13, 0, 0]));
    await assert.rejects(
      () => validateMachoSlicesForRelease(thinArmBin, "universal", null),
      /both arm64 and x86_64/i,
    );

    // 4. Mach-O binary missing LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX fails closed!
    const noMinosBin = join(tempRoot, "alibai-no-minos");
    await writeFile(noMinosBin, buildSyntheticThinMacho64Le(CPU_TYPE_ARM64, null));
    await assert.rejects(
      () => inspectMachoSlicesMinMacos(noMinosBin),
      /missing LC_BUILD_VERSION/i,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("package-cli-release.mjs enforces strict stable MAJOR.MINOR.PATCH version policy and u64 bounds aligned with Rust", async () => {
  // 1. Direct validator checks aligned identically with Rust `parse_strict_stable_version` (0..=u64::MAX)
  for (const valid of [
    "0.0.0",
    "0.10.0",
    "0.11.0",
    "1.2.3",
    "10.20.30",
    "18446744073709551615.0.0",
    "0.18446744073709551615.18446744073709551615",
  ]) {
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
    "18446744073709551616.0.0",
    "0.18446744073709551616.0",
    "0.0.18446744073709551616",
    "99999999999999999999999999.0.0",
  ]) {
    assert.throws(
      () => assertStrictStableVersion(invalid, "version"),
      /strict stable MAJOR\.MINOR\.PATCH/i,
      `expected '${invalid}' to be rejected`,
    );
  }

  for (const validOs of ["12.0", "13.0", "14.5", "15.3.1", "18446744073709551615.0"]) {
    assert.equal(assertStrictMacosVersion(validOs), validOs);
  }
  for (const invalidOs of [
    "",
    "12",
    "12.0.0.1",
    "12.foo",
    "v12.0",
    "012.0",
    "18446744073709551616.0",
    "99999999999999999999999999.0",
  ]) {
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
    await createFakeResources(fakeResources);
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
          "--allow-non-macho-test-bin",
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
            "--allow-non-macho-test-bin",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      });
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
