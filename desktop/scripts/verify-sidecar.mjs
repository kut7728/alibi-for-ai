#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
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

function resolveAssetsDir(explicitAssets) {
  const dir = resolve(explicitAssets || join(tauriDir, "resources"));
  if (!existsSync(join(dir, "viewer", "index.html")) || !existsSync(join(dir, "browser", "grouped-evidence.js"))) {
    throw new Error(
      `Staged viewer/browser assets not found under ${dir}. Run ./desktop/scripts/build-sidecar.sh first.`,
    );
  }
  return dir;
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

  const samplePath = join(repoRoot, "examples", "cart-rounding");
  const sample = JSON.parse(await readFile(join(samplePath, "run.json"), "utf8"));
  const exhibitId = sample.steps[0].id;

  const tempRoot = await mkdtemp(join(tmpdir(), "alibai-sidecar-test-"));
  const dataDir = join(tempRoot, "data");
  const configDir = join(tempRoot, "config");
  const runDir = join(dataDir, "runs", sample.id);

  let child;
  let stderr = "";
  try {
    await mkdir(configDir, { recursive: true });
    await cp(samplePath, runDir, { recursive: true });

    child = spawn(sidecarBin, ["serve", "--port", "0", "--no-browser", "--json"], {
      cwd: tempRoot,
      env: {
        ...process.env,
        ALIBAI_ASSETS_DIR: assetsDir,
        ALIBAI_DATA_DIR: dataDir,
        ALIBAI_CONFIG_DIR: configDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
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
      ["/viewer.css", /text\/css/],
      ["/tokens.css", /text\/css/],
      ["/grouped-evidence.js", /text\/javascript/],
      ["/device-state.js", /text\/javascript/],
      ["/favicon.svg", /image\/svg\+xml/],
      ["/fonts/IBMPlexSans-Regular-Latin1.woff2", /font\/woff2/],
    ];
    for (const [route, expectedType] of staticChecks) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected 200 for ${route}`);
      assert.match(res.headers.get("content-type") ?? "", expectedType, `Unexpected content-type for ${route}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.ok(bytes.length > 0, `Expected non-empty body for ${route}`);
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

    console.log(`Sidecar verification passed (${sidecarBin}): all viewer/API endpoints & stdin EOF shutdown OK.`);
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
