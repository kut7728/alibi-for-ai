const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { cp, mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { once } = require("node:events");
const sample = require("../examples/cart-rounding/run.json");

const cli = join(__dirname, "../dist/cli.js");

async function readLine(stream, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for line; received: ${JSON.stringify(buffer)}`));
    }, timeoutMs);
    const onData = (chunk) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        cleanup();
        resolve(buffer.slice(0, newline));
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`Stream ended before newline; received: ${JSON.stringify(buffer)}`));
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

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("alibai serve emits ready JSON, respects ALIBAI_DATA_DIR/ALIBAI_CONFIG_DIR, and exits on stdin EOF", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-serve-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const runDir = join(dataDir, "runs", sample.id);
  await cp(join(__dirname, "../examples/cart-rounding"), runDir, { recursive: true });

  const child = spawn(process.execPath, [cli, "serve", "--port", "0", "--no-browser", "--json"], {
    cwd: root,
    env: { ...process.env, ALIBAI_DATA_DIR: dataDir, ALIBAI_CONFIG_DIR: configDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  const line = await readLine(child.stdout);
  const ready = JSON.parse(line);
  assert.equal(typeof ready.port, "number");
  assert.ok(ready.port > 0 && ready.port <= 65535);
  assert.equal(ready.url, `http://127.0.0.1:${ready.port}`);

  const html = await fetch(ready.url);
  assert.equal(html.status, 200);
  assert.match(await html.text(), /<main id="app"/);

  const api = await fetch(`${ready.url}/api/runs`);
  assert.equal(api.status, 200);
  const body = await api.json();
  assert.equal(body.runs.length, 1);
  assert.equal(body.runs[0].id, sample.id);

  child.stdin.end();
  const [code, signal] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.equal(signal, null);
});

test("alibai serve binds an explicit port, honors ALIBAI_ASSETS_DIR, and shuts down on SIGTERM", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-serve-port-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const assetsDir = join(root, "assets");
  await mkdir(join(assetsDir, "viewer"), { recursive: true });
  await mkdir(join(assetsDir, "browser"), { recursive: true });
  await writeFile(join(assetsDir, "viewer", "index.html"), "<!doctype html><main>custom-assets</main>");
  await writeFile(join(assetsDir, "browser", "grouped-evidence.js"), "export const marker = 'ok';\n");

  const port = await freePort();
  const child = spawn(process.execPath, [cli, "serve", "--port", String(port), "--no-browser", "--lang", "ko", "--json"], {
    cwd: root,
    env: {
      ...process.env,
      ALIBAI_DATA_DIR: dataDir,
      ALIBAI_CONFIG_DIR: configDir,
      ALIBAI_ASSETS_DIR: assetsDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });

  const line = await readLine(child.stdout);
  const ready = JSON.parse(line);
  assert.equal(ready.port, port);
  assert.equal(ready.url, `http://127.0.0.1:${port}/?lang=ko`);

  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  assert.equal(await index.text(), "<!doctype html><main>custom-assets</main>");

  const moduleRes = await fetch(`http://127.0.0.1:${port}/grouped-evidence.js`);
  assert.equal(moduleRes.status, 200);
  assert.match(await moduleRes.text(), /marker = 'ok'/);

  child.kill("SIGTERM");
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
});

test("alibai serve rejects invalid --port values", async () => {
  for (const bad of ["-1", "65536", "abc", ""]) {
    const child = spawn(process.execPath, [cli, "serve", "--port", bad, "--no-browser", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "exit");
    assert.equal(code, 1, `expected exit 1 for --port ${JSON.stringify(bad)}`);
    assert.match(stderr, /--port must be an integer between 0 and 65535/);
  }
});
