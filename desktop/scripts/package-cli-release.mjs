#!/usr/bin/env node
/**
 * Package, sign, and verify standalone macOS CLI release artifacts + cli-latest.json manifest.
 *
 * Reuses existing repo signing infrastructure:
 * - Production / CI: signs archive & cli-latest.json with TAURI_SIGNING_PRIVATE_KEY
 *   via `@tauri-apps/cli@2 signer sign` (matching desktop/src-tauri/tauri.conf.json pubkey).
 * - Local dry-run / QA / tests (`--ephemeral-test-key`): generates an ephemeral Ed25519
 *   minisign keypair via Node built-in `node:crypto` (Ed25519 + BLAKE2b-512) and signs
 *   both archive and manifest in standard Tauri-compatible minisign format.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, open as openFile, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(__dirname, "..");
const repoRoot = resolve(desktopDir, "..");
const tauriDir = join(desktopDir, "src-tauri");

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

// Strict stable MAJOR.MINOR.PATCH semver policy — aligned identically with
// desktop/src-tauri/src/cli_updater.rs (`parse_strict_stable_version` / `parse_macos_version_tuple`),
// including exact unsigned 64-bit integer segment bounds (`0 <= segment <= u64::MAX`).
export const STRICT_STABLE_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const STRICT_MACOS_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/;
export const MAX_VERSION_SEGMENT_U64 = (1n << 64n) - 1n; // 18446744073709551615n

function parseBoundedU64Segment(segment, rawValue, label) {
  const parsed = BigInt(segment);
  assert.ok(
    parsed >= 0n && parsed <= MAX_VERSION_SEGMENT_U64,
    `Invalid ${label} '${rawValue}': numeric segment '${segment}' exceeds u64 range (0..=${MAX_VERSION_SEGMENT_U64}).`,
  );
  return parsed;
}

export function assertStrictStableVersion(value, fieldName) {
  assert.ok(
    typeof value === "string" && STRICT_STABLE_SEMVER_RE.test(value),
    `Invalid ${fieldName} '${value}': must be a strict stable MAJOR.MINOR.PATCH version (prerelease/build metadata rejected).`,
  );
  for (const seg of value.split(".")) {
    parseBoundedU64Segment(seg, value, `${fieldName} (strict stable MAJOR.MINOR.PATCH)`);
  }
  return value;
}

export function parseStrictMacosVersionTuple(value, fieldName = "minMacosVersion") {
  assert.ok(
    typeof value === "string" && STRICT_MACOS_VERSION_RE.test(value),
    `Invalid ${fieldName} '${value}': must be a strict macOS version such as '13.0' or '15.3.1'.`,
  );
  const parts = value.split(".");
  const major = parseBoundedU64Segment(parts[0], value, `${fieldName} (strict macOS version)`);
  const minor = parseBoundedU64Segment(parts[1], value, `${fieldName} (strict macOS version)`);
  const patch =
    parts.length === 3
      ? parseBoundedU64Segment(parts[2], value, `${fieldName} (strict macOS version)`)
      : 0n;
  return [major, minor, patch];
}

export function assertStrictMacosVersion(value, fieldName = "minMacosVersion") {
  parseStrictMacosVersionTuple(value, fieldName);
  return value;
}

export function compareOsVersionTuples(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function formatOsVersionTuple([major, minor, patch]) {
  return patch === 0n ? `${major}.${minor}` : `${major}.${minor}.${patch}`;
}

function readU32(buf, offset, isBe) {
  return isBe ? buf.readUInt32BE(offset) : buf.readUInt32LE(offset);
}

function readU64(buf, offset, isBe) {
  return isBe ? buf.readBigUInt64BE(offset) : buf.readBigUInt64LE(offset);
}

function decodeMachoPackedVersion(raw) {
  const major = BigInt((raw >>> 16) & 0xffff);
  const minor = BigInt((raw >>> 8) & 0xff);
  const patch = BigInt(raw & 0xff);
  return [major, minor, patch];
}

function machoCpuTypeName(cputype) {
  if (cputype === 0x0100000c) return "arm64";
  if (cputype === 0x01000007) return "x86_64";
  return `cpu-0x${cputype.toString(16)}`;
}

async function readExactAt(fh, length, position) {
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, Number(position) + offset);
    if (bytesRead <= 0) {
      throw new Error("Unexpected EOF while reading Mach-O binary.");
    }
    offset += bytesRead;
  }
  return buf;
}

async function parseThinMachoSlice(fh, sliceOffset, sliceSize) {
  const LC_VERSION_MIN_MACOSX = 0x00000024;
  const LC_BUILD_VERSION = 0x00000032;
  const PLATFORM_MACOS = 1;
  const MAX_LOAD_CMDS_BYTES = 16n * 1024n * 1024n;

  if (sliceSize < 28n) {
    throw new Error("Mach-O slice is truncated.");
  }

  const hdr28 = await readExactAt(fh, 28, sliceOffset);
  const magic = hdr28.readUInt32BE(0);
  let is64;
  let isBe;
  if (magic === 0xfeedface) {
    is64 = false;
    isBe = true;
  } else if (magic === 0xcefaedfe) {
    is64 = false;
    isBe = false;
  } else if (magic === 0xfeedfacf) {
    is64 = true;
    isBe = true;
  } else if (magic === 0xcffaedfe) {
    is64 = true;
    isBe = false;
  } else {
    throw new Error("Binary is not a valid Mach-O executable.");
  }

  const headerSize = is64 ? 32n : 28n;
  if (sliceSize < headerSize) {
    throw new Error("64-bit Mach-O slice header is truncated.");
  }

  const cputype = readU32(hdr28, 4, isBe);
  const ncmds = readU32(hdr28, 16, isBe);
  const sizeofcmds = BigInt(readU32(hdr28, 20, isBe));
  if (sizeofcmds > MAX_LOAD_CMDS_BYTES || headerSize + sizeofcmds > sliceSize) {
    throw new Error("Mach-O slice load commands exceed slice bounds.");
  }

  const cmdsBuf = await readExactAt(fh, Number(sizeofcmds), sliceOffset + headerSize);
  const arch = machoCpuTypeName(cputype);
  let cursor = 0;
  let foundMinos = null;

  for (let i = 0; i < ncmds; i++) {
    if (cursor + 8 > cmdsBuf.length) {
      throw new Error(`Truncated Mach-O load command in ${arch} slice.`);
    }
    const cmd = readU32(cmdsBuf, cursor, isBe);
    const cmdsize = readU32(cmdsBuf, cursor + 4, isBe);
    if (cmdsize < 8 || cursor + cmdsize > cmdsBuf.length) {
      throw new Error(`Invalid Mach-O load command size in ${arch} slice.`);
    }

    if (cmd === LC_BUILD_VERSION && cmdsize >= 24) {
      const platform = readU32(cmdsBuf, cursor + 8, isBe);
      if (platform === PLATFORM_MACOS) {
        const decoded = decodeMachoPackedVersion(readU32(cmdsBuf, cursor + 12, isBe));
        if (!foundMinos || compareOsVersionTuples(decoded, foundMinos) > 0) {
          foundMinos = decoded;
        }
      }
    } else if (cmd === LC_VERSION_MIN_MACOSX && cmdsize >= 16) {
      const decoded = decodeMachoPackedVersion(readU32(cmdsBuf, cursor + 8, isBe));
      if (!foundMinos || compareOsVersionTuples(decoded, foundMinos) > 0) {
        foundMinos = decoded;
      }
    }

    cursor += cmdsize;
  }

  if (!foundMinos) {
    throw new Error(
      `Mach-O ${arch} slice is missing LC_BUILD_VERSION/LC_VERSION_MIN_MACOSX macOS minimum version metadata.`,
    );
  }

  return {
    arch,
    minMacos: foundMinos,
    minMacosString: formatOsVersionTuple(foundMinos),
  };
}

/**
 * Inspects EVERY Mach-O slice (thin or universal Fat/Fat64) of `binaryPath` and returns
 * each slice's architecture and minimum macOS version (`LC_BUILD_VERSION` / `LC_VERSION_MIN_MACOSX`).
 */
export async function inspectMachoSlicesMinMacos(binaryPath) {
  const MAX_FAT_SLICES = 64;
  const fh = await openFile(binaryPath, "r");
  try {
    const st = await fh.stat();
    const fileLen = BigInt(st.size);
    if (fileLen < 8n) {
      throw new Error(`Mach-O binary is truncated or empty: ${binaryPath}`);
    }

    const fatHdr = await readExactAt(fh, 8, 0n);
    const magic = fatHdr.readUInt32BE(0);
    let fatSpec = null;
    if (magic === 0xcafebabe) fatSpec = { isFat64: false, isBe: true };
    else if (magic === 0xbebafeca) fatSpec = { isFat64: false, isBe: false };
    else if (magic === 0xcafebabf) fatSpec = { isFat64: true, isBe: true };
    else if (magic === 0xbfbafeca) fatSpec = { isFat64: true, isBe: false };

    if (fatSpec) {
      const nfat = readU32(fatHdr, 4, fatSpec.isBe);
      if (nfat === 0 || nfat > MAX_FAT_SLICES) {
        throw new Error(`Invalid Mach-O universal slice count: ${nfat}`);
      }
      const entrySize = fatSpec.isFat64 ? 32 : 20;
      const tableLen = nfat * entrySize;
      if (8n + BigInt(tableLen) > fileLen) {
        throw new Error("Mach-O universal slice table exceeds file size.");
      }
      const table = await readExactAt(fh, tableLen, 8n);
      const slices = [];
      for (let i = 0; i < nfat; i++) {
        const base = i * entrySize;
        const offset = fatSpec.isFat64
          ? readU64(table, base + 8, fatSpec.isBe)
          : BigInt(readU32(table, base + 8, fatSpec.isBe));
        const size = fatSpec.isFat64
          ? readU64(table, base + 16, fatSpec.isBe)
          : BigInt(readU32(table, base + 12, fatSpec.isBe));
        if (size === 0n || offset + size > fileLen) {
          throw new Error("Mach-O universal slice range exceeds file bounds.");
        }
        slices.push(await parseThinMachoSlice(fh, offset, size));
      }
      return slices;
    }

    return [await parseThinMachoSlice(fh, 0n, fileLen)];
  } finally {
    await fh.close();
  }
}

/**
 * Validates EVERY Mach-O slice's architecture and minimum macOS version (`minos`) against
 * `arch` (`universal` | `aarch64` | `x86_64`) and optional `declaredMinMacos`.
 * - If `declaredMinMacos` is omitted/empty, derives `minMacosVersion = max(slice.minMacos)`.
 * - If `declaredMinMacos` is provided, rejects if ANY slice requires a newer macOS than declared.
 */
export async function validateMachoSlicesForRelease(binaryPath, arch, declaredMinMacos = null) {
  const slices = await inspectMachoSlicesMinMacos(binaryPath);
  const foundArchs = new Set(slices.map((s) => s.arch));

  if (arch === "universal") {
    assert.ok(
      foundArchs.has("arm64") && foundArchs.has("x86_64"),
      `Universal CLI binary must include both arm64 and x86_64 Mach-O slices (found: ${[...foundArchs].join(", ")}).`,
    );
  } else if (arch === "aarch64") {
    assert.ok(
      foundArchs.has("arm64"),
      `aarch64 CLI binary must include an arm64 Mach-O slice (found: ${[...foundArchs].join(", ")}).`,
    );
  } else if (arch === "x86_64") {
    assert.ok(
      foundArchs.has("x86_64"),
      `x86_64 CLI binary must include an x86_64 Mach-O slice (found: ${[...foundArchs].join(", ")}).`,
    );
  }

  let maxSlice = slices[0];
  for (const slice of slices.slice(1)) {
    if (compareOsVersionTuples(slice.minMacos, maxSlice.minMacos) > 0) {
      maxSlice = slice;
    }
  }

  if (declaredMinMacos) {
    const declaredTuple = parseStrictMacosVersionTuple(declaredMinMacos, "minMacosVersion");
    for (const slice of slices) {
      if (compareOsVersionTuples(declaredTuple, slice.minMacos) < 0) {
        throw new Error(
          `Declared minMacosVersion '${declaredMinMacos}' is lower than Mach-O ${slice.arch} slice minos '${slice.minMacosString}'.`,
        );
      }
    }
    return { minMacosVersion: declaredMinMacos, slices };
  }

  return { minMacosVersion: maxSlice.minMacosString, slices };
}

function parseArgs(argv) {
  const opts = {
    bin: "",
    resourcesDir: join(tauriDir, "resources"),
    outDir: "",
    version: "",
    minAppVersion: "",
    maxAppVersion: "",
    minMacosVersion: "",
    repo: process.env.GITHUB_REPOSITORY || "kut7728/alibi-for-ai",
    tag: "",
    baseDownloadUrl: "",
    arch: "universal",
    notes: "",
    ephemeralTestKey: false,
    pubkey: "",
    verifyOnly: false,
    skipSmokeProbe: false,
    allowNonMachoTestBin: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" && argv[i + 1]) opts.bin = argv[++i];
    else if (arg === "--resources" && argv[i + 1]) opts.resourcesDir = argv[++i];
    else if (arg === "--out-dir" && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === "--version" && argv[i + 1]) opts.version = argv[++i];
    else if (arg === "--min-app-version" && argv[i + 1]) opts.minAppVersion = argv[++i];
    else if (arg === "--max-app-version" && argv[i + 1]) opts.maxAppVersion = argv[++i];
    else if (arg === "--min-macos-version" && argv[i + 1]) opts.minMacosVersion = argv[++i];
    else if (arg === "--repo" && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === "--tag" && argv[i + 1]) opts.tag = argv[++i];
    else if (arg === "--base-download-url" && argv[i + 1]) opts.baseDownloadUrl = argv[++i];
    else if (arg === "--arch" && argv[i + 1]) opts.arch = argv[++i];
    else if (arg === "--notes" && argv[i + 1]) opts.notes = argv[++i];
    else if (arg === "--pubkey" && argv[i + 1]) opts.pubkey = argv[++i];
    else if (arg === "--ephemeral-test-key") opts.ephemeralTestKey = true;
    else if (arg === "--verify-only") opts.verifyOnly = true;
    else if (arg === "--skip-smoke-probe") opts.skipSmokeProbe = true;
    else if (arg === "--allow-non-macho-test-bin") opts.allowNonMachoTestBin = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(`Usage: package-cli-release.mjs --out-dir <dir> [options]

Options:
  --bin <path>                Built macOS CLI executable (default: universal or host sidecar)
  --resources <dir>           Staged resources dir containing viewer/, browser/, skills/
  --out-dir <dir>             Output directory for tarball, signatures, and cli-latest.json
  --version <semver>          CLI version (default: package.json version)
  --min-app-version <semver>  Minimum compatible Alibai Desktop version (default: tauri.conf.json version)
  --max-app-version <semver>  Optional maximum compatible Alibai Desktop version
  --min-macos-version <ver>   Minimum supported macOS version (default: derived from Mach-O slice minos)
  --repo <owner/repo>         GitHub repository (default: kut7728/alibi-for-ai)
  --tag <tag>                 Release tag (default: cli-v<version>)
  --base-download-url <url>   Override artifact download base URL (for QA/test feeds)
  --arch <arch>               Artifact arch: universal | aarch64 | x86_64 (default: universal)
  --notes <text>              Optional release notes string
  --pubkey <b64>              Minisign public key for verification (default: tauri.conf.json)
  --ephemeral-test-key        Generate an ephemeral Ed25519 minisign keypair for dry-run/QA
  --verify-only               Verify an existing release directory without rebuilding
  --skip-smoke-probe          Skip executing bin/alibai --version during verification
  --allow-non-macho-test-bin  Test-only: permit non-Mach-O script binaries when probing --version`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.outDir) {
    throw new Error("--out-dir is required.");
  }
  return opts;
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function generateEphemeralMinisignKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPub32 = spkiDer.subarray(spkiDer.length - 32);
  assert.equal(rawPub32.length, 32);
  const keyId = randomBytes(8);
  const rawPk = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub32]);
  const keyIdHex = Buffer.from(keyId).reverse().toString("hex").toUpperCase();
  const pkLine = rawPk.toString("base64");
  const pkText = `untrusted comment: minisign public key: ${keyIdHex}\n${pkLine}\n`;
  const tauriPubkeyB64 = Buffer.from(pkText, "utf8").toString("base64");
  return { keyId, publicKey, privateKey, pkText, tauriPubkeyB64 };
}

export function signMinisignPrehashedTauriB64(keypair, fileBytes, fileName) {
  const digest = createHash("blake2b512").update(fileBytes).digest();
  const sig64 = cryptoSign(null, digest, keypair.privateKey);
  const sigBin = Buffer.concat([Buffer.from("ED", "ascii"), keypair.keyId, sig64]);
  const sigLine = sigBin.toString("base64");
  const timestamp = Math.floor(Date.now() / 1000);
  const trustedComment = `timestamp:${timestamp}\tfile:${fileName}\tprehashed`;
  const globalMsg = Buffer.concat([sig64, Buffer.from(trustedComment, "utf8")]);
  const globalSig64 = cryptoSign(null, globalMsg, keypair.privateKey);
  const fullText = [
    "untrusted comment: signature from minisign secret key",
    sigLine,
    `trusted comment: ${trustedComment}`,
    globalSig64.toString("base64"),
  ].join("\n") + "\n";
  return Buffer.from(fullText, "utf8").toString("base64");
}

function decodeTauriOrRawText(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error("Empty minisign text.");
  if (trimmed.includes("\n")) return trimmed;
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8");
    if (decoded.includes("untrusted comment:")) return decoded;
  } catch {
    // Fall through to raw single-line key handling
  }
  return trimmed;
}

export function verifyMinisignSignature(rawPubkey, dataBytes, rawSignature) {
  const pkText = decodeTauriOrRawText(rawPubkey);
  const pkLines = pkText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pkLine = pkLines[pkLines.length - 1];
  const pkRaw = Buffer.from(pkLine, "base64");
  if (pkRaw.length !== 42 || pkRaw.subarray(0, 2).toString("ascii") !== "Ed") {
    throw new Error("Invalid minisign public key encoding.");
  }
  const expectedKeyId = pkRaw.subarray(2, 10);
  const rawPub32 = pkRaw.subarray(10, 42);
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawPub32]);
  const pubKeyObj = createPublicKey({ key: spkiDer, format: "der", type: "spki" });

  const sigText = decodeTauriOrRawText(rawSignature);
  const sigLines = sigText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (sigLines.length < 4 || !sigLines[2].startsWith("trusted comment: ")) {
    throw new Error("Invalid minisign signature format.");
  }
  const sigBin = Buffer.from(sigLines[1], "base64");
  if (sigBin.length !== 74) {
    throw new Error("Invalid minisign signature payload length.");
  }
  const sigAlg = sigBin.subarray(0, 2).toString("ascii");
  const sigKeyId = sigBin.subarray(2, 10);
  const sig64 = sigBin.subarray(10, 74);
  if (!sigKeyId.equals(expectedKeyId)) {
    throw new Error("Minisign signature key ID mismatch.");
  }

  let payloadToVerify;
  if (sigAlg === "ED") {
    payloadToVerify = createHash("blake2b512").update(dataBytes).digest();
  } else if (sigAlg === "Ed") {
    payloadToVerify = dataBytes;
  } else {
    throw new Error(`Unsupported minisign signature algorithm: ${sigAlg}`);
  }

  if (!cryptoVerify(null, payloadToVerify, pubKeyObj, sig64)) {
    throw new Error("Minisign primary payload signature verification failed.");
  }

  const trustedComment = sigLines[2].slice("trusted comment: ".length);
  const globalSig64 = Buffer.from(sigLines[3], "base64");
  const globalMsg = Buffer.concat([sig64, Buffer.from(trustedComment, "utf8")]);
  if (!cryptoVerify(null, globalMsg, pubKeyObj, globalSig64)) {
    throw new Error("Minisign trusted-comment global signature verification failed.");
  }
  return true;
}

function signWithTauriCli(filePath) {
  const privateKey = process.env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  if (!privateKey) {
    throw new Error("TAURI_SIGNING_PRIVATE_KEY is required when not using --ephemeral-test-key.");
  }
  const env = { ...process.env };
  const args = ["--yes", "@tauri-apps/cli@2", "signer", "sign", "-k", privateKey];
  if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    args.push("-p", process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD);
  }
  args.push(filePath);
  execFileSync("npx", args, {
    cwd: desktopDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  const sigPath = `${filePath}.sig`;
  if (!existsSync(sigPath)) {
    throw new Error(`Expected signature file was not created: ${sigPath}`);
  }
}

function defaultSidecarBin(arch) {
  const binsDir = join(tauriDir, "binaries");
  if (arch === "universal") {
    const uni = join(binsDir, "alibai-sidecar-universal-apple-darwin");
    if (existsSync(uni)) return uni;
  }
  const hostTriple = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const hostBin = join(binsDir, `alibai-sidecar-${hostTriple}`);
  if (existsSync(hostBin)) return hostBin;
  throw new Error(`Could not locate built CLI binary in ${binsDir}. Pass --bin <path>.`);
}

function assertArchiveSafeTarEntries(tarPath) {
  const listOut = execFileSync("tar", ["-tzvf", tarPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = listOut.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error(`Unsafe tar entry type in ${tarPath}: ${line}`);
    }
    const parts = line.trim().split(/\s+/);
    const entryName = parts[parts.length - 1];
    if (entryName.startsWith("/") || entryName.split("/").includes("..")) {
      throw new Error(`Unsafe tar entry path in ${tarPath}: ${entryName}`);
    }
  }
}

export async function verifyCliReleaseDir(
  outDir,
  pubkey,
  { skipSmokeProbe = false, allowNonMachoTestBin = false } = {},
) {
  const manifestPath = join(outDir, "cli-latest.json");
  const manifestSigPath = join(outDir, "cli-latest.json.sig");
  assert.ok(existsSync(manifestPath), `Missing ${manifestPath}`);
  assert.ok(existsSync(manifestSigPath), `Missing ${manifestSigPath}`);

  const manifestBytes = await readFile(manifestPath);
  const manifestSig = (await readFile(manifestSigPath, "utf8")).trim();
  verifyMinisignSignature(pubkey, manifestBytes, manifestSig);

  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  assert.equal(manifest.schemaVersion, 1, "Expected schemaVersion === 1");
  assertStrictStableVersion(manifest.version, "manifest.version");
  assertStrictStableVersion(manifest.minAppVersion, "manifest.minAppVersion");
  if (manifest.maxAppVersion !== null && manifest.maxAppVersion !== undefined) {
    assertStrictStableVersion(manifest.maxAppVersion, "manifest.maxAppVersion");
  }
  assertStrictMacosVersion(manifest.minMacosVersion, "manifest.minMacosVersion");
  assert.ok(manifest.platforms && typeof manifest.platforms === "object");

  const entries = Object.entries(manifest.platforms);
  assert.ok(entries.length >= 1, "Expected at least one platform artifact");

  const verifiedArchives = new Set();
  for (const [key, artifact] of entries) {
    assert.equal(artifact.platform, "darwin", `Unexpected platform for ${key}`);
    assert.ok(["universal", "aarch64", "x86_64"].includes(artifact.arch), `Unexpected arch for ${key}`);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/, `Invalid sha256 for ${key}`);
    assert.ok(typeof artifact.signature === "string" && artifact.signature.length > 16);

    const archiveName = basename(new URL(artifact.url).pathname);
    const archivePath = join(outDir, archiveName);
    const archiveSigPath = `${archivePath}.sig`;
    assert.ok(existsSync(archivePath), `Missing archive ${archivePath}`);
    assert.ok(existsSync(archiveSigPath), `Missing archive signature ${archiveSigPath}`);

    if (verifiedArchives.has(archivePath)) continue;
    verifiedArchives.add(archivePath);

    const archiveBytes = await readFile(archivePath);
    assert.equal(sha256Hex(archiveBytes), artifact.sha256, `SHA-256 mismatch for ${archiveName}`);
    if (typeof artifact.size === "number") {
      assert.equal(archiveBytes.length, artifact.size, `Byte size mismatch for ${archiveName}`);
    }
    const sigFileText = (await readFile(archiveSigPath, "utf8")).trim();
    assert.equal(sigFileText, artifact.signature, `Manifest signature differs from ${archiveName}.sig`);
    verifyMinisignSignature(pubkey, archiveBytes, artifact.signature);
    assertArchiveSafeTarEntries(archivePath);

    // Extract into isolated temp dir & validate layout + executable smoke probe
    const extractRoot = await mkdtemp(join(tmpdir(), "alibai-cli-rel-verify-"));
    try {
      execFileSync("tar", ["-xzf", archivePath, "-C", extractRoot], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      const extractedBin = join(extractRoot, "bin", "alibai");
      assert.ok(existsSync(extractedBin), "Extracted archive missing bin/alibai");
      assert.ok(existsSync(join(extractRoot, "resources", "viewer", "index.html")), "Missing viewer/index.html");
      assert.ok(existsSync(join(extractRoot, "resources", "browser", "grouped-evidence.js")), "Missing grouped-evidence.js");
      assert.ok(existsSync(join(extractRoot, "resources", "skills", "alibai", "SKILL.md")), "Missing skills/alibai/SKILL.md");

      if (!allowNonMachoTestBin) {
        await validateMachoSlicesForRelease(extractedBin, artifact.arch, manifest.minMacosVersion);
      }

      if (!skipSmokeProbe) {
        const cleanEnv = { ...process.env };
        delete cleanEnv.ALIBAI_ASSETS_DIR;
        const verRaw = execFileSync(extractedBin, ["--version"], {
          encoding: "utf8",
          env: cleanEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const verOut = verRaw.replace(/[\r\n]+$/, "");
        assertStrictStableVersion(verOut, "CLI --version output");
        assert.equal(verOut, manifest.version, `CLI --version (${verOut}) != manifest.version (${manifest.version})`);
      }
    } finally {
      await rm(extractRoot, { recursive: true, force: true });
    }
  }

  return manifest;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
  const tauriConf = JSON.parse(await readFile(join(tauriDir, "tauri.conf.json"), "utf8"));
  const defaultPubkey = tauriConf?.plugins?.updater?.pubkey?.trim() || "";
  const outDir = resolve(opts.outDir);

  if (opts.verifyOnly) {
    const pubkey = opts.pubkey || defaultPubkey;
    assert.ok(pubkey, "Public key is required for --verify-only (pass --pubkey or configure tauri.conf.json).");
    const manifest = await verifyCliReleaseDir(outDir, pubkey, {
      skipSmokeProbe: opts.skipSmokeProbe,
      allowNonMachoTestBin: opts.allowNonMachoTestBin,
    });
    console.log(`Verified standalone CLI release v${manifest.version} in ${outDir} (manifest + archive signatures, SHA-256, Mach-O minos, layout OK).`);
    return;
  }

  const version = assertStrictStableVersion(opts.version || pkg.version, "version");
  const minAppVersion = assertStrictStableVersion(
    opts.minAppVersion || tauriConf.version,
    "minAppVersion",
  );
  const maxAppVersion = opts.maxAppVersion
    ? assertStrictStableVersion(opts.maxAppVersion, "maxAppVersion")
    : null;
  const tag = opts.tag || `cli-v${version}`;
  const srcBin = resolve(opts.bin || defaultSidecarBin(opts.arch));
  const srcResources = resolve(opts.resourcesDir);

  assert.ok(existsSync(srcBin), `CLI binary not found: ${srcBin}`);
  let minMacosVersion;
  if (opts.allowNonMachoTestBin) {
    minMacosVersion = assertStrictMacosVersion(
      opts.minMacosVersion || "13.0",
      "minMacosVersion",
    );
  } else {
    const validatedMacho = await validateMachoSlicesForRelease(
      srcBin,
      opts.arch,
      opts.minMacosVersion || null,
    );
    minMacosVersion = validatedMacho.minMacosVersion;
  }
  for (const rel of [
    join("viewer", "index.html"),
    join("browser", "grouped-evidence.js"),
    join("skills", "alibai", "SKILL.md"),
  ]) {
    assert.ok(existsSync(join(srcResources, rel)), `Staged resource missing: ${join(srcResources, rel)}`);
  }

  await mkdir(outDir, { recursive: true });
  const stageRoot = await mkdtemp(join(tmpdir(), "alibai-cli-rel-stage-"));
  const archiveName = `alibai-cli-${version}-darwin-${opts.arch}.tar.gz`;
  const archivePath = join(outDir, archiveName);

  try {
    await mkdir(join(stageRoot, "bin"), { recursive: true });
    await mkdir(join(stageRoot, "resources"), { recursive: true });
    const stagedBin = join(stageRoot, "bin", "alibai");
    await copyFile(srcBin, stagedBin);
    await chmod(stagedBin, 0o755);
    await cp(srcResources, join(stageRoot, "resources"), { recursive: true });

    // Create deterministic clean tarball without macOS AppleDouble (`._*`) extended attributes.
    execFileSync("tar", ["-czf", archivePath, "-C", stageRoot, "bin", "resources"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    await rm(stageRoot, { recursive: true, force: true });
  }

  const archiveBytes = await readFile(archivePath);
  const archiveSha256 = sha256Hex(archiveBytes);
  const archiveSize = statSync(archivePath).size;

  let testKeypair = null;
  let verifyPubkey = opts.pubkey || defaultPubkey;
  let archiveSig;

  if (opts.ephemeralTestKey) {
    testKeypair = generateEphemeralMinisignKeypair();
    verifyPubkey = testKeypair.tauriPubkeyB64;
    archiveSig = signMinisignPrehashedTauriB64(testKeypair, archiveBytes, archiveName);
    await writeFile(`${archivePath}.sig`, `${archiveSig}\n`, "utf8");
    await writeFile(join(outDir, "test-pubkey.b64"), `${verifyPubkey}\n`, "utf8");
  } else {
    signWithTauriCli(archivePath);
    archiveSig = (await readFile(`${archivePath}.sig`, "utf8")).trim();
  }

  const downloadBase = opts.baseDownloadUrl
    ? opts.baseDownloadUrl.replace(/\/+$/, "")
    : `https://github.com/${opts.repo}/releases/download/${encodeURIComponent(tag)}`;
  const artifactUrl = `${downloadBase}/${encodeURIComponent(archiveName)}`;

  const entry = {
    platform: "darwin",
    arch: opts.arch,
    url: artifactUrl,
    sha256: archiveSha256,
    signature: archiveSig,
    size: archiveSize,
  };

  const platforms =
    opts.arch === "universal"
      ? {
          "darwin-universal": entry,
          "darwin-aarch64": entry,
          "darwin-x86_64": entry,
        }
      : { [`darwin-${opts.arch}`]: entry };

  const manifest = {
    schemaVersion: 1,
    version,
    pubDate: new Date().toISOString(),
    notes: opts.notes || `Alibai CLI v${version}`,
    minAppVersion,
    maxAppVersion,
    minMacosVersion,
    platforms,
  };

  const manifestPath = join(outDir, "cli-latest.json");
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(manifestPath, manifestJson, "utf8");

  if (opts.ephemeralTestKey) {
    const manifestSig = signMinisignPrehashedTauriB64(
      testKeypair,
      Buffer.from(manifestJson, "utf8"),
      "cli-latest.json",
    );
    await writeFile(`${manifestPath}.sig`, `${manifestSig}\n`, "utf8");
  } else {
    signWithTauriCli(manifestPath);
  }

  await writeFile(
    join(outDir, "SHA256SUMS.txt"),
    `${archiveSha256}  ${archiveName}\n${sha256Hex(Buffer.from(manifestJson, "utf8"))}  cli-latest.json\n`,
    "utf8",
  );

  // Immediately self-verify the generated release artifacts!
  await verifyCliReleaseDir(outDir, verifyPubkey, {
    skipSmokeProbe: opts.skipSmokeProbe,
    allowNonMachoTestBin: opts.allowNonMachoTestBin,
  });

  console.log(
    `Packaged and verified standalone CLI v${version} (${archiveName}, ${archiveSize} bytes, sha256=${archiveSha256.slice(0, 12)}…) in ${outDir}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
