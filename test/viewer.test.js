const assert = require("node:assert/strict");
const { execFile, spawn } = require("node:child_process");
const { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } = require("node:fs/promises");
const { once } = require("node:events");
const { createServer, get } = require("node:http");
const { tmpdir } = require("node:os");
const { extname, join } = require("node:path");
const { test } = require("node:test");
const { promisify } = require("node:util");
const { runInNewContext } = require("node:vm");
const { startViewer } = require("../dist/viewer");
const { saveJson } = require("../dist/files");
const { buildPages } = require("../scripts/build-pages");
const sample = require("../examples/cart-rounding/run.json");
const sampleComments = require("../examples/cart-rounding/comments.json");

const invalidId = "10000000-0000-0000-0000-000000000000";
const otherId = "20000000-0000-0000-0000-000000000000";
const hostileTitle = "<img src=x onerror=alert(1)> Basket";
const viewer = join(__dirname, "../viewer");

test("viewer dictionaries share keys and interpolation parameters", async () => {
  const source = await readFile(join(viewer, "messages.js"), "utf8");
  const { messages, translate } = runInNewContext(source + "\n({ messages, translate })");
  const keys = Object.keys(messages.en).sort();
  const parameters = (text) => text.match(/\{\w+\}/g)?.sort() ?? [];
  for (const locale of ["ko", "ja"]) {
    assert.deepEqual(Object.keys(messages[locale]).sort(), keys);
    for (const key of keys) assert.deepEqual(parameters(messages[locale][key]), parameters(messages.en[key]), key);
  }
  assert.equal(translate("ko", "caseFiles"), messages.ko.caseFiles);
  delete messages.ko.caseFiles;
  assert.equal(translate("ko", "caseFiles"), "Case files");
  delete messages.en.caseFiles;
  assert.equal(translate("ko", "caseFiles"), "caseFiles");
  assert.equal(translate("ko", "constructor"), "constructor");
});

test("comment Markdown escapes HTML and links only http(s) URLs", async () => {
  const source = await readFile(join(viewer, "evidence.js"), "utf8");
  const markdown = runInNewContext(source + "\nmarkdownToHtml");
  const link = (href, text = href) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;
  assert.equal(markdown("<img src=x onerror=alert(1)>"), "<p>&#60;img src=x onerror=alert(1)&#62;</p>");
  assert.equal(markdown("<script>alert(1)</script>"), "<p>&#60;script&#62;alert(1)&#60;/script&#62;</p>");
  assert.equal(markdown("[x](javascript:alert(1))"), "<p>[x](javascript:alert(1))</p>");
  assert.equal(markdown("[x](data:text/html,<b>)"), "<p>[x](data:text/html,&#60;b&#62;)</p>");
  assert.equal(markdown("javascript:alert(1)"), "<p>javascript:alert(1)</p>");
  assert.equal(markdown('[a"b](https://x.test/" onmouseover="alert(1))'), `<p>[a&#34;b](${link("https://x.test/")}&#34; onmouseover=&#34;alert(1))</p>`);
  assert.equal(markdown('https://x.test/"onmouseover="alert(1)'),
    `<p>${link("https://x.test/")}&#34;onmouseover=&#34;alert(1)</p>`);
  assert.equal(markdown("[**docs**](https://x.test/a?b=1&c=2)"), `<p>${link("https://x.test/a?b=1&#38;c=2", "<strong>docs</strong>")}</p>`);
  assert.equal(markdown("See https://x.test/path."), `<p>See ${link("https://x.test/path")}.</p>`);
  assert.equal(markdown("**bold** and `<b>code</b>` and **`x`**"),
    "<p><strong>bold</strong> and <code>&#60;b&#62;code&#60;/b&#62;</code> and **<code>x</code>**</p>");
  assert.equal(markdown("`https://x.test`"), "<p><code>https://x.test</code></p>");
  assert.equal(markdown("one\ntwo\n\nthree"), "<p>one<br>two</p><p>three</p>");
  assert.equal(markdown("before\n```js\n<i>**not bold**</i>\nhttps://x.test\n```\nafter"),
    "<p>before</p><pre><code>&#60;i&#62;**not bold**&#60;/i&#62;\nhttps://x.test</code></pre><p>after</p>");
  assert.equal(markdown("# heading\n- item\n> quote _em_"), "<p># heading<br>- item<br>&#62; quote _em_</p>");
  assert.equal(markdown(""), "");
});

test("viewer resolves locale from URL, storage and supported browser language in order", async () => {
  const source = await readFile(join(viewer, "messages.js"), "utf8");
  const resolve = runInNewContext(source + "\nresolveLocale");
  assert.equal(resolve("ja", "ko", ["en-US"]), "ja");
  assert.equal(resolve("KO", "ja", ["en-US"]), "ko");
  assert.equal(resolve("kO-Kr", "ja", ["en-US"]), "ko");
  assert.equal(resolve("ja-JP", "ko", ["en-US"]), "ja");
  assert.equal(resolve("ko-", "ja", ["en-US"]), "ja");
  assert.equal(resolve("fr-FR", "ko", ["ja-JP"]), "ko");
  assert.equal(resolve("zz", "xx", ["fr-FR", "ko-KR", "en-US"]), "ko");
  assert.equal(resolve(null, null, ["de", "ja-JP"]), "ja");
  assert.equal(resolve(null, null, ["en-GB", "ja-JP"]), "en");
  assert.equal(resolve("__proto__", "constructor", ["de"]), "en");
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "alibai-viewer-"));
  const configRoot = await mkdtemp(join(tmpdir(), "alibai-viewer-config-"));
  const dataRoot = await mkdtemp(join(tmpdir(), "alibai-viewer-data-"));
  const configDir = join(configRoot, "shared");
  const configPath = join(configDir, "config.json");
  const dataDir = join(dataRoot, "data");
  const previousConfigDir = process.env.ALIBAI_CONFIG_DIR;
  const previousDataDir = process.env.ALIBAI_DATA_DIR;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  process.env.ALIBAI_DATA_DIR = dataDir;
  t.after(() => {
    if (previousConfigDir === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = previousConfigDir;
    if (previousDataDir === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = previousDataDir;
    return Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(configRoot, { recursive: true, force: true }),
      rm(dataRoot, { recursive: true, force: true }),
    ]);
  });
  const runs = join(dataDir, "runs");
  const directory = join(runs, sample.id);
  const example = join(__dirname, "../examples/cart-rounding");
  await cp(example, directory, { recursive: true, filter: (path) => path !== join(example, "comments.json") });
  const run = { ...structuredClone(sample), title: hostileTitle };
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  await mkdir(join(runs, invalidId));
  await writeFile(join(runs, invalidId, "run.json"), "invalid JSON");
  const { server, url } = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { url, root, runs, directory, server, run, configDir, configPath, dataDir };
}

test("viewer serves v1 evidence and invalid runs over loopback", async (t) => {
  const { url, server, run } = await fixture(t);
  assert.equal(server.address().address, "127.0.0.1");
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
  assert.match(response.headers.get("content-security-policy"), /font-src 'self'/);
  assert.match(response.headers.get("content-security-policy"), /img-src 'self'/);
  const html = await response.text();
  assert.match(html, /<main id="app"/);
  assert.match(html, /<link rel="icon" href="\.\/favicon\.ico" sizes="48x48">/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\.\/favicon\.svg">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\.\/favicon-32x32\.png">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="16x16" href="\.\/favicon-16x16\.png">/);
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\.\/apple-touch-icon\.png">/);
  assert.match(html, /<a class="logo" href="#">\s*<svg class="logo-mark"/);
  for (const asset of ["tokens.css", "viewer.css", "viewer.js", "messages.js", "evidence.js", "devices.js", "targets.js", "grouped-view.js", "device-state.js", "grouped-evidence.js"]) {
    assert.equal((await fetch(url + asset)).status, 200);
  }
  for (const [file, contentType] of [
    ["favicon.ico", "image/x-icon"],
    ["favicon.svg", "image/svg+xml"],
    ["favicon-16x16.png", "image/png"],
    ["favicon-32x32.png", "image/png"],
    ["apple-touch-icon.png", "image/png"],
    ["symbol.svg", "image/svg+xml"],
  ]) {
    const asset = await fetch(url + file);
    assert.equal(asset.status, 200, file);
    assert.equal(asset.headers.get("content-type"), contentType, file);
    assert.equal(asset.headers.get("x-content-type-options"), "nosniff", file);
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), await readFile(join(viewer, file)), file);
  }
  for (const rejected of ["other.svg", "other.png", "other.ico", "%2e%2e%2fassets%2fbrand%2fsymbol.svg", "favicon.ico/%2e%2e/package.json", "favicon.ico/extra"]) {
    assert.equal((await fetch(url + rejected)).status, 404, rejected);
  }
  const removedFonts = ["Sans-Regular", "Sans-SemiBold", "SansCondensed-Bold", "Mono-Regular", "Mono-SemiBold", "Mono-Bold"];
  for (const font of removedFonts) {
    assert.equal((await fetch(url + `fonts/IBMPlex${font}-Latin1.woff2`)).status, 404);
  }
  assert.equal((await fetch(url + "fonts/OFL.txt")).status, 404);
  const list = await (await fetch(url + "api/runs")).json();
  assert.deepEqual(list.runs, [run]);
  assert.equal(Object.hasOwn(list, "runTranslations"), false);
  assert.deepEqual(list.invalidRuns.map(({ id }) => id), [invalidId]);
  assert.match(list.invalidRuns[0].error, /invalid JSON/);
  const { port } = server.address();
  for (const [headers, expected] of [
    ...["127.0.0.1", "localhost", "[::1]"].map((host) => [{ Host: `${host}:${port}` }, 200]),
    [{ Host: `example.com:${port}` }, 403],
    [{ Host: "localhost:0" }, 403],
    [{ "Sec-Fetch-Site": "cross-site" }, 403],
  ]) {
    const { status, body } = await new Promise((resolve, reject) => {
      get(url + "api/runs", { headers }, (response) => {
        let body = "";
        response.setEncoding("utf8").on("data", (chunk) => { body += chunk; });
        response.on("end", () => resolve({ status: response.statusCode, body }));
      }).on("error", reject);
    });
    assert.equal(status, expected, JSON.stringify(headers));
    if (expected === 403 && headers.Host) assert.match(body, /127\.0\.0\.1 URL printed by alibai open/);
  }
  assert.equal((await fetch(url + "api/runs", { method: "POST" })).status, 405);
});

test("viewer reads and edits comments without rewriting recorded evidence", async (t) => {
  const { url, directory, run } = await fixture(t);
  const [step] = run.steps;
  const [check] = run.checks;
  const path = `api/comments/${run.id}`;
  const comment = { id: otherId, action: "add", text: "  Include the receipt.  " };
  const write = (exhibit, body = comment) => fetch(`${url}${path}/${exhibit}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const original = await readFile(join(directory, "run.json"));
  assert.deepEqual(await (await fetch(url + path)).json(), {});
  const [ui, logic] = await Promise.all([write(step.id), write(check.id, { ...comment, text: "Check the total." })]);
  assert.equal(ui.status, 200);
  assert.equal(logic.status, 200);
  const [created] = await ui.json();
  assert.equal(created.id, comment.id);
  assert.equal(created.text, "Include the receipt.");
  assert.equal(created.createdAt, new Date(created.createdAt).toISOString());
  assert.deepEqual(await (await write(step.id)).json(), [created]);
  assert.equal((await write(step.id, { ...comment, text: "Conflicting add." })).status, 409);
  const edit = { ...comment, action: "edit", text: "Attach the receipt." };
  const [edited] = await (await write(step.id, edit)).json();
  assert.equal(edited.text, "Attach the receipt.");
  assert.equal(edited.createdAt, created.createdAt);
  assert.equal(edited.updatedAt, new Date(edited.updatedAt).toISOString());
  const saved = await (await fetch(url + path)).json();
  assert.deepEqual(saved, { [step.id]: [edited], [check.id]: await logic.json() });
  assert.deepEqual(JSON.parse(await readFile(join(directory, "comments.json"), "utf8")), saved);
  assert.deepEqual(await (await write(step.id, { id: comment.id, action: "delete" })).json(), []);
  const stale = await write(step.id, edit);
  assert.equal(stale.status, 409);
  assert.deepEqual(await (await fetch(url + path)).json(), { [check.id]: saved[check.id] });
  assert.deepEqual(await readFile(join(directory, "run.json")), original);
});

test("viewer sends a fresh snapshot only when run or comment data changes", async (t) => {
  const { url, run, directory } = await fixture(t);
  const list = url + "api/runs";
  const comments = url + `api/comments/${run.id}`;
  const etag = async (path) => {
    const response = await fetch(path);
    const tag = response.headers.get("ETag");
    assert.ok(tag);
    await response.json();
    return tag;
  };
  const conditional = (path, tag) => fetch(path, { headers: { "If-None-Match": tag } });
  const [listTag, commentsTag] = await Promise.all([etag(list), etag(comments)]);
  assert.equal((await conditional(list, listTag)).status, 304);
  assert.equal((await conditional(comments, commentsTag)).status, 304);

  run.title = "Updated from disk";
  const sidecar = { [run.steps[0].id]: [{ id: otherId, text: "Added from disk", createdAt: run.createdAt }] };
  await saveJson(directory, "run.json", run);
  await saveJson(directory, "comments.json", sidecar);
  const [updatedList, updatedComments] = await Promise.all([
    conditional(list, listTag), conditional(comments, commentsTag),
  ]);
  assert.equal(updatedList.status, 200);
  assert.equal(updatedComments.status, 200);
  assert.notEqual(updatedList.headers.get("ETag"), listTag);
  assert.notEqual(updatedComments.headers.get("ETag"), commentsTag);
  assert.deepEqual((await updatedList.json()).runs, [run]);
  assert.deepEqual(await updatedComments.json(), sidecar);
  await rm(join(directory, "comments.json"));
  assert.deepEqual(await (await conditional(comments, updatedComments.headers.get("ETag"))).json(), {});
});

test("run deletion API validates requests before touching a record", async (t) => {
  const { url, run, directory } = await fixture(t);
  const origin = new URL(url).origin;
  const path = url + "api/runs/delete";
  const post = (value, headers = {}, target = path) => fetch(target, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(value),
  });
  const postRaw = (rawBody, headers = {}, target = path) => fetch(target, {
    method: "POST", headers, body: rawBody,
  });
  // Allow paths: plain local browser same-origin JSON (with or without Sec-Fetch-Site: same-origin, no desktop token required).
  const previewOk = await post({ action: "preview", runs: [run.id] }, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(previewOk.status, 200);
  const previewJson = await previewOk.json();
  assert.equal(previewJson.results.length, 1);
  assert.equal(previewJson.results[0].id, run.id);
  assert.equal(previewJson.results[0].comments, 0);
  assert.equal(previewJson.results[0].exhibits, 10);
  assert.equal(previewJson.results[0].screenshots, 8);
  assert.match(previewJson.results[0].revision, /^[0-9a-f]{64}$/);
  const body = { action: "delete", runs: [{ id: run.id, comments: 0, revision: previewJson.results[0].revision }] };
  const charsetOk = await post({ action: "preview", runs: [run.id] }, { "Content-Type": "APPLICATION/JSON; charset=utf-8" });
  assert.equal(charsetOk.status, 200);
  // Reject paths MUST fail before body parsing (malformed/oversized bodies still yield 403/415, not 400/413).
  for (const raw of [JSON.stringify(body), "{not-json", "x".repeat(33000)]) {
    assert.equal((await postRaw(raw, { "Content-Type": "application/json" })).status, 403, "missing Origin");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: "" })).status, 403, "empty Origin");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: "null" })).status, 403, "null Origin");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: "http://localhost:9999" })).status, 403, "wrong port Origin");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: "https://evil.example" })).status, 403, "cross-origin Origin");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "cross-site" })).status, 403, "cross-site");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-site" })).status, 403, "same-site");
    assert.equal((await postRaw(raw, { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "none" })).status, 403, "fetch-site none");
    assert.equal((await postRaw(raw, { Origin: origin })).status, 415, "missing Content-Type");
    assert.equal((await postRaw(raw, { "Content-Type": "text/plain", Origin: origin })).status, 415, "text/plain");
    assert.equal((await postRaw(raw, { "Content-Type": "application/x-www-form-urlencoded", Origin: origin })).status, 415, "form simple request");
  }
  for (const suffix of ["/", "/extra", "%2F", "/%2e%2e/other", "d"]) {
    assert.equal((await post(body, {}, path + suffix)).status, 405);
  }
  const method = await fetch(path, { method: "DELETE" });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get("Allow"), "POST");
  assert.equal((await fetch(path)).status, 405);
  for (const value of [
    null, [], {}, { ...body, extra: true }, { action: "purge", runs: body.runs },
    { ...body, runs: [] }, { ...body, runs: [run.id] }, { ...body, runs: [{ id: run.id, comments: 0 }] },
    { ...body, runs: [{ id: run.id, comments: -1, revision: "0".repeat(64) }] },
    { ...body, runs: [{ id: run.id, comments: 0.5, revision: "0".repeat(64) }] },
    { ...body, runs: [{ id: run.id, comments: 0, revision: "not-hex" }] },
    { ...body, runs: [...body.runs, ...body.runs] },
    { ...body, runs: [{ id: "../" + run.id, comments: 0, revision: "0".repeat(64) }] },
    { ...body, runs: [{ id: run.id + "\n", comments: 0, revision: "0".repeat(64) }] },
    { action: "preview", runs: [run.id, run.id] },
  ]) assert.equal((await post(value)).status, 400, JSON.stringify(value));
  assert.equal((await post("x".repeat(33000))).status, 413);
  assert.equal((await stat(directory)).isDirectory(), true);
});

test("deletion reports partial results and rechecks completion, comments, and locks", async (t) => {
  const { url, root, runs, directory, run } = await fixture(t);
  const openId = "30000000-0000-0000-0000-000000000000";
  const lockedId = "40000000-0000-0000-0000-000000000000";
  const linkId = "50000000-0000-0000-0000-000000000000";
  const { verdict, endedAt, summary, ...open } = run;
  for (const record of [{ ...run, id: otherId }, { ...open, id: openId }, { ...run, id: lockedId }]) {
    await mkdir(join(runs, record.id));
    await saveJson(join(runs, record.id), "run.json", record);
  }
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "keep"), "never remove");
  if (process.platform !== "win32") {
    await symlink(outside, join(runs, linkId), "dir");
    await symlink(outside, join(directory, "screenshots", "linked"), "dir");
  }
  await mkdir(join(runs, lockedId, ".lock"));
  const change = async (action, items, expectedStatus = 200) => {
    const response = await fetch(url + "api/runs/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: new URL(url).origin },
      body: JSON.stringify({ action, runs: items }),
    });
    assert.equal(response.status, expectedStatus);
    return (await response.json()).results;
  };
  const [step] = run.steps;
  const comment = { id: otherId, createdAt: run.createdAt, text: "Synthetic comment" };
  const sidecar = { [step.id]: [comment, { ...comment, id: lockedId }] };
  await saveJson(directory, "comments.json", sidecar);
  const initialPreviews = await change("preview", [run.id, otherId]);
  assert.equal(initialPreviews[0].id, run.id);
  assert.equal(initialPreviews[0].comments, 2);
  assert.match(initialPreviews[0].revision, /^[0-9a-f]{64}$/);
  assert.equal(initialPreviews[1].id, otherId);
  assert.equal(initialPreviews[1].comments, 0);
  assert.match(initialPreviews[1].revision, /^[0-9a-f]{64}$/);
  sidecar[step.id].push({ ...comment, id: openId });
  await saveJson(directory, "comments.json", sidecar);
  const dummyRev = "0".repeat(64);
  const targets = [
    { id: run.id, comments: 2, revision: initialPreviews[0].revision },
    { id: openId, comments: 0, revision: dummyRev },
    { id: lockedId, comments: 0, revision: dummyRev },
    { id: invalidId, comments: 0, revision: dummyRev },
    { id: otherId, comments: 0, revision: initialPreviews[1].revision },
    { id: linkId, comments: 0, revision: dummyRev },
  ];
  const [changed, unfinished, locked, invalid, removed, linked] = await change("delete", targets);
  assert.match(changed.error, /changed since the preview/);
  assert.equal(changed.code, "conflict");
  assert.match(unfinished.error, /still in progress/);
  assert.match(locked.error, /is locked/);
  assert.match(invalid.error, /invalid JSON/);
  assert.deepEqual(removed, { id: otherId, deleted: true });
  assert.match(linked.error, /Expected a directory|was not found/);
  const refreshedPreview = await change("preview", [run.id]);
  assert.equal(refreshedPreview[0].comments, 3);
  assert.notEqual(refreshedPreview[0].revision, initialPreviews[0].revision);
  assert.deepEqual(await change("delete", [{ id: run.id, comments: 3, revision: refreshedPreview[0].revision }]), [{ id: run.id, deleted: true }]);
  assert.deepEqual((await readdir(runs)).sort(), [invalidId, openId, lockedId, ...(process.platform === "win32" ? [] : [linkId])]);
  assert.equal(await readFile(join(outside, "keep"), "utf8"), "never remove");
  assert.equal((await stat(join(runs, lockedId, ".lock"))).isDirectory(), true);
  assert.equal((await fetch(url + `api/comments/${run.id}`)).status, 404);
  assert.equal((await fetch(url + `screenshots/${run.id}/phone-after.webp`)).status, 404);
  assert.match((await change("delete", [{ id: run.id, comments: 3, revision: refreshedPreview[0].revision }]))[0].error, /was not found/);
});

test("local usage measures run files, including comments and images, and ignores links", async (t) => {
  const { url, root, directory, runs } = await fixture(t);
  const path = url + "api/usage";
  const dirs = [directory, join(directory, "screenshots"), join(runs, invalidId)];
  await writeFile(join(directory, "comments.json"), "{}");
  const size = async (dir) => (await Promise.all((await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isFile()).map(async ({ name }) => (await stat(join(dir, name))).size)))
    .reduce((total, bytes) => total + bytes, 0);
  const bytes = (await Promise.all(dirs.map(size))).reduce((total, value) => total + value, 0);
  await writeFile(join(root, "outside"), "outside the run storage");
  if (process.platform !== "win32") {
    await symlink(join(root, "outside"), join(directory, "screenshots", "outside"));
    await symlink(root, join(directory, "linked"), "dir");
    await symlink(directory, join(runs, otherId), "dir");
  }
  assert.deepEqual(await (await fetch(path)).json(), { records: 2, bytes });
  assert.equal((await fetch(path, { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await fetch(path, { method: "POST" })).status, 405);
  assert.equal((await fetch(path + "/")).status, 404);
  await rm(runs, { recursive: true });
  assert.deepEqual(await (await fetch(path)).json(), { records: 0, bytes: 0 });
});

test("comments API rejects invalid IDs, invalid bodies, and cross-origin writes", async (t) => {
  const { url, run, directory, root } = await fixture(t);
  const path = `api/comments/${run.id}/`;
  const valid = `${path}${run.steps[0].id}`;
  const comment = { id: otherId, action: "add", text: "Comment" };
  const body = JSON.stringify(comment);
  const post = (endpoint, options = {}) => fetch(url + endpoint, {
    method: "POST", body, ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
  });
  for (const endpoint of ["api/comments/%2e%2e%2fruns", path + "%2e%2e%2fother", path + "__proto__", path + "short"]) {
    assert.equal((await post(endpoint)).status, 400, endpoint);
  }
  assert.equal((await post(path + otherId)).status, 404);
  assert.equal((await fetch(url + `api/comments/${otherId}`)).status, 404);
  assert.equal((await post(valid, { headers: { Origin: "https://example.com" } })).status, 403);
  assert.equal((await post(valid, { headers: { "Sec-Fetch-Site": "same-site" } })).status, 403);
  assert.equal((await post(valid, { headers: { "Content-Type": "text/plain" } })).status, 415);
  for (const data of ["{", "{}",
    JSON.stringify({ ...comment, id: "../comment" }),
    JSON.stringify({ ...comment, id: otherId + "\n" }),
    JSON.stringify({ ...comment, action: "upsert" }),
    JSON.stringify({ ...comment, text: "   " }),
    JSON.stringify({ ...comment, text: "x".repeat(4001) })]) {
    assert.equal((await post(valid, { body: data })).status, 400);
  }
  assert.equal((await post(valid, { body: "x".repeat(33000) })).status, 413);
  assert.deepEqual(await (await fetch(url + path.slice(0, -1))).json(), {});
  if (process.platform !== "win32") {
    const privatePath = join(root, "private.json");
    await writeFile(privatePath, "{}");
    await symlink(privatePath, join(directory, "comments.json"));
    assert.equal((await post(valid)).status, 500);
    assert.equal((await fetch(url + path.slice(0, -1))).status, 500);
    assert.equal(await readFile(privatePath, "utf8"), "{}");
  }
});

test("viewer excludes runs with duplicate exhibit IDs from the case list", async (t) => {
  const { url, directory, run } = await fixture(t);
  for (const exhibit of [run.steps[0], run.checks[1]]) {
    run.checks[0].id = exhibit.id;
    await writeFile(join(directory, "run.json"), JSON.stringify(run));
    const { runs, invalidRuns } = await (await fetch(url + "api/runs")).json();
    assert.deepEqual(runs, []);
    assert.match(invalidRuns.find(({ id }) => id === run.id).error, /duplicate exhibit id/);
  }
});

test("comments API preserves a malformed sidecar", async (t) => {
  const { url, directory, run } = await fixture(t);
  const path = join(directory, "comments.json");
  const truncated = '{"' + run.steps[0].id + '":[{"text":';
  await writeFile(path, truncated);
  const endpoint = `${url}api/comments/${run.id}`;
  assert.equal((await fetch(endpoint)).status, 500);
  const write = await fetch(`${endpoint}/${run.steps[0].id}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: otherId, action: "add", text: "Keep this note." }),
  });
  assert.equal(write.status, 500);
  assert.equal(await readFile(path, "utf8"), truncated);
});

test("viewer serves only supported referenced images inside their owning run", async (t) => {
  const { url, runs, directory, root, run } = await fixture(t);
  const shots = join(directory, "screenshots");
  await writeFile(join(shots, "unreferenced.png"), "private");
  await writeFile(join(shots, "file.svg"), "<svg></svg>");
  run.steps.push({ ...run.steps[0], id: otherId, before: "screenshots/file.svg", after: "screenshots/link.png" });
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  await mkdir(join(runs, otherId, "screenshots"), { recursive: true });
  await writeFile(join(runs, otherId, "run.json"), JSON.stringify({ ...run, id: otherId, steps: [] }));
  await writeFile(join(runs, otherId, "screenshots", "after.png"), "private");
  if (process.platform !== "win32") {
    await writeFile(join(root, "outside.png"), "private");
    await symlink(join(root, "outside.png"), join(shots, "link.png"));
  }
  const response = await fetch(url + `screenshots/${run.id}/phone-after.webp`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/webp");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(Buffer.from(await response.arrayBuffer()).subarray(8, 12).toString(), "WEBP");
  for (const path of [
    "package.json", "run.json", "src/viewer.ts",
    `screenshots/${run.id}/unreferenced.png`, `screenshots/${run.id}/file.svg`,
    `screenshots/${run.id}/link.png`, `screenshots/${otherId}/after.png`,
    `screenshots/${run.id}/%2E%2E%2Foutside.png`,
  ]) {
    assert.equal((await fetch(url + path)).status, 404, path);
  }
  if (process.platform !== "win32") {
    await rm(shots, { recursive: true });
    await symlink(join(runs, otherId, "screenshots"), shots, "dir");
    assert.equal((await fetch(url + `screenshots/${run.id}/phone-after.webp`)).status, 404);
  }
});

const chromium = process.env.ALIBAI_TEST_CHROMIUM;
const dumpChromium = async (url, profile) => (await promisify(execFile)(chromium, [
  "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--virtual-time-budget=3000", "--dump-dom", `--user-data-dir=${profile}`, url,
], { timeout: 10000 })).stdout;

test("viewer renders case files and exhibits in Chromium", { skip: !chromium, timeout: 25000 }, async (t) => {
  const { url, root, runs, run, directory } = await fixture(t);
  delete run.steps[1].before;
  run.checks.push({ ...run.checks.find(({ result }) => result === "info"), id: otherId, target: "parseOptionalCoupon(code)", expected: null });
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  const localhostUrl = url.replace("127.0.0.1", "localhost");
  const dump = (path, profile) => dumpChromium(localhostUrl + path, join(root, profile));
  const list = await dump("?lang=en", "list-profile");
  assert.match(list, /1 invalid run skipped/);
  assert.match(list, /&lt;img src=x onerror=alert\(1\)&gt; Basket/);
  assert.doesNotMatch(list, /<img\b/);
  assert.match(list, /class="badge fail"><svg[^>]*>.*?<\/svg>Failed<\/span>/);
  assert.doesNotMatch(list, /Alibi holds|Alibi broken|\bExhibit\b|\bExhibits\b/);
  const detail = await dump(`?lang=en#case/${sample.id}`, "detail-profile");
  const [, caseHeaderTop] = detail.match(/<section class="summary case-sticky-header"[^>]*><div class="case-header-top">(.*?)<\/div><div class="case-header-clip">/s) ?? [];
  assert.ok(caseHeaderTop, "Expected the sticky header top row in the case card");
  assert.match(caseHeaderTop, /^<a class="case-back" href="#" aria-label="Back to case files"[^>]*><svg.*?<\/svg><span class="case-back-label">Case files<\/span><\/a>/s);
  assert.match(caseHeaderTop, /<div class="case-header-counts"><span class="case-total-count mono">11 items<\/span><span class="case-collapsed-summary"><span class="mini-pass">Passed 7<\/span><span class="mini-fail">Failed 2<\/span><\/span><\/div><button class="case-menu-trigger"[^>]*aria-haspopup="menu"[^>]*>/s);
  assert.match(detail, /<div class="case-header case-header-meta-top"><div class="case-identity"><p class="label">Case 8b37f2ac<\/p><span class="platform-badge web"><svg.*?<\/span><\/div><span class="badge fail"><svg[^>]*>.*?<\/svg>Failed<\/span><\/div>/s);
  assert.match(detail, /<\/h1><p class="note">[^<]+<\/p><details class="case-metadata"><summary class="case-meta-row"><span class="case-meta-chevron"[^>]*><svg.*?<\/svg><\/span><span class="sr-only">Details<\/span>.*?<span class="case-meta-item case-meta-device"><span class="muted">Screen width<\/span> <strong>375px · 1440px<\/strong><\/span><\/summary><dl class="meta">/s);
  assert.match(detail, /<\/section><nav class="case-navigation"[^>]*><button[^>]*disabled[^>]*aria-label="Previous case".*?<\/button><span class="case-position mono">1 \/ 1<\/span><button[^>]*disabled[^>]*aria-label="Next case".*?<\/button><\/nav><section class="evidence">/s);
  assert.match(detail, /<p class="note">The basket count increases and the confirmation appears\.<\/p>/);
  assert.match(detail, /<figcaption class="label">Before<\/figcaption>.*?<figcaption class="label">After<\/figcaption>/s);
  assert.match(detail, /aria-label="Enlarge Before screenshot — [^"]*"[^>]*aria-haspopup="dialog"/);
  assert.doesNotMatch(detail, /<dialog|type="range"|role="slider"/);
  assert.match(detail, /<time class="exhibit-time mono" datetime="2026-11-26T04:05:00.800Z" title="[^"]+">04:05:00<\/time><span class="badge pass">/);
  assert.match(detail, /class="screenshot-pair capture-stills single\b/);
  assert.equal((detail.match(/class="icon-control compare-toggle"/g) ?? []).length, 5);
  assert.equal((detail.match(/\bshot-open"/g) ?? []).length, 11);
  assert.match(detail, /No screenshot recorded/);
  assert.doesNotMatch(detail, /class="git-changes"/);
  assert.match(detail, /<pre>null<\/pre>/);
  assert.match(detail, /<dt class="label">After<\/dt><dd><span class="muted">Threw: see error<\/span><\/dd>/);
  assert.match(detail, /<dt class="label">Expected<\/dt><dd><span class="muted">No expectation set<\/span><\/dd>/);
  assert.match(detail, /<dt class="label">Expected<\/dt><dd><pre>null<\/pre><\/dd>/);
  assert.doesNotMatch(detail, /class="undefined"/);
  assert.match(detail, /class="error neutral"/);
  assert.match(detail, /ASSERT_EQ_FAILED/);
  assert.match(detail, /Add Grid Linen.*calcTotal\(items\).*Open the basket drawer.*Apply the SAVE10 coupon.*applyCoupon\(code, total\)/s);
  const [ko, ja] = await Promise.all([
    dump("?lang=KO-kr#case/" + sample.id, "korean-profile"),
    dump("?lang=ja-JP#case/" + sample.id, "japanese-profile"),
  ]);
  assert.match(ko, /<html lang="ko"/);
  assert.match(ko, /aria-expanded="false" aria-label="설정"/);
  assert.match(ko, /id="settings-language">언어<\/h2>/);
  assert.match(ko, /한국어" aria-pressed="true"/);
  assert.match(ko, /class="icon-control compare-toggle"[^>]*aria-label="비교 크게 보기"[^>]*><svg/);
  assert.match(ko, /aria-label="사건 기록으로 돌아가기"/);
  assert.match(ko, /증거 타임라인/);
  assert.match(ko, /기댓값이 설정되지 않음/);
  assert.match(ja, /<html lang="ja"/);
  assert.match(ja, /aria-expanded="false" aria-label="設定"/);
  assert.match(ja, /id="settings-theme">テーマ<\/h2>/);
  assert.match(ja, /日本語" aria-pressed="true"/);
  assert.match(ja, /class="icon-control compare-toggle"[^>]*aria-label="比較を拡大"[^>]*><svg/);
  assert.match(ja, /aria-label="事件記録に戻る"/);
  assert.match(ja, /証拠のタイムライン/);
  assert.match(ja, /期待値が設定されていません/);
  assert.match(ko, /class="badge fail"><svg[^>]*>.*?<\/svg>실패<\/span>/);
  assert.match(ja, /class="badge fail"><svg[^>]*>.*?<\/svg>失敗<\/span>/);
  for (const localized of [ko, ja]) {
    assert.doesNotMatch(localized, /Alibi holds|Alibi broken|\bExhibit\b|\bExhibits\b/);
    assert.match(localized, /ASSERT_EQ_FAILED/);
    assert.match(localized, new RegExp('title="' + sample.createdAt + '"'));
  }
  const dirty = {
    ...sample, id: otherId, steps: [], checks: [],
    git: {
      ...sample.git, dirty: true,
      startChanges: { paths: ["src/cart.js", "<img src=x onerror=alert(1)>"], diffSha256: "a".repeat(64) },
      endChanges: { paths: ["src/cart.js"], diffSha256: null },
    },
  };
  await mkdir(join(runs, dirty.id));
  await writeFile(join(runs, dirty.id, "run.json"), JSON.stringify(dirty));
  const changedCase = (locale) => dump(`?lang=${locale}#case/${dirty.id}`, `${locale}-dirty-profile`);
  const [changed, changedKo, changedJa] = await Promise.all(["en", "ko", "ja"].map(changedCase));
  assert.match(changed, /<span class="case-total-count mono">0 items<\/span>/);
  assert.match(changed, /<dt>Started<\/dt><dd><details><summary title="a{64}">Uncommitted changes \(2 files, hash a{12}\)<\/summary>/);
  assert.match(changed, /<dt>Ended<\/dt><dd><details><summary>Uncommitted changes \(1 file, hash unavailable\)<\/summary>/);
  assert.match(changed, /<ul><li><code>src\/cart\.js<\/code><\/li><li><code>&lt;img src=x onerror=alert\(1\)&gt;<\/code><\/li><\/ul>/);
  assert.doesNotMatch(changed, /<details open|<img\b/);
  assert.match(changedKo, /커밋되지 않은 변경 사항 \(파일 2개, 해시 a{12}\)/);
  assert.match(changedJa, /未コミットの変更（2 ファイル、ハッシュ a{12}）/);
  assert.match(changed, new RegExp(`href="#case/${sample.id}" aria-label="Previous case"`));
  assert.match(changed, /<button[^>]*disabled[^>]*aria-label="Next case"/);
});

async function probeViewports(t, probe, viewports, locales, site) {
  const root = await mkdtemp(join(tmpdir(), "alibai-viewports-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = site ?? root;
  if (!site) {
    await cp(viewer, directory, { recursive: true });
    await cp(join(__dirname, "../dist/browser"), directory, { recursive: true });
    await writeFile(join(directory, "runs.json"), JSON.stringify({ project: "Probe", runs: [], invalidRuns: [] }));
  }
  const script = join(directory, "measure.js");
  await writeFile(script, `(${probe})().catch((error) => parent.postMessage({ error: String(error) }, "*"));`);
  const index = await readFile(join(directory, "index.html"), "utf8");
  const template = site ? index : index.replace('<html lang="en">', '<html lang="en" data-runs-url="./runs.json">');
  await writeFile(join(directory, "probe.html"), template
    .replace("</head>", '<script defer src="./measure.js"></script></head>'));
  const frames = viewports.flatMap(([width, height]) => locales.map((locale) =>
    `<iframe width="${width}" height="${height}" src="./probe.html?lang=${locale}"></iframe>`));
  const page = join(directory, "viewports.html");
  await writeFile(page, `<!doctype html><script>
    addEventListener("message", ({ data }) => {
      document.body.appendChild(document.createElement("output")).textContent = JSON.stringify(data);
    });
    </script><body>${frames.join("")}</body>`);
  const url = (await serveSite(t, directory)) + "viewports.html";
  const html = await dumpChromium(url, join(root, "profile"));
  return [...html.matchAll(/<output>(.*?)<\/output>/g)].map(([, result]) => JSON.parse(result));
}

async function serveSite(t, directory) {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".ico": "image/x-icon", ".svg": "image/svg+xml",
    ".css": "text/css", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2" };
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const path = pathname === "/" ? "index.html" : pathname;
    try {
      const data = await readFile(join(directory, path));
      response.setHeader("Content-Type", types[extname(path)] ?? "application/octet-stream");
      response.end(data);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}/`;
}

async function connectChromium(t, root, onEvent) {
  const profile = await mkdtemp(`${root}-chromium-`);
  const browser = spawn(chromium, ["--headless", "--no-first-run", "--remote-debugging-pipe",
    `--user-data-dir=${profile}`], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => browser.once("exit", resolve));
  t.after(async () => {
    try { await Promise.race([send("Browser.close"), new Promise((r) => setTimeout(r, 300))]); } catch {}
    browser.stdio[3].destroy();
    browser.stdio[4].destroy();
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill();
      const forceKill = setTimeout(() => {
        if (browser.exitCode === null && browser.signalCode === null) browser.kill("SIGKILL");
      }, 500);
      forceKill.unref();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
      clearTimeout(forceKill);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let seq = 0;
  let buffer = "";
  let sessionId;
  const pending = new Map();
  browser.stdio[4].setEncoding("utf8").on("data", (data) => {
    const packets = (buffer + data).split("\0");
    buffer = packets.pop();
    for (const packet of packets) {
      const { id, error, result, method, params } = JSON.parse(packet);
      if (method) onEvent?.(method, params);
      const request = pending.get(id);
      if (!request) continue;
      pending.delete(id);
      if (error) request.reject(new Error(error.message));
      else request.resolve(result);
    }
  });
  browser.once("exit", (code) => {
    for (const { reject } of pending.values()) reject(new Error(`Chromium exited (${code})`));
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
  const target = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { ...target, flatten: true }));
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const waitFor = (predicate) => evaluate(`new Promise((resolve) => {
    const timer = setInterval(() => { if (${predicate}) { clearInterval(timer); resolve(true); } }, 25);
  })`);
  return { send, evaluate, waitFor };
}

test("typed checkpoint images render in timeline, grouped view, HTML and PDF", { skip: !chromium, timeout: 20000 }, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const [code, design, reference] = run.steps;
  const { before, after } = code;
  const frameUrl = "https://www.figma.com/design/TestFixtureOnly123?node-id=123-456";
  const acquisition = (id, sha, byte) => ({ id, sha, dirty: false, capturedAt: run.createdAt, artifactSha256: byte.repeat(64) });
  run.git = { baseSha: "a".repeat(40), headSha: "b".repeat(40), branch: "main", dirty: false };
  code.checkpoint = design.checkpoint = reference.checkpoint = "open-cart";
  code.action = design.action = reference.action = "Same checkpoint";
  Object.assign(code, { device: "HeadlessChrome/159.0.0.0", os: "Test OS", design: { image: reference.after, frameUrl }, capture: {
    adapter: "chromium-html", entry: "index.html", replaySha256: "c".repeat(64),
    base: acquisition(invalidId, run.git.baseSha, "a"), final: acquisition(otherId, run.git.headSha, "b"),
  } });
  delete design.before;
  design.design = { image: before, frameUrl };
  reference.reference = reference.after;
  delete reference.before;
  delete reference.after;
  run.steps = [code, design, reference];
  run.checks = [];
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelectorAll(".capture-stills").length === 3');
  assert.equal(await evaluate('document.querySelector(".screenshot-title, .capture-panel")'), null);
  const shared = "./screenshots/" + run.id + "/" + after.split("/")[1];
  assert.equal(await evaluate('document.querySelectorAll(\'.exhibit:first-child img[src="' + shared + '"]\').length'), 1);
  await evaluate('window.gallery = document.querySelector(".exhibit:first-child .capture-gallery");');
  const sliderSelector = 'input[type=range], [role=slider]';
  const press = async (key, code, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: key === "Enter" ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode,
      ...(key === "Enter" ? { text: "\r" } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };
  let position = "50";
  for (const [width, height] of [[1280, 900], [390, 844], [667, 230]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
    const details = await evaluate(`(() => {
      const figures = [...gallery.querySelectorAll(".capture-stills figure")];
      const bounds = figures.map((figure) => figure.querySelector("img").getBoundingClientRect());
      const captions = (container) => [...container.querySelectorAll("figcaption")].map((item) => item.textContent);
      return {
        viewport: innerWidth,
        captions: captions(gallery),
        designPair: captions(document.querySelector(".exhibit:nth-child(2)")),
        count: gallery.querySelectorAll("img").length,
        sliders: document.querySelectorAll(${JSON.stringify(sliderSelector)}).length,
        frameHref: gallery.querySelector("figure:first-child .shot-copy + .shot-link").href,
        frameLinks: gallery.querySelectorAll(".shot-link").length,
        footerIcon: Boolean(gallery.querySelector(".capture-stills ~ .capture-footer button.icon-control svg")),
        row: bounds.every((image, i) => i === 0 || (image.left > bounds[i - 1].right && Math.abs(image.top - bounds[0].top) < 1)),
        fit: document.documentElement.scrollWidth <= innerWidth &&
          bounds.every((image) => image.width > 0 && image.left >= 0 && image.right <= innerWidth),
      };
    })()`);
    assert.deepEqual(details, {
      viewport: width, captions: ["Figma frame (supplied export)", "Before", "After"],
      designPair: ["Figma frame (supplied export)", "Current app (supplied)"],
      count: 3, sliders: 0, frameHref: frameUrl, frameLinks: 1, footerIcon: true, row: true, fit: true,
    });
    const scroll = await evaluate('gallery.querySelector(".compare-toggle").scrollIntoView({ block: "center" }); gallery.querySelector(".compare-toggle").focus({ preventScroll: true }); [scrollX, scrollY]');
    assert.ok(scroll[1] > 0);
    await press("Enter", "Enter", 13);
    await evaluate('window.large = gallery.querySelector(".compare-dialog");');
    assert.deepEqual(await evaluate(`[
      large.querySelectorAll(${JSON.stringify(sliderSelector)}).length,
      large.querySelectorAll(".capture-trio img").length,
      large.querySelector("figure img").alt,
      large.querySelector("figure .shot-copy + .shot-link").href,
      large.querySelector(".screenshot-title, .capture-panel") === null,
      large.querySelector("input").value,
    ]`), [1, 3, "Figma frame (supplied export) — Same checkpoint", frameUrl, true, position]);
    const dimensions = await evaluate(`(() => {
      const [design, base, final] = [...large.querySelectorAll("img")];
      const measures = [design, base, final].map(image => {
        const { width, height } = image.getBoundingClientRect();
        return [width, height, getComputedStyle(image).objectFit];
      });
      const controls = [...large.querySelectorAll("button, a, .compare-captions, figure figcaption")].filter(node => node.getClientRects().length);
      const layout = large.querySelector(".capture-layout");
      return {
        measures,
        fit: [large, layout].every(node => node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth),
        controlsVisible: controls.every(node => {
          const { top, left, right, bottom } = node.getBoundingClientRect();
          return top >= 0 && left >= 0 && bottom <= innerHeight && right <= innerWidth;
        }),
      };
    })()`);
    assert.ok(dimensions.fit && dimensions.controlsVisible && dimensions.measures[0][0] > 0, JSON.stringify(dimensions));
    assert.deepEqual(dimensions.measures, Array(3).fill(dimensions.measures[0]));
    assert.equal(dimensions.measures[0][2], "contain");
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 12, y: 18, deltaX: 150, deltaY: 220 });
    assert.deepEqual(await evaluate("[scrollX, scrollY, large.scrollTop, large.querySelector('.capture-layout').scrollTop]"), [...scroll, 0, 0]);
    if (width === 390) await evaluate('large.querySelector(".capture-jump").click()');
    else await evaluate('large.querySelector("input").focus()');
    assert.equal(await evaluate('document.activeElement === large.querySelector("input")'), true);
    const { nodes } = await send("Accessibility.getFullAXTree");
    assert.ok(nodes.some(({ role, name }) => role?.value === "slider" && name?.value === "Before and after comparison for Same checkpoint"));
    await press("Home", "Home", 36);
    assert.equal(await evaluate("document.activeElement.value"), "0");
    await press("ArrowRight", "ArrowRight", 39);
    assert.equal(await evaluate("document.activeElement.value"), "1");
    await press("End", "End", 35);
    assert.equal(await evaluate("document.activeElement.value"), "100");
    const { x, y, end } = await evaluate(`(() => {
      const slider = document.activeElement;
      slider.scrollIntoView({ block: "center" });
      const { left, top, width, height } = slider.getBoundingClientRect();
      return { x: left + width / 4, y: top + height / 2, end: left + width * .75 };
    })()`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    assert.ok(Math.abs(Number(await evaluate("document.activeElement.value")) - 25) < 3);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: end, y, button: "left", buttons: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: end, y, button: "left", clickCount: 1 });
    position = await evaluate("document.activeElement.value");
    assert.ok(Math.abs(Number(position) - 75) < 3);
    if (width === 390) {
      await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      for (const [type, touchPoints] of [["touchStart", [{ x: end, y }]], ["touchMove", [{ x, y }]], ["touchEnd", []]]) {
        await send("Input.dispatchTouchEvent", { type, touchPoints });
      }
      position = await evaluate('large.querySelector("input").value');
      assert.ok(Math.abs(Number(position) - 25) < 3, position);
      await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    }
    await evaluate('large.querySelector(".dialog-close").click()');
    await waitFor('!large.isConnected');
    assert.deepEqual(await evaluate(`[
      gallery.querySelectorAll(${JSON.stringify(sliderSelector)}).length,
      gallery.querySelectorAll(".capture-stills img").length,
      document.activeElement === gallery.querySelector(".compare-toggle"),
      scrollX, scrollY,
    ]`), [0, 3, true, ...scroll]);
  }
  await evaluate('window.designGallery = document.querySelector(".exhibit:nth-child(2) .capture-gallery"); designGallery.querySelector(".compare-toggle").click()');
  const designActions = await evaluate(`(() => {
    const dialog = designGallery.querySelector(".compare-dialog");
    const frame = dialog.querySelector(".capture-actions .shot-copy + .shot-link");
    frame.addEventListener("click", (event) => {
      event.preventDefault();
      window.frameActivated = true;
    });
    frame.focus();
    return [frame.href, frame.target, dialog.querySelectorAll(".shot-link").length];
  })()`);
  assert.deepEqual(designActions, [frameUrl, "_blank", 1]);
  await press("Enter", "Enter", 13);
  assert.equal(await evaluate("window.frameActivated"), true);
  await evaluate('designGallery.querySelector(".compare-dialog .dialog-close").click()');
  await waitFor('!designGallery.querySelector(".compare-dialog")');
  await evaluate(`window.codePair = renderScreenshots("${run.id}", { ...files.runs[0].steps[0], design: undefined });
    app.append(codePair);`);
  await waitFor('codePair.querySelector(".compare-toggle")');
  assert.deepEqual(await evaluate(`[
    [...codePair.querySelectorAll("figure")].map((item) => [item.firstChild.textContent, Boolean(item.querySelector("img"))]),
    codePair.querySelector(${JSON.stringify(sliderSelector)}) === null,
  ]`), [[["Before", true], ["After", true]], true]);
  await evaluate('codePair.querySelector(".compare-toggle").click()');
  assert.deepEqual(await evaluate(`[
    codePair.querySelectorAll(".compare-dialog img").length,
    codePair.querySelectorAll(${JSON.stringify(sliderSelector)}).length,
  ]`), [2, 1]);
  await evaluate('codePair.remove()');
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate('history.replaceState(null, "", "#case/' + run.id + '?view=grouped"); render();');
  await waitFor('document.querySelector(".grouped-cell .grouped-capture-summary .muted")?.textContent === "Captures: 3"');
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".grouped-cell .grouped-capture-summary > .label")].map(node => node.textContent)'),
    ["Design comparison + Code comparison", "Design comparison", "Reference capture"]);
  await evaluate('document.querySelector(".grouped-cell").click()');
  await waitFor('document.querySelector(".grouped-dialog .compare-toggle")');
  assert.deepEqual(await evaluate(`[
    document.querySelectorAll(".grouped-dialog img").length,
    document.querySelector(".grouped-dialog").querySelector(${JSON.stringify(sliderSelector)}) === null,
  ]`), [3, true]);
  assert.equal(await evaluate('document.querySelectorAll(".grouped-dialog details.capture-details").length'), 0);
  await evaluate('document.querySelector(".grouped-dialog .compare-toggle").click()');
  assert.equal(await evaluate('document.querySelectorAll(".grouped-dialog .compare-dialog input[type=range]").length'), 1);
  await evaluate('document.querySelector(".compare-dialog .dialog-close").click()');
  await waitFor('!document.querySelector(".compare-dialog")');
  await evaluate('document.querySelector(".grouped-dialog .dialog-close").click()');
  for (const [missingSide, captions] of [
    ["before", ["Figma frame (supplied export)", "After", "Before"]],
    ["after", ["Figma frame (supplied export)", "Before", "After"]],
  ]) {
    await evaluate(`window.fallback = renderScreenshots("${run.id}", {
      ...files.runs[0].steps[0], [${JSON.stringify(missingSide)}]: "screenshots/unavailable.png",
    }); app.append(fallback);`);
    await waitFor('fallback.querySelector(".missing")');
    assert.deepEqual(await evaluate('[...fallback.querySelectorAll("figcaption")].map(({ textContent }) => textContent)'), captions);
    assert.match(await evaluate('fallback.querySelector(".missing").textContent'), /Screenshot could not load/);
    assert.equal(await evaluate(`fallback.querySelector(${JSON.stringify(sliderSelector)}) === null`), true);
    assert.equal(await evaluate('fallback.querySelectorAll("img").length'), 2);
    await evaluate('fallback.remove()');
  }
  assert.equal(await (await fetch(`${url}screenshots/${run.id}/${code.design.image.split("/")[1]}`)).arrayBuffer().then((image) => image.byteLength > 0), true);

  const report = await evaluate(`buildReport(files.runs[0], timeline(files.runs[0]), new Set(${JSON.stringify(run.steps.map(({ id }) => id))}), "width")`);
  assert.match(report, /@page \{ size: A4 landscape; \}/);
  assert.match(report, /Figma frame \(supplied export\)/);
  assert.match(report, /<figcaption class="label">Before<\/figcaption>.*?<figcaption class="label">After<\/figcaption>/s);
  assert.match(report, /Current app \(supplied\)/);
  assert.doesNotMatch(report, /Base build|Final build/);
  assert.ok(report.includes(`href="${frameUrl}"`));
  assert.doesNotMatch(report, /<iframe|<script|type="range"|<img[^>]+src="https?:/);
  assert.equal((report.match(/<img[^>]+src="data:image\//g) ?? []).length, 6);
  await writeFile(join(root, "report.html"), report);
  const exported = await serveSite(t, root);
  await send("Page.navigate", { url: `${exported}report.html` });
  await waitFor('document.readyState === "complete" && document.querySelector(".grouped-report") && [...document.images].every(image => image.naturalWidth > 0)');
  const { data } = await send("Page.printToPDF", { preferCSSPageSize: true, printBackground: true });
  assert.equal(Buffer.from(data, "base64").subarray(0, 4).toString(), "%PDF");
});

test("verified capture UI and HTML reports use localized Before/After copy across en, ko, and ja", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const [paired, afterOnly] = run.steps;
  const frameUrl = "https://www.figma.com/design/TestFixtureOnly123?node-id=123-456";
  const acquisition = (id, sha, byte) => ({ id, sha, dirty: false, capturedAt: run.createdAt, artifactSha256: byte.repeat(64) });
  run.git = { baseSha: "a".repeat(40), headSha: "b".repeat(40), branch: "main", dirty: false };
  paired.checkpoint = "open-cart";
  paired.action = "Same checkpoint";
  Object.assign(paired, { device: "HeadlessChrome/159.0.0.0", os: "Test OS", design: { image: afterOnly.after, frameUrl }, capture: {
    adapter: "chromium-html", entry: "index.html", replaySha256: "c".repeat(64),
    base: acquisition(invalidId, run.git.baseSha, "a"), final: acquisition(otherId, run.git.headSha, "b"),
  } });
  afterOnly.checkpoint = "after-only";
  afterOnly.action = "After only checkpoint";
  delete afterOnly.before;
  Object.assign(afterOnly, { device: "HeadlessChrome/159.0.0.0", os: "Test OS", capture: {
    adapter: "chromium-html", entry: "index.html", replaySha256: "d".repeat(64),
    final: acquisition("30000000-0000-0000-0000-000000000000", run.git.headSha, "d"),
  } });
  run.steps = [paired, afterOnly];
  run.checks = [];
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  const forbidden = /Base build|Final build|기준 빌드|최종 빌드|ベースビルド|基準ビルド|最終ビルド/i;
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const cases = [
    ["en", "Before", "After", "Figma frame (supplied export)", "Before and after comparison for Same checkpoint", "50% before, 50% after"],
    ["ko", "변경 전", "변경 후", "Figma 프레임 (직접 등록한 내보내기 이미지)", "Same checkpoint의 변경 전후 비교", "변경 전 50%, 변경 후 50%"],
    ["ja", "変更前", "変更後", "Figmaフレーム（手動登録の書き出し画像）", "Same checkpointの変更前後を比較", "変更前 50%、変更後 50%"],
  ];
  for (const [lang, before, after, figma, sliderName, sliderValue] of cases) {
    await send("Page.navigate", { url: `${url}?lang=${lang}#case/${run.id}` });
    await waitFor(`document.documentElement.lang === "${lang}" && document.querySelectorAll(".capture-stills").length === 2`);
    const snapshot = await evaluate(`(() => {
      const [first, second] = [...document.querySelectorAll(".exhibit")];
      const captions = (node) => [...node.querySelectorAll(".capture-stills figcaption")].map((item) => item.textContent);
      first.querySelector(".compare-toggle").click();
      const dialog = first.querySelector(".compare-dialog");
      const slider = dialog.querySelector("input[type=range]");
      const result = {
        pairedCaptions: captions(first),
        pairedCaptureDetails: first.querySelectorAll("details.capture-details").length,
        afterOnlyCaptions: captions(second),
        afterOnlyCaptureDetails: second.querySelectorAll("details.capture-details").length,
        sliderCaptions: [...dialog.querySelectorAll(".compare-captions span")].map((item) => item.textContent),
        sliderLabel: slider.getAttribute("aria-label"),
        sliderValue: slider.getAttribute("aria-valuetext"),
        allMessages: Object.values(messages[${JSON.stringify(lang)}]).join("\\n"),
        bodyText: document.body.textContent,
      };
      dialog.querySelector(".dialog-close").click();
      return result;
    })()`);
    assert.deepEqual(snapshot.pairedCaptions, [figma, before, after]);
    assert.equal(snapshot.pairedCaptureDetails, 0);
    assert.deepEqual(snapshot.afterOnlyCaptions, [before, after]);
    assert.equal(snapshot.afterOnlyCaptureDetails, 0);
    assert.deepEqual(snapshot.sliderCaptions, [before, after]);
    assert.equal(snapshot.sliderLabel, sliderName);
    assert.equal(snapshot.sliderValue, sliderValue);
    assert.doesNotMatch(snapshot.allMessages, forbidden);
    assert.doesNotMatch(snapshot.bodyText, forbidden);
    const report = await evaluate(`buildReport(files.runs[0], timeline(files.runs[0]), new Set(${JSON.stringify(run.steps.map(({ id }) => id))}))`);
    assert.ok(report.includes(`<figcaption class="label">${before}</figcaption>`));
    assert.ok(report.includes(`<figcaption class="label">${after}</figcaption>`));
    assert.doesNotMatch(report, /<details[^>]*class="[^"]*capture-details/);
    assert.doesNotMatch(report, forbidden);
  }
});

test("record cleanup keeps filtered and failed selections and announces actual deletions", {
  skip: !chromium, timeout: 18000,
}, async (t) => {
  const { url, root, runs, directory, run } = await fixture(t);
  const openId = "30000000-0000-0000-0000-000000000000";
  const { verdict, endedAt, summary, ...rest } = run;
  const open = { ...rest, id: openId, title: "Basket open" };
  const other = { ...run, id: otherId, title: "Basket alternate" };
  const second = join(runs, other.id);
  const comment = { id: otherId, createdAt: run.createdAt, text: "Synthetic comment" };
  const stepId = run.steps[0].id;
  await mkdir(join(runs, openId));
  await mkdir(second);
  await saveJson(join(runs, openId), "run.json", open);
  await saveJson(second, "run.json", other);
  await saveJson(second, "comments.json", { [stepId]: [comment] });
  await saveJson(directory, "comments.json", { [stepId]: [comment, { ...comment, id: openId }] });
  const requests = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Network.requestWillBeSent") requests.push(params.request.url);
  });
  await send("Network.enable");
  await send("Page.navigate", { url: url + "?lang=en" });
  await waitFor('app.querySelectorAll("tbody tr").length === 3');
  assert.equal(requests.filter((path) => path.endsWith("/api/usage")).length, 0);
  await evaluate("settings.showPopover()");
  await waitFor('settings.querySelector(".settings-usage").textContent.includes("4 records")');
  await evaluate("settings.hidePopover()");
  await evaluate('window.runRow = (id) => app.querySelector(\'tr[data-run-id="\' + id + \'"]\');');
  assert.equal(await evaluate('app.querySelector(".run-select, .run-delete-toggle")'), null);
  await evaluate('runRow("' + run.id + '").querySelector("a").click()');
  await waitFor('app.querySelector(".case-header")');
  assert.equal(await evaluate('app.querySelector(".run-delete-toggle, .run-cleanup-toggle")'), null);
  await evaluate('app.querySelector(".case-back").click()');
  await waitFor('app.querySelector(".run-cleanup-toggle")');
  assert.equal(await evaluate('app.querySelector(".case-list-heading .run-cleanup-toggle")'), null);
  assert.deepEqual(await evaluate(`(() => {
    const search = app.querySelector(".filters .filter-search-group .search");
    const toggle = app.querySelector(".filters .filter-search-group .run-cleanup-toggle");
    const svg = toggle?.querySelector("svg");
    return {
      adjacent: search?.nextElementSibling === toggle,
      label: toggle?.textContent.trim(),
      hasEmptyBox: Boolean(svg?.querySelector("rect") && !svg?.querySelector("path, polyline")),
    };
  })()`), { adjacent: true, label: "Select records", hasEmptyBox: true });
  await evaluate('app.querySelector(".run-cleanup-toggle").click(); window.trigger = app.querySelector(".run-delete-bulk");');
  assert.deepEqual(await evaluate(`(() => ({
    toggleHidden: app.querySelector(".run-cleanup-toggle").hidden,
    status: app.querySelector(".run-cleanup [role=status]").textContent,
    cancelLabel: app.querySelector(".run-cleanup-cancel").textContent,
    cancelFocused: document.activeElement === app.querySelector(".run-cleanup-cancel"),
    deleteHidden: trigger.hidden,
    deleteDisplay: getComputedStyle(trigger).display,
  }))()`), {
    toggleHidden: true,
    status: "0 selected",
    cancelLabel: "Cancel",
    cancelFocused: true,
    deleteHidden: true,
    deleteDisplay: "none",
  });
  assert.equal(requests.filter((path) => path.includes("/api/runs/delete")).length, 0);
  await evaluate('runRow("' + run.id + '").querySelector(".run-select").click()');
  assert.deepEqual(await evaluate('[trigger.hidden, trigger.textContent]'), [false, "Delete 1 selected"]);
  await evaluate('app.querySelector(".run-cleanup-cancel").click()');
  assert.deepEqual(await evaluate(`(() => ({
    cleanupHidden: app.querySelector(".run-cleanup").hidden,
    toggleHidden: app.querySelector(".run-cleanup-toggle").hidden,
    toggleFocused: document.activeElement === app.querySelector(".run-cleanup-toggle"),
    checkboxes: app.querySelectorAll(".run-select").length,
  }))()`), { cleanupHidden: true, toggleHidden: false, toggleFocused: true, checkboxes: 0 });
  assert.equal(requests.filter((path) => path.includes("/api/runs/delete")).length, 0);
  await evaluate('app.querySelector(".run-cleanup-toggle").click()');
  assert.equal(await evaluate('runRow("' + openId + '").querySelector(".run-select").disabled'), true);
  assert.match(await evaluate('runRow("' + openId + '").querySelector(".run-protected").textContent'), /cannot be deleted/);
  await evaluate('runRow("' + run.id + '").querySelector(".run-select").click();');
  assert.equal(await evaluate('trigger.hidden'), false);
  await evaluate('runRow("' + run.id + '").querySelector(".run-select").click();');
  assert.equal(await evaluate('trigger.hidden'), true);
  await evaluate('runRow("' + run.id + '").querySelector(".run-select").click(); trigger.click();');
  await waitFor('!app.querySelector(".run-delete-submit").disabled');
  assert.deepEqual(await evaluate('[...app.querySelectorAll(".run-delete-names li")].map(item => item.textContent)'), [run.title]);
  assert.equal(await evaluate('document.activeElement.matches(".run-delete-confirm .comment-cancel")'), true);
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor('!app.querySelector(".run-delete-confirm")');
  assert.equal(await evaluate('document.activeElement === trigger && runRow("' + run.id + '").querySelector(".run-select").checked'), true);
  await evaluate('runRow("' + other.id + '").querySelector(".run-select").click(); window.searchInput = app.querySelector(".search"); searchInput.value = "alternate"; searchInput.dispatchEvent(new Event("input"));');
  assert.match(await evaluate('app.querySelector(".run-cleanup [role=status]").textContent'), /2 selected · 1 outside/);
  await evaluate('trigger.click(); window.confirmation = app.querySelector(".run-delete-confirm");');
  await waitFor('confirmation.querySelector(".run-delete-body p")?.textContent.includes("3 comments")');
  assert.deepEqual(await evaluate('[...confirmation.querySelectorAll(".run-delete-names li")].map(item => item.textContent)'), [run.title, other.title]);
  await saveJson(join(runs, openId), "run.json", { ...open, title: "Basket still open" });
  await waitFor('files.runs.some(({ title }) => title === "Basket still open")');
  assert.deepEqual(await evaluate('[confirmation.open, document.activeElement === confirmation.querySelector(".comment-cancel"), searchInput.value]'), [true, true, "alternate"]);
  await saveJson(second, "comments.json", { [stepId]: [comment, { ...comment, id: openId }] });
  await evaluate('confirmation.querySelector(".run-delete-submit").click()');
  await waitFor('app.querySelector(".run-delete-receipt").textContent.includes("1 record") && confirmation.querySelector(".run-delete-errors li")');
  assert.equal(await evaluate('confirmation.querySelector(".run-delete-errors").textContent'), "Could not delete “Basket alternate”.");
  assert.equal(await evaluate('runRow("' + other.id + '").querySelector(".run-select").checked'), true);
  assert.equal(requests.filter((path) => path.endsWith("/api/usage")).length, 1);
  await evaluate('confirmation.querySelector(".comment-cancel").click()');
  await waitFor('!app.querySelector(".run-delete-confirm")');
  assert.equal(await evaluate('document.activeElement === trigger'), true);
  await evaluate('trigger.click()');
  await waitFor('app.querySelector(".run-delete-body p")?.textContent.includes("2 comments")');
  await evaluate('app.querySelector(".run-delete-submit").click()');
  await waitFor('!app.querySelector(".run-delete-confirm") && !app.querySelector("tbody tr")');
  assert.deepEqual(await evaluate('[searchInput.value, document.activeElement === app.querySelector(".case-list-heading h1"), app.querySelector(".run-delete-receipt").textContent]'),
    ["alternate", true, "Permanently deleted 1 record."]);
  await evaluate('searchInput.value = ""; searchInput.dispatchEvent(new Event("input"));');
  assert.equal(await evaluate('app.querySelector("tbody tr").textContent.includes("Basket still open")'), true);
  await evaluate("settings.showPopover()");
  await waitFor('settings.querySelector(".settings-usage").textContent.includes("2 records")');
  assert.equal(requests.filter((path) => path.endsWith("/api/usage")).length, 2);
});

test("run selection button sits beside search with progressive disclosure, keyboard focus, WCAG AA contrast, and narrow layout", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, runs, run } = await fixture(t);
  const secondRun = { ...run, id: otherId, title: "Checkout totals" };
  await mkdir(join(runs, secondRun.id));
  await saveJson(join(runs, secondRun.id), "run.json", secondRun);
  const requests = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Network.requestWillBeSent") requests.push(params.request.url);
  });
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: url + "?lang=ko" });
  await waitFor('app.querySelectorAll("tbody tr").length === 2');

  const initialKo = await evaluate(`(() => {
    const heading = app.querySelector(".case-list-heading");
    const search = app.querySelector(".filters .filter-search-group .search");
    const toggle = app.querySelector(".filters .filter-search-group .run-cleanup-toggle");
    const rootStyle = getComputedStyle(document.documentElement);
    const toggleStyle = getComputedStyle(toggle);
    return {
      headingHasToggle: Boolean(heading.querySelector(".run-cleanup-toggle")),
      hasOldCopy: document.body.textContent.includes("기록 정리"),
      adjacent: search.nextElementSibling === toggle,
      label: toggle.textContent.trim(),
      hasEmptyCheckbox: Boolean(toggle.querySelector("svg rect") && !toggle.querySelector("svg path, svg polyline")),
      bg: toggleStyle.backgroundColor,
      failBg: rootStyle.getPropertyValue("--al-fail").trim(),
      accentBg: rootStyle.getPropertyValue("--al-accent").trim(),
    };
  })()`);
  assert.equal(initialKo.headingHasToggle, false);
  assert.equal(initialKo.hasOldCopy, false);
  assert.equal(initialKo.adjacent, true);
  assert.equal(initialKo.label, "기록 선택");
  assert.equal(initialKo.hasEmptyCheckbox, true);
  assert.notEqual(initialKo.bg, "rgb(215, 0, 21)");
  assert.notEqual(initialKo.bg, "rgb(224, 88, 46)");

  // Keyboard Tab from search reaches 기록 선택, and Enter opens selection mode with 0 selected and NO red delete button.
  await evaluate('app.querySelector(".search").focus()');
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  assert.equal(await evaluate('document.activeElement === app.querySelector(".run-cleanup-toggle")'), true);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor('!app.querySelector(".run-cleanup").hidden');
  assert.deepEqual(await evaluate(`(() => ({
    status: app.querySelector(".run-cleanup [role=status]").textContent,
    cancelLabel: app.querySelector(".run-cleanup-cancel").textContent,
    cancelFocused: document.activeElement === app.querySelector(".run-cleanup-cancel"),
    deleteHidden: app.querySelector(".run-delete-bulk").hidden,
    deleteDisplay: getComputedStyle(app.querySelector(".run-delete-bulk")).display,
  }))()`), {
    status: "0건 선택",
    cancelLabel: "취소",
    cancelFocused: true,
    deleteHidden: true,
    deleteDisplay: "none",
  });
  assert.equal(requests.filter((path) => path.includes("/api/runs/delete")).length, 0);

  // Selecting runs reveals red destructive button with exact Korean count.
  await evaluate('app.querySelectorAll("tbody .run-select")[0].click()');
  assert.deepEqual(await evaluate('[app.querySelector(".run-cleanup [role=status]").textContent, app.querySelector(".run-delete-bulk").hidden, app.querySelector(".run-delete-bulk").textContent]'),
    ["1건 선택", false, "선택한 1건 삭제"]);
  await evaluate('app.querySelectorAll("tbody .run-select")[1].click()');
  assert.deepEqual(await evaluate('[app.querySelector(".run-cleanup [role=status]").textContent, app.querySelector(".run-delete-bulk").textContent]'),
    ["2건 선택", "선택한 2건 삭제"]);

  // WCAG AA contrast check in both Light and Dark themes for selection button, cancel, and red delete button.
  const contrastHelper = `(() => {
    const parseRgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
    const lum = ([r, g, b]) => [r, g, b].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (fg, bg) => {
      const l1 = lum(parseRgb(fg));
      const l2 = lum(parseRgb(bg));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const cancel = app.querySelector(".run-cleanup-cancel");
    const del = app.querySelector(".run-delete-bulk");
    const status = app.querySelector(".run-cleanup [role=status]");
    const bar = app.querySelector(".run-cleanup");
    return {
      cancel: ratio(getComputedStyle(cancel).color, getComputedStyle(cancel).backgroundColor),
      del: ratio(getComputedStyle(del).color, getComputedStyle(del).backgroundColor),
      status: ratio(getComputedStyle(status).color, getComputedStyle(bar).backgroundColor),
    };
  })()`;
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}"; document.getAnimations().forEach((a) => a.finish());`);
    const ratios = await evaluate(contrastHelper);
    assert.ok(ratios.cancel >= 4.5, `${theme} cancel contrast ${ratios.cancel}`);
    assert.ok(ratios.del >= 4.5, `${theme} delete contrast ${ratios.del}`);
    assert.ok(ratios.status >= 4.5, `${theme} status contrast ${ratios.status}`);
  }

  // Keyboard Enter on 취소 exits selection mode cleanly and restores focus to 기록 선택.
  await evaluate('app.querySelector(".run-cleanup-cancel").focus()');
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await waitFor('app.querySelector(".run-cleanup").hidden');
  assert.equal(await evaluate('document.activeElement === app.querySelector(".run-cleanup-toggle")'), true);
  assert.equal(requests.filter((path) => path.includes("/api/runs/delete")).length, 0);

  // Check resting toggle WCAG AA contrast in Light & Dark themes and responsive alignment across widths.
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}"; document.getAnimations().forEach((a) => a.finish());`);
    const toggleRatio = await evaluate(`(() => {
      const parseRgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
      const toggle = app.querySelector(".run-cleanup-toggle");
      const s = getComputedStyle(toggle);
      const l1 = lum(parseRgb(s.color));
      const l2 = lum(parseRgb(s.backgroundColor));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    })()`);
    assert.ok(toggleRatio >= 4.5, `${theme} toggle contrast ${toggleRatio}`);
  }

  for (const [width, height] of [[1280, 840], [850, 556], [640, 480]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    const layout = await evaluate(`(() => {
      const search = app.querySelector(".search").getBoundingClientRect();
      const toggle = app.querySelector(".run-cleanup-toggle").getBoundingClientRect();
      const main = document.querySelector("main").getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sameRow: Math.abs((search.top + search.height / 2) - (toggle.top + toggle.height / 2)) <= 2,
        noOverlap: search.right <= toggle.left + 0.5,
        withinMain: toggle.right <= main.right + 0.5 && search.left >= main.left - 0.5,
        heightDelta: Math.abs(search.height - toggle.height),
      };
    })()`);
    assert.deepEqual(layout, { overflowX: false, sameRow: true, noOverlap: true, withinMain: true, heightDelta: 0 },
      `layout check failed at ${width}x${height}`);
  }

  // Verify narrow selection bar stays on a single horizontal row at 320x480 and 390x530 (Light & Dark),
  // preserves accessible delete count, keyboard focus order, hidden-by-filter count, and date column wrapping.
  for (const [width, height] of [[320, 480], [390, 530]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: url + "?lang=ko" });
    await waitFor('app.querySelectorAll("tbody tr").length === 2');
    await evaluate('app.querySelector(".run-cleanup-toggle").click()');
    await waitFor('!app.querySelector(".run-cleanup").hidden');
    await evaluate('app.querySelectorAll("tbody .run-select")[0].click(); app.querySelectorAll("tbody .run-select")[1].click();');
    await waitFor('!app.querySelector(".run-delete-bulk").hidden');
    for (const theme of ["light", "dark"]) {
      await evaluate(`document.documentElement.dataset.theme = "${theme}"; document.getAnimations().forEach((a) => a.finish());`);
      const narrow = await evaluate(`(() => {
        const card = app.querySelector(".run-cleanup").getBoundingClientRect();
        const count = app.querySelector(".run-cleanup-count").getBoundingClientRect();
        const cancel = app.querySelector(".run-cleanup-cancel").getBoundingClientRect();
        const del = app.querySelector(".run-delete-bulk").getBoundingClientRect();
        const row = app.querySelector("tbody tr");
        const rowRect = row.getBoundingClientRect();
        const check = row.querySelector(".run-select-cell").getBoundingClientRect();
        const time = row.querySelector(".time-cell").getBoundingClientRect();
        const result = row.querySelector(".result-cell").getBoundingClientRect();
        return {
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          countCancelSameRow: Math.abs((count.top + count.height / 2) - (cancel.top + cancel.height / 2)) <= 2,
          cancelDeleteSameRow: Math.abs((cancel.top + cancel.height / 2) - (del.top + del.height / 2)) <= 2,
          noRowOverlap: count.right <= cancel.left + 0.5 && cancel.right <= del.left + 0.5,
          withinCard: count.left >= card.left - 0.5 && del.right <= card.right + 0.5,
          singleLineButtons: cancel.height <= 36 && del.height <= 36,
          deleteAriaLabel: app.querySelector(".run-delete-bulk").getAttribute("aria-label"),
          deleteText: app.querySelector(".run-delete-bulk").textContent,
          dateNotCrushed: time.width >= 90 && time.left >= check.right - 0.5 && time.right <= result.left + 0.5 && time.right <= rowRect.right + 0.5,
        };
      })()`);
      assert.deepEqual(narrow, {
        overflowX: false,
        countCancelSameRow: true,
        cancelDeleteSameRow: true,
        noRowOverlap: true,
        withinCard: true,
        singleLineButtons: true,
        deleteAriaLabel: "선택한 2건 삭제",
        deleteText: "선택한 2건 삭제",
        dateNotCrushed: true,
      }, `narrow selection bar failed at ${width}x${height} (${theme})`);
    }
    // Keyboard focus Tab order: 취소 -> 선택한 2건 삭제
    await evaluate('app.querySelector(".run-cleanup-cancel").focus()');
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    assert.equal(await evaluate('document.activeElement === app.querySelector(".run-delete-bulk")'), true);
    // Hidden-by-search count stays visible without breaking the single-line action row.
    await evaluate('const s = app.querySelector(".search"); s.value = "Checkout"; s.dispatchEvent(new Event("input"));');
    const filteredNarrow = await evaluate(`(() => {
      const count = app.querySelector(".run-cleanup-count").getBoundingClientRect();
      const cancel = app.querySelector(".run-cleanup-cancel").getBoundingClientRect();
      const del = app.querySelector(".run-delete-bulk").getBoundingClientRect();
      const hidden = app.querySelector(".run-cleanup-hidden").getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        statusText: app.querySelector(".run-cleanup [role=status]").textContent,
        rowStillSingleLine: Math.abs((count.top + count.height / 2) - (del.top + del.height / 2)) <= 2 && count.right <= cancel.left + 0.5 && cancel.right <= del.left + 0.5,
        hiddenBelowRow: hidden.height > 0 && hidden.top >= del.bottom - 1,
      };
    })()`);
    assert.equal(filteredNarrow.overflowX, false);
    assert.match(filteredNarrow.statusText, /2건 선택 · 검색 결과 밖 1건 포함/);
    assert.equal(filteredNarrow.rowStillSingleLine, true);
    assert.equal(filteredNarrow.hiddenBelowRow, true);
  }

  // Verify ja & en locales also stay single-line at 320x480 without overflow.
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 480, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: url + "?lang=ja" });
  await waitFor('app.querySelector(".run-cleanup-toggle")?.textContent.includes("記録を選択")');
  await evaluate('app.querySelector(".run-cleanup-toggle").click()');
  assert.deepEqual(await evaluate('[app.querySelector(".run-cleanup [role=status]").textContent, app.querySelector(".run-cleanup-cancel").textContent, app.querySelector(".run-delete-bulk").hidden]'),
    ["0件を選択中", "キャンセル", true]);
  await evaluate('app.querySelector("tbody .run-select").click()');
  assert.equal(await evaluate('app.querySelector(".run-delete-bulk").textContent'), "選択した1件を削除");
  assert.deepEqual(await evaluate(`(() => {
    const card = app.querySelector(".run-cleanup").getBoundingClientRect();
    const count = app.querySelector(".run-cleanup-count").getBoundingClientRect();
    const cancel = app.querySelector(".run-cleanup-cancel").getBoundingClientRect();
    const del = app.querySelector(".run-delete-bulk").getBoundingClientRect();
    return {
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      sameRow: Math.abs((count.top + count.height / 2) - (del.top + del.height / 2)) <= 2,
      withinCard: count.right <= cancel.left + 0.5 && cancel.right <= del.left + 0.5 && del.right <= card.right + 0.5,
    };
  })()`), { overflowX: false, sameRow: true, withinCard: true });
});

test("Pages exposes neither record deletion nor local storage usage", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-static-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const site = await serveSite(t, await buildPages(root));
  const requests = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Network.requestWillBeSent") requests.push(params.request.url);
  });
  await send("Network.enable");
  await send("Page.navigate", { url: site });
  await waitFor('app.querySelector("tbody tr")');
  assert.equal(await evaluate('settings.showPopover(); document.querySelector(".run-select, .run-cleanup, .run-cleanup-toggle, .run-cleanup-cancel, .run-delete-bulk, .settings-usage")'), null);
  await evaluate('settings.hidePopover(); app.querySelector(".case-title a").click()');
  await waitFor('app.querySelector(".summary")');
  assert.equal(await evaluate('app.querySelector(".summary .run-delete-toggle")'), null);
  const studio = require("../examples/studio-times-mobile/ios/run.json");
  await send("Page.navigate", { url: `${site}?lang=en#case/${studio.id}` });
  await waitFor('app.querySelector(".capture-trio .shot")');
  await evaluate('window.mobileGallery = app.querySelector(".capture-trio").closest(".capture-gallery")');
  assert.equal(await evaluate('mobileGallery.querySelector(".capture-details, .shot-link")'), null);
  await evaluate('mobileGallery.querySelector(".compare-toggle").click()');
  assert.deepEqual(await evaluate('(() => { const dialog = mobileGallery.querySelector(".compare-dialog"); return [dialog.querySelectorAll("img").length, Boolean(dialog.querySelector(".capture-details, .shot-link"))]; })()'), [3, false]);
  assert.ok(!requests.some((path) => /\/api\/(usage|runs\/delete)$/.test(path)));
});

test("Pages locale links override saved language without changing case routes or visitor comments", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-static-locale-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const site = await serveSite(t, await buildPages(root));
  const booking = require("../examples/workshop-booking/run.json");
  const exhibit = booking.steps[0];
  const seed = require("../examples/workshop-booking/comments.json")[exhibit.id][0];
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const caseRoute = `#case/${booking.id}`;
  const groupedRoute = `${caseRoute}?view=grouped`;
  const title = 'app.querySelector(".summary h1")?.textContent';
  const navigate = (suffix) => send("Page.navigate", { url: site + suffix });
  await navigate("");
  await waitFor('app.querySelector("tbody tr")');
  await evaluate('localStorage.setItem("alibai-lang", "ko")');
  await navigate("?lang=en");
  await waitFor('document.documentElement.lang === "en" && app.querySelector("tbody tr")');
  assert.equal(await evaluate(`app.querySelector('a[href="${caseRoute}"]').textContent`),
    "Enable the booking button after choosing a date");

  await navigate(`?lang=en${caseRoute}`);
  await waitFor(`${title} === "Enable the booking button after choosing a date"`);
  await waitFor(`app.textContent.includes(${JSON.stringify(seed.text)})`);
  const visitor = { action: "add", id: otherId, text: "이 댓글은 그대로 남아요." };
  await evaluate(`saveComment("${booking.id}", "${exhibit.id}", ${JSON.stringify(visitor)})`);

  await navigate(`?lang=ja${caseRoute}`);
  await waitFor(`${title} === "日付を選んだら予約ボタンを有効にしてほしい"`);
  await waitFor(`app.textContent.includes(${JSON.stringify(seed.translations.ja)})`);
  const caseText = await evaluate("app.textContent");
  assert.match(caseText, /12月5日（土）の10:30の回を選ぶ/);
  assert.match(caseText, /右端の31pxと矢印/);
  assert.ok(await evaluate(`app.textContent.includes(${JSON.stringify(visitor.text)})`));
  assert.equal(await evaluate("location.hash"), caseRoute);
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ko");

  await navigate(`?lang=ja${groupedRoute}`);
  await waitFor('app.querySelector(".grouped-cell")');
  await evaluate("window.beforeReload = true");
  await send("Page.reload", { ignoreCache: true });
  await waitFor(`!window.beforeReload && app.querySelector(".grouped-cell") &&
    ${title} === "日付を選んだら予約ボタンを有効にしてほしい"`);
  assert.equal(await evaluate("location.hash"), groupedRoute);
  await evaluate('settings.querySelector(\'[data-lang="en"]\').click()');
  assert.equal(await evaluate(title), "Enable the booking button after choosing a date");
  assert.equal(await evaluate("location.search + location.hash"), `?lang=en${groupedRoute}`);

  await navigate(`?lang=ko${groupedRoute}`);
  await waitFor(`${title} === ${JSON.stringify(booking.title)}`);
  await navigate(groupedRoute);
  await waitFor(`${title} === "Enable the booking button after choosing a date"`);
  assert.equal(await evaluate("location.search + location.hash"), groupedRoute);
});

test("live timeline keeps scroll, screenshots, and comment drafts as a run finishes", {
  skip: !chromium, timeout: 30000,
}, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const { verdict, endedAt, summary, steps, checks, ...open } = run;
  open.steps = [];
  open.checks = [];
  await saveJson(directory, "run.json", open);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const caseHash = JSON.stringify(`#case/${run.id}`);
  await send("Page.navigate", { url: url + "?lang=ko" });
  await waitFor('document.querySelector(".result-cell .run-progress")?.textContent === "진행 중"');
  await evaluate('window.searchField = app.querySelector("input[type=search]"); searchField.focus();');
  open.steps = steps.slice(0, 1);
  await saveJson(directory, "run.json", open);
  await waitFor('app.querySelector(".exhibit-cell .mono")?.textContent === "1건"');
  assert.equal(await evaluate("document.activeElement === searchField"), true);
  await evaluate(`window.originalDocument = document.documentElement; location.hash = ${caseHash}`);
  await waitFor('document.querySelector(".case-progress")?.textContent.includes("아직 테스트 중이에요. 끝나면 자동으로 바뀌어요.")');
  assert.equal(await evaluate('Boolean(document.querySelector(".case-header .badge"))'), false);
  open.steps = steps.slice(0, 2);
  await saveJson(directory, "run.json", open);
  await waitFor('document.querySelectorAll(".timeline .exhibit").length === 2 && document.querySelector(".comment-composer textarea:not([disabled])")');

  const reportStatus = await evaluate(`(async () => {
    app.querySelector(".exhibit-select input").click();
    const download = new Promise((resolve) => {
      const create = URL.createObjectURL;
      const click = HTMLAnchorElement.prototype.click;
      URL.createObjectURL = (blob) => {
        URL.createObjectURL = create;
        resolve(blob.text());
        return create(blob);
      };
      HTMLAnchorElement.prototype.click = function () {
        HTMLAnchorElement.prototype.click = click;
      };
    });
    app.querySelector(".report-html").click();
    const report = new DOMParser().parseFromString(await download, "text/html");
    const printed = await new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        const frame = document.querySelector(".report-print-frame");
        if (!frame) return;
        observer.disconnect();
        frame.contentWindow.print = () => {
          const status = frame.contentDocument.querySelector(".case-progress")?.textContent;
          frame.contentWindow.dispatchEvent(new Event("afterprint"));
          resolve(status);
        };
      });
      observer.observe(document.body, { childList: true });
      app.querySelector(".report-pdf").click();
    });
    app.querySelector(".clear-selection").click();
    return [report.querySelector(".case-progress")?.textContent, printed, Boolean(report.querySelector(".case-header .badge"))];
  })()`);
  assert.deepEqual(reportStatus, [
    "진행 중 이 보고서를 만들 때는 아직 테스트가 진행 중이었어요.",
    "진행 중 이 보고서를 만들 때는 아직 테스트가 진행 중이었어요.", false,
  ]);
  await evaluate(`window.card = document.querySelector(".timeline .exhibit");
    card.querySelector(".comment-trigger").click();
    window.draft = card.querySelector("textarea");
    draft.value = "Keep this unfinished comment.";
    draft.dispatchEvent(new Event("input", { bubbles: true }));
    draft.scrollIntoView({ block: "center" });
    draft.focus({ preventScroll: true });
    draft.setSelectionRange(5, 9);
    window.previousY = scrollY;`);
  const firstId = steps[0].id;
  const comment = { id: otherId, text: "Written in another tab", createdAt: run.createdAt };
  open.checks = [checks[0]];
  await saveJson(directory, "run.json", open);
  await saveJson(directory, "comments.json", { [firstId]: [comment] });
  await waitFor('app.querySelectorAll(".timeline .exhibit").length === 3 && card.querySelector(".comment-body")');
  assert.deepEqual(await evaluate(`[
    originalDocument === document.documentElement, card.isConnected, document.activeElement === draft,
    draft.value, draft.selectionStart, draft.selectionEnd, previousY > 0 && scrollY === previousY,
  ]`), [true, true, true, "Keep this unfinished comment.", 5, 9, true]);

  await waitFor('card.querySelector(".compare-toggle")');
  await evaluate(`card.querySelector(".compare-toggle").click();
    window.modal = card.querySelector("dialog[open]");
    window.range = modal.querySelector("input[type=range]");
    range.value = 77;
    range.dispatchEvent(new Event("input"));
    range.focus();`);
  await saveJson(directory, "run.json", { ...open, verdict, endedAt, summary });
  await waitFor('app.querySelector(".case-header .badge.fail")');
  assert.deepEqual(await evaluate(`[
    !app.querySelector(".case-progress"), modal.open && modal.isConnected, range.value,
    document.activeElement === range, draft.value, originalDocument === document.documentElement,
  ]`), [true, true, "77", true, "Keep this unfinished comment.", true]);

  await evaluate("modal.close()");
  await waitFor("!modal.isConnected");
  await evaluate(`card.querySelector(".comment-thread-toggle").click();
    card.querySelector(".comment-menu-button").click();
    card.querySelector('[data-action="edit"]').click();
    window.editDraft = card.querySelector(".comment-edit-form textarea");
    editDraft.value = "Edit draft";
    editDraft.setSelectionRange(3, 3);`);
  const finishedComment = { id: invalidId, text: "Added after completion", createdAt: run.createdAt };
  assert.equal(await evaluate("document.activeElement === editDraft"), true);
  await saveJson(directory, "comments.json", { [firstId]: [comment, finishedComment] });
  await waitFor('card.querySelector(".comment-list").textContent.includes("Added after completion")');
  assert.deepEqual(await evaluate("[document.activeElement === editDraft, editDraft.value, editDraft.selectionStart]"),
    [true, "Edit draft", 3]);
  await evaluate('card.querySelector(".comment-edit-form .comment-cancel").click(); location.hash = "";');
  await waitFor('document.querySelector(".result-cell .badge.fail")');
  assert.equal(await evaluate('originalDocument === document.documentElement && !app.querySelector(".run-progress")'), true);
});

test("live grouped view keeps the grid scroll and open comparison while evidence grows", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const { verdict, endedAt, summary, steps, ...open } = run;
  open.steps = steps.map((step, index) => ({ ...step, viewport: `${375 + 25 * index}x667` }));
  await saveJson(directory, "run.json", open);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 800, height: 640, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=ja#case/${run.id}?view=grouped` });
  await waitFor('document.querySelector(".grouped-cell")');
  assert.match(await evaluate('document.querySelector(".case-progress").textContent'),
    /テストはまだ実行中です。完了すると自動で更新されます。/);
  await evaluate(`window.grid = document.querySelector(".grouped-scroll");
    grid.scrollLeft = 64;
    scrollTo(0, 115);
    window.gridScroll = grid.scrollLeft;
    window.pageScroll = scrollY;
    grid.querySelector(".grouped-cell").click();
    window.modal = document.querySelector(".grouped-dialog[open]");`);
  await waitFor('modal.querySelector(".compare-toggle")');
  await evaluate('modal.querySelector(".compare-toggle").click()');
  await evaluate(`window.range = modal.querySelector("input[type=range]");
    range.value = 29;
    range.dispatchEvent(new Event("input"));
    range.focus();`);
  open.steps.push({ ...steps[0], id: otherId, order: 7, action: "Capture a new screen", viewport: "1280x800" });
  await saveJson(directory, "run.json", { ...open, verdict, endedAt, summary });
  await waitFor('app.querySelector(".case-header .badge.fail") && grid.textContent.includes("Capture a new screen")');
  assert.deepEqual(await evaluate(`[
    grid.isConnected, gridScroll > 0 && grid.scrollLeft === gridScroll, pageScroll > 0 && scrollY === pageScroll,
    modal.open && modal.isConnected, range.value, document.activeElement === range, !app.querySelector(".case-progress"),
  ]`), [true, true, true, true, "29", true, true]);
});

test("live comment refresh ignores stale reads during a save and after navigation", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const caseHash = JSON.stringify(`#case/${run.id}`);
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelector(".comment-composer textarea:not([disabled])")');
  await evaluate(`window.card = app.querySelector(".timeline .exhibit");
    window.commentReads = 0;
    window.holdRead = true;
    window.holdSave = true;
    const nativeFetch = window.fetch;
    window.fetch = async (path, options) => {
      const read = path === "./api/comments/${run.id}" && !options?.method;
      if (read) commentReads++;
      const response = await nativeFetch(path, options);
      if (read && holdRead && response.status === 200) {
        holdRead = false;
        return new Promise((resolve) => { window.releaseRead = () => resolve(response); });
      }
      if (path.startsWith("./api/comments/${run.id}/") && holdSave && options?.method === "POST") {
        holdSave = false;
        return new Promise((resolve) => { window.releaseSave = () => resolve(response); });
      }
      return response;
    };`);
  const id = run.steps[0].id;
  const comment = { id: otherId, text: "External addition", createdAt: run.createdAt };
  await saveJson(directory, "comments.json", { [id]: [comment] });
  await waitFor("Boolean(window.releaseRead)");
  const reads = await evaluate("commentReads");
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(await evaluate("commentReads"), reads);

  await evaluate(`card.querySelector(".comment-trigger").click();
    window.field = card.querySelector("textarea");
    field.value = "Saved from the viewer";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.focus();
    field.form.requestSubmit();`);
  await waitFor("Boolean(window.releaseSave)");
  await evaluate("releaseRead()");
  await saveJson(directory, "run.json", { ...run, title: "Updated during comment save" });
  await waitFor('app.querySelector("h1")?.textContent === "Updated during comment save"');
  assert.deepEqual(await evaluate(`[
    field.isConnected, document.activeElement === field, field.readOnly, field.value,
    card.querySelector(".comment-list").textContent,
  ]`), [true, true, true, "Saved from the viewer", ""]);
  await evaluate("releaseSave()");
  await waitFor('card.querySelector(".comment-list").textContent.includes("Saved from the viewer")');
  assert.deepEqual(await evaluate(`[field.value, field.readOnly, card.querySelector(".comment-trigger") === document.activeElement, !card.querySelector(".comment-thread").hidden]`), ["", false, true, true]);

  const stored = JSON.parse(await readFile(join(directory, "comments.json"), "utf8"));
  await evaluate("window.holdRead = true; window.releaseRead = undefined;");
  await saveJson(directory, "comments.json", { [id]: [{ ...comment, text: "Stale response" }] });
  await waitFor("Boolean(window.releaseRead)");
  await evaluate('location.hash = ""');
  await waitFor('app.querySelector(".case-title")');
  await saveJson(directory, "comments.json", stored);
  await evaluate(`releaseRead(); location.hash = ${caseHash};`);
  await waitFor('app.querySelector(".comment-list")?.textContent.includes("Saved from the viewer")');
  assert.equal(await evaluate('!card.isConnected && !card.textContent.includes("Stale response")'), true);
  assert.deepEqual(await evaluate('[...app.querySelectorAll(".comment-body")].map((node) => node.textContent)'),
    ["External addition", "Saved from the viewer"]);
});

test("viewer settings and target controls support keyboard use and preserve preferences", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const { root, url, configDir, configPath: config } = await fixture(t);
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const site = await serveSite(t, await buildPages(root));
  await mkdir(configDir, { recursive: true });
  await writeFile(config, JSON.stringify({ presets: { browsers: { targets: [], web: { widths: [375] } } }, defaultPreset: "browsers" }));
  let devicesResponse;
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method, params) => {
    if (method === "Network.responseReceived" && params.response.url === url + "api/devices") {
      devicesResponse = params.response.status;
    }
  });
  await send("Network.enable");
  const pressKey = async (key, code, windowsVirtualKeyCode, text) => {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode, text });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };
  await send("Page.navigate", { url: site + "?lang=en#targets" });
  await waitFor('document.querySelector(".target-toggle")');
  const checked = 'document.querySelector(".target-toggle").getAttribute("aria-checked")';
  const before = await evaluate(`document.querySelector(".target-toggle").focus(); ${checked}`);
  for (const [key, code, keyCode, text] of [[" ", "Space", 32, " "], ["Enter", "Enter", 13, "\r"]]) {
    await pressKey(key, code, keyCode, text);
    assert.equal(await evaluate(checked), key === " " ? String(before !== "true") : before);
    assert.equal(await evaluate('document.activeElement.getAttribute("role")'), "checkbox");
  }

  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const expanded = 'settingsToggle.getAttribute("aria-expanded")';
  assert.equal(await evaluate(`settingsToggle.focus(); ${expanded}`), "false");
  await pressKey("Enter", "Enter", 13, "\r");
  assert.equal(await evaluate(expanded), "true");
  assert.equal(await evaluate('document.activeElement.dataset.lang'), "en");
  await pressKey("Tab", "Tab", 9);
  await pressKey("Enter", "Enter", 13, "\r");
  assert.equal(await evaluate("location.search + location.hash"), "?lang=ko#targets/app");
  assert.equal(await evaluate("settingsToggle.getAttribute('aria-label')"), "설정");
  for (const name of ["Light", "Dark"]) {
    const layout = await evaluate(`(() => {
      settings.querySelector('[data-theme="${name}"]').click();
      const panel = settings.getBoundingClientRect();
      const trigger = settingsToggle.getBoundingClientRect();
      return { fits: panel.left >= 0 && panel.right <= innerWidth && panel.right === trigger.right,
        oneRow: document.querySelector(".appbar").offsetHeight <= 64,
        theme: document.documentElement.dataset.theme,
        selected: settings.querySelector('[data-theme][aria-pressed="true"]').dataset.theme };
    })()`);
    assert.deepEqual(layout, { fits: true, oneRow: true, theme: name.toLowerCase(), selected: name });
  }
  await pressKey("Escape", "Escape", 27);
  assert.equal(await evaluate(expanded), "false");
  assert.equal(await evaluate("document.activeElement === settingsToggle"), true);
  await pressKey("Enter", "Enter", 13, "\r");
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, x: 8, y: 80, button: "left", clickCount: 1 });
  }
  assert.equal(await evaluate(expanded), "false");
  await send("Page.navigate", { url: site + "#targets" });
  await waitFor('location.search === "" && document.querySelector(".target-toggle")');
  assert.equal(await evaluate("document.documentElement.lang + '/' + document.documentElement.dataset.theme"), "ko/dark");
  await send("Page.navigate", { url: site + "?lang=ja#targets" });
  await waitFor('document.documentElement.lang === "ja" && document.querySelector(".target-toggle")');
  assert.equal(await evaluate('localStorage.getItem("alibai-lang")'), "ko");
  await send("Emulation.clearDeviceMetricsOverride");

  await send("Page.navigate", { url: url + "?lang=en#targets/web" });
  await waitFor('document.querySelector(".target-width-input")');
  await evaluate(`document.querySelector(".target-width-input input").value = "1024";
    document.querySelector(".target-width-input").requestSubmit();
    document.querySelector('[data-target-focus="save"]').click();`);
  await waitFor('!document.querySelector(".target-dirty") && !document.querySelector(".targets-view").inert');
  const saved = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(saved.presets.browsers.web.widths, [375, 1024]);

  const updateElsewhere = async (change) => {
    const endpoint = url + "api/devices";
    const { revision } = await (await fetch(endpoint)).json();
    const response = await fetch(endpoint, {
      method: "PUT", headers: { "Content-Type": "application/json", "If-Match": `"${revision}"` },
      body: JSON.stringify({ name: "browsers", ...change }),
    });
    assert.equal(response.status, 200);
  };
  const clickSave = `document.querySelector('[data-target-focus="save"]').click()`;
  const widthButton = (width) => `document.querySelector('[data-target-focus="width:${width}"]')`;
  const alert = 'document.querySelector(".target-summary-bar [role=alert]")';
  await evaluate(`${widthButton(1440)}.click()`);
  await updateElsewhere({ action: "save", preset: { targets: [], web: { widths: [375, 768] } } });
  const rescan = `document.querySelector('[data-target-focus="rescan"]')`;
  await evaluate(`${rescan}.click()`);
  await waitFor(`!${rescan}.disabled`);
  const scanNotice = await evaluate(`${alert}?.textContent ?? ""`);
  devicesResponse = undefined;
  await evaluate(clickSave);
  await waitFor('!document.querySelector(".targets-view").inert');
  assert.equal(devicesResponse, 409);
  assert.match(scanNotice, /Presets changed elsewhere/);
  assert.match(await evaluate(`${alert}.textContent`), /Your change was not saved/);
  assert.equal(await evaluate(`${widthButton(1440)}.getAttribute("aria-pressed")`), "true");
  assert.equal(await evaluate('Boolean(document.querySelector(".target-dirty"))'), true);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")).presets.browsers.web.widths, [375, 768]);
  await evaluate(clickSave);
  await waitFor('!document.querySelector(".target-dirty") && !document.querySelector(".targets-view").inert');
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")).presets.browsers.web.widths, [375, 1024, 1440]);

  await evaluate(`${widthButton(768)}.click()`);
  await updateElsewhere({ action: "delete" });
  await evaluate(clickSave);
  await waitFor(alert);
  assert.match(await evaluate('document.querySelector(".target-preset").textContent'), /No preset/);
  assert.equal(await evaluate('Boolean(document.querySelector(".target-dirty"))'), true);
  assert.equal(await evaluate(`${widthButton(768)}.getAttribute("aria-pressed")`), "true");
  await evaluate(clickSave);
  assert.match(await evaluate('document.querySelector(".preset-editor h2").textContent'), /New preset/);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")).presets, {});
  await evaluate(`document.querySelector(".preset-editor input[type=text]").value = "recovered";
    document.querySelector(".preset-editor").requestSubmit();`);
  await waitFor('document.querySelector(".target-preset b").textContent === "recovered" && !document.querySelector(".targets-view").inert');
  assert.equal(await evaluate(`Boolean(${alert})`), false);
  const recovered = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(recovered.presets, { recovered: { targets: [], web: { widths: [375, 768, 1024, 1440] } } });
});

test("navigation shortcuts map keys and ignore text fields, menus, dialogs and modifiers", async () => {
  const source = await readFile(join(viewer, "evidence.js"), "utf8");
  const shortcut = runInNewContext(source + "\nnavigationShortcut");
  const element = (selector = null) => ({ closest: (query) => (selector && query.split(/,\s*/).includes(selector) ? {} : null) });
  const page = (open = false) => ({ querySelector: (query) => (open && query === "dialog[open]" ? {} : null) });
  const press = (key, extra = {}) => shortcut({ key, target: element(), ...extra }, page());
  assert.equal(press("ArrowLeft"), "previousCase");
  assert.equal(press("ArrowRight"), "nextCase");
  assert.equal(press("j"), "nextExhibit");
  assert.equal(press("k"), "previousExhibit");
  assert.equal(press("x"), null);
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing", "defaultPrevented"]) {
    assert.equal(press("j", { [modifier]: true }), null, modifier);
  }
  for (const field of ["input", "textarea", "select", "dialog", '[role="menu"]', '[role="slider"]']) {
    assert.equal(press("ArrowRight", { target: element(field) }), null, field);
  }
  assert.equal(press("k", { target: { ...element(), isContentEditable: true } }), null);
  assert.equal(shortcut({ key: "j", target: element() }, page(true)), null);
});

test("keyboard shortcuts move between cases and exhibits but not while typing a comment", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, runs, run } = await fixture(t);
  const other = { ...run, id: otherId, title: "Basket alternate", createdAt: "2026-11-25T04:05:00.000Z" };
  await mkdir(join(runs, other.id));
  await saveJson(join(runs, other.id), "run.json", other);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const press = async (key, code, windowsVirtualKeyCode, text) => {
    await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode, ...(text ? { text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };
  const arrow = (direction) => press(`Arrow${direction}`, `Arrow${direction}`, direction === "Left" ? 37 : 39);
  const letter = (key) => press(key, `Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0), key);
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelectorAll(".timeline .exhibit").length === 10 && document.querySelector(".case-position")?.textContent === "1 / 2"');

  await arrow("Left");
  assert.equal(await evaluate("location.hash"), `#case/${run.id}`);
  await arrow("Right");
  await waitFor(`location.hash === "#case/${other.id}" && document.querySelector(".case-position")?.textContent === "2 / 2"`);
  await arrow("Right");
  assert.equal(await evaluate("location.hash"), `#case/${other.id}`);
  await arrow("Left");
  await waitFor(`location.hash === "#case/${run.id}" && document.querySelector(".case-position")?.textContent === "1 / 2"`);
  await waitFor('document.querySelectorAll(".timeline .exhibit").length === 10');

  const focused = 'Array.prototype.indexOf.call(document.querySelectorAll(".timeline > .exhibit"), document.activeElement)';
  await evaluate("scrollTo(0, 0); document.activeElement?.blur()");
  await letter("j");
  assert.equal(await evaluate(focused), 0);
  await letter("j");
  await letter("j");
  assert.equal(await evaluate(focused), 2);
  await letter("k");
  assert.equal(await evaluate(focused), 1);

  await evaluate(`window.card = document.querySelectorAll(".timeline > .exhibit")[1];
    card.querySelector(".comment-trigger").click();`);
  await waitFor("card.querySelector('textarea')");
  await evaluate("window.draft = card.querySelector('textarea'); draft.focus();");
  for (const key of ["j", "k"]) await letter(key);
  await arrow("Right");
  await arrow("Left");
  assert.equal(await evaluate("draft.value"), "jk");
  assert.equal(await evaluate("document.activeElement === draft"), true);
  assert.equal(await evaluate("location.hash"), `#case/${run.id}`);
});

test("Pages resolves edited presets and filters tagged evidence in Chromium", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-static-devices-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const site = await buildPages(root);
  async function probe() {
    const initial = await loadTestTargets();
    const preset = { targets: [initial.presets.release.targets[0]], web: { widths: [412] } };
    await saveTargetPreset({ action: "save", name: "compact", preset, setDefault: true, createOnly: true });
    await saveTargetPreset({ action: "rename", name: "compact", newName: "Small phones" });
    const updated = await loadTestTargets();
    const saved = JSON.parse(localStorage.getItem(`alibai-presets:${location.pathname}`));
    if (app.hasAttribute("aria-busy")) {
      await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe(app, { attributeFilter: ["aria-busy"] });
      });
    }
    const run = files.runs[0];
    run.preset = "Small phones";
    run.steps = run.steps.slice(0, 3);
    run.checks = run.checks.slice(0, 3).map(({ formFactor, viewport, ...check }) => check);
    const phone = { formFactor: "small-phone", viewport: "375x667" };
    Object.assign(run.steps[0], phone);
    Object.assign(run.steps[1], phone, { result: "fail" });
    Object.assign(run.steps[2], { formFactor: "desktop", viewport: "1440x900", result: "pass" });
    app.replaceChildren();
    showCase(run);
    const chips = [...app.querySelectorAll(".target-filter-values .chip")];
    const visible = () => app.querySelectorAll(".exhibit:not([hidden])").length;
    const total = visible();
    chips[1].click();
    const filtered = visible();
    const pressed = chips[1].getAttribute("aria-pressed");
    app.querySelector(".select-all input").click();
    const checked = app.querySelectorAll(".exhibit-select input:checked").length;
    chips[0].click();
    const reset = visible();
    const webGroupControl = Boolean(app.querySelector('[aria-label="Group targets by"]'));
    const header = app.querySelector(".exhibit-target").textContent;
    const used = app.querySelector(".case-meta-device").textContent;

    app.replaceChildren();
    showCase({ ...run, id: crypto.randomUUID(), preset: undefined, platform: "flutter", checks: [],
      steps: [
        { ...run.steps[0], device: "iPhone SE", os: "iOS 17.5" },
        { ...run.steps[1], device: "iPhone SE", os: "iOS 17.5", viewport: "667x375" },
      ] });
    const singleTarget = app.querySelector(".case-meta-device").textContent;
    const hidesSingleControls = !app.querySelector(".evidence-controls");
    const go = async (href) => {
      const changed = new Promise((resolve) => addEventListener("hashchange", resolve, { once: true }));
      location.hash = href;
      await changed;
    };
    await go("#targets/app");
    while (!targetState) await new Promise((resolve) => setTimeout(resolve, 20));
    await scanTestTargets();
    const choose = (name) => {
      app.querySelector(".target-preset").click();
      [...app.querySelectorAll(".preset-option")].find((button) => button.textContent.includes(name)).click();
    };
    app.querySelector(".target-preset").click();
    const appPresetNames = [...app.querySelectorAll(".preset-option")].map((button) => button.textContent);
    const emptyAppPreset = appPresetNames.includes("Responsive webNo devices");
    app.querySelector(".target-popover").hidePopover();
    choose("Small phones");
    const nativeOnly = !app.querySelector(".target-width-input") && app.querySelectorAll(".target-matrix").length === 2;
    const column = app.querySelector(".target-column:not(:disabled)");
    const desired = column.getAttribute("aria-pressed") !== "true";
    column.click();
    const wholeColumn = app.querySelector(`[data-target-focus='${column.dataset.targetFocus}']`).getAttribute("aria-pressed") === String(desired);
    const nativeDirty = Boolean(app.querySelector(".target-dirty"));
    const nativeWidth = document.documentElement.scrollWidth;
    app.querySelector('[data-target-focus="install-commands"]').click();
    const hasInstall = Boolean(app.querySelector(".target-install code")) && !app.querySelector(".target-unavailable button");
    app.querySelector(".target-popover").hidePopover();

    await go("#targets/web");
    const webOnly = !app.querySelector(".target-matrix, .target-notes") && Boolean(app.querySelector(".target-width-input"));
    const initiallyClean = !app.querySelector(".target-dirty");
    choose("Responsive web");
    app.querySelector('.target-width-input input').value = "1024";
    app.querySelector(".target-width-input").requestSubmit();
    const dirty = Boolean(app.querySelector(".target-dirty") && app.querySelector('[aria-label="Remove 1024 px"]'));
    app.querySelector('[data-target-focus="revert"]').click();
    const reverted = !app.querySelector(".target-dirty") && !app.querySelector('[aria-label="Remove 1024 px"]');
    const webWidth = document.documentElement.scrollWidth;
    await go("#targets/app");
    const independent = initiallyClean && nativeDirty && Boolean(app.querySelector(".target-dirty")) &&
      app.querySelector(".target-preset b").textContent === "Small phones";
    await go("#targets/web");
    choose("Small phones");
    app.querySelector('[data-target-focus="width:1440"]').click();
    app.querySelector('[data-target-focus="save"]').click();
    while (targetSaving) await new Promise((resolve) => setTimeout(resolve, 20));
    const partialSave = (await loadTestTargets()).presets["Small phones"];
    await go("#targets/app");
    app.querySelector('[data-target-focus="save"]').click();
    while (targetSaving) await new Promise((resolve) => setTimeout(resolve, 20));
    const mixedSave = (await loadTestTargets()).presets["Small phones"];
    const preservedMixedPreset = JSON.stringify(partialSave.targets) === JSON.stringify(preset.targets) &&
      mixedSave.targets.length > partialSave.targets.length && mixedSave.web.widths.join(",") === "412,1440";
    const menuAction = (text) => {
      app.querySelector(".target-preset").click();
      [...app.querySelectorAll(".preset-option")].find((button) => button.textContent === text).click();
    };
    menuAction("Move targets…");
    app.querySelector(".preset-editor input[type=text]").value = "Native branch";
    app.querySelector(".preset-editor").requestSubmit();
    while (targetSaving) await new Promise((resolve) => setTimeout(resolve, 20));
    const renamed = await loadTestTargets();
    menuAction("Set as default");
    while (targetSaving) await new Promise((resolve) => setTimeout(resolve, 20));
    menuAction("Clear targets");
    app.querySelector(".preset-editor").requestSubmit();
    while (targetSaving) await new Promise((resolve) => setTimeout(resolve, 20));
    const deleted = await loadTestTargets();
    await go("#targets/web");
    app.querySelector(".target-preset").click();
    const webPresetNames = [...app.querySelectorAll(".preset-option")].map((button) => button.textContent);
    const emptyWebPreset = webPresetNames.includes("Native branchNo web widths");
    const scopeManaged = JSON.stringify(renamed.presets["Native branch"].targets) === JSON.stringify(mixedSave.targets) &&
      !renamed.defaultPresets && renamed.defaultPreset === "Small phones" &&
      deleted.presets["Native branch"].targets.length === 0 &&
      deleted.defaultPreset === "Small phones" && deleted.defaultPresets.app === "Native branch" &&
      deleted.presets["Small phones"].targets.length === 0 && deleted.presets["Small phones"].web.widths.join(",") === "412,1440";
    parent.postMessage({
      initial: initial.resolvedPresets.release.map(({ status }) => status),
      matches: updated.resolvedPresets["Small phones"].map(({ status, target }) => [status, target.id]),
      defaults: [updated.defaultPreset, saved.defaultPreset],
      labels: chips.map((chip) => chip.getAttribute("aria-label")),
      header, used, total, filtered, pressed, checked, reset, webGroupControl, singleTarget, hidesSingleControls,
      nativeOnly, webOnly, wholeColumn, hasInstall, dirty, reverted, independent, preservedMixedPreset, emptyAppPreset, emptyWebPreset, scopeManaged,
      widths: [innerWidth, nativeWidth, webWidth],
    }, "*");
  }
  const [result] = await probeViewports(t, probe, [[390, 844]], ["en"], site);
  assert.deepEqual(result, {
    initial: ["substituted", "ok", "substituted", "ok", "ok"],
    matches: [["substituted", "demo-iphone-se"], ["ok", "web:412"]],
    defaults: ["Small phones", "Small phones"],
    labels: ["All · Evidence 6 · 2 failed", "375px · Evidence 2 · 1 failed", "1440px · Evidence 1"],
    header: "375px",
    used: "Screen width 375px · 1440px · Preset Small phones",
    webGroupControl: false,
    singleTarget: "Device iPhone SE · iOS 17.5",
    hidesSingleControls: true,
    total: 6, filtered: 2, pressed: "true", checked: 2, reset: 6,
    nativeOnly: true, webOnly: true, wholeColumn: true, hasInstall: true, dirty: true, reverted: true, independent: true, preservedMixedPreset: true, emptyAppPreset: true, emptyWebPreset: true, scopeManaged: true,
    widths: [390, 390, 390],
  });
});

test("static viewer persists comment edits and exports only selected evidence", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-static-sharing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  async function measure() {
    if (app.hasAttribute("aria-busy")) {
      await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (app.hasAttribute("aria-busy")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(app, { attributeFilter: ["aria-busy"] });
      });
    }
    const run = files.runs[0];
    delete files.comments;
    const exhibits = timeline(run);
    app.replaceChildren();
    showCase(run);
    const cards = [...app.querySelectorAll(".exhibit")];
    await new Promise((resolve) => setTimeout(resolve, 0));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const typeIn = (field, text) => {
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const composer = (card) => card.querySelector(".comment-composer");
    const trigger = (card) => card.querySelector(".comment-trigger");
    const toggle = (card) => card.querySelector(".comment-thread-toggle");
    const add = async (index, text) => {
      if (composer(cards[index]).hidden) trigger(cards[index]).click();
      typeIn(composer(cards[index]).querySelector("textarea"), text);
      composer(cards[index]).querySelector(".comment-submit").click();
      await tick();
    };
    const menuButton = (comment) => comment.querySelector(".comment-menu-button");
    const choose = (comment, action) => {
      menuButton(comment).click();
      comment.querySelector(`[data-action=${action}]`).click();
    };
    const editVia = async (index, text) => {
      const comment = cards[index].querySelector(".comment");
      choose(comment, "edit");
      const editField = comment.querySelector(".comment-edit-form textarea");
      typeIn(editField, text);
      editField.form.requestSubmit();
      await tick();
    };
    let confirmCalls = 0;
    window.confirm = () => { confirmCalls++; return true; };
    const form = composer(cards[0]);
    const field = form.querySelector("textarea");
    const submit = form.querySelector(".comment-submit");
    const composerVisible = cards.every((card) => !trigger(card).hidden && composer(card).hidden && toggle(card).hidden);
    trigger(cards[0]).click();
    await tick();
    const compactWhenEmpty = !form.hidden && document.activeElement === field && field.rows === 2 &&
      submit.disabled && getComputedStyle(submit).backgroundColor === "rgba(0, 0, 0, 0)";
    const expandsOnFocus = !form.hidden && getComputedStyle(form.querySelector(".comment-hint")).display !== "none";
    const enter = (options) => field.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true, ...options,
    }));
    typeIn(field, "Draft receipt.\nInclude the total.");
    const enabledWithText = !submit.disabled && getComputedStyle(submit).backgroundColor !== "rgba(0, 0, 0, 0)";
    const plainEnter = enter({});
    const composingEnter = enter({ metaKey: true, isComposing: true });
    const composingKeyCode = enter({ ctrlKey: true, keyCode: 229 });
    const draftPreserved = plainEnter && composingEnter && composingKeyCode &&
      field.value === "Draft receipt.\nInclude the total." && !cards[0].querySelector(".comment");
    const shortcut = !enter({ metaKey: true });
    await tick();
    const first = () => cards[0].querySelector(".comment");
    const sentWithKeyboard = shortcut && document.activeElement === trigger(cards[0]) && field.value === "" && submit.disabled &&
      form.hidden && !cards[0].querySelector(".comment-thread").hidden &&
      first().querySelector(".comment-body").innerHTML === "<p>Draft receipt.<br>Include the total.</p>" &&
      toggle(cards[0]).textContent === t("hideComments") && toggle(cards[0]).getAttribute("aria-expanded") === "true";
    trigger(cards[0]).click();
    typeIn(field, "A separate draft.");
    const menu = first().querySelector(".comment-menu");
    menuButton(first()).click();
    const menuOpens = !menu.hidden && menuButton(first()).getAttribute("aria-expanded") === "true" &&
      document.activeElement.dataset.action === "edit";
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const arrowMoves = document.activeElement.dataset.action === "delete";
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const escapeCloses = menu.hidden && document.activeElement === menuButton(first());
    menuButton(first()).click();
    document.body.click();
    const outsideCloses = menu.hidden && menuButton(first()).getAttribute("aria-expanded") === "false";
    choose(first(), "edit");
    const editField = first().querySelector(".comment-edit-form textarea");
    const editOpens = editField === document.activeElement && editField.value === "Draft receipt.\nInclude the total." &&
      !first().querySelector(".comment-body");
    editField.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    const escapeCancels = !first().querySelector(".comment-edit-form") && Boolean(first().querySelector(".comment-body")) &&
      document.activeElement === menuButton(first()) && field.value === "A separate draft.";
    const editedText = "Include the <img src=x onerror=alert(1)> receipt.";
    choose(first(), "edit");
    const savingField = first().querySelector(".comment-edit-form textarea");
    typeIn(savingField, editedText);
    savingField.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    const editSaved = first().querySelector(".comment-body").textContent === editedText &&
      !first().querySelector(".comment-body img") && Boolean(first().querySelector(".comment-edited")) &&
      document.activeElement === menuButton(first()) && field.value === "A separate draft.";
    await add(1, "Keep the calculated total.");
    await add(2, "Exclude this comment from the report.");
    await add(3, "**Bold** `code` [spec](https://example.com/spec) [x](javascript:alert(1)) <img src=x onerror=alert(1)>");
    const rendered = cards[3].querySelector(".comment-body");
    const links = [...rendered.querySelectorAll("a")];
    const markdown = rendered.querySelector("strong").textContent === "Bold" && rendered.querySelector("code").textContent === "code" &&
      links.length === 1 && links[0].href === "https://example.com/spec" && links[0].rel === "noopener noreferrer" &&
      links[0].target === "_blank" && !rendered.querySelector("img") && rendered.textContent.includes("[x](javascript:alert(1))");
    const doomed = cards[3].querySelector(".comment");
    choose(doomed, "delete");
    const confirmShown = doomed.querySelector(".comment-confirm").textContent.startsWith(t("deleteConfirm")) &&
      document.activeElement === doomed.querySelector(".comment-confirm .comment-cancel");
    doomed.querySelector(".comment-confirm .comment-cancel").click();
    const deleteCancelled = !doomed.querySelector(".comment-confirm") && cards[3].querySelectorAll(".comment").length === 1;
    choose(doomed, "delete");
    doomed.querySelector(".comment-confirm .danger").click();
    await tick();
    const deleted = !cards[3].querySelector(".comment") && confirmCalls === 0 &&
      toggle(cards[3]).hidden && !trigger(cards[3]).hidden && document.activeElement === trigger(cards[3]);
    await document.fonts.ready;
    const stored = JSON.parse(localStorage.getItem(commentStorageKey(run.id)));
    const all = app.querySelector(".select-all input");
    const remote = app.querySelector(".export-remote");
    const boxes = cards.map((card) => card.querySelector(".exhibit-select input"));
    all.click();
    const selectedAll = boxes.every((box) => box.checked);
    remote.querySelector(".clear-selection").click();
    const cleared = remote.hidden && boxes.every((box) => !box.checked);
    boxes[1].click();
    boxes[0].click();
    const selectedCount = remote.querySelector(".selection-count").textContent;
    cards[4].scrollIntoView({ block: "center" });
    const panel = remote.getBoundingClientRect();
    const buttons = [...remote.querySelectorAll("button")].map((button) => button.getBoundingClientRect());
    const column = app.querySelector(".evidence").getBoundingClientRect();
    const remoteFits = scrollY > 0 && panel.bottom <= innerHeight && panel.top >= 0 &&
      panel.left >= column.left && panel.right <= column.right &&
      Math.abs(panel.left + panel.width / 2 - (column.left + column.width / 2)) <= 1 &&
      buttons.every((button) => button.left >= panel.left && button.right <= panel.right) &&
      buttons.every((button) => button.top === buttons[0].top);
    const download = () => new Promise((resolve, reject) => {
      const original = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        HTMLAnchorElement.prototype.click = original;
        fetch(this.href).then((response) => response.text()).then(resolve, reject);
      };
      remote.querySelector(".report-html").click();
    });
    const report = new DOMParser().parseFromString(await download(), "text/html");
    const printButton = remote.querySelector(".report-pdf");
    let tabsOpened = 0;
    const open = window.open;
    window.open = () => { tabsOpened++; };
    const printed = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        observer.disconnect();
        resolve(false);
      }, 1000);
      const observer = new MutationObserver(() => {
        const frame = document.querySelector(".report-print-frame");
        if (!frame) return;
        observer.disconnect();
        const printWindow = frame.contentWindow;
        printWindow.print = () => {
          clearTimeout(timeout);
          const bounds = frame.getBoundingClientRect();
          const ready = frame.contentDocument.documentElement.outerHTML === report.documentElement.outerHTML &&
            frame.contentDocument.fonts.status === "loaded" && [...frame.contentDocument.images].every((image) => image.complete);
          const hidden = bounds.width === 0 && bounds.height === 0 && frame.getAttribute("aria-hidden") === "true";
          setTimeout(() => {
            printWindow.dispatchEvent(new Event("afterprint"));
            setTimeout(() => resolve(ready && hidden && !frame.isConnected && !printButton.disabled), 0);
          }, 0);
        };
      });
      observer.observe(document.body, { childList: true });
      printButton.click();
    });
    window.open = open;
    const reported = [...report.querySelectorAll(".exhibit")];
    const sources = [...report.images].map((image) => image.getAttribute("src"));
    const expected = await Promise.all(["before", "after"].map((side) =>
      inlineAsset(screenshotUrl(run.id, exhibits[0].item[side]))));
    const removedId = exhibits[2].item.id;
    const current = JSON.parse(localStorage.getItem(commentStorageKey(run.id)));
    delete current[removedId];
    localStorage.setItem(commentStorageKey(run.id), JSON.stringify(current));
    await editVia(2, "A stale edit must not bring the comment back.");
    const conflict = cards[2].querySelector(".comment-status").textContent === t("commentConflict") &&
      !JSON.parse(localStorage.getItem(commentStorageKey(run.id)))[removedId];
    delete document.documentElement.dataset.runsUrl;
    const fetchAsset = window.fetch;
    window.fetch = (path, options) => path === `./api/comments/${run.id}`
      ? Promise.resolve(new Response("", { status: 500 })) : fetchAsset(path, options);
    const evidenceOnly = new DOMParser().parseFromString(await download(), "text/html");
    const malformedComments = evidenceOnly.querySelector(".report-evidence .warning").textContent ===
      t("reportCommentsUnavailable") && !evidenceOnly.querySelector(".comment") &&
      evidenceOnly.querySelectorAll(".exhibit").length === reported.length && evidenceOnly.images.length === sources.length;
    parent.postMessage({
      composerVisible, compactWhenEmpty, expandsOnFocus, enabledWithText, draftPreserved, sentWithKeyboard,
      menuOpens, arrowMoves, escapeCloses, outsideCloses, editOpens, escapeCancels, editSaved, markdown,
      confirmShown, deleteCancelled, deleted, printed, tabsOpened,
      selectedAll, cleared, selectedCount, remoteFits, conflict, malformedComments, partial: all.indeterminate,
      editingPersisted: stored[exhibits[0].item.id][0].text === editedText &&
        Boolean(stored[exhibits[0].item.id][0].updatedAt),
      deletionPersisted: !stored[exhibits[3].item.id],
      order: reported.map((card) => card.querySelector("h3").textContent),
      comments: reported[0].querySelector(".comment-body").textContent === editedText &&
        reported[1].querySelector(".comment-body").textContent === "Keep the calculated total." &&
        !report.querySelector(".comment-menu, .comment-form"),
      dateCount: report.querySelectorAll(".comment time[datetime]").length,
      noExternalAssets: !report.querySelector('link:not([rel="icon"][href^="data:image/svg+xml;charset=utf-8,"]), script') &&
        Boolean(report.querySelector('link[rel="icon"][type="image/svg+xml"][href^="data:image/svg+xml;charset=utf-8,"]')) &&
        Boolean(report.querySelector("header.report-brand svg.report-brand-logo")) &&
        sources.every((src, i) => src === expected[i]) &&
        sources.length === 2 && !/IBM Plex|data:font\/woff2/i.test(report.querySelector("style").textContent),
      language: report.documentElement.lang,
      metadata: [...report.querySelectorAll(".meta code")].map((item) => item.textContent),
    }, "*");
  }
  const results = await probeViewports(t, measure, [[320, 740]], ["ja"], await buildPages(root));
  assert.equal(results.length, 1);
  for (const result of results) assert.deepEqual(result, {
    composerVisible: true, compactWhenEmpty: true, expandsOnFocus: true, enabledWithText: true,
    draftPreserved: true, sentWithKeyboard: true, menuOpens: true, arrowMoves: true, escapeCloses: true,
    outsideCloses: true, editOpens: true, escapeCancels: true, editSaved: true, markdown: true,
    confirmShown: true, deleteCancelled: true, deleted: true, printed: true, tabsOpened: 0,
    selectedAll: true, cleared: true, selectedCount: "2件選択", remoteFits: true, partial: true,
    conflict: true, malformedComments: true,
    editingPersisted: true, deletionPersisted: true,
    order: ["Grid Linenをカートに入れる", "calcTotal"],
    comments: true,
    dateCount: 2, noExternalAssets: true, language: "ja",
    metadata: [sample.git.headSha, sample.git.baseSha],
  });
});

test("demo comments localize seeds and persist only browser changes", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-demo-comments-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const output = await buildPages(root);
  const site = await serveSite(t, output);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const url = `${site}?lang=en#case/${sample.id}`;
  const ready = 'Boolean(document.querySelector(".comment-body"))';
  await send("Page.navigate", { url });
  await waitFor(ready);
  const [edited, untouched, deleted] = Object.keys(sampleComments);
  const seed = (id) => sampleComments[id][0];
  const override = "Reviewed at 375px. <img src=x onerror=alert(1)>";
  const addition = "Keep the screenshot with the receipt.";
  const oldKey = `alibai-comments:/:${sample.id}`;
  const key = `alibai-comments-v2:/:${sample.id}`;
  const oldValue = JSON.stringify({ [edited]: [{ id: otherId, text: "Legacy text", createdAt: sample.createdAt }] });
  const read = (key) => `localStorage.getItem(${JSON.stringify(key)})`;
  const card = (id) => `app.querySelectorAll(".timeline .exhibit")[timeline(files.runs[0])
    .findIndex(({ item }) => item.id === ${JSON.stringify(id)})]`;
  const bodies = (id) => evaluate(`[...${card(id)}.querySelectorAll(".comment-body")].map((node) => node.textContent)`);
  const reload = async () => {
    await evaluate("window.wasLoaded = true");
    await send("Page.reload");
    await waitFor(`!window.wasLoaded && ${ready}`);
  };
  assert.deepEqual(await bodies(edited), [seed(edited).text]);
  assert.equal(await evaluate(read(key)), null);
  await evaluate(`localStorage.setItem(${JSON.stringify(oldKey)}, ${JSON.stringify(oldValue)})`);
  await reload();
  assert.deepEqual(await bodies(edited), [seed(edited).text]);
  assert.equal(await evaluate(read(key)), null);

  await evaluate(`(async () => {
    const edit = ${card(edited)};
    const remove = ${card(deleted)};
    function choose(card, action) {
      card.querySelector(".comment-menu-button").click();
      card.querySelector(\`[data-action="\${action}"]\`).click();
    }
    function submit(form, text) {
      const field = form.querySelector("textarea");
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      form.querySelector(".comment-submit").click();
    }
    choose(edit, "edit");
    submit(edit.querySelector(".comment-edit-form"), ${JSON.stringify(override)});
    await new Promise((resolve) => setTimeout(resolve));
    submit(edit.querySelector(".comment-composer"), ${JSON.stringify(addition)});
    choose(remove, "delete");
    remove.querySelector(".comment-confirm .danger").click();
  })()`);
  const assertVisible = async (lang) => {
    assert.deepEqual(await bodies(edited), [override, addition]);
    assert.deepEqual(await bodies(untouched), [seed(untouched).translations[lang]]);
    assert.deepEqual(await bodies(deleted), []);
    assert.equal(await evaluate('app.querySelector(".comment-body img") === null'), true);
  };
  for (const lang of ["ja", "ko"]) {
    await evaluate(`document.querySelector('[data-lang="${lang}"]').click()`);
    await assertVisible(lang);
  }
  await reload();
  await assertVisible("ko");
  const storage = JSON.parse(await evaluate(read(key)));
  assert.deepEqual(Object.keys(storage).sort(), [edited, deleted].sort());
  assert.deepEqual(storage[edited].map(({ text }) => text), [override, addition]);
  assert.equal(storage[edited][0].id, seed(edited).id);
  assert.equal(Object.hasOwn(storage[edited][0], "translations"), false);
  assert.deepEqual(storage[deleted], [{ id: seed(deleted).id, deleted: true }]);
  assert.equal(await evaluate(read(oldKey)), oldValue);

  const report = await evaluate(`(async () => {
    const run = files.runs[0];
    const html = await buildReport(run, timeline(run), new Set(${JSON.stringify([edited, untouched, deleted])}));
    const document = new DOMParser().parseFromString(html, "text/html");
    return { lang: document.documentElement.lang, escaped: !document.querySelector(".comment-body img"),
      comments: [...document.querySelectorAll(".comment-body")].map((node) => node.textContent) };
  })()`);
  assert.deepEqual(report, { lang: "ko", escaped: true, comments: [override, addition, seed(untouched).translations.ko] });

  const secondRoot = join(root, "second");
  await mkdir(secondRoot);
  const second = await connectChromium(t, secondRoot);
  await second.send("Page.navigate", { url });
  await second.waitFor(ready);
  assert.equal(await second.evaluate("document.querySelectorAll('.comment-body').length"), 3);
  assert.equal(await second.evaluate(read(key)), null);
  const staticData = JSON.parse(await readFile(join(output, "runs.json"), "utf8"));
  staticData.runs[0].title = "Updated on disk";
  await saveJson(output, "runs.json", staticData);
  await new Promise((resolve) => setTimeout(resolve, 2200));
  assert.equal(await second.evaluate('app.querySelector("h1").textContent'), sample.title);
  assert.deepEqual(await second.evaluate(`performance.getEntriesByType("resource").map(({ name }) => new URL(name).pathname)
    .filter((path) => path === "/runs.json" || path.startsWith("/api/"))`), ["/runs.json"]);
});

test("grouped evidence keeps its filters and shares row selections across layouts", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-grouped-view-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  async function measure() {
    while (app.hasAttribute("aria-busy")) await new Promise((resolve) => setTimeout(resolve, 20));
    const run = files.runs[0];
    const coupon = "Apply the SAVE10 coupon";
    const phone = { formFactor: "small-phone", device: "Phone SE", os: "iOS 16.4" };
    const large = { formFactor: "large-phone", device: "Phone XL", os: "iOS 18.2" };
    const tablet = { formFactor: "tablet", device: "Tablet Mini", os: "iOS 18.2" };
    Object.assign(run, { platform: "ios", steps: [
      ...run.steps.map((step, i) => ({ ...step, ...(i < 3 ? phone : large) })),
      { ...run.steps[2], id: crypto.randomUUID(), order: 7, ...tablet, before: undefined, result: "pass" },
      { ...run.steps[2], id: crypto.randomUUID(), order: 8, ...phone },
    ], checks: [
      { ...run.checks[1], ...phone },
      { ...run.checks[3], ...large },
      { ...run.checks[0] },
    ] });
    const $ = (selector) => app.querySelector(selector);
    const $$ = (selector) => [...app.querySelectorAll(selector)];
    const chip = (i) => $$(".target-filter-values .chip")[i];
    const mode = (name) => $(`[data-target-focus="segment:${name}"]`);
    const params = () => new URLSearchParams(location.hash.split("?")[1]);
    const current = () => $(".grouped-pager-position b")?.textContent;
    const arrow = (where, key) => $(where).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    const pageWidth = () => document.documentElement.scrollWidth;
    history.replaceState(null, "", `#case/${run.id}`);
    render();
    chip(1).click();
    const value = params().get("value");
    const legacy = params();
    legacy.set("view", "grouped");
    legacy.append("hiddenColumns", value);
    history.replaceState(null, "", `#case/${run.id}?${legacy}`);
    render();
    const ignoredHiddenColumns = !params().has("hiddenColumns") && !$(".target-filter-values .chip");
    const phoneLayout = innerWidth === 390;
    const initial = {
      width: pageWidth(),
      titles: phoneLayout ? [current()] : $$(".grouped-column b").map(({ textContent }) => textContent),
      result: Boolean($(".grouped-cell.fail .grouped-difference")),
      rowBadge: $$(".grouped-row-info .grouped-difference").map(({ textContent }) => textContent),
      repeated: $(".grouped-extra").textContent,
      logic: $$(".grouped-values code.fail").map(({ textContent }) => textContent),
    };
    const couponInput = () => $(`input[aria-label="Select evidence for ${coupon}"]`);
    const failed = $(".grouped-cell.fail");
    failed.focus();
    failed.click();
    const dialog = $(".grouped-dialog");
    while (!dialog.querySelector(".compare-toggle")) await new Promise((resolve) => setTimeout(resolve, 10));
    dialog.querySelector(".compare-toggle").click();
    const comparisonDialog = dialog.querySelector(".compare-dialog");
    const overlay = [dialog.querySelector(".grouped-dialog-meta b").textContent, comparisonDialog.querySelector("input[type=range]").value];
    await new Promise((resolve) => {
      comparisonDialog.addEventListener("close", resolve, { once: true });
      comparisonDialog.close();
    });
    arrow(".grouped-dialog .dialog-close", "ArrowRight");
    overlay.push(dialog.querySelector(".grouped-dialog-meta b").textContent);
    arrow(".grouped-dialog .dialog-close", "ArrowRight");
    while (!dialog.querySelector(".capture-stills figure")) await new Promise((resolve) => setTimeout(resolve, 10));
    overlay.push(dialog.querySelector(".grouped-dialog-meta b").textContent,
      [...dialog.querySelectorAll(".capture-stills figure")].find((figure) => figure.querySelector("img")).firstChild.textContent);
    await new Promise((resolve) => {
      dialog.addEventListener("close", resolve, { once: true });
      dialog.querySelector(".dialog-close").click();
    });
    overlay.push(document.activeElement === failed);

    let pager;
    if (phoneLayout) {
      arrow(".grouped-pager button", "ArrowRight");
      const other = current();
      const card = $(".grouped-card");
      const touch = (x) => new Touch({ identifier: 1, target: card, clientX: x, clientY: 100 });
      card.dispatchEvent(new TouchEvent("touchstart", { touches: [touch(290)], bubbles: true }));
      card.dispatchEvent(new TouchEvent("touchend", { changedTouches: [touch(80)], bubbles: true, cancelable: true }));
      const swiped = current();
      const header = $(".grouped-pager");
      window.scrollTo(0, header.getBoundingClientRect().top + scrollY + 40);
      pager = [other, swiped, Math.round(header.getBoundingClientRect().top), $$(".grouped-card:first-child .grouped-other").length];
    }
    couponInput().click();
    const count = $(".export-remote .selection-count").textContent;
    mode("timeline").click();
    const filtered = $$(".exhibit:not([hidden])").length;
    const focusedSelection = $$(".exhibit:not([hidden]) .exhibit-select input:checked").length;
    const timeline = [value === params().get("value"), filtered, focusedSelection];
    mode("grouped").click();
    const restored = couponInput().checked;
    $(".clear-selection").click();
    const cleared = !couponInput().checked && $(".export-remote").hidden;

    mode("os").click();
    const regrouped = [params().get("by"), ...$$(".grouped-column b").map(({ textContent }) => textContent)];
    const missing = $(".grouped-no-record");
    const undotted = !missing || getComputedStyle(missing).borderStyle === "none";
    const common = $(".grouped-common");
    const commonInput = common.querySelector("input[type=checkbox]");
    commonInput.click();
    const commonSelected = $(".export-remote .selection-count").textContent;
    return { phoneLayout, initial, overlay, pager, ignoredHiddenColumns, count, timeline, restored, cleared,
      regrouped, undotted, commonSelected, common: common.querySelector("h3").textContent };
  }
  const site = await serveSite(t, await buildPages(root));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const results = [];
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
    await send("Page.navigate", { url: site + "?lang=en" });
    await waitFor('document.querySelector(".case-title")');
    results.push(await evaluate("(" + measure + ")()"));
  }
  assert.equal(results.length, 2, JSON.stringify(results));
  for (const actual of results) {
    const mobile = actual.phoneLayout;
    const width = mobile ? 390 : 1280;
    assert.deepEqual(actual, {
      phoneLayout: mobile,
      initial: { width, titles: mobile ? ["Phone SE"] : ["Phone SE", "Phone XL", "Tablet Mini"],
        result: true, rowBadge: ["Differs only on Phone SE"], repeated: "+1 more", logic: ["18"] },
      overlay: ["Phone SE · iOS 16.4", "50", "Phone XL · iOS 18.2", "Tablet Mini · iOS 18.2", "After", true],
      ...(mobile ? { pager: ["Phone XL", "Tablet Mini", 0, 2] } : {}),
      ignoredHiddenColumns: true,
      count: "4 selected",
      timeline: [true, 5, 2],
      restored: true,
      cleared: true,
      regrouped: ["os", "iOS 16.4", "iOS 18.2"],
      undotted: true,
      commonSelected: "1 selected",
      common: "Checks without a target",
    });
  }
});

test("grouped comparison survives layout changes and keeps an available capture", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-grouped-comparison-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const site = await serveSite(t, await buildPages(root));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  const resize = async (width, height, selector) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
    if (selector) await waitFor(`innerWidth === ${width} && document.querySelector(${JSON.stringify(selector)})`);
  };
  const coupon = (target) =>
    `app.querySelector('.grouped-cell[aria-label^="Apply the SAVE10 coupon · ${target} ·"]')`;
  const open = (target) => evaluate(`(() => {
    const button = ${coupon(target)};
    button.focus();
    button.click();
  })()`);
  const close = async () => {
    await evaluate('app.querySelector(".grouped-dialog .dialog-close").click()');
    await waitFor('!app.querySelector(".grouped-dialog")');
  };

  await resize(390, 844);
  await send("Page.navigate", { url: `${site}?lang=en#case/${sample.id}?view=grouped&by=formFactor` });
  await waitFor('app.querySelector(".grouped-grid")');
  await evaluate(`(() => {
    const steps = files.runs[0].steps;
    steps.push({ ...steps[0], id: crypto.randomUUID(), order: steps.length + 1, viewport: "768x900" });
    render();
  })()`);
  await waitFor('app.querySelector(".grouped-pager")');
  await open("375px");
  await waitFor('app.querySelector(".grouped-dialog .compare-toggle")');
  await evaluate(`window.mobileDialog = app.querySelector(".grouped-dialog");
    mobileDialog.querySelector(".compare-toggle").click();
    window.focusedSlider = mobileDialog.querySelector(".compare-dialog input[type=range]");
    focusedSlider.value = "73";
    focusedSlider.dispatchEvent(new Event("input"));
    focusedSlider.focus();`);
  await resize(844, 390, ".grouped-grid");
  assert.equal(await evaluate(`mobileDialog.open && app.querySelector(".grouped-dialog") === mobileDialog &&
    document.activeElement === focusedSlider && focusedSlider.value === "73"`), true);
  await evaluate('mobileDialog.querySelector(".compare-dialog .dialog-close").click()');
  await waitFor('!mobileDialog.querySelector(".compare-dialog")');
  await close();
  assert.equal(await evaluate(`document.activeElement === ${coupon("375px")}`), true);

  await open("1440px");
  await evaluate(`window.desktopDialog = app.querySelector(".grouped-dialog");
    window.focusedArrow = desktopDialog.querySelector('button[aria-label="Previous target"]');
    focusedArrow.focus();`);
  await resize(390, 844, ".grouped-pager");
  assert.equal(await evaluate(`desktopDialog.open && app.querySelector(".grouped-dialog") === desktopDialog &&
    document.activeElement === focusedArrow`), true);
  await close();
  assert.equal(await evaluate(`document.activeElement === ${coupon("1440px")}`), true);
  assert.equal(await evaluate('app.querySelector(".grouped-pager-position b").textContent'), "1440px");

  await resize(844, 390, ".grouped-grid");
  for (const [missing, surviving] of [["before", "After"], ["after", "Before"], ["both", null]]) {
    await evaluate(`(() => {
      const step = files.runs[0].steps[2];
      Object.assign(step, ${JSON.stringify({ before: sample.steps[2].before, after: sample.steps[2].after })});
      for (const key of ${JSON.stringify(missing === "both" ? ["before", "after"] : [missing])}) {
        step[key] = "screenshots/unavailable-" + key + ".webp";
      }
      render();
    })()`);
    await open("375px");
    const placeholders = surviving ? 1 : 2;
    await waitFor(`app.querySelectorAll(".grouped-dialog-body .missing").length === ${placeholders}`);
    if (surviving) await waitFor('app.querySelector(".grouped-dialog-body img").naturalWidth > 0');
    const captures = await evaluate(`(() => {
      const body = app.querySelector(".grouped-dialog-body");
      return {
        captions: [...body.querySelectorAll("figcaption")].map(({ textContent }) => textContent),
        missing: [...body.querySelectorAll(".missing")].map(({ textContent }) => textContent),
        surviving: [...body.querySelectorAll("img")].map(({ alt }) => alt),
        slider: Boolean(body.querySelector("input[type=range]")),
      };
    })()`);
    assert.deepEqual(captures, {
      captions: ["Before", "After"],
      missing: Array(placeholders).fill("Screenshot could not load"),
      surviving: surviving ? [`${surviving} — Apply the SAVE10 coupon`] : [],
      slider: false,
    });
    if (missing === "after") {
      for (const [width, height] of [[844, 390], [1280, 900], [390, 844]]) {
        await resize(width, height, width > 760 ? ".grouped-grid" : ".grouped-pager");
        const fits = await evaluate(`(() => {
          const body = app.querySelector(".grouped-dialog-body");
          const image = body.querySelector("img").getBoundingClientRect();
          const footer = app.querySelector(".grouped-dialog footer").getBoundingClientRect();
          return image.height > 0 && image.width <= body.clientWidth &&
            (image.bottom <= footer.top || body.scrollHeight > body.clientHeight) && footer.bottom <= innerHeight + 1;
        })()`);
        assert.ok(fits, `Fallback capture is reachable above the footer at ${width}×${height}`);
      }
      await resize(844, 390, ".grouped-grid");
    }
    await close();
  }
});

test("a web case keeps stored viewport labels even when exhibits have device metadata", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-web-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  async function measure() {
    while (app.hasAttribute("aria-busy")) await new Promise((resolve) => setTimeout(resolve, 20));
    const run = files.runs[0];
    run.steps = [
      { ...run.steps[0], viewport: "Desktop 1440" }, { ...run.steps[1], viewport: "small viewport" },
      { ...run.steps[2], device: "iPhone SE", os: "iOS 16.4", viewport: "600x900" },
      { ...run.steps[3], viewport: "375x667" },
    ];
    run.checks = [];
    history.replaceState(null, "", `#case/${run.id}`);
    render();
    const labels = [...app.querySelectorAll(".target-filter-values button")].map((chip) => chip.getAttribute("aria-label").split(" · ")[0]);
    const groupControl = Boolean(app.querySelector('[aria-label="Group targets by"]'));
    const timelineTargets = [...app.querySelectorAll(".exhibit-target")].map((target) => target.textContent);
    [...app.querySelectorAll(".target-filter-values button")].find((chip) => chip.textContent.startsWith("Desktop 1440")).click();
    const filterValue = new URLSearchParams(location.hash.split("?")[1]).get("value");
    render();
    const visible = [...app.querySelectorAll(".exhibit:not([hidden]) .exhibit-target")].map((node) => node.textContent);
    const exhibits = timeline(run);
    const selection = new Set(exhibits.map(({ item }) => item.id));
    const report = new DOMParser().parseFromString(await buildReport(run, exhibits, selection, "width"), "text/html");
    parent.postMessage({
      labels, groupControl, timelineTargets, filterValue, visible,
      headers: [...report.querySelectorAll(".grouped-report thead .exhibit-target")].map((node) => node.textContent),
      appLabel: report.body.textContent.includes("iPhone SE"),
    }, "*");
  }
  const [result] = await probeViewports(t, measure, [[390, 844]], ["en"], await buildPages(root));
  assert.deepEqual(result, {
    labels: ["All", "375px", "600px", "Desktop 1440", "small viewport"],
    groupControl: false,
    timelineTargets: ["Desktop 1440", "small viewport", "600px", "375px"],
    filterValue: '[["viewport","Desktop 1440"],null]',
    visible: ["Desktop 1440"],
    headers: ["375px", "600px", "Desktop 1440", "small viewport"],
    appLabel: false,
  });
});

test("two iPhone columns fit the 390px page and scroll inside their grid", { skip: !chromium, timeout: 15000 }, async (t) => {
  const { url, root, run, directory } = await fixture(t);
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  run.platform = "ios";
  run.steps = [
    { ...run.steps[0], device: "iPhone SE", os: "iOS 16.4", viewport: "375x667" },
    { ...run.steps[1], device: "iPhone 17", os: "iOS 26.0", viewport: "402x874" },
    { ...run.steps[2], viewport: "430x932" },
  ];
  run.checks = [];
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  const demo = join(root, "examples/cart-rounding");
  await writeFile(join(demo, "run.json"), JSON.stringify({ ...run, title: sample.title }));
  await writeFile(join(demo, "comments.json"), "{}");
  const translations = require("../examples/cart-rounding/translations.json");
  const prose = [sample.title, run.summary, ...run.steps.flatMap(({ action, note }) => [action, note])];
  await writeFile(join(demo, "translations.json"), JSON.stringify(Object.fromEntries(
    prose.map((text) => [text, translations[text]]))));
  const site = await serveSite(t, await buildPages(root));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  for (const base of [url, site]) {
    await send("Page.navigate", { url: `${base}?lang=en#case/${run.id}?view=grouped` });
    await waitFor('Boolean(app.querySelector(".grouped-grid"))');
    const layout = await evaluate(`(() => {
      const grid = app.querySelector(".grouped-scroll");
      return {
        width: innerWidth, page: document.documentElement.scrollWidth, body: document.body.scrollWidth,
        columns: [...grid.querySelectorAll(".grouped-column b")].map((column) => column.textContent),
        contained: grid.scrollWidth > grid.clientWidth && grid.getBoundingClientRect().right <= innerWidth,
        untagged: app.querySelectorAll(".grouped-common li").length,
      };
    })()`);
    assert.deepEqual(layout, {
      width: 390, page: 390, body: 390, columns: ["iPhone 17", "iPhone SE"], contained: true, untagged: 1,
    });
  }
});

test("grouped report exports selected steps and checks in a light, printable table", { skip: !chromium, timeout: 15000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-grouped-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  async function measure() {
    while (app.hasAttribute("aria-busy")) await new Promise((resolve) => setTimeout(resolve, 20));
    const run = files.runs[0];
    const comment = (text) => [{ id: crypto.randomUUID(), text, createdAt: run.createdAt }];
    localStorage.setItem(commentStorageKey(run.id), JSON.stringify({
      [run.steps[2].id]: comment("Phone total differs."),
      [run.checks[3].id]: comment("Desktop expectation holds."),
      [run.steps[0].id]: comment("Unselected comment."),
    }));
    document.documentElement.dataset.theme = "dark";
    history.replaceState(null, "", `#case/${run.id}?view=grouped&by=formFactor`);
    render();
    for (const action of ["Apply the SAVE10 coupon", "applyCoupon(code, total)", "calcTotal(items)"]) {
      app.querySelector(`input[aria-label="Select evidence for ${action}"]`).click();
    }
    const parse = (html) => new DOMParser().parseFromString(html, "text/html");
    const report = parse(await new Promise((resolve, reject) => {
      const original = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        HTMLAnchorElement.prototype.click = original;
        fetch(this.href).then((response) => response.text()).then(resolve, reject);
      };
      app.querySelector(".report-html").click();
    }));
    const table = report.querySelector(".grouped-report table");
    const dataCells = [...table.querySelectorAll("td")];
    const versions = [18, 12, 13, 14, 15, 16];
    const wide = { ...run, platform: "ios", steps: [], checks: versions.map((version, index) => ({ ...run.checks[0],
      id: String(index), device: "Phone", os: `iOS ${version}`, result: index === 0 ? "fail" : "pass" })) };
    const wideReport = parse(await buildReport(wide, timeline(wide), new Set(wide.checks.map(({ id }) => id)), "os"));
    const frame = document.createElement("iframe");
    frame.width = 320;
    frame.srcdoc = report.documentElement.outerHTML;
    await new Promise((resolve) => {
      frame.onload = resolve;
      document.body.append(frame);
    });
    const narrowLayout = ["thead", "tbody tr"].map((selector) => frame.contentWindow.getComputedStyle(
      frame.contentDocument.querySelector(`.grouped-report ${selector}`)).display);
    parent.postMessage({
      theme: report.documentElement.dataset.theme,
      paper: report.querySelector("style").textContent.includes("@page { size: A4 landscape; }"),
      rowBreak: /\.grouped-report tr \{ break-inside: avoid/.test(report.querySelector("style").textContent),
      headers: [...table.querySelectorAll("thead th")].map((header) => [header.scope, header.textContent]),
      rows: [...table.querySelectorAll("tbody th")].map((header) => [header.scope, header.firstChild.textContent]),
      results: dataCells.map((cell) => cell.querySelector(".badge").textContent),
      values: dataCells.slice(2).map((cell) => [...cell.querySelectorAll(".grouped-report-values code")].map(({ textContent }) => textContent)),
      comments: [...report.querySelectorAll(".comment-body")].map(({ textContent }) => textContent),
      inlineImages: report.images.length === 4 && [...report.images].every(({ src }) => src.startsWith("data:image/webp;")),
      noExternalAssets: !report.querySelector('link:not([rel="icon"][href^="data:image/svg+xml;charset=utf-8,"]), script') &&
        Boolean(report.querySelector('link[rel="icon"][type="image/svg+xml"][href^="data:image/svg+xml;charset=utf-8,"]')) &&
        Boolean(report.querySelector("header.report-brand svg.report-brand-logo")),
      narrowLayout,
      splits: [...wideReport.querySelectorAll(".grouped-report table")].map((table) =>
        [...table.querySelectorAll("thead .exhibit-target")].map(({ textContent }) => textContent)),
      common: report.querySelector(".grouped-report-common h3").textContent,
      outlier: wideReport.querySelectorAll("td .grouped-report-difference").length,
    }, "*");
  }
  const [result] = await probeViewports(t, measure, [[1024, 768]], ["en"], await buildPages(root));
  assert.deepEqual(result, {
    theme: "light", paper: true, rowBreak: true,
    headers: [["col", "Action"], ["col", "375px"], ["col", "1440px"]],
    rows: [["row", "Apply the SAVE10 coupon"], ["row", "applyCoupon(code, total)"]],
    results: ["Failed", "Passed", "Failed", "Passed"], values: [["17.99", "18"], ["17.99", "17.99"]],
    comments: [sampleComments[sample.steps[2].id][0].text, "Phone total differs.", sampleComments[sample.steps[5].id][0].text,
      sampleComments[sample.checks[1].id][0].text, "Desktop expectation holds."],
    inlineImages: true, noExternalAssets: true, narrowLayout: ["table-header-group", "table-row"],
    splits: [["iOS 12", "iOS 13", "iOS 14", "iOS 15", "iOS 16"], ["iOS 18"]], common: "Checks without a target", outlier: 1,
  });
});

test("case header fits the card and case arrows stay in their gutters", { skip: !chromium, timeout: 15000 }, async (t) => {
  async function measure() {
    if (app.hasAttribute("aria-busy")) {
      await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          observer.disconnect();
          resolve();
        });
        observer.observe(app, { attributeFilter: ["aria-busy"] });
      });
    }
    const checks = Array.from({ length: 16 }, (_, index) => ({
      id: crypto.randomUUID(), target: "verifyBasket()", createdAt: new Date(index).toISOString(),
      input: [], before: 1, after: 2, result: "pass",
    }));
    const run = {
      id: "8b37f2ac", title: "아주 긴 사건 제목입니다 ".repeat(12), verdict: "pass", git: {},
      createdAt: checks[0].createdAt, endedAt: checks.at(-1).createdAt, steps: [], checks,
    };
    files = { runs: [{ id: "first", title: "First", git: {} }, run, { id: "last", title: "Last", git: {} }] };
    app.replaceChildren();
    const title = showCase(run);
    const summary = app.querySelector(".summary");
    const topRow = summary.querySelector(".case-header-top").getBoundingClientRect();
    const [back, rightControls, identity] = [".case-back", ".case-header-right", ".case-identity"]
      .map((selector) => summary.querySelector(selector).getBoundingClientRect());
    const heading = title.getBoundingClientRect();
    const arrows = [...app.querySelectorAll(".case-navigation a")];
    const pager = document.documentElement.clientWidth <= 760;
    const exhibits = app.querySelectorAll(".exhibit");
    const evidence = app.querySelector(".evidence");
    const viewport = document.documentElement.clientWidth;
    const positions = [null, exhibits[8], exhibits[15]].map((exhibit) => {
      exhibit?.scrollIntoView({ block: "center" });
      const content = (exhibit ? evidence : summary).getBoundingClientRect();
      const [left, right] = arrows.map((arrow) => arrow.getBoundingClientRect());
      if (pager) {
        const card = summary.getBoundingClientRect();
        return {
          scroll: scrollY,
          gutters: left.left >= card.left - 1 && right.right <= card.right + 1 && left.top === right.top &&
            (scrollY > 0 || left.bottom <= card.top + 1),
          targets: [left, right].every(({ width, height }) => width >= 44 && height >= 40),
        };
      }
      return {
        scroll: scrollY,
        center: left.top + left.height / 2,
        gutters: left.left >= 5 && left.right + 8 <= content.left &&
          right.left - 8 >= content.right && right.right <= viewport - 5 && left.top === right.top,
        targets: [left, right].every(({ width, height }) => width >= 44 && height >= 44),
      };
    });
    window.scrollTo(0, 0);
    const result = {
      locale: document.documentElement.lang, viewport, height: innerHeight, positions,
      overflow: document.documentElement.scrollWidth > viewport,
      headerFits: back.left >= topRow.left && back.right <= rightControls.left + 1 &&
        rightControls.right <= topRow.right + 1 && topRow.bottom <= identity.top + 1 &&
        identity.bottom <= heading.top + 1,
      counts: [
        summary.querySelector(".case-collapsed-summary .mini-pass").textContent,
        summary.querySelector(".case-collapsed-summary .mini-fail").textContent,
        summary.querySelector(".case-total-count").textContent,
      ],
    };
    const checkBadges = result.locale === "en" && viewport <= 390;
    if (viewport === 320 || checkBadges) {
      document.documentElement.style.fontSize = "32px";
      await document.fonts.ready;
    }
    if (viewport === 320) {
      result.enlargedCountLines = [...summary.querySelectorAll(".case-collapsed-summary > span")].map((number, index) => {
        number.textContent = formats.count.format(index === 0 ? 1234 : 5678);
        const text = document.createRange();
        text.selectNodeContents(number);
        return text.getClientRects().length;
      });
      result.enlargedOverflow = document.documentElement.scrollWidth > viewport;
    }
    if (checkBadges) {
      result.enlargedBadges = ["info", undefined].map((verdict) => {
        app.replaceChildren();
        showCase({ ...run, verdict, checks: [],
          endedAt: verdict ? run.endedAt : undefined, summary: verdict ? "No exhibits recorded." : undefined });
        const status = app.querySelector(verdict ? ".case-header" : ".case-progress");
        const badge = status.querySelector(verdict ? ".badge" : ".run-progress");
        const bounds = status.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(badge);
        const fits = [badge.getBoundingClientRect(), ...text.getClientRects()].every((rect) =>
          rect.left >= bounds.left && rect.right <= bounds.right && rect.top >= bounds.top && rect.bottom <= bounds.bottom);
        return { label: badge.textContent, fits, width: document.documentElement.scrollWidth };
      });
    }
    parent.postMessage(result, "*");
  }
  const viewports = [[320, 740], [390, 844], [1280, 900]];
  const locales = ["en", "ko", "ja"];
  const results = await probeViewports(t, measure, viewports, locales);
  assert.equal(results.length, viewports.length * locales.length);
  for (const result of results) {
    assert.ok(result.headerFits && !result.overflow, JSON.stringify(result));
    assert.match(result.counts[0], /16/);
    assert.match(result.counts[1], /0/);
    assert.match(result.counts[2], /16/);
    if (result.viewport === 320) {
      assert.deepEqual(result.enlargedCountLines, [1, 1], JSON.stringify(result));
      assert.equal(result.enlargedOverflow, false, JSON.stringify(result));
    }
    if (result.locale === "en" && result.viewport <= 390) {
      assert.deepEqual(result.enlargedBadges, ["Informational", "In progress"].map((label) => ({
        label, fits: true, width: result.viewport,
      })));
    }
    const [top, middle, last] = result.positions;
    if (result.viewport <= 760) {
      // Phones get a pager above the summary instead of sticky side arrows.
      assert.ok(top.scroll === 0 && top.gutters && top.targets, JSON.stringify(result));
      continue;
    }
    assert.ok(top.scroll === 0 && middle.scroll > result.height && last.scroll > middle.scroll, JSON.stringify(result));
    for (const position of result.positions) {
      assert.ok(position.gutters && position.targets && Math.abs(position.center - result.height / 2) <= 1, JSON.stringify(result));
    }
  }
});

test("one-sided screenshots align captions, thumbnails and missing text across viewports", { skip: !chromium, timeout: 15000 }, async (t) => {
  async function measure() {
    const bounds = (node) => node.getBoundingClientRect();
    const near = (a, b) => Math.abs(a - b) <= 1;
    const centerX = ({ left, width }) => left + width / 2;
    const centerY = ({ top, height }) => top + height / 2;
    const cases = [];
    for (const [side, width, height] of [["after", 390, 844], ["before", 1280, 720]]) {
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [width, height];
      const source = canvas.toDataURL();
      const path = "screenshots/capture.png";
      screenshotUrl = () => source;
      for (const report of [false, true]) {
        const card = renderScreenshots("probe", { action: "Synthetic capture", [side]: path },
          report ? new Map([[path, source]]) : undefined);
        card.classList.toggle("case-report", report);
        document.body.append(card);
        while (!card.querySelector(".shot")) await new Promise((resolve) => setTimeout(resolve, 10));
        const image = card.querySelector(".shot");
        await image.decode();
        const [first, second] = card.querySelectorAll("figcaption");
        const [left, right] = [...card.querySelectorAll(".thumb")].map(bounds);
        const missing = card.querySelector(".missing");
        const text = document.createRange();
        text.selectNodeContents(missing);
        const empty = bounds(missing.parentElement);
        const picture = bounds(image);
        const thumb = bounds(image.closest(".thumb"));
        cases.push({ side, report,
          aligned: near(bounds(first).top, bounds(second).top) && near(left.top, right.top) && right.left > left.right,
          textCentered: near(centerX(bounds(text)), centerX(empty)) && near(centerY(bounds(text)), centerY(empty)),
          solid: getComputedStyle(missing.parentElement).borderTopStyle === "solid",
          imageCentered: near(centerX(picture), centerX(thumb)),
          imageFits: getComputedStyle(image).objectFit === "contain" && picture.width <= thumb.width &&
            picture.top >= thumb.top && picture.bottom <= thumb.bottom &&
            (report || near(picture.height, picture.width * height / width)),
          copyButtons: card.querySelectorAll(".shot-copy").length,
        });
        card.remove();
      }
    }
    parent.postMessage({ width: innerWidth, cases }, "*");
  }
  const results = await probeViewports(t, measure, [[390, 844], [1280, 900]], ["en"]);
  assert.deepEqual(results.map(({ width }) => width).sort((a, b) => a - b), [390, 1280]);
  for (const { cases } of results) {
    assert.deepEqual(cases, ["after", "before"].flatMap((side) => [false, true].map((report) => ({
      side, report, aligned: true, textCentered: true, solid: true, imageCentered: true, imageFits: true,
      copyButtons: report ? 0 : 1,
    }))));
  }
});

test("full-screen screenshot dialogs fit extreme images and survive rapid reopen", { skip: !chromium, timeout: 15000 }, async (t) => {
  async function measure() {
    const canvas = document.createElement("canvas");
    canvas.width = 390;
    canvas.height = 5000;
    const images = [new Image(), new Image()];
    const src = canvas.toDataURL("image/png");
    for (const image of images) {
      image.className = "shot";
      image.src = src;
    }
    await Promise.all(images.map((image) => image.decode()));
    screenshotUrl = () => src;
    const card = renderScreenshots("probe", { action: "Tall captures", before: "screenshots/a.png", after: "screenshots/b.png" });
    document.body.append(card);
    while (!card.querySelector(".compare-toggle")) await new Promise((resolve) => setTimeout(resolve, 10));
    const trigger = card.querySelector(".compare-toggle");
    trigger.click();
    const dialog = card.querySelector("dialog");
    const captions = dialog.querySelector(".compare-captions").getBoundingClientRect();
    const { width, height, top, bottom } = dialog.querySelector(".comparison").getBoundingClientRect();
    const scrollHeight = dialog.scrollHeight;
    const slider = dialog.querySelector("input");
    slider.value = "70";
    await new Promise((resolve) => {
      dialog.addEventListener("close", resolve, { once: true });
      dialog.close();
    });
    trigger.click();
    const reopened = card.querySelector("dialog[open] input").value === "70";
    card.querySelector("dialog[open]").close();
    const previews = [];
    for (const dimensions of [[390, 5000], [5000, 100]]) {
      [canvas.width, canvas.height] = dimensions;
      const image = new Image();
      image.className = "shot";
      image.src = canvas.toDataURL("image/png");
      await image.decode();
      const preview = screenshotDialog("Capture", "Capture", "closeScreenshot", el("div", "image-viewport", image));
      document.body.append(preview);
      preview.showModal();
      previews.push({
        fit: getComputedStyle(image).objectFit,
        image: image.getBoundingClientRect().toJSON(),
        area: preview.querySelector(".image-viewport").getBoundingClientRect().toJSON(),
        scrollHeight: preview.scrollHeight,
        focused: document.activeElement === preview.querySelector("button"),
      });
      preview.close();
    }
    parent.postMessage({
      locale: document.documentElement.lang, viewport: [innerWidth, innerHeight],
      width, height, top, bottom, captionsBottom: captions.bottom, scrollHeight, previews, reopened,
    }, "*");
  }
  const viewports = [[320, 740], [667, 230]];
  const locales = ["en", "ko", "ja"];
  const results = await probeViewports(t, measure, viewports, locales);
  assert.equal(results.length, viewports.length * locales.length);
  for (const viewport of viewports) {
    for (const locale of locales) {
      const result = results.find((item) => item.locale === locale && String(item.viewport) === String(viewport));
      assert.ok(result, `Missing result for ${locale} at ${viewport}`);
      const { width, height, top, bottom, captionsBottom, scrollHeight, previews, reopened } = result;
      assert.ok(Math.abs(width / height - 390 / 5000) < .002, JSON.stringify(result));
      assert.ok(top >= captionsBottom && bottom <= viewport[1] && scrollHeight <= viewport[1], JSON.stringify(result));
      assert.equal(reopened, true);
      assert.equal(previews.length, 2);
      for (const preview of previews) {
        assert.equal(preview.fit, "contain");
        assert.deepEqual(preview.image, preview.area);
        assert.ok(preview.focused && preview.image.height > 0 && preview.scrollHeight <= viewport[1], JSON.stringify(preview));
      }
    }
  }
});

test("screenshot copy feedback stays visible and an available image can still open independently", { skip: !chromium, timeout: 15000 }, async (t) => {
  async function measure() {
    if (app.hasAttribute("aria-busy")) {
      await new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (app.hasAttribute("aria-busy")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(app, { attributeFilter: ["aria-busy"] });
      });
    }
    const pixel = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
    const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...src,
      set(value) {
        src.set.call(this, value.endsWith("/failed.png") ? "data:image/png;base64,invalid" : pixel);
      },
    });
    window.ClipboardItem = class {
      constructor(data) { this.data = data; }
      getType(type) { return this.data[type]; }
    };

    const screenshots = () => renderScreenshots("probe", {
      action: "Sample evidence", before: "screenshots/tall.png", after: "screenshots/short.png",
    });
    const gallery = screenshots();
    document.body.append(gallery);
    while (!gallery.querySelector(".shot-copy")) await new Promise((resolve) => setTimeout(resolve, 10));
    const copy = gallery.querySelector(".shot-copy");
    copy.scrollIntoView({ block: "center" });
    copy.focus({ preventScroll: true });
    const status = document.querySelector(".copy-status");
    const prepare = screenshotPng;
    const payload = new Blob([], { type: "image/png" });
    screenshotPng = () => Promise.resolve(payload);
    const feedback = [];
    for (const rejected of [false, true]) {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        async write([item]) {
          if (rejected) throw new DOMException("Denied", "NotAllowedError");
          await item.getType("image/png");
        },
      } });
      const updated = new Promise((resolve) => {
        const observer = new MutationObserver(() => {
          if (!/copied\.|Could not copy/.test(status.textContent)) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(status, { childList: true });
      });
      const scroll = scrollY;
      copy.click();
      await updated;
      const { left, top, right, bottom } = status.getBoundingClientRect();
      const anchor = copy.getBoundingClientRect();
      feedback.push({
        text: status.textContent, live: status.getAttribute("role"),
        visible: left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight && bottom > top,
        near: Math.min(Math.abs(top - anchor.bottom), Math.abs(bottom - anchor.top)) < 24,
        stable: scrollY === scroll && document.activeElement === copy,
      });
    }
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const heldImage = gallery.querySelector(".capture-stills img");
    screenshotPng = (image) => image === heldImage ? hold : Promise.resolve(payload);
    const writes = [];
    const copied = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      write([item]) {
        const order = writes.length + 1;
        const write = item.getType("image/png").then(() => { copied.push(order); });
        writes.push(write.catch(() => {}));
        return write;
      },
    } });
    const otherCopy = gallery.querySelectorAll(".shot-copy")[1];
    copy.click();
    const pending = status.textContent;
    otherCopy.click();
    const busy = status.textContent;
    await Promise.all(writes.slice(1));
    release(payload);
    await Promise.all(writes);
    const beforeRetry = { writes: writes.length, copied: [...copied], text: status.textContent };
    otherCopy.click();
    await Promise.all(writes);
    screenshotPng = prepare;
    const latestCopy = { pending, busy, beforeRetry, copied, text: status.textContent };
    gallery.remove();

    const isolated = [];
    for (const healthy of ["before", "after"]) {
      const pair = renderScreenshots("probe", {
        action: "Sample evidence", before: "screenshots/tall.png", after: "screenshots/short.png",
        [healthy === "before" ? "after" : "before"]: "screenshots/failed.png",
      });
      document.body.append(pair);
      while (!pair.querySelector(".shot-open")) await new Promise((resolve) => setTimeout(resolve, 10));
      const trigger = pair.querySelector(".shot-open");
      trigger.focus();
      trigger.click();
      const dialog = pair.querySelector("dialog");
      await new Promise((resolve) => {
        dialog.addEventListener("close", resolve, { once: true });
        dialog.close();
      });
      isolated.push({
        fallback: pair.querySelector(".missing")?.textContent,
        canCompare: Boolean(pair.querySelector("input[type=range]")),
        focused: document.activeElement === trigger,
      });
      pair.remove();
    }
    return { feedback, isolated, latestCopy };
  }
  const { url, root } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 740, deviceScaleFactor: 1, mobile: true });
  await send("Page.navigate", { url: url + "?lang=en" });
  await waitFor('app.querySelector(".case-list-heading")');
  const result = await evaluate("(" + measure + ")()");
  assert.deepEqual(result, {
    feedback: ["Before screenshot copied.", "Could not copy Before screenshot."].map((text) => ({
      text, live: "status", visible: true, near: true, stable: true,
    })),
    isolated: Array.from({ length: 2 }, () => ({
      fallback: "Screenshot could not load", canCompare: false, focused: true,
    })),
    latestCopy: {
      pending: "Copying Before screenshot…",
      busy: "Copy in progress. Try again shortly.",
      beforeRetry: { writes: 1, copied: [1], text: "Before screenshot copied." },
      copied: [1, 2], text: "After screenshot copied.",
    },
  });
});

test("export styles guard print media and image orientation detection handles PNG and WebP", async () => {
  const css = await readFile(join(viewer, "viewer.css"), "utf8");
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*(?:760|640|480)px\)\s*\{/);
  assert.match(css, /@media print\s*\{[\s\S]*?:root,\s*body\s*\{[\s\S]*?background:\s*var\(--al-bg\);[\s\S]*?print-color-adjust:\s*exact;[\s\S]*?-webkit-print-color-adjust:\s*exact;/);
  assert.match(css, /\.case-report\s+\.summary\s*\{[^}]*grid-row:\s*auto/);
  assert.match(css, /\.screenshot-pair\.capture-trio\s*\{\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(css, /\.capture-stills\.screenshot-pair\s*\{/);

  const source = await readFile(join(viewer, "evidence.js"), "utf8");
  const isPortraitImage = runInNewContext(source + "\nisPortraitImage");
  const portraitPng = await readFile(join(__dirname, "../examples/studio-times-capture/screenshots/7f97e6fe-367c-4aaa-92df-2964b239d6de-design.png"));
  const landscapePng = await readFile(join(__dirname, "../examples/studio-times-capture/screenshots/469ce948-55ca-4cc5-9f0d-9861d9d5806c-after.png"));
  const portraitWebp = await readFile(join(__dirname, "../examples/cart-rounding/screenshots/phone-after.webp"));
  const landscapeWebp = await readFile(join(__dirname, "../examples/cart-rounding/screenshots/desktop-after.webp"));
  assert.equal(isPortraitImage(new Uint8Array(portraitPng)), true);
  assert.equal(isPortraitImage(new Uint8Array(landscapePng)), false);
  assert.equal(isPortraitImage(new Uint8Array(portraitWebp)), true);
  assert.equal(isPortraitImage(new Uint8Array(landscapeWebp)), false);
});

test("official 05 Proof brand assets align across viewer, standalone export, and READMEs", async () => {
  const repoRoot = join(__dirname, "..");
  const faviconSvg = (await readFile(join(viewer, "favicon.svg"), "utf8")).trim();
  const lockupLight = await readFile(join(repoRoot, "assets/brand/lockup-light.svg"), "utf8");
  const evidenceSource = await readFile(join(viewer, "evidence.js"), "utf8");
  const { inlineFavicon, reportBrandSvg } = runInNewContext(evidenceSource + "\n({ inlineFavicon, reportBrandSvg })", {
    fetch: async (path) => {
      assert.equal(path, "./favicon.svg");
      return { ok: true, status: 200, text: async () => faviconSvg };
    },
  });
  const dataUri = await inlineFavicon();
  assert.ok(dataUri.startsWith("data:image/svg+xml;charset=utf-8,"));
  assert.equal(decodeURIComponent(dataUri.slice("data:image/svg+xml;charset=utf-8,".length)), faviconSvg);
  assert.match(reportBrandSvg, /class="report-brand-logo"/);
  assert.match(reportBrandSvg, /aria-label="alibai — Alibi for AI"/);
  const wordmarkPaths = [...lockupLight.matchAll(/<path d="([^"]+)" fill="(?:#14171D|#5A6172)"\/>/g)].map(([, d]) => d);
  assert.equal(wordmarkPaths.length, 2);
  for (const pathData of wordmarkPaths) assert.ok(reportBrandSvg.includes(pathData));

  const tokens = await readFile(join(viewer, "tokens.css"), "utf8");
  assert.match(tokens, /--al-c-coral-500:\s*#E0582E;/);
  assert.match(tokens, /--al-c-coral-300:\s*#F2754B;/);
  assert.match(tokens, /--al-c-cream:\s*#FFF0D6;/);
  assert.doesNotMatch(tokens, /--al-(?:paper|ink|line|tape|diff|shadow(?![\w-])|brand)\b/);
  assert.doesNotMatch(tokens, /IBM Plex|fonts\.googleapis/i);
  const indexHtml = await readFile(join(viewer, "index.html"), "utf8");
  assert.doesNotMatch(indexHtml, /<a class="logo"[^>]*>alib<b>ai<\/b><\/a>/);
  assert.match(indexHtml, /<svg class="logo-mark" viewBox="0 0 64 64"/);

  for (const file of [
    "symbol.svg", "symbol-light.svg", "symbol-dark.svg", "mono.svg",
    "lockup-light.svg", "lockup-dark.svg", "lockup-light.png", "lockup-dark.png",
  ]) {
    assert.ok((await stat(join(repoRoot, "assets/brand", file))).size > 0, file);
  }
  const baseUrl = "https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/";
  for (const readme of ["README.md", "README.ko.md", "README.ja.md"]) {
    const content = await readFile(join(repoRoot, readme), "utf8");
    assert.ok(content.includes(`media="(prefers-color-scheme: dark)" srcset="${baseUrl}lockup-dark.svg"`), readme);
    assert.ok(content.includes(`media="(prefers-color-scheme: light)" srcset="${baseUrl}lockup-light.svg"`), readme);
    assert.ok(content.includes(`alt="alibai — Alibi for AI" src="${baseUrl}lockup-light.png" width="360"`), readme);
  }
});

test("timeline HTML and PDF exports match viewer styling, keep captures on one row, and default toggles closed", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-export-parity-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(root, { recursive: true, force: true });
  });
  const captureExample = join(__dirname, "../examples/studio-times-capture");
  const captureRun = require("../examples/studio-times-capture/run.json");
  await cp(captureExample, join(dataDir, "runs", captureRun.id), { recursive: true });
  const { server, url } = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await send("Page.navigate", { url: `${url}?lang=en#case/${captureRun.id}` });
  await waitFor('document.querySelectorAll(".capture-stills").length === 4 && [...document.images].every(i => i.complete && i.naturalWidth > 0)');

  const viewerStyles = await evaluate(`(async () => {
    await document.fonts.ready;
    const body = getComputedStyle(document.body);
    const summary = getComputedStyle(document.querySelector(".summary"));
    const head = getComputedStyle(document.querySelector(".exhibit-head"));
    const caption = getComputedStyle(document.querySelector(".capture-stills figcaption"));
    const h2 = getComputedStyle(document.querySelector(".evidence-head h2"));
    return {
      bg: body.backgroundColor, color: body.color, font: body.fontFamily,
      summaryBg: summary.backgroundColor,
      headPadding: head.padding, captionAlign: caption.textAlign, h2Size: h2.fontSize,
    };
  })()`);

  const exportedHtml = await evaluate(`buildReport(files.runs[0], timeline(files.runs[0]), new Set(files.runs[0].steps.map(({ id }) => id)))`);
  assert.equal(await evaluate('document.querySelectorAll("details.capture-details").length'), 0);
  assert.doesNotMatch(exportedHtml, /<details\b[^>]*\bopen\b/i);
  assert.doesNotMatch(exportedHtml, /<details\b[^>]*class="[^"]*capture-details/i);
  assert.doesNotMatch(exportedHtml, /class="screenshot-title"/);
  assert.match(exportedHtml, /data-theme="dark"/);
  assert.match(exportedHtml, /class="thumb portrait"/);
  assert.match(exportedHtml, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml;charset=utf-8,/);
  assert.match(exportedHtml, /<header class="report-brand"><svg[^>]*class="report-brand-logo"/);

  await writeFile(join(root, "timeline-export.html"), exportedHtml, "utf8");
  const exportedSite = await serveSite(t, root);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await send("Page.navigate", { url: `${exportedSite}timeline-export.html` });
  await waitFor('document.readyState === "complete" && document.querySelectorAll(".capture-stills").length === 4 && [...document.images].every(i => i.complete && i.naturalWidth > 0)');

  const inspectLayout = (width) => evaluate(`(async () => {
    await document.fonts.ready;
    const body = getComputedStyle(document.body);
    const summaryEl = document.querySelector(".summary");
    const evidenceEl = document.querySelector(".report-evidence");
    const summary = getComputedStyle(summaryEl);
    const head = getComputedStyle(document.querySelector(".exhibit-head"));
    const caption = getComputedStyle(document.querySelector(".capture-stills figcaption"));
    const h2 = getComputedStyle(document.querySelector(".report-evidence > h2"));
    const details = [...document.querySelectorAll("details")].map((node) => node.open);
    const rows = [...document.querySelectorAll(".capture-stills")].map((pair) => {
      const figs = [...pair.querySelectorAll("figure")];
      const rects = figs.map((figure) => figure.getBoundingClientRect());
      const thumbs = figs.map((figure) => figure.querySelector(".thumb").getBoundingClientRect());
      return {
        count: figs.length,
        sameRow: rects.every((rect, i) => i === 0 || (Math.abs(rect.top - rects[0].top) <= 2 && rect.left >= rects[i - 1].right)),
        thumbsAligned: thumbs.every((rect, i) => i === 0 || Math.abs(rect.top - thumbs[0].top) <= 2),
      };
    });
    return {
      width: ${width},
      theme: document.documentElement.dataset.theme,
      styles: {
        bg: body.backgroundColor, color: body.color, font: body.fontFamily,
        summaryBg: summary.backgroundColor,
        headPadding: head.padding, captionAlign: caption.textAlign, h2Size: h2.fontSize,
      },
      summaryAboveEvidence: summaryEl.getBoundingClientRect().bottom <= evidenceEl.getBoundingClientRect().top,
      overflow: document.documentElement.scrollWidth > innerWidth,
      detailsCount: details.length,
      allClosed: details.every((open) => !open),
      rows,
    };
  })()`);

  const wide = await inspectLayout(1280);
  assert.deepEqual(wide.styles, viewerStyles);
  assert.equal(wide.theme, "dark");
  assert.equal(wide.summaryAboveEvidence, true);
  assert.equal(wide.overflow, false);
  assert.equal(wide.detailsCount, 1);
  assert.equal(wide.allClosed, true);
  assert.deepEqual(wide.rows, [
    { count: 3, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
    { count: 1, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
  ]);

  // Verify toggles remain interactive in exported HTML and reset back to closed.
  const interactive = await evaluate(`(() => {
    const results = [];
    for (const details of document.querySelectorAll("details")) {
      const before = details.open;
      details.querySelector("summary").click();
      const opened = details.open;
      details.querySelector("summary").click();
      const closed = details.open;
      results.push({ before, opened, closed });
    }
    return results;
  })()`);
  assert.deepEqual(interactive, Array.from({ length: 1 }, () => ({ before: false, opened: true, closed: false })));

  // Narrow viewport (390px): captures still stay in 1 horizontal row and summary stays on top.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  const narrow = await inspectLayout(390);
  assert.equal(narrow.summaryAboveEvidence, true);
  assert.equal(narrow.overflow, false);
  assert.equal(narrow.allClosed, true);
  assert.deepEqual(narrow.rows, [
    { count: 3, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
    { count: 1, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
  ]);

  // Print media at A4 portrait printable width (718px): desktop padding, single-row captures, closed toggles, exact colors.
  await send("Emulation.setDeviceMetricsOverride", { width: 718, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setEmulatedMedia", { media: "print" });
  const printed = await inspectLayout(718);
  assert.equal(printed.styles.bg, viewerStyles.bg);
  assert.equal(printed.styles.summaryBg, viewerStyles.summaryBg);
  assert.equal(printed.styles.headPadding, viewerStyles.headPadding);
  assert.equal(printed.summaryAboveEvidence, true);
  assert.equal(printed.allClosed, true);
  assert.deepEqual(printed.rows, [
    { count: 3, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
    { count: 1, sameRow: true, thumbsAligned: true },
    { count: 2, sameRow: true, thumbsAligned: true },
  ]);
  const printMetaCols = await evaluate(`(() => {
    const details = document.querySelector(".case-metadata");
    details.open = true;
    const cols = getComputedStyle(details.querySelector(".meta")).gridTemplateColumns.split(" ").length;
    details.open = false;
    return [cols, getComputedStyle(document.documentElement).printColorAdjust];
  })()`);
  assert.deepEqual(printMetaCols, [2, "exact"]);

  await send("Emulation.setEmulatedMedia", { media: "" });
  const { data } = await send("Page.printToPDF", { preferCSSPageSize: true, printBackground: false });
  assert.equal(Buffer.from(data, "base64").subarray(0, 4).toString(), "%PDF");
});

test("live viewer timeline keeps trio, pair, single, and one-sided captures on one row at 390px", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-live-single-row-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(root, { recursive: true, force: true });
  });
  const captureRun = require("../examples/studio-times-capture/run.json");
  await cp(join(__dirname, "../examples/studio-times-capture"), join(dataDir, "runs", captureRun.id), { recursive: true });
  await cp(join(__dirname, "../examples/cart-rounding"), join(dataDir, "runs", sample.id), { recursive: true });
  const { server, url } = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const { send, evaluate, waitFor } = await connectChromium(t, root);

  const inspectLive = async (runId, expectedCount, width, theme) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: width <= 760 });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
    await send("Page.navigate", { url: `${url}?lang=en#case/${runId}` });
    await waitFor(`document.querySelectorAll(".capture-stills").length === ${expectedCount} && [...document.images].every(i => i.complete && i.naturalWidth > 0)`);
    return evaluate(`(async () => {
      await document.fonts.ready;
      const rows = [...document.querySelectorAll(".capture-stills")].map((pair) => {
        const figs = [...pair.querySelectorAll("figure")];
        const rects = figs.map((figure) => figure.getBoundingClientRect());
        const thumbs = figs.map((figure) => figure.querySelector(".thumb").getBoundingClientRect());
        return {
          count: figs.length,
          sameRow: rects.every((rect, i) => i === 0 || (Math.abs(rect.top - rects[0].top) <= 2 && rect.left >= rects[i - 1].right)),
          thumbsAligned: thumbs.every((rect, i) => i === 0 || Math.abs(rect.top - thumbs[0].top) <= 2),
          inBounds: thumbs.every((rect) => rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth),
        };
      });
      return { overflow: document.documentElement.scrollWidth > innerWidth, rows };
    })()`);
  };

  for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"]]) {
    const capture = await inspectLive(captureRun.id, 4, width, theme);
    assert.equal(capture.overflow, false, `studio-times-capture overflow at ${width}px (${theme})`);
    assert.deepEqual(capture.rows, [
      { count: 3, sameRow: true, thumbsAligned: true, inBounds: true },
      { count: 2, sameRow: true, thumbsAligned: true, inBounds: true },
      { count: 1, sameRow: true, thumbsAligned: true, inBounds: true },
      { count: 2, sameRow: true, thumbsAligned: true, inBounds: true },
    ]);
  }

  for (const [width, theme] of [[390, "light"], [390, "dark"]]) {
    const cart = await inspectLive(sample.id, 6, width, theme);
    assert.equal(cart.overflow, false, `cart-rounding overflow at ${width}px (${theme})`);
    assert.deepEqual(cart.rows, Array.from({ length: 6 }, () => ({
      count: 2, sameRow: true, thumbsAligned: true, inBounds: true,
    })));
  }
});

test("grouped desktop thumbnails avoid cropping, web target icons match width, 375px merges, and mismatched compare dialogs render side by side", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const { url, root, directory, run } = await fixture(t);
  const phoneShot = join(__dirname, "../examples/cart-rounding/screenshots/phone-after.webp");
  const tabletShot = join(__dirname, "../examples/workshop-booking/screenshots/b725557c-2234-49b0-bea9-f7b077efb38a-after.webp");
  const desktopShot = join(__dirname, "../examples/cart-rounding/screenshots/desktop-after.webp");
  await cp(phoneShot, join(directory, "screenshots/phone-a.webp"));
  await cp(phoneShot, join(directory, "screenshots/phone-b.webp"));
  await cp(tabletShot, join(directory, "screenshots/tablet-a.webp"));
  await cp(tabletShot, join(directory, "screenshots/tablet-b.webp"));
  await cp(desktopShot, join(directory, "screenshots/desktop-a.webp"));
  await cp(desktopShot, join(directory, "screenshots/desktop-b.webp"));
  run.platform = "web";
  run.checks = [];
  run.steps = [
    {
      id: "11111111-1111-4111-8111-111111111111", order: 1, action: "Home", createdAt: run.createdAt,
      before: "screenshots/phone-a.webp", after: "screenshots/phone-b.webp",
      viewport: "375x667", formFactor: "small-phone", note: "", result: "pass",
    },
    {
      id: "22222222-2222-4222-8222-222222222222", order: 2, action: "Details", createdAt: run.createdAt,
      before: "screenshots/phone-a.webp", after: "screenshots/phone-b.webp",
      viewport: "375px", note: "", result: "pass",
    },
    {
      id: "66666666-6666-4666-8666-666666666666", order: 3, action: "Home", createdAt: run.createdAt,
      before: "screenshots/phone-a.webp", after: "screenshots/phone-b.webp",
      viewport: "540x960", note: "", result: "pass",
    },
    {
      id: "33333333-3333-4333-8333-333333333333", order: 4, action: "Home", createdAt: run.createdAt,
      before: "screenshots/tablet-a.webp", after: "screenshots/tablet-b.webp",
      viewport: "768x900", formFactor: "tablet", note: "", result: "pass",
    },
    {
      id: "44444444-4444-4444-8444-444444444444", order: 5, action: "Home", createdAt: run.createdAt,
      before: "screenshots/desktop-a.webp", after: "screenshots/desktop-b.webp",
      viewport: "1440x900", formFactor: "desktop", note: "", result: "pass",
    },
    {
      id: "55555555-5555-4555-8555-555555555555", order: 6, action: "Legacy mismatch", createdAt: run.createdAt,
      before: "screenshots/phone-a.webp", after: "screenshots/desktop-b.webp",
      viewport: "375x667", formFactor: "small-phone", note: "", result: "info",
    },
  ];
  await writeFile(join(directory, "run.json"), JSON.stringify(run));
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelectorAll(".capture-stills").length === 6 && [...document.images].every(i => i.complete && i.naturalWidth > 0)');

  const timelineCheck = await evaluate(`(() => {
    const chips = [...document.querySelectorAll(".target-filter-values .chip")].slice(1).map((chip) => ({
      text: chip.childNodes[1]?.textContent,
      icon: chip.querySelector("svg")?.dataset.icon,
    }));
    const exhibitIcons = [...document.querySelectorAll(".exhibit-head .exhibit-target")].map((node) => ({
      text: node.textContent,
      icon: node.querySelector("svg")?.dataset.icon,
    }));
    const mismatchCard = [...document.querySelectorAll(".exhibit")].at(-1);
    mismatchCard.querySelector(".compare-toggle").click();
    const dialog = mismatchCard.querySelector(".compare-dialog");
    const sideImgs = [...dialog.querySelectorAll(".compare-side-by-side img")];
    const compare = {
      banner: dialog.querySelector(".compare-mismatch")?.textContent,
      sliders: dialog.querySelectorAll("input[type=range]").length,
      sideImages: sideImgs.length,
      fits: sideImgs.map((img) => getComputedStyle(img).objectFit),
      overflow: dialog.scrollHeight > dialog.clientHeight || dialog.scrollWidth > dialog.clientWidth,
    };
    dialog.querySelector(".dialog-close").click();
    return { chips, exhibitIcons, compare };
  })()`);
  await waitFor('![...document.querySelectorAll(".exhibit")].at(-1).querySelector(".compare-dialog")');
  const restored = await evaluate('[...document.querySelectorAll(".exhibit")].at(-1).querySelectorAll(".capture-stills img").length');

  assert.deepEqual(timelineCheck.chips, [
    { text: "375px", icon: "phone" },
    { text: "540px", icon: "phone" },
    { text: "768px", icon: "tablet" },
    { text: "1440px", icon: "desktop" },
  ]);
  assert.deepEqual(timelineCheck.exhibitIcons, [
    { text: "375px", icon: "phone" },
    { text: "375px", icon: "phone" },
    { text: "540px", icon: "phone" },
    { text: "768px", icon: "tablet" },
    { text: "1440px", icon: "desktop" },
    { text: "375px", icon: "phone" },
  ]);
  assert.match(timelineCheck.compare.banner, /375×667.*1440×900/);
  assert.equal(timelineCheck.compare.sliders, 0);
  assert.equal(timelineCheck.compare.sideImages, 2);
  assert.deepEqual(timelineCheck.compare.fits, ["contain", "contain"]);
  assert.equal(timelineCheck.compare.overflow, false);
  assert.equal(restored, 2);

  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}?view=grouped` });
  await waitFor('document.querySelectorAll(".grouped-grid thead .grouped-column").length === 4 && [...document.querySelectorAll(".grouped-thumb img")].every(i => i.complete && i.naturalWidth > 0)');

  const groupedCheck = await evaluate(`(() => {
    const columns = [...document.querySelectorAll(".grouped-grid thead .grouped-column .exhibit-target")].map((node) => ({
      text: node.textContent,
      icon: node.querySelector("svg")?.dataset.icon,
    }));
    const firstRowCells = [...document.querySelectorAll(".grouped-grid tbody tr:first-child td")];
    const measureThumb = (td) => {
      const thumb = td.querySelector(".grouped-thumb");
      const img = thumb.querySelector("img");
      const { width, height } = thumb.getBoundingClientRect();
      return {
        ratio: +(width / height).toFixed(2),
        fit: getComputedStyle(img).objectFit,
        landscape: thumb.classList.contains("landscape"),
      };
    };
    return {
      columns,
      phone: measureThumb(firstRowCells[0]),
      desktop: measureThumb(firstRowCells[3]),
    };
  })()`);

  assert.deepEqual(groupedCheck.columns, [
    { text: "375px", icon: "phone" },
    { text: "540px", icon: "phone" },
    { text: "768px", icon: "tablet" },
    { text: "1440px", icon: "desktop" },
  ]);
  assert.equal(groupedCheck.phone.ratio, 1);
  assert.equal(groupedCheck.phone.fit, "cover");
  assert.equal(groupedCheck.phone.landscape, false);
  assert.ok(Math.abs(groupedCheck.desktop.ratio - 1.6) <= 0.05, JSON.stringify(groupedCheck.desktop));
  assert.equal(groupedCheck.desktop.fit, "contain");
  assert.equal(groupedCheck.desktop.landscape, true);

  const groupedExport = await evaluate(`buildReport(files.runs[0], timeline(files.runs[0]), new Set(files.runs[0].steps.map(({ id }) => id)), "width")`);
  assert.match(groupedExport, /data-icon="phone"[^>]*>.*?<\/svg>375px/);
  assert.match(groupedExport, /data-icon="phone"[^>]*>.*?<\/svg>540px/);
  assert.match(groupedExport, /data-icon="tablet"[^>]*>.*?<\/svg>768px/);
  assert.match(groupedExport, /data-icon="desktop"[^>]*>.*?<\/svg>1440px/);
});

test("viewer handles legacy presets before and after import without mutating legacy config or resurrecting removed names", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const { root, url, configDir } = await fixture(t);
  const legacyPath = join(root, "alibai.config.json");
  const legacyContent = JSON.stringify({
    defaultPreset: "legacy-web",
    presets: {
      "legacy-web": { targets: [], web: { widths: [375, 1440] } },
      "legacy-keep": { targets: [], web: { widths: [768] } },
    },
  }, null, 2) + "\n";
  await writeFile(legacyPath, legacyContent);

  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.navigate", { url: url + "?lang=en#targets/web" });
  await waitFor('document.querySelector(".target-preset b")?.textContent === "legacy-web"');
  assert.equal(await evaluate('document.querySelector(\'[data-target-focus="width:375"]\').getAttribute("aria-pressed")'), "true");
  assert.equal(await evaluate('document.querySelector(\'[data-target-focus="width:1440"]\').getAttribute("aria-pressed")'), "true");

  // Import via CLI into the same isolated shared config, then delete "legacy-web" via Viewer API and verify UI refresh does not resurrect it.
  const cliPath = join(__dirname, "../dist/cli.js");
  await promisify(execFile)(process.execPath, [cliPath, "devices", "import", "--from", legacyPath, "--json"], {
    cwd: root, env: { ...process.env, ALIBAI_CONFIG_DIR: configDir },
  });
  const beforeDelete = await (await fetch(url + "api/devices")).json();
  const del = await fetch(url + "api/devices", {
    method: "PUT",
    headers: { "Content-Type": "application/json", "If-Match": `"${beforeDelete.revision}"` },
    body: JSON.stringify({ action: "delete", name: "legacy-web" }),
  });
  assert.equal(del.status, 200);

  await evaluate('document.querySelector(\'[data-target-focus="rescan"]\').click()');
  await waitFor('document.querySelector(".target-preset b")?.textContent === "legacy-keep" && !document.querySelector(\'[data-target-focus="rescan"]\').disabled');
  const afterRescan = await (await fetch(url + "api/devices")).json();
  assert.deepEqual(Object.keys(afterRescan.presets), ["legacy-keep"]);
  assert.equal(afterRescan.defaultPreset, undefined);
  assert.equal(await readFile(legacyPath, "utf8"), legacyContent);
});

test("viewer supports centralized storage outside Git, /api/runs?project filtering, and ALIBAI_DATA_DIR validation", async (t) => {
  const { execFileSync } = require("node:child_process");
  const baseDir = await mkdtemp(join(tmpdir(), "alibai-viewer-central-"));
  const dataDir = join(baseDir, "data");
  const configDir = join(baseDir, "config");
  const repoA = join(baseDir, "project-a");
  const repoB = join(baseDir, "project-b");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(baseDir, { recursive: true, force: true });
  });

  // Reject blank or relative ALIBAI_DATA_DIR upfront in startViewer.
  for (const invalid of ["", "   ", "./relative-data"]) {
    process.env.ALIBAI_DATA_DIR = invalid;
    await assert.rejects(startViewer(undefined), /ALIBAI_DATA_DIR must be an absolute path/);
  }
  process.env.ALIBAI_DATA_DIR = dataDir;

  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoA });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoB });

  const cliPath = join(__dirname, "../dist/cli.js");
  const runCli = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args, "--json"], {
    cwd, encoding: "utf8", env: { ...process.env, ALIBAI_DATA_DIR: dataDir, ALIBAI_CONFIG_DIR: configDir },
  }));
  const runA = runCli(repoA, "run", "start", "--title", "Alpha check");
  runCli(repoA, "run", "end", "--run", runA.id, "--verdict", "pass");
  const runB = runCli(repoB, "run", "start", "--title", "Beta check");
  runCli(repoB, "run", "end", "--run", runB.id, "--verdict", "fail");

  // Add an unassigned legacy v1 run into the same central data dir.
  const v1Dir = join(dataDir, "runs", sample.id);
  await cp(join(__dirname, "../examples/cart-rounding"), v1Dir, { recursive: true });

  // Viewer launched outside any Git repo (root = undefined): defaultProject is null, serves all runs.
  const outsideViewer = await startViewer(undefined);
  t.after(() => new Promise((resolve) => {
    outsideViewer.server.close(resolve);
    outsideViewer.server.closeAllConnections();
  }));
  const outsidePayload = await (await fetch(outsideViewer.url + "api/runs")).json();
  assert.equal(outsidePayload.defaultProject, null);
  assert.equal(outsidePayload.totalCount, 3);
  assert.equal(outsidePayload.unassignedCount, 1);
  assert.deepEqual(outsidePayload.projects.map(({ name, count }) => ({ name, count })), [
    { name: "project-a", count: 1 },
    { name: "project-b", count: 1 },
  ]);
  assert.deepEqual(outsidePayload.runs.map(({ id }) => id).sort(), [runA.id, runB.id, sample.id].sort());

  // Query parameter ?project=<commonDir> and ?project=__unassigned__ filter accurately with separate ETags.
  const keyA = outsidePayload.projects[0].key;
  const keyB = outsidePayload.projects[1].key;
  const respA = await fetch(`${outsideViewer.url}api/runs?project=${encodeURIComponent(keyA)}`);
  const respB = await fetch(`${outsideViewer.url}api/runs?project=${encodeURIComponent(keyB)}`);
  const respU = await fetch(`${outsideViewer.url}api/runs?project=__unassigned__`);
  assert.notEqual(respA.headers.get("etag"), respB.headers.get("etag"));
  assert.deepEqual((await respA.json()).runs.map(({ id }) => id), [runA.id]);
  assert.deepEqual((await respB.json()).runs.map(({ id }) => id), [runB.id]);
  assert.deepEqual((await respU.json()).runs.map(({ id }) => id), [sample.id]);

  // Viewer launched inside repoA defaults to repoA's commonDir.
  const repoViewer = await startViewer(repoA);
  t.after(() => new Promise((resolve) => {
    repoViewer.server.close(resolve);
    repoViewer.server.closeAllConnections();
  }));
  const repoPayload = await (await fetch(repoViewer.url + "api/runs")).json();
  assert.equal(repoPayload.defaultProject, keyA);
  assert.equal(repoPayload.projects[0].key, keyA);

  // Runtime invalidation of ALIBAI_DATA_DIR returns 500 with clear error.
  process.env.ALIBAI_DATA_DIR = "relative-runtime";
  const failed = await fetch(repoViewer.url + "api/runs");
  assert.equal(failed.status, 500);
  assert.match(await failed.text(), /ALIBAI_DATA_DIR must be an absolute path/);
});

test("formatVersion 2 unknown extra fields survive RunStore, CLI mutations, runs import, and viewer API", async (t) => {
  const { execFileSync } = require("node:child_process");
  const { randomUUID } = require("node:crypto");
  const { RunStore } = require("../dist/store");
  const baseDir = await mkdtemp(join(tmpdir(), "alibai-forward-compat-"));
  const dataDir = join(baseDir, "data");
  const configDir = join(baseDir, "config");
  const repoDir = join(baseDir, "repo-forward");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(baseDir, { recursive: true, force: true });
  });

  await mkdir(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  const cliPath = join(__dirname, "../dist/cli.js");
  const env = { ...process.env, ALIBAI_DATA_DIR: dataDir, ALIBAI_CONFIG_DIR: configDir };
  const runCli = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args, "--json"], { cwd, env, encoding: "utf8" }));

  const started = runCli(repoDir, "run", "start", "--title", "Future fields");
  const raw = JSON.parse(await readFile(started.path, "utf8"));
  const enriched = {
    ...raw,
    links: [{ kind: "pr", url: "https://github.com/kut7728/alibi-for-ai/pull/999" }],
    related: [randomUUID()],
    git: { ...raw.git, futureGitTag: "v2-extra" },
    project: { ...raw.project, futureOwner: "qa-team" },
  };
  await writeFile(started.path, JSON.stringify(enriched, null, 2) + "\n");

  // RunStore reads cleanly; CLI check + run end mutate and preserve unknown fields.
  const store = new RunStore(dataDir);
  const listed = await store.list();
  assert.equal(listed.invalidRuns.length, 0);
  assert.equal(listed.runs.length, 1);
  assert.deepEqual(listed.runs[0].run.links, enriched.links);

  runCli(repoDir, "check", "--target", "calc", "--input", "1", "--before", "1", "--after", "2", "--result", "pass");
  runCli(repoDir, "run", "end", "--verdict", "pass", "--summary", "Preserves unknown fields.");
  const afterMutation = JSON.parse(await readFile(started.path, "utf8"));
  assert.deepEqual(afterMutation.links, enriched.links);
  assert.deepEqual(afterMutation.related, enriched.related);
  assert.equal(afterMutation.git.futureGitTag, "v2-extra");
  assert.equal(afterMutation.project.futureOwner, "qa-team");

  // CLI list and viewer /api/runs read and expose the run cleanly.
  const cliList = runCli(repoDir, "list");
  assert.deepEqual(cliList.runs.map(({ id }) => id), [started.id]);
  assert.deepEqual(cliList.invalidRuns, []);

  const viewer = await startViewer(repoDir);
  t.after(() => new Promise((resolve) => {
    viewer.server.close(resolve);
    viewer.server.closeAllConnections();
  }));
  const apiRuns = await (await fetch(viewer.url + "api/runs")).json();
  assert.equal(apiRuns.invalidRuns.length, 0);
  assert.equal(apiRuns.runs.length, 1);
  assert.deepEqual(apiRuns.runs[0].links, enriched.links);
  assert.equal(apiRuns.runs[0].project.futureOwner, "qa-team");

  // runs import copies a v2 run with unknown extra fields cleanly into another central store.
  const secondDataDir = join(baseDir, "data-copy");
  const imported = JSON.parse(execFileSync(process.execPath, [cliPath, "runs", "import", "--from", join(dataDir, "runs", started.id), "--json"], {
    cwd: baseDir, encoding: "utf8", env: { ...env, ALIBAI_DATA_DIR: secondDataDir },
  }));
  assert.equal(imported.imported.length, 1);
  assert.deepEqual(imported.invalid, []);
  const copied = JSON.parse(await readFile(join(secondDataDir, "runs", started.id, "run.json"), "utf8"));
  assert.deepEqual(copied.links, enriched.links);
  assert.equal(copied.git.futureGitTag, "v2-extra");

  // Known fields with invalid types are still flagged as invalid by RunStore and viewer.
  const badId = randomUUID();
  await mkdir(join(dataDir, "runs", badId), { recursive: true });
  await writeFile(join(dataDir, "runs", badId, "run.json"), JSON.stringify({ ...afterMutation, id: badId, title: 12345 }));
  const listedWithBad = await store.list();
  assert.deepEqual(listedWithBad.invalidRuns.map(({ id }) => id), [badId]);
});

test("viewer renders project selector, branch/worktree stack, disambiguated duplicate names, and mobile wrap in Chromium", {
  skip: !chromium, timeout: 30000,
}, async (t) => {
  const { execFileSync } = require("node:child_process");
  const baseDir = await mkdtemp(join(tmpdir(), "alibai-viewer-projects-ui-"));
  const dataDir = join(baseDir, "data");
  const configDir = join(baseDir, "config");
  const repoA = join(baseDir, "client-a", "app");
  const repoAWorktree = join(baseDir, "client-a", "app-feat-wt");
  const repoB = join(baseDir, "client-b", "app");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(baseDir, { recursive: true, force: true });
  });

  await mkdir(repoA, { recursive: true });
  await mkdir(repoB, { recursive: true });
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });
  const commit = (cwd, msg) => git(cwd, "-c", "user.email=t@e.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", msg);
  git(repoA, "init", "-q", "-b", "main");
  commit(repoA, "init A");
  git(repoA, "worktree", "add", "-b", "feat/worktree-ui", repoAWorktree);
  git(repoB, "init", "-q", "-b", "develop");
  commit(repoB, "init B");

  const cliPath = join(__dirname, "../dist/cli.js");
  const runCli = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args, "--json"], {
    cwd, encoding: "utf8", env: { ...process.env, ALIBAI_DATA_DIR: dataDir, ALIBAI_CONFIG_DIR: configDir },
  }));

  const mainRun = runCli(repoA, "run", "start", "--title", "Main checkout case");
  runCli(repoA, "run", "end", "--run", mainRun.id, "--verdict", "pass");
  const wtRun = runCli(repoAWorktree, "run", "start", "--title", "Linked checkout case");
  runCli(repoAWorktree, "run", "end", "--run", wtRun.id, "--verdict", "fail");
  const otherRun = runCli(repoB, "run", "start", "--title", "Second repo case");
  runCli(repoB, "run", "end", "--run", otherRun.id, "--verdict", "pass");
  await cp(join(__dirname, "../examples/cart-rounding"), join(dataDir, "runs", sample.id), { recursive: true });

  const { server, url } = await startViewer(repoA);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const { send, evaluate, waitFor } = await connectChromium(t, baseDir);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: url + "?lang=en" });
  await waitFor('document.querySelector(".project-selector") && !document.querySelector(".project-selector").hidden && document.querySelectorAll("tbody tr").length === 2');

  // Defaults to repoA ("app"), filter counts reflect repoA (2 total, 1 broken, 1 holds), worktree shown without project prefix.
  const initialState = await evaluate(`(() => {
    const trigger = document.querySelector(".project-selector");
    const heading = document.querySelector(".case-list-heading");
    const children = [...heading.children].filter((node) => !node.classList.contains("target-popover-outlet"));
    const rows = [...document.querySelectorAll("tbody tr")].map((row) => ({
      title: row.querySelector(".case-title a").textContent,
      branch: row.querySelector(".branch").textContent,
      worktree: row.querySelector(".worktree-meta")?.textContent ?? null,
    }));
    const chips = [...document.querySelectorAll(".filters .chip")].map((chip) => chip.textContent);
    const branchTh = document.querySelectorAll("thead th")[1].textContent;
    return {
      triggerName: trigger.querySelector(".project-selector-name").textContent,
      triggerCount: trigger.querySelector(".project-selector-count").textContent,
      headingOrder: children.map((node) => node.tagName.toLowerCase() === "h1" ? "h1" : node.classList.contains("project-selector") ? "project" : "other"),
      toggleInFilters: Boolean(document.querySelector(".filters .filter-search-group .run-cleanup-toggle")),
      branchTh,
      chips,
      rows,
    };
  })()`);
  assert.equal(initialState.triggerName, "app");
  assert.equal(initialState.triggerCount, "2");
  assert.deepEqual(initialState.headingOrder, ["h1", "project"]);
  assert.equal(initialState.toggleInFilters, true);
  assert.equal(initialState.branchTh, "Branch / Worktree");
  assert.deepEqual(initialState.chips, ["All 2", "Failed 1", "Passed 1"]);
  assert.deepEqual(initialState.rows, [
    { title: "Linked checkout case", branch: "feat/worktree-ui", worktree: "app-feat-wt" },
    { title: "Main checkout case", branch: "main", worktree: "app" },
  ]);

  // Open project menu: check All projects, disambiguated paths for duplicate "app" repos, and Other (unassigned v1).
  await evaluate('document.querySelector(".project-selector").click()');
  await waitFor('document.querySelector(".project-menu")');
  const menuItems = await evaluate(`[...document.querySelectorAll(".project-menu .preset-option")].map((btn) => ({
    current: btn.getAttribute("aria-current"),
    text: btn.textContent,
    path: btn.querySelector(".project-option-path")?.textContent ?? null,
    count: btn.querySelector(".preset-count").textContent,
  }))`);
  assert.equal(menuItems.length, 4);
  assert.equal(menuItems[0].count, "4");
  assert.equal(menuItems[1].current, "true");
  assert.match(menuItems[1].path, /client-a\/app$/);
  assert.match(menuItems[2].path, /client-b\/app$/);
  assert.equal(menuItems[3].count, "1");

  // Switch to All projects: verify 4 rows, project·worktree display (no duplicate when equal), and v1 row omits worktree line.
  await evaluate('document.querySelector(".project-menu .preset-option").click()');
  await waitFor('document.querySelectorAll("tbody tr").length === 4');
  const allState = await evaluate(`(() => ({
    triggerName: document.querySelector(".project-selector-name").textContent,
    chips: [...document.querySelectorAll(".filters .chip")].map((chip) => chip.textContent),
    rows: [...document.querySelectorAll("tbody tr")].map((row) => ({
      title: row.querySelector(".case-title a").textContent,
      branch: row.querySelector(".branch").textContent,
      worktree: row.querySelector(".worktree-meta")?.textContent ?? null,
    })),
  }))()`);
  assert.equal(allState.triggerName, "All projects");
  assert.deepEqual(allState.chips, ["All 4", "Failed 2", "Passed 2"]);
  const byTitle = Object.fromEntries(allState.rows.map((r) => [r.title, r]));
  assert.equal(byTitle["Linked checkout case"].worktree, "app · app-feat-wt");
  assert.equal(byTitle["Main checkout case"].worktree, "app");
  assert.equal(byTitle["Second repo case"].worktree, "app");
  assert.equal(byTitle[sample.title].worktree, null);

  // Search by worktree folder name filters rows.
  await evaluate('(() => { const input = document.querySelector(".search"); input.value = "app-feat-wt"; input.dispatchEvent(new Event("input")); })()');
  await waitFor('document.querySelectorAll("tbody tr").length === 1');
  assert.equal(await evaluate('document.querySelector("tbody tr .case-title a").textContent'), "Linked checkout case");
  await evaluate('(() => { const input = document.querySelector(".search"); input.value = ""; input.dispatchEvent(new Event("input")); })()');
  await waitFor('document.querySelectorAll("tbody tr").length === 4');

  // Verify Korean & Japanese localization of project selector and column header.
  await evaluate('document.querySelector(\'[data-lang="ko"]\').click()');
  await waitFor('document.querySelector(".project-selector-name").textContent === "전체 프로젝트"');
  assert.equal(await evaluate('document.querySelectorAll("thead th")[1].textContent'), "브랜치 · 워크트리");
  await evaluate('document.querySelector(\'[data-lang="ja"]\').click()');
  await waitFor('document.querySelector(".project-selector-name").textContent === "すべてのプロジェクト"');
  assert.equal(await evaluate('document.querySelectorAll("thead th")[1].textContent'), "ブランチ・ワークツリー");

  // Mobile 390px: project selector wraps to 2nd row with full width and no horizontal overflow.
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const mobileLayout = await evaluate(`(() => {
    const h1 = document.querySelector(".case-list-heading h1").getBoundingClientRect();
    const trigger = document.querySelector(".project-selector").getBoundingClientRect();
    return {
      wrappedBelowHeading: trigger.top >= h1.bottom - 1,
      minHeightOk: trigger.height >= 44,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  })()`);
  assert.deepEqual(mobileLayout, { wrappedBelowHeading: true, minHeightOk: true, overflow: false });

  // Static Pages demo keeps project selector hidden.
  const siteRoot = await mkdtemp(join(tmpdir(), "alibai-pages-check-"));
  t.after(() => rm(siteRoot, { recursive: true, force: true }));
  for (const dir of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", dir), join(siteRoot, dir), { recursive: true });
  }
  const built = await buildPages(siteRoot);
  const demoUrl = await serveSite(t, built);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: demoUrl + "?lang=en" });
  await waitFor('document.querySelectorAll("tbody tr").length > 0');
  assert.deepEqual(await evaluate(`({
    selectorHidden: document.querySelector(".project-selector").hidden,
    worktreeLines: document.querySelectorAll(".worktree-meta").length,
    branchTh: document.querySelectorAll("thead th")[1].textContent,
  })`), { selectorHidden: true, worktreeLines: 0, branchTh: "Branch" });
});

test("Settings shows Launch at login only inside the Tauri desktop app", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const { url, root } = await fixture(t);

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") loadWaiters.shift()?.();
  });
  await send("Page.enable");
  const navigateAndWait = async (targetUrl) => {
    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: targetUrl });
    await loaded;
  };

  // Regular browser mode hides desktop-only settings completely.
  await navigateAndWait(url + "?lang=en");
  await waitFor('document.querySelectorAll("tbody tr").length === 1');
  await evaluate("settings.showPopover()");
  assert.deepEqual(await evaluate(`({
    hidden: document.getElementById("settings-desktop").hidden,
    displayed: getComputedStyle(document.getElementById("settings-desktop")).display,
  })`), { hidden: true, displayed: "none" });
  await evaluate("settings.hidePopover()");

  // Inject Tauri desktop IPC bridge before reload to verify desktop mode, localization, toggle, and tray sync event.
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        let enabled = false;
        const listeners = new Map();
        window.__mockAutostartCalls = [];
        window.__emitMockAutostart = (value) => {
          enabled = Boolean(value);
          for (const cb of listeners.get("alibai://autostart-changed") ?? []) cb({ payload: enabled });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__mockAutostartCalls.push([cmd, args ?? null]);
              if (cmd === "get_autostart_enabled") return enabled;
              if (cmd === "set_autostart_enabled") {
                enabled = Boolean(args?.enabled);
                return enabled;
              }
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (eventName, cb) => {
              const list = listeners.get(eventName) ?? [];
              list.push(cb);
              listeners.set(eventName, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });
  const reloaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.reload", { ignoreCache: true });
  await reloaded;
  await waitFor('Boolean(window.__TAURI__) && document.querySelectorAll("tbody tr").length === 1');
  await evaluate("settings.showPopover()");
  await waitFor('!document.getElementById("settings-desktop").hidden');
  assert.deepEqual(await evaluate(`({
    heading: document.getElementById("settings-desktop-heading").textContent,
    label: document.getElementById("settings-autostart-label").textContent,
    checked: document.getElementById("settings-autostart").getAttribute("aria-checked"),
  })`), { heading: "Desktop", label: "Launch at login", checked: "false" });

  // Toggle ON from Settings popover.
  await evaluate('document.getElementById("settings-autostart").click()');
  await waitFor('document.getElementById("settings-autostart").getAttribute("aria-checked") === "true"');

  // Sync event from menubar tray turns it OFF live.
  await evaluate("window.__emitMockAutostart(false)");
  await waitFor('document.getElementById("settings-autostart").getAttribute("aria-checked") === "false"');

  // Verify Korean & Japanese translations.
  await evaluate('document.querySelector(\'[data-lang="ko"]\').click()');
  assert.deepEqual(await evaluate(`({
    heading: document.getElementById("settings-desktop-heading").textContent,
    label: document.getElementById("settings-autostart-label").textContent,
  })`), { heading: "데스크톱", label: "로그인 시 자동 실행" });
  await evaluate('document.querySelector(\'[data-lang="ja"]\').click()');
  assert.deepEqual(await evaluate(`({
    heading: document.getElementById("settings-desktop-heading").textContent,
    label: document.getElementById("settings-autostart-label").textContent,
  })`), { heading: "デスクトップ", label: "ログイン時に起動" });

  // Static Pages mode hides desktop settings even if __TAURI__ were somehow present.
  const siteRoot = await mkdtemp(join(tmpdir(), "alibai-pages-desktop-check-"));
  t.after(() => rm(siteRoot, { recursive: true, force: true }));
  for (const dir of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", dir), join(siteRoot, dir), { recursive: true });
  }
  const demoUrl = await serveSite(t, await buildPages(siteRoot));
  await navigateAndWait(demoUrl + "?lang=en");
  await waitFor('document.querySelectorAll("tbody tr").length > 0');
  await evaluate("settings.showPopover()");
  assert.equal(await evaluate('document.getElementById("settings-desktop").hidden'), true);
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
});

test("Desktop viewer auto-refreshes on alibai://runs-changed without losing filters, comment drafts, or open dialogs", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, runs } = await fixture(t);

  const projectAlpha = { name: "app-alpha", commonDir: "/tmp/alpha/.git", worktree: "/tmp/alpha" };
  const projectBeta = { name: "app-beta", commonDir: "/tmp/beta/.git", worktree: "/tmp/beta" };

  const runAlphaId = "30000000-0000-4000-8000-000000000001";
  const runBetaId = "30000000-0000-4000-8000-000000000002";
  const runLiveDetailId = "30000000-0000-4000-8000-000000000003";
  const runAddedAlphaId = "30000000-0000-4000-8000-000000000004";

  const makeRun = (id, overrides) => ({
    ...structuredClone(sample),
    formatVersion: 2,
    id,
    project: projectAlpha,
    steps: [],
    checks: [],
    ...overrides,
  });

  // Seed initial runs across two projects so the project selector is visible, plus an in-progress run with a screenshot step.
  await mkdir(join(runs, runAlphaId, "screenshots"), { recursive: true });
  await saveJson(join(runs, runAlphaId), "run.json", makeRun(runAlphaId, {
    title: "Checkout baseline",
    createdAt: "2026-06-01T10:00:00.000Z",
    verdict: "pass",
    summary: "Baseline holds",
    endedAt: "2026-06-01T10:01:00.000Z",
  }));

  await mkdir(join(runs, runBetaId, "screenshots"), { recursive: true });
  await saveJson(join(runs, runBetaId), "run.json", makeRun(runBetaId, {
    title: "Checkout beta",
    project: projectBeta,
    createdAt: "2026-06-01T09:00:00.000Z",
    verdict: "pass",
    summary: "Beta holds",
    endedAt: "2026-06-01T09:01:00.000Z",
  }));

  const exampleDir = join(__dirname, "../examples/cart-rounding");
  await cp(join(exampleDir, "screenshots"), join(runs, runLiveDetailId, "screenshots"), { recursive: true });
  const liveStep = structuredClone(sample.steps[0]);
  const liveDetailBase = makeRun(runLiveDetailId, {
    title: "Live detail checkout",
    createdAt: "2026-06-01T11:00:00.000Z",
    steps: [liveStep],
    checks: [],
  });
  delete liveDetailBase.verdict;
  delete liveDetailBase.summary;
  delete liveDetailBase.endedAt;
  await saveJson(join(runs, runLiveDetailId), "run.json", liveDetailBase);

  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") loadWaiters.shift()?.();
  });
  await send("Page.enable");
  const navigateAndWait = async (targetUrl) => {
    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: targetUrl });
    await loaded;
  };

  // Regular browser mode works cleanly without __TAURI__.
  await navigateAndWait(url + "?lang=en");
  await waitFor('document.querySelectorAll("tbody tr").length >= 3');

  // Inject Tauri desktop event listener mock (without core.invoke to confirm event.listen alone works).
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        window.__mockSubscribedEvents = [];
        window.__emitRunsChanged = (payload) => {
          for (const cb of listeners.get("alibai://runs-changed") ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          event: {
            listen: async (eventName, cb) => {
              window.__mockSubscribedEvents.push(eventName);
              const list = listeners.get(eventName) ?? [];
              list.push(cb);
              listeners.set(eventName, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  const reloaded = new Promise((resolve) => loadWaiters.push(resolve));
  await send("Page.reload", { ignoreCache: true });
  await reloaded;
  await waitFor('window.__mockSubscribedEvents?.includes("alibai://runs-changed") && document.querySelectorAll("tbody tr").length >= 3');

  // Select project "app-alpha", set search query "Checkout", and activate "Passed" filter chip.
  await evaluate('document.querySelector(".project-selector").click()');
  await waitFor('document.querySelector(".project-menu")');
  await evaluate(`[...document.querySelectorAll(".project-menu .preset-option")].find((btn) => btn.textContent.includes("app-alpha")).click()`);
  await evaluate('(() => { const input = document.querySelector(".search"); input.value = "Checkout"; input.dispatchEvent(new Event("input")); })()');
  await evaluate('[...document.querySelectorAll(".filters .chip")].find((btn) => btn.textContent.includes("Passed")).click()');
  await waitFor('document.querySelectorAll("tbody tr").length === 1');

  // Add a new passing run to app-alpha and emit alibai://runs-changed immediately.
  await mkdir(join(runs, runAddedAlphaId, "screenshots"), { recursive: true });
  await saveJson(join(runs, runAddedAlphaId), "run.json", makeRun(runAddedAlphaId, {
    title: "Checkout live watch",
    createdAt: "2026-06-01T12:00:00.000Z",
    verdict: "pass",
    summary: "Added live",
    endedAt: "2026-06-01T12:01:00.000Z",
  }));

  await evaluate(`window.__emitRunsChanged({ added: [${JSON.stringify(runAddedAlphaId)}], modified: [], removed: [] })`);
  await waitFor('document.querySelectorAll("tbody tr").length === 2');

  const listState = await evaluate(`({
    titles: [...document.querySelectorAll("tbody tr .case-title a")].map((a) => a.textContent),
    project: document.querySelector(".project-selector-name").textContent,
    search: document.querySelector(".search").value,
    holdsPressed: [...document.querySelectorAll(".filters .chip")].find((btn) => btn.textContent.includes("Passed")).getAttribute("aria-pressed"),
  })`);
  assert.deepEqual(listState, {
    titles: ["Checkout live watch", "Checkout baseline"],
    project: "app-alpha",
    search: "Checkout",
    holdsPressed: "true",
  });

  // Navigate to the in-progress case detail, enter a comment draft, and open a screenshot lightbox modal.
  await evaluate(`location.hash = "#case/${runLiveDetailId}"`);
  await waitFor('document.querySelector(".case-detail") && document.querySelector(".comment-composer textarea") && !document.querySelector(".comment-composer textarea").disabled && document.querySelector("button.shot-open")');
  await evaluate(`(() => {
    document.querySelector(".comment-trigger").click();
    const field = document.querySelector(".comment-composer textarea");
    field.value = "Unsaved draft must survive live refresh";
    field.dispatchEvent(new Event("input"));
    document.querySelector("button.shot-open").click();
  })()`);
  await waitFor('Boolean(document.querySelector("dialog.screenshot-dialog[open]"))');

  // Update the run on disk with a new check AND final "pass" verdict, then trigger alibai://runs-changed.
  const updatedLiveDetail = {
    ...liveDetailBase,
    checks: [structuredClone(sample.checks[0])],
    verdict: "pass",
    summary: "Finished cleanly while viewing",
    endedAt: "2026-06-01T11:05:00.000Z",
  };
  await saveJson(join(runs, runLiveDetailId), "run.json", updatedLiveDetail);
  await evaluate(`window.__emitRunsChanged({ added: [], modified: [${JSON.stringify(runLiveDetailId)}], removed: [] })`);
  await waitFor('document.querySelector(".summary .badge.pass") && document.querySelectorAll(".exhibit").length === 2');

  const detailState = await evaluate(`({
    verdict: document.querySelector(".summary .badge.pass")?.textContent ?? null,
    exhibits: document.querySelectorAll(".exhibit").length,
    draft: document.querySelector(".comment-composer textarea")?.value ?? null,
    dialogOpen: Boolean(document.querySelector("dialog.screenshot-dialog[open]")),
  })`);
  assert.deepEqual(detailState, {
    verdict: "Passed",
    exhibits: 2,
    draft: "Unsaved draft must survive live refresh",
    dialogOpen: true,
  });

  // Static Pages mode must NEVER subscribe to desktop live refresh events.
  const siteRoot = await mkdtemp(join(tmpdir(), "alibai-pages-live-refresh-check-"));
  t.after(() => rm(siteRoot, { recursive: true, force: true }));
  for (const dir of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", dir), join(siteRoot, dir), { recursive: true });
  }
  const demoUrl = await serveSite(t, await buildPages(siteRoot));
  await navigateAndWait(demoUrl + "?lang=en");
  await waitFor('document.querySelectorAll("tbody tr").length > 0');
  assert.deepEqual(await evaluate("window.__mockSubscribedEvents"), []);

  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
});

test("Browser PDF export recovers via afterprint timeout guard while keeping print iframe until afterprint or next export", {
  skip: !chromium, timeout: 15000,
}, async (t) => {
  const { url, root } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.enable");
  await send("Page.navigate", { url: `${url}?lang=en#case/${sample.id}` });
  await waitFor('document.querySelector(".case-detail") && document.querySelector(".select-all input")');

  const outcome = await evaluate(`(async () => {
    exportReport.afterprintTimeoutMs = 150;
    document.querySelector(".select-all input").click();
    let printCalls = 0;
    const origAppend = Element.prototype.append;
    Element.prototype.append = function (...nodes) {
      const result = origAppend.apply(this, nodes);
      for (const node of nodes) {
        if (node?.classList?.contains?.("report-print-frame")) {
          // Override print() to return without firing afterprint immediately.
          Object.defineProperty(node.contentWindow, "print", {
            configurable: true,
            value: () => { printCalls++; },
          });
        }
      }
      return result;
    };
    try {
      const pdfBtn = document.querySelector(".report-pdf");

      // 1. Timeout clears busy state & re-enables buttons while keeping print iframe attached.
      pdfBtn.click();
      await new Promise((r) => setTimeout(r, 350));
      const firstFrame = document.querySelector(".report-print-frame");
      const afterTimeout = {
        printCalls,
        disabled: pdfBtn.disabled,
        status: document.querySelector(".export-status").textContent,
        framesAttached: document.querySelectorAll(".report-print-frame").length,
      };

      // 2. Late afterprint cleanly removes the lingering print iframe.
      firstFrame.contentWindow.dispatchEvent(new Event("afterprint"));
      const framesAfterLateAfterprint = document.querySelectorAll(".report-print-frame").length;

      // 3. If a lingering iframe never fires afterprint, starting a new PDF export replaces it cleanly without accumulating frames.
      pdfBtn.click();
      await new Promise((r) => setTimeout(r, 350));
      const secondFrame = document.querySelector(".report-print-frame");
      pdfBtn.click();
      await new Promise((r) => setTimeout(r, 350));
      const thirdFrame = document.querySelector(".report-print-frame");
      const afterReplacement = {
        secondRemoved: !secondFrame.isConnected,
        thirdAttached: Boolean(thirdFrame && thirdFrame !== secondFrame && thirdFrame.isConnected),
        framesCount: document.querySelectorAll(".report-print-frame").length,
      };
      thirdFrame.contentWindow.dispatchEvent(new Event("afterprint"));
      const framesAtEnd = document.querySelectorAll(".report-print-frame").length;

      return {
        afterTimeout,
        framesAfterLateAfterprint,
        afterReplacement,
        framesAtEnd,
      };
    } finally {
      Element.prototype.append = origAppend;
    }
  })()`);

  assert.deepEqual(outcome, {
    afterTimeout: {
      printCalls: 1,
      disabled: false,
      status: "PDF ready",
      framesAttached: 1,
    },
    framesAfterLateAfterprint: 0,
    afterReplacement: {
      secondRemoved: true,
      thirdAttached: true,
      framesCount: 1,
    },
    framesAtEnd: 0,
  });
});

test("Desktop PDF print IPC and HTML download toast work across en/ko/ja and stay inactive in static Pages", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root } = await fixture(t);
  const loadWaiters = [];
  const { send, evaluate, waitFor } = await connectChromium(t, root, (method) => {
    if (method === "Page.loadEventFired") loadWaiters.shift()?.();
  });
  await send("Page.enable");
  const navigateAndWait = async (targetUrl) => {
    const loaded = new Promise((resolve) => loadWaiters.push(resolve));
    await send("Page.navigate", { url: targetUrl });
    await loaded;
  };

  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      (() => {
        const listeners = new Map();
        window.__mockSubscribedEvents = [];
        window.__mockInvokes = [];
        window.__failNextPrint = false;
        window.__emitDesktopEvent = (name, payload) => {
          for (const cb of listeners.get(name) ?? []) cb({ payload });
        };
        window.__TAURI__ = {
          core: {
            invoke: async (cmd, args) => {
              window.__mockInvokes.push({ cmd, args });
              if (cmd === "get_autostart_enabled") return false;
              if (cmd === "print_report_html") {
                if (window.__failNextPrint) {
                  window.__failNextPrint = false;
                  throw new Error("print failed");
                }
                return null;
              }
              if (cmd === "register_html_export") return null;
              if (cmd === "reveal_in_finder") return null;
              throw new Error("unexpected command: " + cmd);
            },
          },
          event: {
            listen: async (eventName, cb) => {
              window.__mockSubscribedEvents.push(eventName);
              const list = listeners.get(eventName) ?? [];
              list.push(cb);
              listeners.set(eventName, list);
              return () => {};
            },
          },
        };
      })();
    `,
  });

  await navigateAndWait(`${url}?lang=en#case/${sample.id}`);
  await waitFor('document.querySelector(".case-detail") && document.querySelector(".select-all input")');
  assert.ok((await evaluate("window.__mockSubscribedEvents")).includes("alibai://download-finished"));

  // Select evidence so .export-remote becomes visible, then invoke desktop PDF export.
  await evaluate('document.querySelector(".select-all input").click()');
  await waitFor('!document.querySelector(".export-remote").hidden');
  await evaluate('document.querySelector(".report-pdf").click()');
  await waitFor('window.__mockInvokes.some((call) => call.cmd === "print_report_html") && !document.querySelector(".report-pdf").disabled');

  const pdfCall = await evaluate(`(() => {
    const call = window.__mockInvokes.find((entry) => entry.cmd === "print_report_html");
    return {
      hasDoctype: typeof call?.args?.html === "string" && call.args.html.startsWith("<!doctype html>"),
      frames: document.querySelectorAll(".report-print-frame").length,
      status: document.querySelector(".export-status").textContent,
      disabled: document.querySelector(".report-pdf").disabled,
    };
  })()`);
  assert.deepEqual(pdfCall, { hasDoctype: true, frames: 0, status: "PDF ready", disabled: false });
  assert.equal(await evaluate('document.querySelector(".export-remote").dataset.barState'), "success");

  // Trigger request-correlated HTML export while .export-remote is visible: renders INSIDE .export-remote with Reveal in Finder.
  const fullPath = "/Users/tester/Downloads/alibai-12345678.html";
  const displayPath = "~/Downloads/alibai-12345678.html";
  await evaluate(`(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origClick; };
    showDownloadToast.autoDismissMs = 350;
    document.querySelector(".export-remote .report-html").click();
  })()`);
  await waitFor('window.__mockInvokes.some((call) => call.cmd === "register_html_export")');
  await evaluate(`(() => {
    const reg = [...window.__mockInvokes].reverse().find((call) => call.cmd === "register_html_export");
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: reg.args.requestId,
      success: true,
      path: ${JSON.stringify(fullPath)},
      displayPath: ${JSON.stringify(displayPath)},
    });
  })()`);
  await waitFor('Boolean(document.querySelector(".export-remote .remote-reveal"))');

  // Pause via pointerenter so it doesn't auto-return while inspecting.
  await evaluate(`(() => {
    const remote = document.querySelector(".export-remote");
    remote.dispatchEvent(new Event("pointerenter"));
  })()`);
  const barSuccessInfo = await evaluate(`(() => {
    const remote = document.querySelector(".export-remote");
    const rect = remote.getBoundingClientRect();
    const pathEl = remote.querySelector(".remote-feedback-path");
    return {
      barState: remote.dataset.barState,
      height: Math.round(rect.height),
      radius: getComputedStyle(remote).borderRadius,
      title: remote.querySelector(".remote-feedback-title").textContent,
      shortPath: pathEl.textContent,
      fullPathTitle: pathEl.title,
      revealLabel: remote.querySelector(".remote-reveal").textContent,
      noLegacyDownloadToast: !document.querySelector(".download-toast"),
    };
  })()`);
  assert.deepEqual(barSuccessInfo, {
    barState: "success",
    height: 48,
    radius: "24px",
    title: "HTML report saved",
    shortPath: "alibai-12345678.html",
    fullPathTitle: fullPath,
    revealLabel: "Reveal in Finder",
    noLegacyDownloadToast: true,
  });

  // Verify Reveal in Finder IPC invocation.
  await evaluate('document.querySelector(".export-remote .remote-reveal").click()');
  await waitFor('window.__mockInvokes.some((call) => call.cmd === "reveal_in_finder")');
  assert.deepEqual(
    await evaluate('window.__mockInvokes.find((call) => call.cmd === "reveal_in_finder")?.args'),
    { path: fullPath },
  );

  // Verify Korean & Japanese live localization on the active export bar feedback.
  await evaluate('document.querySelector(\'[data-lang="ko"]\').click()');
  assert.deepEqual(await evaluate(`({
    title: document.querySelector(".export-remote .remote-feedback-title").textContent,
    reveal: document.querySelector(".export-remote .remote-reveal").textContent,
  })`), { title: "HTML 보고서가 저장되었습니다", reveal: "Finder에서 보기" });
  await evaluate('document.querySelector(\'[data-lang="ja"]\').click()');
  assert.deepEqual(await evaluate(`({
    title: document.querySelector(".export-remote .remote-feedback-title").textContent,
    reveal: document.querySelector(".export-remote .remote-reveal").textContent,
  })`), { title: "HTML レポートを保存しました", reveal: "Finder で表示" });
  await evaluate('document.querySelector(\'[data-lang="en"]\').click()');

  // Verify Escape returns the bar to selection state while preserving selected items.
  await evaluate('window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
  await waitFor('document.querySelector(".export-remote").dataset.barState === "selection"');

  // Verify desktop PDF error shows failure state inside bar with Retry + Close and preserves selection.
  await evaluate('window.__failNextPrint = true; document.querySelector(".report-pdf").click();');
  await waitFor('document.querySelector(".export-remote").dataset.barState === "failure" && Boolean(document.querySelector(".remote-retry")) && Boolean(document.querySelector(".remote-close-fail"))');
  await evaluate('document.querySelector(".remote-close-fail").click()');
  await waitFor('document.querySelector(".export-remote").dataset.barState === "selection"');

  // Verify HTML download failure renders inside the bar with Retry + Close (no auto-dismiss) and Close restores selection.
  await evaluate(`(() => {
    window.__prevRegCount = window.__mockInvokes.filter((call) => call.cmd === "register_html_export").length;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { HTMLAnchorElement.prototype.click = origClick; };
    document.querySelector(".export-remote .report-html").click();
  })()`);
  await waitFor('window.__mockInvokes.filter((call) => call.cmd === "register_html_export").length > window.__prevRegCount');
  await evaluate(`(() => {
    const reg = [...window.__mockInvokes].reverse().find((call) => call.cmd === "register_html_export");
    window.__emitDesktopEvent("alibai://download-finished", {
      requestId: reg.args.requestId,
      success: false,
      path: null,
      displayPath: null,
    });
  })()`);
  await waitFor('document.querySelector(".export-remote").dataset.barState === "failure"');
  assert.deepEqual(await evaluate(`({
    title: document.querySelector(".export-remote .remote-feedback-title").textContent,
    hasRetry: Boolean(document.querySelector(".export-remote .remote-retry")),
    hasClose: Boolean(document.querySelector(".export-remote .remote-close-fail")),
    hasReveal: Boolean(document.querySelector(".export-remote .remote-reveal")),
  })`), { title: "Could not save HTML report", hasRetry: true, hasClose: true, hasReveal: false });
  await evaluate('document.querySelector(".export-remote .remote-close-fail").click()');
  await waitFor('document.querySelector(".export-remote").dataset.barState === "selection"');

  // Static Pages mode must NEVER subscribe to alibai://download-finished.
  const siteRoot = await mkdtemp(join(tmpdir(), "alibai-pages-download-toast-check-"));
  t.after(() => rm(siteRoot, { recursive: true, force: true }));
  for (const dir of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", dir), join(siteRoot, dir), { recursive: true });
  }
  const demoUrl = await serveSite(t, await buildPages(siteRoot));
  await navigateAndWait(demoUrl + "?lang=en");
  await waitFor('document.querySelectorAll("tbody tr").length > 0');
  assert.deepEqual(await evaluate("window.__mockSubscribedEvents"), []);

  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
});

test("design system v0.3 enforces cream segmented control in light/dark, SVG status badges, glass control layer, and zero IBM Plex", {
  skip: !chromium, timeout: 20000,
}, async (t) => {
  const { url, root, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=en` });
  await waitFor('document.querySelector(".filters .seg button[aria-pressed=true]")');

  for (const [themeName, expectedSegFg, expectedBg, expectedSurface] of [
    ["Light", "rgb(29, 29, 31)", "rgb(245, 245, 247)", "rgb(255, 255, 255)"],
    ["Dark", "rgb(14, 14, 15)", "rgb(14, 14, 15)", "rgb(28, 28, 30)"],
  ]) {
    await evaluate(`settings.showPopover(); settings.querySelector('[data-theme="${themeName}"]').click();`);
    const listAudit = await evaluate(`(() => {
      const activeFilter = document.querySelector('.filters .seg button[aria-pressed="true"]');
      const activeTheme = document.querySelector('.settings-options button[data-theme][aria-pressed="true"]');
      const bodyStyle = getComputedStyle(document.body);
      const tableBox = getComputedStyle(document.querySelector(".table-box"));
      const appbar = getComputedStyle(document.querySelector(".appbar"));
      const settingsStyle = getComputedStyle(document.querySelector(".settings"));
      return {
        theme: document.documentElement.dataset.theme,
        bodyBg: bodyStyle.backgroundColor,
        bodyFont: bodyStyle.fontFamily,
        tableSurfaceBg: tableBox.backgroundColor,
        tableBackdrop: tableBox.backdropFilter,
        appbarBackdrop: appbar.backdropFilter,
        settingsBackdrop: settingsStyle.backdropFilter,
        filterActiveBg: getComputedStyle(activeFilter).backgroundColor,
        filterActiveFg: getComputedStyle(activeFilter).color,
        settingsActiveBg: getComputedStyle(activeTheme).backgroundColor,
        settingsActiveFg: getComputedStyle(activeTheme).color,
        listText: document.body.textContent,
      };
    })()`);
    assert.equal(listAudit.theme, themeName.toLowerCase());
    assert.equal(listAudit.bodyBg, expectedBg);
    assert.doesNotMatch(listAudit.bodyFont, /IBM Plex/i);
    assert.equal(listAudit.tableSurfaceBg, expectedSurface);
    assert.equal(listAudit.tableBackdrop, "none");
    assert.match(listAudit.appbarBackdrop, /blur\(/);
    assert.match(listAudit.settingsBackdrop, /blur\(/);
    assert.equal(listAudit.filterActiveBg, "rgb(255, 240, 214)");
    assert.equal(listAudit.filterActiveFg, expectedSegFg);
    assert.equal(listAudit.settingsActiveBg, "rgb(255, 240, 214)");
    assert.equal(listAudit.settingsActiveFg, expectedSegFg);
    assert.doesNotMatch(listAudit.listText, /Alibi holds|Alibi broken|\bExhibit\b|\bExhibits\b/);
    await evaluate("settings.hidePopover()");
  }

  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelector(".target-segment button[aria-pressed=true]") && document.querySelector(".badge.pass svg")');

  for (const [themeName, expectedSegFg] of [["Light", "rgb(29, 29, 31)"], ["Dark", "rgb(14, 14, 15)"]]) {
    await evaluate(`settings.showPopover(); settings.querySelector('[data-theme="${themeName}"]').click(); settings.hidePopover();`);
    const detailAudit = await evaluate(`(() => {
      const segActive = document.querySelector('.target-segment button[aria-pressed="true"]');
      const passBadge = document.querySelector(".badge.pass");
      const failBadge = document.querySelector(".badge.fail");
      const skipBadge = document.querySelector(".badge.skip");
      const summary = getComputedStyle(document.querySelector(".summary"));
      const exhibit = getComputedStyle(document.querySelector(".exhibit"));
      const labelStyle = getComputedStyle(document.querySelector(".label"));
      return {
        segBg: getComputedStyle(segActive).backgroundColor,
        segFg: getComputedStyle(segActive).color,
        passHasSvg: Boolean(passBadge?.querySelector("svg")),
        passText: passBadge?.textContent,
        failHasSvg: Boolean(failBadge?.querySelector("svg")),
        failText: failBadge?.textContent,
        skipHasSvg: Boolean(skipBadge?.querySelector("svg")),
        skipText: skipBadge?.textContent,
        summaryBackdrop: summary.backdropFilter,
        exhibitBackdrop: exhibit.backdropFilter,
        labelTransform: labelStyle.textTransform,
        tagTexts: [...document.querySelectorAll(".exhibit-head .tag")].slice(0, 3).map((n) => n.textContent),
        detailText: document.body.textContent,
      };
    })()`);
    assert.equal(detailAudit.segBg, "rgb(255, 240, 214)");
    assert.equal(detailAudit.segFg, expectedSegFg);
    assert.equal(detailAudit.passHasSvg, true);
    assert.equal(detailAudit.passText, "Passed");
    assert.equal(detailAudit.failHasSvg, true);
    assert.equal(detailAudit.failText, "Failed");
    assert.equal(detailAudit.skipHasSvg, true);
    assert.equal(detailAudit.skipText, "Info");
    assert.equal(detailAudit.summaryBackdrop, "none");
    assert.equal(detailAudit.exhibitBackdrop, "none");
    assert.equal(detailAudit.labelTransform, "none");
    assert.deepEqual(detailAudit.tagTexts, ["#A", "#B", "#C"]);
    assert.doesNotMatch(detailAudit.detailText, /Alibi holds|Alibi broken|\bExhibit\b|\bExhibits\b/);
  }
});

test("compare dialog removes overlay caps and help text, aligns captions with actual photos, and stacks actions outside sides across portrait, landscape, design trio, and 667x230", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const { url, root, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);

  const inspectCompare = () => evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const stage = dialog.querySelector(".comparison");
    const stageRect = stage.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    const captionsWrap = dialog.querySelector(".compare-captions");
    const [leftOuter, rightOuter] = [...captionsWrap.querySelectorAll("span")];
    const captionsRect = captionsWrap.getBoundingClientRect();
    const leftOuterRect = leftOuter.getBoundingClientRect();
    const rightOuterRect = rightOuter.getBoundingClientRect();
    const leftBtns = [...dialog.querySelectorAll(".capture-actions-left :is(button, a)")].map((b) => b.getBoundingClientRect());
    const rightBtns = [...dialog.querySelectorAll(".capture-actions-right :is(button, a)")].map((b) => b.getBoundingClientRect());
    const slider = stage.querySelector("input[type=range]");
    const designFigure = dialog.querySelector(".capture-layout > figure");
    let design = null;
    if (designFigure) {
      const dImg = designFigure.querySelector("img");
      const dThumb = designFigure.querySelector(".thumb");
      const dCap = designFigure.querySelector("figcaption");
      const dTools = [...designFigure.querySelectorAll(".capture-actions-still :is(button, a)")].map((b) => b.getBoundingClientRect());
      const imgR = dImg.getBoundingClientRect();
      const thumbR = dThumb.getBoundingClientRect();
      const capR = dCap.getBoundingClientRect();
      design = {
        captionText: dCap.textContent,
        captionAbovePhoto: capR.bottom <= thumbR.top + 1,
        captionCenteredDelta: Math.abs((capR.left + capR.width / 2) - (imgR.left + imgR.width / 2)),
        captionInsideDialog: capR.left >= dialogRect.left - 0.5 && capR.right <= dialogRect.right + 0.5 && capR.top >= dialogRect.top - 0.5,
        toolsCount: dTools.length,
        toolsBesidePhoto: dTools.every((r) => r.left >= thumbR.right + 4 && r.right <= dialogRect.right + 0.5 && r.top >= dialogRect.top - 0.5 && r.bottom <= dialogRect.bottom + 0.5),
        toolsVertical: dTools.length < 2 || dTools.every((r, i) => i === 0 || (r.top >= dTools[i - 1].bottom - 0.5 && Math.abs(r.left - dTools[0].left) <= 1)),
        toolsClearOfBeforeBtns: dTools.every((dr) => leftBtns.every((lr) => dr.right < lr.left)),
      };
    }
    const isVertical = (rects) => rects.length >= 2 && rects.every((r, i) => i === 0 || (r.top >= rects[i - 1].bottom - 0.5 && Math.abs(r.left - rects[0].left) <= 1));
    const insideDialog = (rects) => rects.every((r) => r.width >= 31 && r.height >= 31 && r.left >= dialogRect.left - 0.5 && r.right <= dialogRect.right + 0.5 && r.top >= dialogRect.top - 0.5 && r.bottom <= dialogRect.bottom + 0.5);
    return {
      overlayCapsCount: dialog.querySelectorAll(".compare-cap").length,
      helpCount: dialog.querySelectorAll(".compare-help").length,
      compactAttr: stage.getAttribute("data-compact-caps"),
      sliderAriaLabel: slider.getAttribute("aria-label"),
      sliderAriaValueText: slider.getAttribute("aria-valuetext"),
      stageWidth: stageRect.width,
      stageHeight: stageRect.height,
      dialogWidth: dialogRect.width,
      captionsAboveStage: captionsRect.bottom <= stageRect.top + 1,
      captionsLeftDelta: Math.abs(leftOuterRect.left - stageRect.left),
      captionsRightDelta: Math.abs(rightOuterRect.right - stageRect.right),
      captionsWidthMatchesStage: Math.abs(captionsRect.width - stageRect.width) <= 1.5,
      outerTexts: [leftOuter.textContent, rightOuter.textContent],
      outerVisible: leftOuterRect.width > 0 && leftOuterRect.height > 0 && rightOuterRect.width > 0 && rightOuterRect.height > 0,
      outerNonOverlapping: leftOuterRect.right < rightOuterRect.left,
      outerInsideDialog:
        leftOuterRect.left >= dialogRect.left - 0.5 && rightOuterRect.right <= dialogRect.right + 0.5 &&
        leftOuterRect.top >= dialogRect.top - 0.5 && rightOuterRect.bottom <= dialogRect.bottom + 0.5,
      leftBtnsCount: leftBtns.length,
      rightBtnsCount: rightBtns.length,
      leftVertical: isVertical(leftBtns),
      rightVertical: isVertical(rightBtns),
      leftOutsideImageWithKnobClearance: leftBtns.every((r) => r.right <= stageRect.left - 28),
      rightOutsideImageWithKnobClearance: rightBtns.every((r) => r.left >= stageRect.right + 28),
      allActionsInsideDialog: insideDialog(leftBtns) && insideDialog(rightBtns),
      photoInsideDialog: stageRect.left >= dialogRect.left - 0.5 && stageRect.right <= dialogRect.right + 0.5 && stageRect.top >= dialogRect.top - 0.5 && stageRect.bottom <= dialogRect.bottom + 0.5,
      noOverflow: dialog.scrollHeight <= dialog.clientHeight && dialog.scrollWidth <= dialog.clientWidth,
      design,
    };
  })()`);

  // (a) Desktop 1280x800 portrait Before/After pair (exhibit 1 has 375x667 before + after).
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelector(".exhibit:first-child .compare-toggle")');
  await evaluate('document.querySelector(".exhibit:first-child .compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const desktopPortrait = await inspectCompare();
  assert.equal(desktopPortrait.overlayCapsCount, 0);
  assert.equal(desktopPortrait.helpCount, 0);
  assert.equal(desktopPortrait.compactAttr, null);
  assert.ok(desktopPortrait.sliderAriaLabel.includes("Before and after"));
  assert.equal(desktopPortrait.sliderAriaValueText, "50% before, 50% after");
  assert.equal(desktopPortrait.captionsAboveStage, true);
  assert.ok(desktopPortrait.captionsLeftDelta <= 1.5, JSON.stringify(desktopPortrait));
  assert.ok(desktopPortrait.captionsRightDelta <= 1.5, JSON.stringify(desktopPortrait));
  assert.equal(desktopPortrait.captionsWidthMatchesStage, true, JSON.stringify(desktopPortrait));
  assert.ok(desktopPortrait.stageWidth < desktopPortrait.dialogWidth - 200, "captions should match image width, not dialog width");
  assert.deepEqual(desktopPortrait.outerTexts, ["Before", "After"]);
  assert.equal(desktopPortrait.outerNonOverlapping, true);
  assert.equal(desktopPortrait.leftVertical, true);
  assert.equal(desktopPortrait.rightVertical, true);
  assert.equal(desktopPortrait.leftOutsideImageWithKnobClearance, true, JSON.stringify(desktopPortrait));
  assert.equal(desktopPortrait.rightOutsideImageWithKnobClearance, true, JSON.stringify(desktopPortrait));
  assert.equal(desktopPortrait.allActionsInsideDialog, true, JSON.stringify(desktopPortrait));
  assert.equal(desktopPortrait.photoInsideDialog, true);
  assert.equal(desktopPortrait.noOverflow, true);

  // (b) Short/narrow 667x230 viewport on portrait Before/After: no caption collision, no clipped photos or buttons.
  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await waitFor('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().width < 120');

  const narrow = await inspectCompare();
  assert.equal(narrow.overlayCapsCount, 0);
  assert.equal(narrow.helpCount, 0);
  assert.equal(narrow.compactAttr, null);
  assert.ok(narrow.stageWidth > 0 && narrow.stageWidth < 120, `expected narrow stage, got ${narrow.stageWidth}`);
  assert.ok(narrow.stageHeight > 0, `expected non-collapsed stage height, got ${narrow.stageHeight}`);
  assert.equal(narrow.captionsAboveStage, true);
  assert.deepEqual(narrow.outerTexts, ["Before", "After"]);
  assert.equal(narrow.outerVisible, true);
  assert.equal(narrow.outerNonOverlapping, true, JSON.stringify(narrow));
  assert.equal(narrow.outerInsideDialog, true, JSON.stringify(narrow));
  assert.equal(narrow.leftVertical, true);
  assert.equal(narrow.rightVertical, true);
  assert.equal(narrow.leftOutsideImageWithKnobClearance, true, JSON.stringify(narrow));
  assert.equal(narrow.rightOutsideImageWithKnobClearance, true, JSON.stringify(narrow));
  assert.equal(narrow.allActionsInsideDialog, true, JSON.stringify(narrow));
  assert.equal(narrow.photoInsideDialog, true);
  assert.equal(narrow.noOverflow, true);

  await evaluate('document.querySelector(".compare-dialog .dialog-close").click()');
  await waitFor('!document.querySelector(".compare-dialog")');

  // (c) Portrait design trio (375x667 design + before + after with Figma link) at 1280x800 and 667x230.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    const mkImg = (w, h, fill) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, w, h);
      return c.toDataURL("image/png");
    };
    window.__trioOrigUrl = screenshotUrl;
    const map = {
      "screenshots/port-design.png": mkImg(375, 667, "#e8eef5"),
      "screenshots/port-before.png": mkImg(375, 667, "#f0f0f4"),
      "screenshots/port-after.png": mkImg(375, 667, "#dce8ff"),
      "screenshots/land-design.png": mkImg(960, 640, "#e8eef5"),
      "screenshots/land-before.png": mkImg(1280, 720, "#f0f0f4"),
      "screenshots/land-after.png": mkImg(1280, 720, "#dce8ff"),
    };
    screenshotUrl = (_runId, path) => map[path];
    window.__portGallery = renderScreenshots("port", {
      action: "Portrait design trio",
      design: { image: "screenshots/port-design.png", frameUrl: "https://www.figma.com/design/TestPort123" },
      before: "screenshots/port-before.png",
      after: "screenshots/port-after.png",
    });
    document.body.append(window.__portGallery);
  })()`);
  await waitFor('window.__portGallery.querySelector(".compare-toggle")');
  await evaluate('window.__portGallery.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const portraitTrio = await inspectCompare();
  assert.ok(portraitTrio.design, "expected design figure in portrait trio");
  assert.equal(portraitTrio.design.captionAbovePhoto, true);
  assert.ok(portraitTrio.design.captionCenteredDelta <= 1.5, JSON.stringify(portraitTrio.design));
  assert.equal(portraitTrio.design.captionInsideDialog, true);
  assert.equal(portraitTrio.design.toolsCount, 3);
  assert.equal(portraitTrio.design.toolsBesidePhoto, true, JSON.stringify(portraitTrio.design));
  assert.equal(portraitTrio.design.toolsVertical, true, JSON.stringify(portraitTrio.design));
  assert.equal(portraitTrio.design.toolsClearOfBeforeBtns, true, JSON.stringify(portraitTrio.design));
  assert.equal(portraitTrio.captionsWidthMatchesStage, true, JSON.stringify(portraitTrio));
  assert.equal(portraitTrio.noOverflow, true);

  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await waitFor('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().width < 120');
  const shortPortraitTrio = await inspectCompare();
  assert.equal(shortPortraitTrio.outerNonOverlapping, true, JSON.stringify(shortPortraitTrio));
  assert.equal(shortPortraitTrio.allActionsInsideDialog, true, JSON.stringify(shortPortraitTrio));
  assert.equal(shortPortraitTrio.photoInsideDialog, true, JSON.stringify(shortPortraitTrio));
  assert.equal(shortPortraitTrio.noOverflow, true, JSON.stringify(shortPortraitTrio));
  assert.ok(shortPortraitTrio.design.captionCenteredDelta <= 1.5, JSON.stringify(shortPortraitTrio.design));
  assert.equal(shortPortraitTrio.design.toolsBesidePhoto, true, JSON.stringify(shortPortraitTrio.design));
  assert.equal(shortPortraitTrio.design.toolsClearOfBeforeBtns, true, JSON.stringify(shortPortraitTrio.design));

  await evaluate('document.querySelector(".compare-dialog .dialog-close").click(); window.__portGallery.remove();');
  await waitFor('!document.querySelector(".compare-dialog")');

  // (d) Landscape design trio (960x640 design + 1280x720 before/after) at 1280x800 and 667x230.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    window.__landGallery = renderScreenshots("land", {
      action: "Landscape design trio",
      design: { image: "screenshots/land-design.png", frameUrl: "https://www.figma.com/design/TestLand123" },
      before: "screenshots/land-before.png",
      after: "screenshots/land-after.png",
    });
    document.body.append(window.__landGallery);
  })()`);
  await waitFor('window.__landGallery.querySelector(".compare-toggle")');
  await evaluate('window.__landGallery.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const desktopLandscape = await inspectCompare();
  assert.equal(desktopLandscape.overlayCapsCount, 0);
  assert.equal(desktopLandscape.helpCount, 0);
  assert.ok(desktopLandscape.captionsLeftDelta <= 1.5, JSON.stringify(desktopLandscape));
  assert.ok(desktopLandscape.captionsRightDelta <= 1.5, JSON.stringify(desktopLandscape));
  assert.equal(desktopLandscape.captionsWidthMatchesStage, true, JSON.stringify(desktopLandscape));
  assert.equal(desktopLandscape.leftOutsideImageWithKnobClearance, true);
  assert.equal(desktopLandscape.rightOutsideImageWithKnobClearance, true);
  assert.equal(desktopLandscape.allActionsInsideDialog, true);
  assert.equal(desktopLandscape.noOverflow, true);
  assert.ok(desktopLandscape.design.captionCenteredDelta <= 1.5, JSON.stringify(desktopLandscape.design));
  assert.equal(desktopLandscape.design.toolsCount, 3);
  assert.equal(desktopLandscape.design.toolsBesidePhoto, true, JSON.stringify(desktopLandscape.design));
  assert.equal(desktopLandscape.design.toolsVertical, true, JSON.stringify(desktopLandscape.design));
  assert.equal(desktopLandscape.design.toolsClearOfBeforeBtns, true, JSON.stringify(desktopLandscape.design));

  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await waitFor('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().width < 260');
  const shortLandscape = await inspectCompare();
  assert.equal(shortLandscape.outerNonOverlapping, true, JSON.stringify(shortLandscape));
  assert.equal(shortLandscape.allActionsInsideDialog, true, JSON.stringify(shortLandscape));
  assert.equal(shortLandscape.photoInsideDialog, true, JSON.stringify(shortLandscape));
  assert.equal(shortLandscape.noOverflow, true, JSON.stringify(shortLandscape));
  assert.ok(shortLandscape.design.captionCenteredDelta <= 1.5, JSON.stringify(shortLandscape.design));
  assert.equal(shortLandscape.design.toolsBesidePhoto, true, JSON.stringify(shortLandscape.design));
  assert.equal(shortLandscape.design.toolsClearOfBeforeBtns, true, JSON.stringify(shortLandscape.design));

  await evaluate('document.querySelector(".compare-dialog .dialog-close").click(); window.__landGallery.remove(); screenshotUrl = window.__trioOrigUrl;');
  await waitFor('!document.querySelector(".compare-dialog")');
});

test("compare slider uses dual-contrast divider, opaque coral-bordered >=44px knob, image-aligned captions without help text, and works with keyboard/pointer/touch across light & dark themes and bright/dark images", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const { url, root, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelector(".exhibit:first-child .compare-toggle")');

  const press = async (key, code, windowsVirtualKeyCode) => {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  };

  // Test across both Light & Dark themes and both bright (pure white) and dark (pure black) comparison images.
  await evaluate(`(() => {
    const makeSolid = (fill) => {
      const c = document.createElement("canvas");
      c.width = 640; c.height = 400;
      const ctx = c.getContext("2d");
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, c.width, c.height);
      return c.toDataURL("image/png");
    };
    window.__brightImg = makeSolid("#FFFFFF");
    window.__darkImg = makeSolid("#000000");
  })()`);

  for (const [themeName, expectedKnobBg, expectedCoralBorder] of [
    ["Light", "rgb(255, 255, 255)", "rgb(224, 88, 46)"],
    ["Dark", "rgb(28, 28, 30)", "rgb(242, 117, 75)"],
  ]) {
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: themeName.toLowerCase() }] });
    await evaluate(`settings.showPopover(); settings.querySelector('[data-theme="${themeName}"]').click(); settings.hidePopover();`);

    for (const imgVar of ["__brightImg", "__darkImg"]) {
      await evaluate(`(() => {
        window.__origScreenshotUrl = window.__origScreenshotUrl ?? screenshotUrl;
        screenshotUrl = () => window[${JSON.stringify(imgVar)}];
        window.__probeGallery = renderScreenshots("probe", {
          action: "Solid contrast check",
          before: "screenshots/a.png",
          after: "screenshots/b.png",
        });
        document.body.append(window.__probeGallery);
      })()`);
      await waitFor('window.__probeGallery.querySelector(".compare-toggle")');
      await evaluate('window.__probeGallery.querySelector(".compare-toggle").click()');
      await waitFor('window.__probeGallery.querySelector(".compare-dialog[open] .handle-knob")');

      const audit = await evaluate(`(() => {
        const dialog = window.__probeGallery.querySelector(".compare-dialog[open]");
        const stage = dialog.querySelector(".comparison");
        const handle = stage.querySelector(".handle");
        const knob = stage.querySelector(".handle-knob");
        const svg = knob.querySelector("svg");
        const slider = stage.querySelector("input[type=range]");
        const captions = dialog.querySelector(".compare-captions");
        const [leftCap, rightCap] = [...captions.querySelectorAll("span")];
        const handleStyle = getComputedStyle(handle);
        const knobStyle = getComputedStyle(knob);
        const stageRect = stage.getBoundingClientRect();
        const knobRect = knob.getBoundingClientRect();
        const sliderRect = slider.getBoundingClientRect();
        const capRect = captions.getBoundingClientRect();
        const leftRect = leftCap.getBoundingClientRect();
        const rightRect = rightCap.getBoundingClientRect();
        return {
          handleBg: handleStyle.backgroundColor,
          handleBorderLeft: handleStyle.borderLeftColor,
          handleBorderRight: handleStyle.borderRightColor,
          handleShadow: handleStyle.boxShadow,
          knobHasGlass: knob.classList.contains("glass"),
          knobBackdrop: knobStyle.backdropFilter,
          knobBg: knobStyle.backgroundColor,
          knobBorderColor: knobStyle.borderTopColor,
          knobBorderWidth: knobStyle.borderTopWidth,
          knobRadius: knobStyle.borderTopLeftRadius,
          knobSize: [Math.round(knobRect.width), Math.round(knobRect.height)],
          sliderHitOk: sliderRect.width >= 44 && sliderRect.height >= 44,
          hasArrowsSvg: Boolean(svg && svg.querySelector("path")?.getAttribute("d")?.includes("M")),
          noOverlayCaps: dialog.querySelector(".compare-cap") === null,
          noHelpText: dialog.querySelector(".compare-help") === null,
          captionsFlushWithStage:
            capRect.bottom <= stageRect.top + 1 &&
            Math.abs(leftRect.left - stageRect.left) <= 1.5 &&
            Math.abs(rightRect.right - stageRect.right) <= 1.5,
          sliderAriaOk: Boolean(slider.getAttribute("aria-label") && slider.getAttribute("aria-valuetext")),
        };
      })()`);

      assert.equal(audit.handleBg, "rgb(255, 255, 255)");
      assert.notEqual(audit.handleBorderLeft, "rgb(255, 255, 255)");
      assert.equal(audit.handleBorderLeft, audit.handleBorderRight);
      assert.notEqual(audit.handleShadow, "none");
      assert.equal(audit.knobHasGlass, false);
      assert.equal(audit.knobBackdrop, "none");
      assert.equal(audit.knobBg, expectedKnobBg);
      assert.equal(audit.knobBorderColor, expectedCoralBorder);
      assert.equal(audit.knobBorderWidth, "2px");
      assert.equal(audit.knobRadius, "50%");
      assert.ok(audit.knobSize[0] >= 44 && audit.knobSize[1] >= 44, JSON.stringify(audit.knobSize));
      assert.equal(audit.sliderHitOk, true);
      assert.equal(audit.hasArrowsSvg, true);
      assert.equal(audit.noOverlayCaps, true);
      assert.equal(audit.noHelpText, true);
      assert.equal(audit.captionsFlushWithStage, true, JSON.stringify(audit));
      assert.equal(audit.sliderAriaOk, true);

      // Verify keyboard (ArrowLeft/ArrowRight), pointer drag, and touch drag move split position cleanly.
      if (themeName === "Light" && imgVar === "__brightImg") {
        await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").focus()');
        await press("ArrowRight", "ArrowRight", 39);
        assert.equal(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").value'), "51");
        assert.equal(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").getAttribute("aria-valuetext")'), "51% before, 49% after");
        await press("ArrowLeft", "ArrowLeft", 37);
        await press("ArrowLeft", "ArrowLeft", 37);
        assert.equal(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").value'), "49");
        assert.equal(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").getAttribute("aria-valuetext")'), "49% before, 51% after");

        const pts = await evaluate(`(() => {
          const r = window.__probeGallery.querySelector(".compare-dialog input[type=range]").getBoundingClientRect();
          return { x1: r.left + r.width * 0.25, x2: r.left + r.width * 0.75, y: r.top + r.height / 2 };
        })()`);
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pts.x1, y: pts.y, button: "left", buttons: 1, clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.x2, y: pts.y, button: "left", buttons: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pts.x2, y: pts.y, button: "left", clickCount: 1 });
        const afterPointer = Number(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").value'));
        assert.ok(Math.abs(afterPointer - 75) <= 3, `expected ~75 after pointer drag, got ${afterPointer}`);

        await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
        for (const [type, touchPoints] of [
          ["touchStart", [{ x: pts.x2, y: pts.y }]],
          ["touchMove", [{ x: pts.x1, y: pts.y }]],
          ["touchEnd", []],
        ]) {
          await send("Input.dispatchTouchEvent", { type, touchPoints });
        }
        await send("Emulation.setTouchEmulationEnabled", { enabled: false });
        const afterTouch = Number(await evaluate('window.__probeGallery.querySelector(".compare-dialog input[type=range]").value'));
        assert.ok(afterTouch < 40, `expected <40 after touch drag, got ${afterTouch}`);
      }

      await evaluate('window.__probeGallery.querySelector(".compare-dialog .dialog-close").click(); window.__probeGallery.remove();');
    }
  }

  // Restore original screenshotUrl and check short 667x230 viewport with tall 375x667 image:
  // no overlay caps or help text, captions readable & non-overlapping, slider & vertical side buttons cleanly visible without clipping.
  await evaluate('screenshotUrl = window.__origScreenshotUrl;');
  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await evaluate('document.querySelector(".exhibit:first-child .compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');
  const shortAudit = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const stage = dialog.querySelector(".comparison");
    const knob = stage.querySelector(".handle-knob");
    const slider = stage.querySelector("input[type=range]");
    const [leftOuter, rightOuter] = [...dialog.querySelectorAll(".compare-captions span")];
    const sideBtns = [...dialog.querySelectorAll(".capture-actions :is(button, a), .compare-stage > .shot-tools :is(button, a)")];
    const dialogRect = dialog.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const knobRect = knob.getBoundingClientRect();
    const sliderRect = slider.getBoundingClientRect();
    const lRect = leftOuter.getBoundingClientRect();
    const rRect = rightOuter.getBoundingClientRect();
    return {
      noOverlayCaps: dialog.querySelectorAll(".compare-cap").length === 0 && !stage.hasAttribute("data-compact-caps"),
      noHelpText: dialog.querySelector(".compare-help") === null,
      outerReadable: lRect.width > 0 && rRect.width > 0 && lRect.right < rRect.left,
      knobHitOk: knobRect.width >= 44 && knobRect.height >= 44 && getComputedStyle(knob).pointerEvents === "auto" && Math.abs(sliderRect.width - stageRect.width) <= 1 && Math.abs(sliderRect.height - stageRect.height) <= 1,
      knobUnclipped: knobRect.left >= dialogRect.left && knobRect.right <= dialogRect.right && knobRect.top >= dialogRect.top && knobRect.bottom <= dialogRect.bottom,
      sideButtonsUnclipped: sideBtns.length >= 4 && sideBtns.every((btn) => {
        const r = btn.getBoundingClientRect();
        return r.width >= 31 && r.height >= 31 && r.left >= dialogRect.left - 0.5 && r.right <= dialogRect.right + 0.5 && r.top >= dialogRect.top - 0.5 && r.bottom <= dialogRect.bottom + 0.5;
      }),
      noScrollOverflow: dialog.scrollHeight <= dialog.clientHeight && dialog.scrollWidth <= dialog.clientWidth,
    };
  })()`);
  assert.deepEqual(shortAudit, {
    noOverlayCaps: true,
    noHelpText: true,
    outerReadable: true,
    knobHitOk: true,
    knobUnclipped: true,
    sideButtonsUnclipped: true,
    noScrollOverflow: true,
  });
  await evaluate('document.querySelector(".compare-dialog .dialog-close").click()');
});

test("compare slider initiates mouse and touch drag from outer half of 44px knob at 0% and 100% without occluding adjacent controls", {
  skip: !chromium, timeout: 25000,
}, async (t) => {
  const { url, root, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=en#case/${run.id}` });
  await waitFor('document.querySelector(".exhibit:first-child .compare-toggle")');

  const checkAdjacentControls = async (label) => {
    for (const pos of [0, 50, 100]) {
      await evaluate(`(() => {
        const s = document.querySelector(".compare-dialog[open] .comparison input[type=range]");
        s.value = "${pos}";
        s.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      const hits = await evaluate(`(() => {
        const dialog = document.querySelector(".compare-dialog[open]");
        const stage = dialog.querySelector(".comparison");
        const knob = stage.querySelector(".handle-knob");
        const slider = stage.querySelector("input[type=range]");
        const targets = [
          ["close", dialog.querySelector(".dialog-close")],
          ...[...dialog.querySelectorAll(".compare-captions span")].map((el, i) => ["caption-" + i, el]),
          ...[...dialog.querySelectorAll(".capture-actions :is(button, a)")].map((el, i) => ["action-" + i, el]),
          ...[...dialog.querySelectorAll(".compare-stage > .shot-tools :is(button, a)")].map((el, i) => ["design-tool-" + i, el]),
        ].filter(([, el]) => el && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0);
        const knobRect = knob.getBoundingClientRect();
        const overlaps = (a, b) => !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
        return targets.map(([name, el]) => {
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return {
            name,
            ok: Boolean(hit && (hit === el || el.contains(hit)) && hit !== knob && hit !== slider && !overlaps(r, knobRect)),
            hitClass: hit ? hit.className : null,
            overlapsKnob: overlaps(r, knobRect),
          };
        });
      })()`);
      assert.ok(hits.length >= 4, `${label} pos=${pos}: expected adjacent controls, got ${JSON.stringify(hits)}`);
      for (const item of hits) {
        assert.equal(item.ok, true, `${label} pos=${pos}: control ${item.name} occluded by ${JSON.stringify(item)}`);
      }
    }
  };

  // 1) Short/narrow viewport (667x230): tall 375x667 image scales to ~74px wide so outer halves of 44px knob protrude outside image edges at 0% and 100%.
  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await evaluate('document.querySelector(".exhibit:first-child .compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const getGeometry = async (pos) => {
    await evaluate(`(() => {
      const s = document.querySelector(".compare-dialog[open] .comparison input[type=range]");
      s.value = "${pos}";
      s.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    return evaluate(`(() => {
      const dialog = document.querySelector(".compare-dialog[open]");
      const stage = dialog.querySelector(".comparison");
      const knob = stage.querySelector(".handle-knob");
      const after = stage.querySelector(".after");
      const sr = stage.getBoundingClientRect();
      const kr = knob.getBoundingClientRect();
      const dr = dialog.getBoundingClientRect();
      const outerLeftX = kr.left + 6;
      const outerRightX = kr.right - 6;
      const cy = kr.top + kr.height / 2;
      return {
        stage: { left: sr.left, right: sr.right, width: sr.width, height: sr.height },
        knob: { left: kr.left, right: kr.right, width: kr.width, height: kr.height, cy },
        dialog: { left: dr.left, right: dr.right },
        outerLeftX,
        outerRightX,
        hitOuterLeft: document.elementFromPoint(outerLeftX, cy) === knob,
        hitOuterRight: document.elementFromPoint(outerRightX, cy) === knob,
        clipPath: getComputedStyle(after).clipPath,
        positionVar: stage.style.getPropertyValue("--position"),
      };
    })()`);
  };

  // At 0%: verify full After image shown, outer left half protrudes outside stage & hits knob directly.
  const g0 = await getGeometry(0);
  assert.equal(g0.positionVar, "0%");
  assert.match(g0.clipPath, /inset\(0px\s+0px\s+0px\s+0%\)|inset\(0px\)/);
  assert.ok(g0.knob.left >= g0.dialog.left, `knob clipped on left: ${JSON.stringify(g0)}`);
  assert.ok(g0.outerLeftX < g0.stage.left - 2, `outerLeftX should be outside image left edge: ${JSON.stringify(g0)}`);
  assert.equal(g0.hitOuterLeft, true, `expected outer left half to hit .handle-knob: ${JSON.stringify(g0)}`);

  // Mouse drag from outer left half (0%) inward to 50% and 75%.
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: g0.outerLeftX, y: g0.knob.cy, button: "left", buttons: 1, clickCount: 1 });
  assert.equal(Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value')), 0);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: g0.stage.left + g0.stage.width * 0.5, y: g0.knob.cy, button: "left", buttons: 1 });
  const m0Mid = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(m0Mid - 50) <= 3, `mouse drag from 0% outer half mid expected ~50, got ${m0Mid}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: g0.stage.left + g0.stage.width * 0.75, y: g0.knob.cy, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: g0.stage.left + g0.stage.width * 0.75, y: g0.knob.cy, button: "left", clickCount: 1 });
  const m0End = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(m0End - 75) <= 3, `mouse drag from 0% outer half end expected ~75, got ${m0End}`);

  // Touch drag (CDP) from outer left half (0%) inward to 50% and 80%.
  await getGeometry(0);
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: g0.outerLeftX, y: g0.knob.cy }] });
  assert.equal(Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value')), 0);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g0.stage.left + g0.stage.width * 0.5, y: g0.knob.cy }] });
  const t0Mid = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(t0Mid - 50) <= 3, `touch drag from 0% outer half mid expected ~50, got ${t0Mid}`);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g0.stage.left + g0.stage.width * 0.8, y: g0.knob.cy }] });
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const t0End = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(t0End - 80) <= 3, `touch drag from 0% outer half end expected ~80, got ${t0End}`);

  // At 100%: verify full Before image shown, outer right half protrudes outside stage & hits knob directly.
  const g100 = await getGeometry(100);
  assert.equal(g100.positionVar, "100%");
  assert.equal(g100.clipPath, "inset(0px 0px 0px 100%)");
  assert.ok(g100.knob.right <= g100.dialog.right, `knob clipped on right: ${JSON.stringify(g100)}`);
  assert.ok(g100.outerRightX > g100.stage.right + 2, `outerRightX should be outside image right edge: ${JSON.stringify(g100)}`);
  assert.equal(g100.hitOuterRight, true, `expected outer right half to hit .handle-knob: ${JSON.stringify(g100)}`);

  // Mouse drag from outer right half (100%) inward to 50% and 25%.
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: g100.outerRightX, y: g100.knob.cy, button: "left", buttons: 1, clickCount: 1 });
  assert.equal(Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value')), 100);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: g100.stage.left + g100.stage.width * 0.5, y: g100.knob.cy, button: "left", buttons: 1 });
  const m100Mid = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(m100Mid - 50) <= 3, `mouse drag from 100% outer half mid expected ~50, got ${m100Mid}`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: g100.stage.left + g100.stage.width * 0.25, y: g100.knob.cy, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: g100.stage.left + g100.stage.width * 0.25, y: g100.knob.cy, button: "left", clickCount: 1 });
  const m100End = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(m100End - 25) <= 3, `mouse drag from 100% outer half end expected ~25, got ${m100End}`);

  // Touch drag (CDP) from outer right half (100%) inward to 50% and 20%.
  await getGeometry(100);
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: g100.outerRightX, y: g100.knob.cy }] });
  assert.equal(Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value')), 100);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g100.stage.left + g100.stage.width * 0.5, y: g100.knob.cy }] });
  const t100Mid = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(t100Mid - 50) <= 3, `touch drag from 100% outer half mid expected ~50, got ${t100Mid}`);
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: g100.stage.left + g100.stage.width * 0.2, y: g100.knob.cy }] });
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const t100End = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(t100End - 20) <= 3, `touch drag from 100% outer half end expected ~20, got ${t100End}`);

  // Synthetic TouchEvent fallback also works cleanly on outer left half at 0%.
  await getGeometry(0);
  const synthTouchVal = await evaluate(`(() => {
    const stage = document.querySelector(".compare-dialog[open] .comparison");
    const knob = stage.querySelector(".handle-knob");
    const sr = stage.getBoundingClientRect();
    const kr = knob.getBoundingClientRect();
    const mk = (x) => new Touch({ identifier: 7, target: knob, clientX: x, clientY: kr.top + kr.height / 2 });
    const startTouch = mk(kr.left + 6);
    const moveTouch = mk(sr.left + sr.width * 0.6);
    knob.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [startTouch], targetTouches: [startTouch], changedTouches: [startTouch] }));
    knob.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, cancelable: true, touches: [moveTouch], targetTouches: [moveTouch], changedTouches: [moveTouch] }));
    knob.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [moveTouch] }));
    return Number(stage.querySelector("input[type=range]").value);
  })()`);
  assert.ok(Math.abs(synthTouchVal - 60) <= 3, `synthetic TouchEvent expected ~60, got ${synthTouchVal}`);

  // Adjacent controls unoccluded at 667x230 across 0%, 50%, 100%.
  await checkAdjacentControls("667x230");

  // 2) Normal desktop viewport (1280x800): accurate image-space mapping (zero 22px offset drift) + unoccluded adjacent controls.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await waitFor('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().width > 200');

  const d0 = await getGeometry(0);
  assert.ok(d0.stage.width > 200, `expected wide desktop stage, got ${d0.stage.width}`);
  assert.ok(d0.outerLeftX < d0.stage.left - 2 && d0.hitOuterLeft, `desktop outer left half should hit knob: ${JSON.stringify(d0)}`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: d0.outerLeftX, y: d0.knob.cy, button: "left", buttons: 1, clickCount: 1 });
  for (const targetPct of [25, 50, 75]) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: d0.stage.left + d0.stage.width * (targetPct / 100), y: d0.knob.cy, button: "left", buttons: 1 });
    const actual = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
    assert.ok(Math.abs(actual - targetPct) <= 2, `desktop drag from 0% outer half to ${targetPct}% drifted: got ${actual}`);
  }
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: d0.stage.left + d0.stage.width * 0.75, y: d0.knob.cy, button: "left", clickCount: 1 });

  const d100 = await getGeometry(100);
  assert.ok(d100.outerRightX > d100.stage.right + 2 && d100.hitOuterRight, `desktop outer right half should hit knob: ${JSON.stringify(d100)}`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: d100.outerRightX, y: d100.knob.cy, button: "left", buttons: 1, clickCount: 1 });
  for (const targetPct of [75, 50, 25]) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: d100.stage.left + d100.stage.width * (targetPct / 100), y: d100.knob.cy, button: "left", buttons: 1 });
    const actual = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
    assert.ok(Math.abs(actual - targetPct) <= 2, `desktop drag from 100% outer half to ${targetPct}% drifted: got ${actual}`);
  }
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: d100.stage.left + d100.stage.width * 0.25, y: d100.knob.cy, button: "left", clickCount: 1 });

  // Clicking directly on image away from knob maps accurately with zero 22px drift.
  await getGeometry(50);
  for (const targetPct of [25, 75]) {
    const clickX = d0.stage.left + d0.stage.width * (targetPct / 100);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: clickX, y: d0.stage.height * 0.2 + (await evaluate('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().top')), button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: clickX, y: d0.stage.height * 0.2 + (await evaluate('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().top')), button: "left", clickCount: 1 });
    const actual = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
    assert.ok(Math.abs(actual - targetPct) <= 2, `desktop direct click at ${targetPct}% drifted: got ${actual}`);
  }

  // Adjacent controls unoccluded at 1280x800 across 0%, 50%, 100%.
  await checkAdjacentControls("1280x800");

  await evaluate('document.querySelector(".compare-dialog .dialog-close").click()');
});

test("compare dialog handles 320x480 stacked trio, 667x230/320x640 wrapped flush captions, 1280x800 design zoom button & figure AX name, and 375x640 vs 1120x720 mismatched vertical actions", {
  skip: !chromium, timeout: 30000,
}, async (t) => {
  const { url, root, run } = await fixture(t);
  const { send, evaluate, waitFor } = await connectChromium(t, root);

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=ko#case/${run.id}` });
  await waitFor('document.querySelector(".exhibit:first-child .compare-toggle")');

  await evaluate(`(() => {
    const mkImg = (w, h, fill) => {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      const ctx = c.getContext("2d");
      ctx.fillStyle = fill;
      ctx.fillRect(0, 0, w, h);
      return c.toDataURL("image/png");
    };
    window.__revOrigUrl = screenshotUrl;
    window.__revImgs = {
      "screenshots/ios-design.png": mkImg(390, 844, "#eceae2"),
      "screenshots/ios-before.png": mkImg(390, 844, "#f4f2ea"),
      "screenshots/ios-after.png": mkImg(390, 844, "#e6f0ea"),
      "screenshots/st-design.png": mkImg(375, 640, "#eceae2"),
      "screenshots/st-before.png": mkImg(375, 640, "#f4f2ea"),
      "screenshots/st-after.png": mkImg(375, 640, "#e6f0ea"),
      "screenshots/st-land-before.png": mkImg(1120, 720, "#f4f2ea"),
      "screenshots/st-land-after.png": mkImg(1120, 720, "#e6f0ea"),
    };
    screenshotUrl = (_runId, path) => window.__revImgs[path] ?? window.__revOrigUrl(_runId, path);
  })()`);

  // (1) 320x480 design-included iOS trio: stacks vertically with non-zero photos, clickable design zoom, and draggable slider.
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 480, deviceScaleFactor: 1, mobile: true });
  await evaluate(`(() => {
    window.__g1 = renderScreenshots("rev1", {
      action: "예약 상세 열기",
      design: { image: "screenshots/ios-design.png" },
      before: "screenshots/ios-before.png",
      after: "screenshots/ios-after.png",
    });
    document.body.append(window.__g1);
  })()`);
  await waitFor('window.__g1.querySelector(".compare-toggle")');
  await evaluate('window.__g1.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const mobile320 = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const layout = dialog.querySelector(".capture-layout");
    const imgs = [...dialog.querySelectorAll("img")].map((img) => {
      const r = img.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const designOpen = dialog.querySelector("figure .capture-actions-still .shot-open");
    const openR = designOpen.getBoundingClientRect();
    const layoutStyle = getComputedStyle(layout);
    return {
      imgs,
      stackedSingleCol: layoutStyle.gridTemplateColumns.trim().split(/\\s+/).length === 1,
      scrollable: layout.scrollHeight >= layout.clientHeight,
      designOpenVisible: openR.width >= 35 && openR.height >= 35,
    };
  })()`);
  assert.equal(mobile320.stackedSingleCol, true, JSON.stringify(mobile320));
  assert.equal(mobile320.imgs.length, 3);
  for (const dim of mobile320.imgs) {
    assert.ok(dim.w >= 60 && dim.h >= 120, `expected non-zero visible photo at 320x480, got ${JSON.stringify(mobile320)}`);
  }
  assert.equal(mobile320.designOpenVisible, true);

  // Scroll the comparison pane into view inside .capture-layout and drag the slider by mouse & touch.
  const drag320 = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const stage = dialog.querySelector(".comparison");
    stage.scrollIntoView({ block: "center" });
    const sr = stage.getBoundingClientRect();
    const kr = stage.querySelector(".handle-knob").getBoundingClientRect();
    return {
      kx: kr.left + kr.width / 2,
      ky: kr.top + kr.height / 2,
      to75: sr.left + sr.width * 0.75,
      to25: sr.left + sr.width * 0.25,
    };
  })()`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: drag320.kx, y: drag320.ky, button: "left", buttons: 1, clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: drag320.to75, y: drag320.ky, button: "left", buttons: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: drag320.to75, y: drag320.ky, button: "left", clickCount: 1 });
  const valAfterMouse = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(valAfterMouse - 75) <= 4, `320x480 mouse drag expected ~75, got ${valAfterMouse}`);

  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: drag320.to75, y: drag320.ky }] });
  await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: drag320.to25, y: drag320.ky }] });
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await send("Emulation.setTouchEmulationEnabled", { enabled: false });
  const valAfterTouch = Number(await evaluate('document.querySelector(".compare-dialog[open] input[type=range]").value'));
  assert.ok(Math.abs(valAfterTouch - 25) <= 4, `320x480 touch drag expected ~25, got ${valAfterTouch}`);

  // (2a) 667x230 Studio Times iOS trio in Korean: captions stay strictly flush to actual photo left/right edges without ellipsis or overflow.
  await send("Emulation.setDeviceMetricsOverride", { width: 667, height: 230, deviceScaleFactor: 1, mobile: true });
  await waitFor('document.querySelector(".compare-dialog[open] .comparison").getBoundingClientRect().width < 90');
  const shortKo = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const stage = dialog.querySelector(".comparison");
    const sr = stage.getBoundingClientRect();
    const capWrap = dialog.querySelector(".compare-captions");
    const cw = capWrap.getBoundingClientRect();
    const [lSpan, rSpan] = [...capWrap.querySelectorAll("span")];
    const lr = lSpan.getBoundingClientRect();
    const rr = rSpan.getBoundingClientRect();
    const dCap = dialog.querySelector("figure figcaption");
    const dThumb = dialog.querySelector("figure .thumb");
    const dcr = dCap.getBoundingClientRect();
    const dtr = dThumb.getBoundingClientRect();
    return {
      stageWidth: sr.width,
      capWidth: cw.width,
      leftDelta: Math.abs(lr.left - sr.left),
      rightDelta: Math.abs(rr.right - sr.right),
      widthDelta: Math.abs(cw.width - sr.width),
      nonOverlapping: lr.right < rr.left,
      noEllipsis: [lSpan, rSpan, dCap].every((el) => getComputedStyle(el).textOverflow !== "ellipsis" && el.scrollWidth <= el.clientWidth + 1),
      designCapFlush: Math.abs(dcr.width - dtr.width) <= 1.5 && Math.abs((dcr.left + dcr.width / 2) - (dtr.left + dtr.width / 2)) <= 1.5,
      noOverflow: dialog.scrollHeight <= dialog.clientHeight && dialog.scrollWidth <= dialog.clientWidth,
    };
  })()`);
  assert.ok(shortKo.widthDelta <= 1.5, JSON.stringify(shortKo));
  assert.ok(shortKo.leftDelta <= 1.5, JSON.stringify(shortKo));
  assert.ok(shortKo.rightDelta <= 1.5, JSON.stringify(shortKo));
  assert.equal(shortKo.nonOverlapping, true, JSON.stringify(shortKo));
  assert.equal(shortKo.noEllipsis, true, JSON.stringify(shortKo));
  assert.equal(shortKo.designCapFlush, true, JSON.stringify(shortKo));
  assert.equal(shortKo.noOverflow, true, JSON.stringify(shortKo));

  await evaluate('document.querySelector(".compare-dialog[open] .dialog-close").click(); window.__g1.remove();');
  await waitFor('!document.querySelector(".compare-dialog")');

  // (2b) 320x640 Figma design vs current app in Korean: long captions wrap cleanly strictly inside actual photo bounds with zero ellipsis/clipping.
  await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 640, deviceScaleFactor: 1, mobile: true });
  await evaluate(`(() => {
    window.__g2 = renderScreenshots("rev2", {
      action: "Figma design vs current",
      design: { image: "screenshots/st-design.png", frameUrl: "https://www.figma.com/design/ReviewFigma123" },
      after: "screenshots/st-after.png",
    });
    document.body.append(window.__g2);
  })()`);
  await waitFor('window.__g2.querySelector(".compare-toggle")');
  await evaluate('window.__g2.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const wrapped320 = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const stage = dialog.querySelector(".comparison");
    const sr = stage.getBoundingClientRect();
    const capWrap = dialog.querySelector(".compare-captions");
    const cw = capWrap.getBoundingClientRect();
    const [lSpan, rSpan] = [...capWrap.querySelectorAll("span")];
    const lr = lSpan.getBoundingClientRect();
    const rr = rSpan.getBoundingClientRect();
    return {
      texts: [lSpan.textContent, rSpan.textContent],
      widthDelta: Math.abs(cw.width - sr.width),
      leftDelta: Math.abs(lr.left - sr.left),
      rightDelta: Math.abs(rr.right - sr.right),
      nonOverlapping: lr.right < rr.left,
      wrappedUnclipped: [lSpan, rSpan].every((el) => {
        const st = getComputedStyle(el);
        return st.textOverflow !== "ellipsis" && st.overflow !== "hidden" && el.scrollWidth <= el.clientWidth + 1;
      }),
      captionsAbovePhoto: cw.bottom <= sr.top + 1,
      photoVisible: sr.width >= 120 && sr.height >= 180,
      noOverflow: dialog.scrollHeight <= dialog.clientHeight && dialog.scrollWidth <= dialog.clientWidth,
    };
  })()`);
  assert.ok(wrapped320.widthDelta <= 1.5, JSON.stringify(wrapped320));
  assert.ok(wrapped320.leftDelta <= 1.5, JSON.stringify(wrapped320));
  assert.ok(wrapped320.rightDelta <= 1.5, JSON.stringify(wrapped320));
  assert.equal(wrapped320.nonOverlapping, true, JSON.stringify(wrapped320));
  assert.equal(wrapped320.wrappedUnclipped, true, JSON.stringify(wrapped320));
  assert.equal(wrapped320.captionsAbovePhoto, true, JSON.stringify(wrapped320));
  assert.equal(wrapped320.photoVisible, true, JSON.stringify(wrapped320));
  assert.equal(wrapped320.noOverflow, true, JSON.stringify(wrapped320));

  await evaluate('document.querySelector(".compare-dialog[open] .dialog-close").click(); window.__g2.remove();');
  await waitFor('!document.querySelector(".compare-dialog")');

  // (3) 1280x800 design-included trio (375x640 portrait design + 1120x720 landscape before/after + Figma link):
  // design external vertical column includes zoom/expand + copy + link with aria-label/title, working zoom dialog, and figure AX name.
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await evaluate(`(() => {
    window.__g3 = renderScreenshots("rev3", {
      action: "Trio with link",
      design: { image: "screenshots/st-design.png", frameUrl: "https://www.figma.com/design/ReviewTrio123" },
      before: "screenshots/st-land-before.png",
      after: "screenshots/st-land-after.png",
    });
    document.body.append(window.__g3);
  })()`);
  await waitFor('window.__g3.querySelector(".compare-toggle")');
  await evaluate('window.__g3.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .comparison")');

  const designColumn = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const fig = dialog.querySelector(".capture-layout > figure");
    const thumbR = fig.querySelector(".thumb").getBoundingClientRect();
    const btns = [...fig.querySelectorAll(".capture-actions-still :is(button, a)")];
    const rects = btns.map((b) => b.getBoundingClientRect());
    const beforeLeft = dialog.querySelector(".capture-actions-left button").getBoundingClientRect().left;
    return {
      classes: btns.map((b) => [...b.classList].find((c) => c.startsWith("shot-"))),
      labelsPresent: btns.every((b) => Boolean(b.getAttribute("aria-label") && b.title)),
      besideRight: rects.every((r) => r.left >= thumbR.right + 4 && r.right < beforeLeft),
      vertical: rects.every((r, i) => i === 0 || (r.top >= rects[i - 1].bottom - 0.5 && Math.abs(r.left - rects[0].left) <= 1)),
      noNestedImgButton: fig.querySelector(".thumb button") === null,
      labelledBy: fig.getAttribute("aria-labelledby"),
      captionId: fig.querySelector("figcaption").id,
    };
  })()`);
  assert.deepEqual(designColumn.classes, ["shot-open", "shot-copy", "shot-link"]);
  assert.equal(designColumn.labelsPresent, true);
  assert.equal(designColumn.besideRight, true, JSON.stringify(designColumn));
  assert.equal(designColumn.vertical, true, JSON.stringify(designColumn));
  assert.equal(designColumn.noNestedImgButton, true);
  assert.ok(designColumn.labelledBy && designColumn.labelledBy === designColumn.captionId);

  const { nodes: axNodes } = await send("Accessibility.getFullAXTree");
  assert.ok(
    axNodes.some(({ role, name }) => role?.value === "figure" && name?.value === "Figma 프레임 (직접 등록한 내보내기 이미지)"),
    "expected accessible figure name from aria-labelledby",
  );

  await evaluate('const btn = document.querySelector(".compare-dialog[open] figure .capture-actions-still .shot-open"); btn.focus(); btn.click();');
  await waitFor('document.querySelectorAll(".screenshot-dialog[open]").length === 2');
  const zoomedAlt = await evaluate('document.querySelectorAll(".screenshot-dialog[open]")[1].querySelector("img").alt');
  assert.match(zoomedAlt, /Figma 프레임/);
  await evaluate('document.querySelectorAll(".screenshot-dialog[open]")[1].querySelector(".dialog-close").click()');
  await waitFor('document.querySelectorAll(".screenshot-dialog").length === 1');
  assert.equal(
    await evaluate('document.activeElement === document.querySelector(".compare-dialog[open] figure .capture-actions-still .shot-open")'),
    true,
  );

  await evaluate('document.querySelector(".compare-dialog[open] .dialog-close").click(); window.__g3.remove();');
  await waitFor('!document.querySelector(".compare-dialog")');

  // (4) Mismatched 375x640 portrait vs 1120x720 landscape before/after:
  // vertical side action columns beside each photo + captions attached directly above actual rendered img bounds.
  await evaluate(`(() => {
    window.__g4 = renderScreenshots("rev4", {
      action: "Mismatch",
      before: "screenshots/st-before.png",
      after: "screenshots/st-land-after.png",
    });
    document.body.append(window.__g4);
  })()`);
  await waitFor('window.__g4.querySelector(".compare-toggle")');
  await evaluate('window.__g4.querySelector(".compare-toggle").click()');
  await waitFor('document.querySelector(".compare-dialog[open] .compare-side-by-side")');

  const mismatchAudit = await evaluate(`(() => {
    const dialog = document.querySelector(".compare-dialog[open]");
    const dr = dialog.getBoundingClientRect();
    const figs = [...dialog.querySelectorAll(".compare-side-by-side figure")];
    const items = figs.map((fig, index) => {
      const capR = fig.querySelector("figcaption").getBoundingClientRect();
      const imgR = fig.querySelector("img").getBoundingClientRect();
      const btns = [...fig.querySelectorAll(".capture-actions :is(button, a)")].map((b) => b.getBoundingClientRect());
      return {
        gapAboveImg: Math.round((imgR.top - capR.bottom) * 10) / 10,
        captionCenterDelta: Math.abs((capR.left + capR.width / 2) - (imgR.left + imgR.width / 2)),
        btnCount: btns.length,
        vertical: btns.length >= 2 && btns.every((r, i) => i === 0 || (r.top >= btns[i - 1].bottom - 0.5 && Math.abs(r.left - btns[0].left) <= 1)),
        outsideCorrectSide: index === 0
          ? btns.every((r) => r.right <= imgR.left - 4 && r.left >= dr.left - 0.5)
          : btns.every((r) => r.left >= imgR.right + 4 && r.right <= dr.right + 0.5),
        alignedWithImgTop: Math.abs(btns[0].top - imgR.top) <= 2,
      };
    });
    return {
      hasBottomRow: dialog.querySelector(".capture-actions-row") !== null,
      items,
      noOverflow: dialog.scrollHeight <= dialog.clientHeight && dialog.scrollWidth <= dialog.clientWidth,
    };
  })()`);
  assert.equal(mismatchAudit.hasBottomRow, false);
  assert.equal(mismatchAudit.items.length, 2);
  for (const item of mismatchAudit.items) {
    assert.ok(item.gapAboveImg >= 2 && item.gapAboveImg <= 14, `expected caption attached directly above actual image, got ${JSON.stringify(item)}`);
    assert.ok(item.captionCenterDelta <= 1.5, JSON.stringify(item));
    assert.equal(item.btnCount, 2);
    assert.equal(item.vertical, true, JSON.stringify(item));
    assert.equal(item.outsideCorrectSide, true, JSON.stringify(item));
    assert.equal(item.alignedWithImgTop, true, JSON.stringify(item));
  }
  assert.equal(mismatchAudit.noOverflow, true);

  await evaluate('document.querySelector(".compare-dialog[open] .dialog-close").click(); window.__g4.remove(); screenshotUrl = window.__revOrigUrl;');
  await waitFor('!document.querySelector(".compare-dialog")');
});

test("Item #564 Req 2: runs table prevents branch/worktree overflow across ko/en/ja, fits real date widths, supports drag/keyboard resize + reset, narrow->wide restore, desktop persistence, and preserves selection mode", {
  skip: !process.env.ALIBAI_TEST_CHROMIUM,
  timeout: 45000,
}, async (t) => {
  const { root, runs, url } = await fixture(t);
  const longBranch = "feat/very-long-desktop-onboarding-cli-privilege-and-resizable-runs-table-columns";
  const longWorktree = "/tmp/synthetic-workspace/alibai-very-long-worktree-name-verification-564";
  const longTitle = "Synthetic verification run with an intentionally very long case title to validate clipping and hover tooltip";
  const longRunId = "30000000-0000-4000-8000-000000000564";
  const longRunDir = join(runs, longRunId);
  await mkdir(longRunDir, { recursive: true });
  await saveJson(longRunDir, "run.json", {
    ...structuredClone(sample),
    formatVersion: 2,
    id: longRunId,
    title: longTitle,
    platform: "web",
    createdAt: "2026-12-28T23:59:59.000Z",
    endedAt: "2026-12-28T23:59:59.000Z",
    verdict: "pass",
    git: { ...sample.git, branch: longBranch },
    project: {
      name: "demo-workspace-project",
      commonDir: "/tmp/synthetic-workspace/.git",
      worktree: longWorktree,
    },
    steps: sample.steps.slice(0, 2).map((s, idx) => ({ ...s, viewport: idx === 0 ? "375x667" : "1440x900" })),
    checks: sample.checks.slice(0, 2),
  });

  const savedDesktopState = { runsTableColumns: null };
  const openClient = async (targetUrl) => {
    const client = await connectChromium(t, root);
    await client.send("Page.enable");
    await client.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        (() => {
          window.__colsState = ${JSON.stringify(savedDesktopState)};
          window.__colsCalls = [];
          window.__TAURI__ = {
            core: {
              invoke: async (cmd, args) => {
                window.__colsCalls.push({ cmd, args: args ?? null });
                if (cmd === "get_autostart_enabled") return false;
                if (cmd === "get_desktop_state") {
                  return {
                    appVersion: "0.2.0",
                    desktopSessionToken: "synthetic-token",
                    onboardingCompleted: true,
                    onboardingSkipped: false,
                    shouldShowOnboarding: false,
                    autoCheckUpdates: true,
                    language: null,
                    runsTableColumns: window.__colsState.runsTableColumns,
                    reduceTransparency: false,
                    pendingSettings: null,
                  };
                }
                if (cmd === "set_runs_table_columns") {
                  window.__colsState.runsTableColumns = args?.columns ?? null;
                  return { runsTableColumns: window.__colsState.runsTableColumns };
                }
                if (cmd === "set_desktop_language") return { language: args?.language ?? "en" };
                return { ok: true };
              },
            },
            event: { listen: async () => () => {} },
          };
        })();
      `,
    });
    await client.send("Page.navigate", { url: targetUrl });
    await client.waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${longRunId}"]'))`);
    return client;
  };

  const { send, evaluate, waitFor } = await openClient(`${url}?lang=ko`);

  // 1. Verify ZERO branch/worktree overlap into Evidence, full untruncated tooltips, real date width fits, and concise search placeholder across ko/en/ja!
  for (const loc of ["ko", "en", "ja"]) {
    await send("Page.navigate", { url: `${url}?lang=${loc}` });
    await waitFor(`document.documentElement.lang === "${loc}" && Boolean(document.querySelector('tbody tr[data-run-id="${longRunId}"]'))`);
    const audit = await evaluate(`(() => {
      const row = document.querySelector('tbody tr[data-run-id="${longRunId}"]');
      const titleCell = row.querySelector(".case-title").getBoundingClientRect();
      const titleLink = row.querySelector(".case-title a");
      const branchCell = row.querySelector(".branch-cell").getBoundingClientRect();
      const branchChip = row.querySelector(".branch-cell .branch");
      const branchRect = branchChip.getBoundingClientRect();
      const wtEl = row.querySelector(".branch-cell .worktree-meta");
      const wtRect = wtEl.getBoundingClientRect();
      const exhibitCell = row.querySelector(".exhibit-cell").getBoundingClientRect();
      const timeCell = row.querySelector(".time-cell");
      const timeRect = timeCell.getBoundingClientRect();
      const timeEl = timeCell.querySelector("time");
      const timeElRect = timeEl.getBoundingClientRect();
      const resultCell = row.querySelector(".result-cell").getBoundingClientRect();
      const search = document.querySelector(".search");
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        branchContained: branchRect.right <= branchCell.right + 0.5 && wtRect.right <= branchCell.right + 0.5,
        noOverlapEvidence: branchCell.right <= exhibitCell.left + 0.5,
        noOverlapTitleBranch: titleCell.right <= branchCell.left + 0.5,
        noOverlapDateVerdict: timeRect.right <= resultCell.left + 0.5,
        dateFitsSingleLine: timeElRect.right <= timeRect.right + 0.5 && timeElRect.height <= 24,
        dateText: timeEl.textContent,
        fullTitleTooltip: titleLink.title === ${JSON.stringify(longTitle)},
        fullBranchTooltip: branchChip.title === ${JSON.stringify(longBranch)},
        fullWorktreeTooltip: wtEl.title.includes(${JSON.stringify(longWorktree)}),
        searchPlaceholderLen: search.placeholder.length,
      };
    })()`);
    assert.equal(audit.overflowX, false, `${loc}: horizontal overflow`);
    assert.equal(audit.branchContained, true, `${loc}: branch/worktree escaped branch-cell: ${JSON.stringify(audit)}`);
    assert.equal(audit.noOverlapEvidence, true, `${loc}: branch overlapped evidence`);
    assert.equal(audit.noOverlapTitleBranch, true, `${loc}: title overlapped branch`);
    assert.equal(audit.noOverlapDateVerdict, true, `${loc}: date overlapped verdict`);
    assert.equal(audit.dateFitsSingleLine, true, `${loc}: date clipped/wrapped: ${JSON.stringify(audit)}`);
    assert.equal(audit.fullTitleTooltip, true, `${loc}: missing full title tooltip`);
    assert.equal(audit.fullBranchTooltip, true, `${loc}: missing full branch tooltip`);
    assert.equal(audit.fullWorktreeTooltip, true, `${loc}: missing full worktree tooltip`);
    assert.ok(audit.searchPlaceholderLen <= 24, `${loc}: search placeholder too long (${audit.searchPlaceholderLen})`);
  }

  // 2. Interactive pointer drag resize between Title & Branch preserves Evidence/Started/Verdict widths & persists via Tauri IPC!
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor(`Boolean(document.querySelector('[data-col-resize="title-branch"]'))`);
  const beforeResize = await evaluate(`(() => ({
    title: Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width),
    branch: Math.round(document.querySelector(".col-header-branch").getBoundingClientRect().width),
    exhibits: Math.round(document.querySelector(".col-header-exhibits").getBoundingClientRect().width),
    started: Math.round(document.querySelector(".col-header-started").getBoundingClientRect().width),
    verdict: Math.round(document.querySelector(".col-header-verdict").getBoundingClientRect().width),
    role: document.querySelector('[data-col-resize="title-branch"]').getAttribute("role"),
    orientation: document.querySelector('[data-col-resize="title-branch"]').getAttribute("aria-orientation"),
    tabIndex: document.querySelector('[data-col-resize="title-branch"]').tabIndex,
  }))()`);
  assert.equal(beforeResize.role, "separator");
  assert.equal(beforeResize.orientation, "vertical");
  assert.equal(beforeResize.tabIndex, 0);

  await evaluate(`(() => {
    const h = document.querySelector('[data-col-resize="title-branch"]');
    const r = h.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    h.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y }));
    h.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: x - 80, clientY: y }));
    h.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, clientX: x - 80, clientY: y }));
  })()`);
  const afterDrag = await evaluate(`(() => ({
    title: Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width),
    branch: Math.round(document.querySelector(".col-header-branch").getBoundingClientRect().width),
    exhibits: Math.round(document.querySelector(".col-header-exhibits").getBoundingClientRect().width),
    started: Math.round(document.querySelector(".col-header-started").getBoundingClientRect().width),
    verdict: Math.round(document.querySelector(".col-header-verdict").getBoundingClientRect().width),
    resetVisible: !document.querySelector('[data-col-reset="true"]').hidden,
    saved: window.__colsState.runsTableColumns,
  }))()`);
  assert.ok(afterDrag.title <= beforeResize.title - 70, `title should shrink on left drag: ${JSON.stringify({ beforeResize, afterDrag })}`);
  assert.ok(afterDrag.branch >= beforeResize.branch + 70, `branch should grow on left drag: ${JSON.stringify({ beforeResize, afterDrag })}`);
  assert.equal(afterDrag.exhibits, beforeResize.exhibits, "exhibits width must stay preserved");
  assert.equal(afterDrag.started, beforeResize.started, "started width must stay preserved");
  assert.equal(afterDrag.verdict, beforeResize.verdict, "verdict width must stay preserved");
  assert.equal(afterDrag.resetVisible, true);
  assert.equal(afterDrag.saved.title, afterDrag.title);

  // 3. Keyboard resizing (ArrowRight -> widens title, Home -> resets defaults, ArrowLeft -> customizes again)
  await evaluate('document.querySelector(\'[data-col-resize="title-branch"]\').focus()');
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  const afterArrow = await evaluate('Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width)');
  assert.ok(afterArrow >= afterDrag.title + 12, `ArrowRight did not widen title: ${afterDrag.title} -> ${afterArrow}`);

  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  const afterHome = await evaluate(`(() => ({
    title: Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width),
    resetHidden: document.querySelector('[data-col-reset="true"]').hidden,
    saved: window.__colsState.runsTableColumns,
  }))()`);
  assert.equal(afterHome.title, beforeResize.title);
  assert.equal(afterHome.resetHidden, true);
  assert.equal(afterHome.saved, null);

  // Re-apply custom width with Shift+ArrowLeft, then test narrow (640x480) -> wide (1280x840) restore!
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, modifiers: 8 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, modifiers: 8 });
  const savedBeforeNarrow = await evaluate('window.__colsState.runsTableColumns');
  assert.ok(savedBeforeNarrow && savedBeforeNarrow.title < beforeResize.title);

  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 2, mobile: false });
  await waitFor('getComputedStyle(document.querySelector(".runs-table tbody")).display === "block"');
  assert.equal(await evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false, "640x480 narrow layout overflowed");

  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  await waitFor('getComputedStyle(document.querySelector(".runs-table tbody")).display === "table-row-group"');
  const restoredAfterWiden = await evaluate('Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width)');
  assert.equal(restoredAfterWiden, savedBeforeNarrow.title, "widening back from narrow must restore user's saved column widths");

  // 4. Selection mode ("기록 선택") stays completely intact with resized columns!
  await evaluate('document.querySelector(".run-cleanup-toggle").click()');
  await waitFor('!document.querySelector(".run-cleanup").hidden && document.querySelectorAll("tbody .run-select").length >= 2');
  assert.equal(await evaluate('document.documentElement.scrollWidth > document.documentElement.clientWidth'), false);
  await evaluate('document.querySelector(".run-cleanup-cancel").click()');
  await waitFor('document.querySelector(".run-cleanup").hidden');

  // 5. Simulate desktop restart on a BRAND-NEW loopback sidecar port (empty localStorage) -> restores exact saved column widths from desktop.json!
  savedDesktopState.runsTableColumns = savedBeforeNarrow;
  const secondServer = await startViewer(root);
  t.after(() => new Promise((resolve) => {
    secondServer.server.close(resolve);
    secondServer.server.closeAllConnections();
  }));
  assert.notEqual(new URL(secondServer.url).port, new URL(url).port);
  const s2 = await openClient(`${secondServer.url}?lang=ko`);
  const hydratedTitle = await s2.evaluate('Math.round(document.querySelector(".col-header-title").getBoundingClientRect().width)');
  assert.equal(hydratedTitle, savedBeforeNarrow.title, "desktop restart on new sidecar port must restore saved column widths");
});

test("Item #583: runs table final design renders App/Web outline icons, bottom legend, exact git branch SVG, middle ellipsis, branch popover copy without row navigation/selection, 2-line evidence, compact local timestamps, and WCAG AA contrast", {
  skip: !chromium,
  timeout: 45000,
}, async (t) => {
  const { root, runs, url } = await fixture(t);
  const nowYear = new Date().getFullYear();
  const priorYear = nowYear - 1;
  const appRunId = "40000000-0000-4000-8000-000000000581";
  const webFailRunId = "40000000-0000-4000-8000-000000000582";
  const priorWebRunId = "40000000-0000-4000-8000-000000000583";
  const exactBranchSvgPath = "M230,64a30,30,0,1,0-36,29.4V112a10,10,0,0,1-10,10H96a21.84,21.84,0,0,0-10,2.42v-31a30,30,0,1,0-12,0v69.2a30,30,0,1,0,12,0V144a10,10,0,0,1,10-10h88a22,22,0,0,0,22-22V93.4A30.05,30.05,0,0,0,230,64ZM62,64A18,18,0,1,1,80,82,18,18,0,0,1,62,64ZM98,192a18,18,0,1,1-18-18A18,18,0,0,1,98,192ZM200,82a18,18,0,1,1,18-18A18,18,0,0,1,200,82Z";
  const appBranch = "fix/ticket-use-hold-confirmation-add-warning-tab";
  const appWorktree = "/tmp/synthetic-workspace/worktrees/qa-worktree-for-multiple-mobile-targets-a";
  const webFailBranch = "feat/login-form-error-message-spacing";
  const priorBranch = "fix/payment-completion-layout-suffixxyz";
  const priorWorktree = "/tmp/synthetic-workspace/worktrees/qa-responsive-checkout-review";
  const currentIso = `${nowYear}-06-14T06:27:59.000Z`;
  const failIso = `${nowYear}-06-14T02:04:18.000Z`;
  const priorIso = `${priorYear}-12-13T00:10:02.000Z`;

  const makeSteps = (overrides) => overrides.map((extra, idx) => ({
    ...structuredClone(sample.steps[0]),
    id: `50000000-0000-4000-8000-0000000005${idx}${extra.result === "fail" ? "9" : "1"}`,
    order: idx + 1,
    ...extra,
  }));

  await mkdir(join(runs, appRunId), { recursive: true });
  await saveJson(join(runs, appRunId), "run.json", {
    ...structuredClone(sample),
    formatVersion: 2,
    id: appRunId,
    title: "Ticket hold warning modal display and close flow",
    platform: "flutter",
    createdAt: currentIso,
    endedAt: currentIso,
    verdict: "pass",
    git: { ...sample.git, branch: appBranch },
    project: { name: "synthetic-mobile-app", commonDir: "/tmp/synthetic-workspace/.git", worktree: appWorktree },
    steps: makeSteps([
      { device: "iPhone 16 Pro", os: "iOS 18.2", viewport: undefined, result: "pass" },
      { device: "Pixel 9", os: "Android 15", viewport: undefined, result: "pass" },
    ]),
    checks: sample.checks.slice(0, 2).map((c) => ({ ...c, result: "pass" })),
  });

  await mkdir(join(runs, webFailRunId), { recursive: true });
  await saveJson(join(runs, webFailRunId), "run.json", {
    ...structuredClone(sample),
    formatVersion: 1,
    id: webFailRunId,
    title: "Login form validation error spacing check",
    platform: "web",
    createdAt: failIso,
    endedAt: failIso,
    verdict: "fail",
    git: { ...sample.git, branch: webFailBranch },
    project: undefined,
    steps: makeSteps([
      { viewport: "375x667", result: "fail" },
      { viewport: "768x1024", result: "pass" },
      { viewport: "1440x900", result: "pass" },
    ]),
    checks: sample.checks.slice(0, 1).map((c) => ({ ...c, result: "fail" })),
  });

  await mkdir(join(runs, priorWebRunId), { recursive: true });
  await saveJson(join(runs, priorWebRunId), "run.json", {
    ...structuredClone(sample),
    formatVersion: 2,
    id: priorWebRunId,
    title: "Checkout confirmation receipt layout comparison",
    platform: "web",
    createdAt: priorIso,
    endedAt: priorIso,
    verdict: "pass",
    git: { ...sample.git, branch: priorBranch },
    project: { name: "synthetic-mobile-app", commonDir: "/tmp/synthetic-workspace/.git", worktree: priorWorktree },
    steps: [],
    checks: sample.checks.slice(0, 1).map((c) => ({ ...c, result: "pass" })),
  });

  const { send, evaluate, waitFor } = await connectChromium(t, root);
  await send("Page.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__copied = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { window.__copied.push(text); } },
      });
    })();`,
  });

  const expectedLocal = (iso, includeYear) => {
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, "0");
    const y = d.getFullYear();
    const mm = p(d.getMonth() + 1);
    const dd = p(d.getDate());
    const hh = p(d.getHours());
    const mi = p(d.getMinutes());
    const ss = p(d.getSeconds());
    return {
      text: includeYear ? `${p(y % 100)}/${mm}/${dd} ${hh}:${mi}` : `${mm}/${dd} ${hh}:${mi}`,
      precise: `${y}-${mm}-${dd} ${hh}:${mi}:${ss}`,
    };
  };

  // 1. Wide desktop (1280x840) audit across ko / en / ja
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  const localeExpectations = {
    ko: { appLabel: "앱 · Flutter", webLabel: "웹", appEv: ["4건", "기기 2대"], failEv: ["4건", "너비 3개"], oneEv: ["1건", null], copiedBtn: "완료", copiedStatus: "복사됨" },
    en: { appLabel: "App · Flutter", webLabel: "Web", appEv: ["4 items", "2 devices"], failEv: ["4 items", "3 widths"], oneEv: ["1 item", null], copiedBtn: "Copied", copiedStatus: "Copied" },
    ja: { appLabel: "アプリ · Flutter", webLabel: "Web", appEv: ["4件", "デバイス 2台"], failEv: ["4件", "表示幅 3種"], oneEv: ["1件", null], copiedBtn: "完了", copiedStatus: "コピーしました" },
  };

  for (const [loc, exp] of Object.entries(localeExpectations)) {
    await send("Page.navigate", { url: `${url}?lang=${loc}` });
    await waitFor(`document.documentElement.lang === "${loc}" && Boolean(document.querySelector('tbody tr[data-run-id="${appRunId}"]'))`);
    const audit = await evaluate(`(() => {
      const appRow = document.querySelector('tbody tr[data-run-id="${appRunId}"]');
      const failRow = document.querySelector('tbody tr[data-run-id="${webFailRunId}"]');
      const priorRow = document.querySelector('tbody tr[data-run-id="${priorWebRunId}"]');
      const tableBox = document.querySelector(".table-box").getBoundingClientRect();
      const legend = document.querySelector(".platform-legend");
      const legendRect = legend.getBoundingClientRect();
      const filtersRect = document.querySelector(".filters").getBoundingClientRect();
      const searchRect = document.querySelector(".search").getBoundingClientRect();
      const toggleRect = document.querySelector(".run-cleanup-toggle").getBoundingClientRect();
      const phoneRect = appRow.querySelector(".platform-glyph.phone").getBoundingClientRect();
      const browserRect = failRow.querySelector(".platform-glyph.browser").getBoundingClientRect();
      const branchSvg = appRow.querySelector(".branch-glyph");
      const branchLabel = appRow.querySelector(".branch-label");
      const wtLabel = appRow.querySelector(".worktree-label");
      const appTime = appRow.querySelector(".time-cell time");
      const priorTime = priorRow.querySelector(".time-cell time");
      const readEv = (row) => [
        row.querySelector(".exhibit-total")?.textContent ?? null,
        row.querySelector(".case-target-count")?.textContent ?? null,
      ];
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        tableHasTextPlatformBadge: Boolean(document.querySelector("table.runs-table .platform-badge")),
        tableHasExBar: Boolean(document.querySelector("table.runs-table .ex-bar")),
        legendInHeading: Boolean(document.querySelector(".case-list-heading .platform-legend")),
        legendBelowTable: legendRect.top >= tableBox.bottom - 0.5,
        legendRightAligned: legendRect.right <= tableBox.right + 0.5 && legendRect.left >= tableBox.left - 0.5,
        legendDisjointFilters: legendRect.top >= filtersRect.bottom && legendRect.top >= searchRect.bottom && legendRect.top >= toggleRect.bottom,
        phonePortrait: phoneRect.height > phoneRect.width,
        browserLandscape: browserRect.width > browserRect.height,
        appAria: appRow.querySelector(".run-platform").getAttribute("aria-label"),
        appTitle: appRow.querySelector(".run-platform").title,
        webAria: failRow.querySelector(".run-platform").getAttribute("aria-label"),
        webTitle: failRow.querySelector(".run-platform").title,
        svgViewBox: branchSvg.getAttribute("viewBox"),
        svgFill: branchSvg.getAttribute("fill"),
        svgPathD: branchSvg.querySelector("path")?.getAttribute("d"),
        wtHasSvg: Boolean(wtLabel.querySelector("svg")),
        wtAlignedWithBranch: Math.abs(wtLabel.getBoundingClientRect().left - branchLabel.getBoundingClientRect().left) <= 1.5,
        wtShortNameWithoutProjectPrefix: wtLabel.textContent === "qa-worktree-for-multiple-mobile-targets-a",
        branchHasMiddleEllipsisSpans: Boolean(branchLabel.querySelector(".name-start") && branchLabel.querySelector(".name-end")),
        branchStartEllipsisCss: getComputedStyle(branchLabel.querySelector(".name-start")).textOverflow,
        wtHasMiddleEllipsisSpans: Boolean(wtLabel.querySelector(".name-start") && wtLabel.querySelector(".name-end")),
        failRowHasWorktree: Boolean(failRow.querySelector(".worktree-label")),
        appEv: readEv(appRow),
        failEv: readEv(failRow),
        oneEv: readEv(priorRow),
        sameEvidenceColorPassFail: getComputedStyle(appRow.querySelector(".exhibit-total")).color === getComputedStyle(failRow.querySelector(".exhibit-total")).color,
        appTimeText: appTime.textContent,
        appDateTime: appTime.dateTime,
        appTimeTitle: appTime.title,
        priorTimeText: priorTime.textContent,
        priorDateTime: priorTime.dateTime,
        priorTimeTitle: priorTime.title,
        exhibitsColW: Math.round(document.querySelector(".col-header-exhibits").getBoundingClientRect().width),
        startedColW: Math.round(document.querySelector(".col-header-started").getBoundingClientRect().width),
        verdictColW: Math.round(document.querySelector(".col-header-verdict").getBoundingClientRect().width),
      };
    })()`);

    assert.equal(audit.overflowX, false, `${loc}: wide horizontal overflow`);
    assert.equal(audit.tableHasTextPlatformBadge, false, `${loc}: old platform-badge should not render in runs table`);
    assert.equal(audit.tableHasExBar, false, `${loc}: progress bar must be removed from runs table`);
    assert.equal(audit.legendInHeading, false, `${loc}: legend must be below list, not in heading`);
    assert.equal(audit.legendBelowTable, true, `${loc}: legend must sit below table-box`);
    assert.equal(audit.legendRightAligned, true, `${loc}: legend must align inside table right edge`);
    assert.equal(audit.legendDisjointFilters, true, `${loc}: legend must never overlap filters/search/select`);
    assert.equal(audit.phonePortrait, true, `${loc}: App icon must be portrait phone outline`);
    assert.equal(audit.browserLandscape, true, `${loc}: Web icon must be landscape browser outline`);
    assert.equal(audit.appAria, exp.appLabel);
    assert.equal(audit.appTitle, exp.appLabel);
    assert.equal(audit.webAria, exp.webLabel);
    assert.equal(audit.webTitle, exp.webLabel);
    assert.equal(audit.svgViewBox, "0 0 256 256");
    assert.equal(audit.svgFill, "currentColor");
    assert.equal(audit.svgPathD, exactBranchSvgPath);
    assert.equal(audit.wtHasSvg, false);
    assert.equal(audit.wtAlignedWithBranch, true, `${loc}: worktree left edge must align with branch text start`);
    assert.equal(audit.wtShortNameWithoutProjectPrefix, true, `${loc}: single-project + unassigned must show worktree basename without project prefix`);
    assert.equal(audit.branchHasMiddleEllipsisSpans, true);
    assert.equal(audit.branchStartEllipsisCss, "ellipsis");
    assert.equal(audit.wtHasMiddleEllipsisSpans, true);
    assert.equal(audit.failRowHasWorktree, false, `${loc}: worktree-less row must not render blank worktree line`);
    assert.deepEqual(audit.appEv, exp.appEv);
    assert.deepEqual(audit.failEv, exp.failEv);
    assert.deepEqual(audit.oneEv, exp.oneEv);
    assert.equal(audit.sameEvidenceColorPassFail, true, `${loc}: Evidence cell color must not vary by verdict`);
    const expCurr = expectedLocal(currentIso, false);
    const expPrior = expectedLocal(priorIso, true);
    assert.equal(audit.appTimeText, expCurr.text);
    assert.equal(audit.appDateTime, currentIso);
    assert.equal(audit.appTimeTitle, expCurr.precise);
    assert.equal(audit.priorTimeText, expPrior.text);
    assert.equal(audit.priorDateTime, priorIso);
    assert.equal(audit.priorTimeTitle, expPrior.precise);
    assert.doesNotMatch(audit.appTimeText, /JST|UTC|GMT|:\d{2}:\d{2}/);
    assert.ok(audit.exhibitsColW <= 116 && audit.startedColW <= 138 && audit.verdictColW <= 116,
      `${loc}: compact columns should reclaim width for Title & Branch (${JSON.stringify(audit)})`);
  }

  // 2. Branch/worktree `⋯` popover: inspect, copy full branch & worktree, unclipped, Escape restores focus, NEVER triggers row click or selection toggle!
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open'))`);
  await evaluate(`document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open').click()`);
  await waitFor('document.querySelector("#branch-metadata-popover").matches(":popover-open")');
  const popOpen = await evaluate(`(() => {
    const pop = document.querySelector("#branch-metadata-popover");
    const rect = pop.getBoundingClientRect();
    const btn = document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open');
    return {
      hash: location.hash,
      expanded: btn.getAttribute("aria-expanded"),
      branchCode: pop.querySelector('[data-field="branch"] code').textContent,
      wtHidden: pop.querySelector('[data-field="worktree"]').hidden,
      wtCode: pop.querySelector('[data-field="worktree"] code').textContent,
      withinViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight && rect.width >= 200,
    };
  })()`);
  assert.equal(popOpen.hash, "", "clicking ⋯ must never navigate to case detail");
  assert.equal(popOpen.expanded, "true");
  assert.equal(popOpen.branchCode, appBranch);
  assert.equal(popOpen.wtHidden, false);
  assert.equal(popOpen.wtCode, appWorktree);
  assert.equal(popOpen.withinViewport, true);

  await evaluate('document.querySelector(\'#branch-metadata-popover [data-field="branch"] .branch-meta-copy\').click()');
  await waitFor('document.querySelector(\'#branch-metadata-popover [data-field="branch"] .branch-meta-copy\').textContent === "완료"');
  await evaluate('document.querySelector(\'#branch-metadata-popover [data-field="worktree"] .branch-meta-copy\').click()');
  await waitFor('document.querySelector(\'#branch-metadata-popover [data-field="worktree"] .branch-meta-copy\').textContent === "완료"');
  assert.deepEqual(await evaluate("window.__copied"), [appBranch, appWorktree]);
  assert.equal(await evaluate("location.hash"), "");

  // WCAG AA contrast check in both Light & Dark themes (including open popover + table text + bottom legend)
  const contrastAudit = `(() => {
    const parseRgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
    const lum = ([r, g, b]) => [r, g, b].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (fg, bg) => {
      const l1 = lum(parseRgb(fg));
      const l2 = lum(parseRgb(bg));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const row = document.querySelector('tbody tr[data-run-id="${appRunId}"]');
    const surfaceBg = getComputedStyle(document.querySelector(".table-box")).backgroundColor;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const pop = document.querySelector("#branch-metadata-popover");
    const popBg = getComputedStyle(pop).backgroundColor;
    return {
      legend: ratio(getComputedStyle(document.querySelector(".platform-legend")).color, bodyBg),
      branch: ratio(getComputedStyle(row.querySelector(".branch-label")).color, surfaceBg),
      worktree: ratio(getComputedStyle(row.querySelector(".worktree-label")).color, surfaceBg),
      evTotal: ratio(getComputedStyle(row.querySelector(".exhibit-total")).color, surfaceBg),
      evSub: ratio(getComputedStyle(row.querySelector(".case-target-count")).color, surfaceBg),
      time: ratio(getComputedStyle(row.querySelector(".time-cell")).color, surfaceBg),
      popCode: ratio(getComputedStyle(pop.querySelector("code")).color, popBg),
      popLabel: ratio(getComputedStyle(pop.querySelector(".branch-meta-label")).color, popBg),
      popCopy: ratio(getComputedStyle(pop.querySelector(".branch-meta-copy")).color, popBg),
    };
  })()`;
  for (const theme of ["light", "dark"]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}"; document.getAnimations().forEach((a) => a.finish());`);
    const ratios = await evaluate(contrastAudit);
    for (const [key, val] of Object.entries(ratios)) {
      assert.ok(val >= 4.5, `${theme} ${key} contrast ${val.toFixed(2)} < 4.5`);
    }
  }

  // Escape closes popover and restores focus to triggering ⋯ button
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor('!document.querySelector("#branch-metadata-popover").matches(":popover-open")');
  assert.deepEqual(await evaluate(`({
    expanded: document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open').getAttribute("aria-expanded"),
    focusRestored: document.activeElement === document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open'),
  })`), { expanded: "false", focusRestored: true });

  // Worktree-less row popover hides worktree field cleanly
  await evaluate(`document.querySelector('tbody tr[data-run-id="${webFailRunId}"] .branch-open').click()`);
  await waitFor('document.querySelector("#branch-metadata-popover").matches(":popover-open")');
  assert.deepEqual(await evaluate(`({
    branch: document.querySelector('#branch-metadata-popover [data-field="branch"] code').textContent,
    wtHidden: document.querySelector('#branch-metadata-popover [data-field="worktree"]').hidden,
  })`), { branch: webFailBranch, wtHidden: true });
  await evaluate('document.querySelector("#branch-metadata-popover .branch-meta-close").click()');
  await waitFor('!document.querySelector("#branch-metadata-popover").matches(":popover-open")');

  // Selection mode ("기록 선택"): clicking ⋯ opens popover without toggling checkbox!
  await evaluate('document.querySelector(".run-cleanup-toggle").click()');
  await waitFor('!document.querySelector(".run-cleanup").hidden');
  await evaluate(`document.querySelector('tbody tr[data-run-id="${appRunId}"] .branch-open').click()`);
  await waitFor('document.querySelector("#branch-metadata-popover").matches(":popover-open")');
  assert.equal(await evaluate(`document.querySelector('tbody tr[data-run-id="${appRunId}"] .run-select').checked`), false);
  await evaluate('document.querySelector("#branch-metadata-popover .branch-meta-close").click()');
  await waitFor('!document.querySelector("#branch-metadata-popover").matches(":popover-open")');
  await evaluate('document.querySelector(".run-cleanup-cancel").click()');
  await waitFor('document.querySelector(".run-cleanup").hidden');

  // Empty search hides the legend together with the table!
  await evaluate('(() => { const s = document.querySelector(".search"); s.value = "zz-no-such-run-583"; s.dispatchEvent(new Event("input")); })()');
  await waitFor('document.querySelector("table.runs-table").hidden');
  assert.equal(await evaluate('document.querySelector(".platform-legend").hidden'), true);
  await evaluate('(() => { const s = document.querySelector(".search"); s.value = ""; s.dispatchEvent(new Event("input")); })()');
  await waitFor('!document.querySelector("table.runs-table").hidden');
  assert.equal(await evaluate('document.querySelector(".platform-legend").hidden'), false);

  // 2b. Desktop minimum branch width (1280px & 830px): middle-ellipsis tail (-suffixxyz / -targets-a) stays unclipped inside label!
  for (const w of [1280, 830]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: 840, deviceScaleFactor: 2, mobile: false });
    await waitFor('getComputedStyle(document.querySelector(".runs-table tbody")).display === "table-row-group"');
    await evaluate('document.querySelector(\'[data-col-resize="title-branch"]\').focus()');
    for (let step = 0; step < 12; step++) {
      const atMax = await evaluate(`(() => {
        const sep = document.querySelector('[data-col-resize="title-branch"]');
        return Number(sep.getAttribute("aria-valuenow")) >= Number(sep.getAttribute("aria-valuemax"));
      })()`);
      if (atMax) break;
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: 8 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, modifiers: 8 });
    }
    const minBranchAudit = await evaluate(`(() => {
      const checkLabel = (el) => {
        const labelRect = el.getBoundingClientRect();
        const start = el.querySelector(".name-start");
        const end = el.querySelector(".name-end");
        const startRect = start.getBoundingClientRect();
        const endRect = end.getBoundingClientRect();
        return {
          endText: end.textContent,
          endInsideRight: endRect.right <= labelRect.right + 0.5,
          endUnclipped: end.scrollWidth <= end.clientWidth + 0.5,
          startVisible: startRect.width > 12,
        };
      };
      const priorRow = document.querySelector('tbody tr[data-run-id="${priorWebRunId}"]');
      const appRow = document.querySelector('tbody tr[data-run-id="${appRunId}"]');
      const sep = document.querySelector('[data-col-resize="title-branch"]');
      return {
        atMax: Number(sep.getAttribute("aria-valuenow")) === Number(sep.getAttribute("aria-valuemax")),
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        branchTail: checkLabel(priorRow.querySelector(".branch-label")),
        wtTail: checkLabel(appRow.querySelector(".worktree-label")),
      };
    })()`);
    assert.deepEqual(minBranchAudit, {
      atMax: true,
      overflowX: false,
      branchTail: { endText: "-suffixxyz", endInsideRight: true, endUnclipped: true, startVisible: true },
      wtTail: { endText: "-targets-a", endInsideRight: true, endUnclipped: true, startVisible: true },
    }, `desktop min branch tail check failed at ${w}px: ${JSON.stringify(minBranchAudit)}`);
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
  }

  // 2c. Auto-refresh project-count transitions (1+unassigned -> 2+unassigned -> 1+unassigned) refresh cached row worktree prefix!
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  const secondProjectRunId = "40000000-0000-4000-8000-000000000584";
  const secondWorktree = "/tmp/second-workspace/worktrees/beta-feature-tree";
  await mkdir(join(runs, secondProjectRunId), { recursive: true });
  await saveJson(join(runs, secondProjectRunId), "run.json", {
    ...structuredClone(sample),
    formatVersion: 2,
    id: secondProjectRunId,
    title: "Second project auto-refresh prefix check",
    platform: "web",
    createdAt: currentIso,
    endedAt: currentIso,
    verdict: "pass",
    git: { ...sample.git, branch: "feat/second-project-refresh" },
    project: { name: "second-mobile-app", commonDir: "/tmp/second-workspace/.git", worktree: secondWorktree },
    steps: [],
    checks: sample.checks.slice(0, 1).map((c) => ({ ...c, result: "pass" })),
  });
  await waitFor(`document.querySelector('tbody tr[data-run-id="${appRunId}"] .worktree-label')?.textContent === "synthetic-mobile-app · qa-worktree-for-multiple-mobile-targets-a"`, 8000);
  const twoProjectsState = await evaluate(`({
    appWt: document.querySelector('tbody tr[data-run-id="${appRunId}"] .worktree-label')?.textContent,
    appWtTitle: document.querySelector('tbody tr[data-run-id="${appRunId}"] .worktree-label')?.title,
    secondWt: document.querySelector('tbody tr[data-run-id="${secondProjectRunId}"] .worktree-label')?.textContent,
  })`);
  assert.deepEqual(twoProjectsState, {
    appWt: "synthetic-mobile-app · qa-worktree-for-multiple-mobile-targets-a",
    appWtTitle: `synthetic-mobile-app · ${appWorktree}`,
    secondWt: "second-mobile-app · beta-feature-tree",
  });

  await rm(join(runs, secondProjectRunId), { recursive: true, force: true });
  await waitFor(`!document.querySelector('tbody tr[data-run-id="${secondProjectRunId}"]') && document.querySelector('tbody tr[data-run-id="${appRunId}"] .worktree-label')?.textContent === "qa-worktree-for-multiple-mobile-targets-a"`, 8000);
  assert.equal(
    await evaluate(`document.querySelector('tbody tr[data-run-id="${appRunId}"] .worktree-label')?.title`),
    appWorktree,
  );

  // 3. Narrow windows (640x480 and 390x530): compact timestamp visible, legend below list, zero overflow!
  for (const [w, h] of [[640, 480], [390, 530]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: w < 500 });
    await waitFor('getComputedStyle(document.querySelector(".runs-table tbody")).display === "block"');
    const narrow = await evaluate(`(() => {
      const appRow = document.querySelector('tbody tr[data-run-id="${appRunId}"]');
      const timeRect = appRow.querySelector(".time-cell time").getBoundingClientRect();
      const tableBox = document.querySelector(".table-box").getBoundingClientRect();
      const legendRect = document.querySelector(".platform-legend").getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        timeVisible: timeRect.width > 40 && timeRect.height > 10,
        legendBelowTable: legendRect.top >= tableBox.bottom - 0.5,
        legendFitsWidth: legendRect.right <= document.documentElement.clientWidth + 0.5 && legendRect.left >= 0,
      };
    })()`);
    assert.deepEqual(narrow, { overflowX: false, timeVisible: true, legendBelowTable: true, legendFitsWidth: true },
      `narrow check failed at ${w}x${h}: ${JSON.stringify(narrow)}`);
  }

  // 4. Case detail view preserves platform-badge and original full timestamp format unchanged!
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false });
  await evaluate(`location.hash = "#case/${appRunId}"`);
  await waitFor('Boolean(document.querySelector(".case-header .platform-badge"))');
  const detailCheck = await evaluate(`({
    hasBadge: Boolean(document.querySelector(".case-header .platform-badge.app")),
    badgeText: document.querySelector(".case-header .platform-badge").textContent,
    startedText: document.querySelector(".meta time").textContent,
    startedTitle: document.querySelector(".meta time").title,
  })`);
  assert.equal(detailCheck.hasBadge, true);
  assert.equal(detailCheck.badgeText, "앱 · Flutter");
  assert.match(detailCheck.startedText, /UTC/);
  assert.equal(detailCheck.startedTitle, currentIso);
});

test("Item #585: truly empty case list restores centered card UI (mascot, friendly heading, first-record guidance, no speech bubble/link/command) with theme tokens and keeps filter/search/project 0-match distinct", {
  skip: !chromium,
  timeout: 30000,
}, async (t) => {
  const { execFileSync } = require("node:child_process");
  const baseDir = await mkdtemp(join(tmpdir(), "alibai-empty-mascot-"));
  const dataDir = join(baseDir, "data");
  const configDir = join(baseDir, "config");
  const runsDir = join(dataDir, "runs");
  const prevData = process.env.ALIBAI_DATA_DIR;
  const prevConfig = process.env.ALIBAI_CONFIG_DIR;
  process.env.ALIBAI_DATA_DIR = dataDir;
  process.env.ALIBAI_CONFIG_DIR = configDir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ALIBAI_DATA_DIR;
    else process.env.ALIBAI_DATA_DIR = prevData;
    if (prevConfig === undefined) delete process.env.ALIBAI_CONFIG_DIR;
    else process.env.ALIBAI_CONFIG_DIR = prevConfig;
    return rm(baseDir, { recursive: true, force: true });
  });
  await mkdir(runsDir, { recursive: true });

  const { server, url } = await startViewer(baseDir);
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const { send, evaluate, waitFor } = await connectChromium(t, baseDir);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor('document.querySelector(".empty-state") && !document.querySelector(".empty-state").hidden');

  const wide = await evaluate(`(() => {
    const app = document.querySelector("#app");
    const header = document.querySelector(".case-list-heading").getBoundingClientRect();
    const empty = document.querySelector(".empty-state");
    const emptyRect = empty.getBoundingClientRect();
    const emptyStyle = getComputedStyle(empty);
    const mascot = empty.querySelector(".empty-mascot");
    const mascotRect = mascot.getBoundingClientRect();
    const heading = empty.querySelector("h2");
    const headingRect = heading.getBoundingClientRect();
    const guidance = empty.querySelector("p");
    const guidanceRect = guidance.getBoundingClientRect();
    const svg = mascot.querySelector("svg");
    const childOrder = [...empty.children].map((node) => node.className || node.tagName.toLowerCase());
    return {
      isEmptyList: app.classList.contains("is-empty-list"),
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      mascotW: Math.round(mascotRect.width),
      mascotH: Math.round(mascotRect.height),
      svgViewBox: svg.getAttribute("viewBox"),
      svgAriaHidden: svg.getAttribute("aria-hidden"),
      animations: svg.getAnimations({ subtree: true }).length,
      centeredX: Math.abs((emptyRect.left + emptyRect.width / 2) - window.innerWidth / 2) <= 2,
      belowHeading: emptyRect.top > header.bottom + 20,
      cardWidth: Math.round(emptyRect.width),
      cardPadding: [emptyStyle.paddingTop, emptyStyle.paddingRight, emptyStyle.paddingBottom, emptyStyle.paddingLeft].join(" "),
      cardRadius: emptyStyle.borderRadius,
      hasSpeechBubble: Boolean(empty.querySelector(".empty-speech")),
      childOrder,
      mascotAboveHeading: mascotRect.bottom <= headingRect.top + 1,
      headingAboveGuidance: headingRect.bottom <= guidanceRect.top + 1,
      headingText: heading.textContent,
      guidanceText: guidance.textContent,
      hasLink: Boolean(empty.querySelector("a")),
      hasCommand: Boolean(empty.querySelector("pre, code")),
      controlsHidden: document.querySelector(".filters").hidden,
      legendHidden: document.querySelector(".platform-legend").hidden,
      statusHidden: document.querySelector("p.empty").hidden,
    };
  })()`);
  assert.deepEqual(wide, {
    isEmptyList: true,
    overflowX: false,
    mascotW: 128,
    mascotH: 128,
    svgViewBox: "0 0 160 160",
    svgAriaHidden: "true",
    animations: 0,
    centeredX: true,
    belowHeading: true,
    cardWidth: 440,
    cardPadding: "40px 32px 32px 32px",
    cardRadius: "16px",
    hasSpeechBubble: false,
    childOrder: ["empty-mascot", "h2", "p"],
    mascotAboveHeading: true,
    headingAboveGuidance: true,
    headingText: "아직 사건이 없어요",
    guidanceText: "Git 작업 트리에서 사건 기록을 시작하세요.",
    hasLink: false,
    hasCommand: false,
    controlsHidden: true,
    legendHidden: true,
    statusHidden: true,
  });

  // Check localized friendly headings and reused first-record guidance across en / ja / ko
  for (const [loc, expectedHeading, expectedGuidance] of [
    ["en", "No cases yet", "Start a case from your Git working tree."],
    ["ja", "まだ事件はありません", "Git の作業ツリーで事件の記録を開始してください。"],
    ["ko", "아직 사건이 없어요", "Git 작업 트리에서 사건 기록을 시작하세요."],
  ]) {
    await send("Page.navigate", { url: `${url}?lang=${loc}` });
    await waitFor(`document.documentElement.lang === "${loc}" && document.querySelector(".empty-state h2")?.textContent === ${JSON.stringify(expectedHeading)}`);
    assert.deepEqual(await evaluate(`({
      heading: document.querySelector(".empty-state h2")?.textContent,
      guidance: document.querySelector(".empty-state p")?.textContent,
      hasSpeech: Boolean(document.querySelector(".empty-speech")),
      hasLink: Boolean(document.querySelector(".empty-state a")),
      hasCommand: Boolean(document.querySelector(".empty-state pre, .empty-state code")),
    })`), {
      heading: expectedHeading,
      guidance: expectedGuidance,
      hasSpeech: false,
      hasLink: false,
      hasCommand: false,
    });
  }

  // Check Light & Dark theme card styling, mascot tokens, CSP-safe computed SVG fills, & WCAG AA contrast
  for (const [theme, expectedBg, expectedHasShadow, expectedPaper, expectedBodyFill, expectedPaperFill] of [
    ["light", "rgb(255, 255, 255)", true, "#FFF0D6", "rgb(224, 88, 46)", "rgb(255, 240, 214)"],
    ["dark", "rgb(28, 28, 30)", false, "#F1E2C8", "rgb(242, 117, 75)", "rgb(241, 226, 200)"],
  ]) {
    await evaluate(`document.documentElement.dataset.theme = "${theme}";`);
    const themeCheck = await evaluate(`(() => {
      const parseRgb = (value) => value.match(/[\\d.]+/g).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      }).reduce((acc, v, i) => acc + v * [0.2126, 0.7152, 0.0722][i], 0);
      const ratio = (fg, bg) => {
        const l1 = lum(parseRgb(fg));
        const l2 = lum(parseRgb(bg));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const empty = document.querySelector(".empty-state");
      const emptyStyle = getComputedStyle(empty);
      const cardBg = emptyStyle.backgroundColor;
      return {
        cardBg,
        cardRadius: emptyStyle.borderRadius,
        hasShadow: emptyStyle.boxShadow !== "none",
        paper: getComputedStyle(document.documentElement).getPropertyValue("--al-mascot-paper").trim().toUpperCase(),
        bodyFill: getComputedStyle(empty.querySelector(".al-mascot-body")).fill,
        paperFill: getComputedStyle(empty.querySelector(".al-mascot-paper")).fill,
        headingContrast: ratio(getComputedStyle(empty.querySelector("h2")).color, cardBg),
        guidanceContrast: ratio(getComputedStyle(empty.querySelector("p")).color, cardBg),
      };
    })()`);
    assert.equal(themeCheck.cardBg, expectedBg);
    assert.equal(themeCheck.cardRadius, "16px");
    assert.equal(themeCheck.hasShadow, expectedHasShadow);
    assert.equal(themeCheck.paper, expectedPaper);
    assert.equal(themeCheck.bodyFill, expectedBodyFill, `${theme} mascot body fill must render under CSP`);
    assert.equal(themeCheck.paperFill, expectedPaperFill, `${theme} mascot folder fill must render under CSP`);
    assert.ok(themeCheck.headingContrast >= 4.5, `${theme} card heading contrast ${themeCheck.headingContrast}`);
    assert.ok(themeCheck.guidanceContrast >= 4.5, `${theme} card guidance contrast ${themeCheck.guidanceContrast}`);
  }

  // Narrow viewport (390x700): 96px mascot inside centered card, mascot -> heading -> guidance, zero overflow
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 700, deviceScaleFactor: 2, mobile: true });
  const narrow = await evaluate(`(() => {
    const empty = document.querySelector(".empty-state");
    const emptyRect = empty.getBoundingClientRect();
    const emptyStyle = getComputedStyle(empty);
    const mascotRect = empty.querySelector(".empty-mascot").getBoundingClientRect();
    const headingRect = empty.querySelector("h2").getBoundingClientRect();
    const guidanceRect = empty.querySelector("p").getBoundingClientRect();
    return {
      overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      mascotW: Math.round(mascotRect.width),
      mascotH: Math.round(mascotRect.height),
      centeredX: Math.abs((emptyRect.left + emptyRect.width / 2) - window.innerWidth / 2) <= 2,
      cardPadding: [emptyStyle.paddingTop, emptyStyle.paddingRight, emptyStyle.paddingBottom, emptyStyle.paddingLeft].join(" "),
      mascotAboveHeading: mascotRect.bottom <= headingRect.top + 1,
      headingAboveGuidance: headingRect.bottom <= guidanceRect.top + 1,
      hasSpeechBubble: Boolean(empty.querySelector(".empty-speech")),
      hasLink: Boolean(empty.querySelector("a")),
      hasCommand: Boolean(empty.querySelector("pre, code")),
    };
  })()`);
  assert.deepEqual(narrow, {
    overflowX: false,
    mascotW: 96,
    mascotH: 96,
    centeredX: true,
    cardPadding: "28px 20px 24px 20px",
    mascotAboveHeading: true,
    headingAboveGuidance: true,
    hasSpeechBubble: false,
    hasLink: false,
    hasCommand: false,
  });

  // Navigating to Targets clears is-empty-list
  await evaluate('location.hash = "#targets/app"');
  await waitFor('!document.querySelector("#app").classList.contains("is-empty-list")');

  // Add a passing run -> now search 0-match & verdict filter 0-match show p.empty ("noMatchingCases") and NEVER show .empty-state mascot!
  const passRunId = "60000000-0000-4000-8000-000000000585";
  await mkdir(join(runsDir, passRunId), { recursive: true });
  await saveJson(join(runsDir, passRunId), "run.json", {
    ...structuredClone(sample),
    id: passRunId,
    verdict: "pass",
    checks: sample.checks.slice(0, 1).map((c) => ({ ...c, result: "pass" })),
    steps: sample.steps.slice(0, 1).map((s) => ({ ...s, result: "pass" })),
  });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 840, deviceScaleFactor: 2, mobile: false });
  await send("Page.navigate", { url: `${url}?lang=ko` });
  await waitFor(`Boolean(document.querySelector('tbody tr[data-run-id="${passRunId}"]'))`);
  assert.equal(await evaluate('document.querySelector(".empty-state").hidden'), true);

  // Search 0-match
  await evaluate('(() => { const s = document.querySelector(".search"); s.value = "no-such-case-585"; s.dispatchEvent(new Event("input")); })()');
  await waitFor('!document.querySelector("p.empty").hidden');
  assert.deepEqual(await evaluate(`({
    emptyHidden: document.querySelector(".empty-state").hidden,
    isEmptyList: document.querySelector("#app").classList.contains("is-empty-list"),
    statusText: document.querySelector("p.empty").textContent,
    legendHidden: document.querySelector(".platform-legend").hidden,
  })`), {
    emptyHidden: true,
    isEmptyList: false,
    statusText: "조건에 맞는 사건이 없습니다.",
    legendHidden: true,
  });

  // Verdict filter 0-match (Failed = 0)
  await evaluate('(() => { const s = document.querySelector(".search"); s.value = ""; s.dispatchEvent(new Event("input")); document.querySelectorAll(".filters .chip")[1].click(); })()');
  await waitFor('!document.querySelector("p.empty").hidden');
  assert.deepEqual(await evaluate(`({
    emptyHidden: document.querySelector(".empty-state").hidden,
    isEmptyList: document.querySelector("#app").classList.contains("is-empty-list"),
    statusText: document.querySelector("p.empty").textContent,
  })`), {
    emptyHidden: true,
    isEmptyList: false,
    statusText: "조건에 맞는 사건이 없습니다.",
  });

  // Project scope 0-match (current Git repo has 0 runs while another stored run exists): keeps .empty-state hidden and shows p.empty
  const emptyRepo = join(baseDir, "empty-project-585");
  await mkdir(emptyRepo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: emptyRepo, encoding: "utf8" });
  const { server: projectServer, url: projectUrl } = await startViewer(emptyRepo);
  t.after(() => new Promise((resolve) => {
    projectServer.close(resolve);
    projectServer.closeAllConnections();
  }));
  await send("Page.navigate", { url: `${projectUrl}?lang=ko` });
  await waitFor('document.querySelector("p.empty") && !document.querySelector("p.empty").hidden');
  assert.deepEqual(await evaluate(`({
    emptyHidden: document.querySelector(".empty-state").hidden,
    isEmptyList: document.querySelector("#app").classList.contains("is-empty-list"),
    statusText: document.querySelector("p.empty").textContent,
    controlsHidden: document.querySelector(".filters").hidden,
  })`), {
    emptyHidden: true,
    isEmptyList: false,
    statusText: "조건에 맞는 사건이 없습니다.",
    controlsHidden: true,
  });
});
