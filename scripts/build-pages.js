const { lstat, mkdir, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { dirname, join } = require("node:path");
const { assertRun, parseJson, runId } = require("../dist/report");

const examples = [
  "examples/cart-rounding",
  "examples/kanjiyomi-design-refresh",
  "examples/workshop-booking",
  "examples/offline-favorite-routes",
  "examples/warehouse-shipping-fee",
];
const assets = [
  "index.html", "favicon.svg", "tokens.css", "viewer.css", "messages.js", "evidence.js", "devices.js", "targets.js", "grouped-view.js", "viewer.js",
  "fonts/OFL.txt",
  ...["Sans-Regular", "Sans-SemiBold", "SansCondensed-Bold", "Mono-Regular", "Mono-SemiBold", "Mono-Bold"]
    .map((font) => `fonts/IBMPlex${font}-Latin1.woff2`),
];

function assertDemoComments(comments, run, source) {
  const exhibits = new Set([...run.steps, ...run.checks].map(({ id }) => id));
  const ids = new Set();
  const validText = (text) => typeof text === "string" && text.trim() && text.length <= 4000;
  if (!comments || typeof comments !== "object" || Array.isArray(comments)) {
    throw new Error(`Expected threads by exhibit ID in ${source}`);
  }
  for (const [exhibit, thread] of Object.entries(comments)) {
    if (!exhibits.has(exhibit) || !Array.isArray(thread) || !thread.length) {
      throw new Error(`Invalid comment thread for exhibit ${exhibit} in ${source}`);
    }
    for (const comment of thread) {
      const { id, createdAt, text, translations } = comment ?? {};
      if (typeof id !== "string" || id.length !== 36 || !runId.test(id) || ids.has(id) ||
          typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
          !validText(text) || !translations || Object.keys(translations).length !== 2 ||
          !validText(translations.ko) || !validText(translations.ja)) {
        throw new Error(`Invalid localized comment for exhibit ${exhibit} in ${source}`);
      }
      ids.add(id);
    }
  }
}

async function buildPages(directory) {
  const root = await realpath(directory);
  const output = join(root, "_site");
  async function readSource(name) {
    const path = join(root, name);
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) {
      throw new Error(`Expected a regular source file without symlinks: ${name}`);
    }
    return readFile(path);
  }

  const files = new Map();
  for (const name of assets) files.set(name, await readSource(`viewer/${name}`));
  files.set("devices.json", await readSource("viewer/demo-devices.json"));
  for (const name of ["device-state.js", "grouped-evidence.js"]) {
    files.set(name, await readFile(join(__dirname, "../dist/browser", name)));
  }
  const runs = [];
  const comments = {};
  for (const example of examples) {
    const report = `${example}/run.json`;
    const run = parseJson((await readSource(report)).toString("utf8"), report);
    assertRun(run, report);
    runs.push(run);
    const sidecar = `${example}/comments.json`;
    const seeds = parseJson((await readSource(sidecar)).toString("utf8"), sidecar);
    assertDemoComments(seeds, run, sidecar);
    comments[run.id] = seeds;
    for (const name of new Set(run.steps.flatMap(({ before, after }) => [before, after]).filter(Boolean))) {
      if (!/\.(png|webp)$/.test(name)) throw new Error(`Expected a PNG or WebP demo screenshot: ${name}`);
      files.set(`screenshots/${run.id}/${name.split("/")[1]}`, await readSource(`${example}/${name}`));
    }
  }
  const index = files.get("index.html").toString("utf8");
  const staticIndex = index.replace('<html lang="en">', '<html lang="en" data-runs-url="./runs.json">');
  if (staticIndex === index) throw new Error('Expected <html lang="en"> in viewer/index.html');
  files.set("index.html", staticIndex);
  files.set("runs.json", JSON.stringify({ project: "alibai demo", runs, comments, invalidRuns: [] }, null, 2) + "\n");

  await rm(output, { recursive: true, force: true });
  for (const [name, content] of files) {
    const path = join(output, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  return output;
}

module.exports = { buildPages };

if (require.main === module) {
  buildPages(join(__dirname, "..")).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
