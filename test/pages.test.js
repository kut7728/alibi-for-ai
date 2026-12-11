const assert = require("node:assert/strict");
const { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join, relative } = require("node:path");
const { test } = require("node:test");
const { buildPages } = require("../scripts/build-pages");
const run = require("../examples/cart-rounding/run.json");
const ios = require("../examples/kanjiyomi-design-refresh/run.json");
const booking = require("../examples/workshop-booking/run.json");
const routes = require("../examples/offline-favorite-routes/run.json");
const shipping = require("../examples/warehouse-shipping-fee/run.json");
const capture = require("../examples/studio-times-capture/run.json");
const mobileIos = require("../examples/studio-times-mobile/ios/run.json");
const mobileAndroid = require("../examples/studio-times-mobile/android/run.json");
const { stepScreenshots } = require("../dist/report");
const exampleNames = ["cart-rounding", "kanjiyomi-design-refresh", "workshop-booking", "offline-favorite-routes", "warehouse-shipping-fee",
  "studio-times-capture", "studio-times-mobile/ios", "studio-times-mobile/android"];

test("Pages builds the public run and only its referenced evidence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  for (const path of [".alibai", "_site"]) await mkdir(join(root, path));
  for (const name of [".alibai/private.json", "_site/stale.png", "examples/cart-rounding/screenshots/unreferenced.png", "viewer/extra.js"]) {
    await writeFile(join(root, name), "excluded");
  }

  const output = await buildPages(root);
  const html = await readFile(join(output, "index.html"), "utf8");
  assert.match(html, /data-runs-url="\.\/runs\.json"/);
  assert.match(html, /<script src="\.\/evidence.js" defer>/);
  assert.match(html, /<link rel="icon" href="\.\/favicon\.ico" sizes="48x48">/);
  assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\.\/favicon\.svg">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="32x32" href="\.\/favicon-32x32\.png">/);
  assert.match(html, /<link rel="icon" type="image\/png" sizes="16x16" href="\.\/favicon-16x16\.png">/);
  assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\.\/apple-touch-icon\.png">/);
  for (const brandAsset of [
    "favicon.ico", "favicon.svg", "favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon.png", "symbol.svg",
    "agent-claude.png", "agent-codex.png", "agent-cursor.svg", "agent-antigravity.svg",
  ]) {
    assert.deepEqual(await readFile(join(output, brandAsset)), await readFile(join(root, "viewer", brandAsset)), brandAsset);
  }
  const data = JSON.parse(await readFile(join(output, "runs.json"), "utf8"));
  const runs = [run, ios, booking, routes, shipping, capture, mobileIos, mobileAndroid];
  const comments = Object.fromEntries(runs.map(({ id }, i) => [id, require(`../examples/${exampleNames[i]}/comments.json`)]));
  const runTranslations = Object.fromEntries(runs.map(({ id }, i) => [id, require(`../examples/${exampleNames[i]}/translations.json`)]));
  assert.deepEqual(data, { project: "alibai demo", runs, runTranslations, comments, invalidRuns: [] });
  const forbiddenCopy = /base build|final build|기준 빌드|최종 빌드|ベースビルド|基準ビルド|最終ビルド/i;
  for (const example of runs) {
    const originalLocale = [run, capture, mobileIos, mobileAndroid].includes(example) ? "en" : "ko";
    for (const text of [example.title, example.summary, ...example.steps.flatMap(({ action, note }) => [action, note])].filter(Boolean)) {
      const translations = data.runTranslations[example.id][text];
      for (const locale of ["en", "ko", "ja"]) {
        const copy = locale === originalLocale ? text : translations[locale];
        assert.ok(copy.trim());
        assert.doesNotMatch(copy, forbiddenCopy);
        if (locale !== "ko") assert.doesNotMatch(copy, /\p{Script=Hangul}/u);
      }
    }
  }
  for (const threads of Object.values(comments)) {
    const count = Object.values(threads).flat().length;
    assert.ok(count >= 2 && count <= 3);
    for (const comment of Object.values(threads).flat()) {
      for (const copy of [comment.text, comment.translations.ko, comment.translations.ja]) {
        assert.doesNotMatch(copy, forbiddenCopy);
      }
    }
  }
  const demo = JSON.parse(await readFile(join(output, "devices.json"), "utf8"));
  assert.deepEqual(demo.discovery.targets.filter(({ width }) => width).map(({ width }) => width), [375, 768, 1440]);
  assert.deepEqual(demo.config.defaultPresets, { app: "Phone baseline", web: "Responsive web" });
  assert.match(await readFile(join(output, "device-state.js"), "utf8"), /export function deviceState/);
  assert.match(await readFile(join(output, "grouped-evidence.js"), "utf8"), /export function groupEvidence/);
  assert.equal(run.steps.length, 6);
  assert.ok(run.steps.every(({ before, after }) => before && after));
  assert.deepEqual(run.steps.filter(({ result }) => result === "fail").map(({ formFactor, viewport }) => [formFactor, viewport]),
    [["small-phone", "375x667"]]);
  assert.deepEqual(run.checks.map(({ result }) => result), ["pass", "fail", "info", "pass"]);
  const existing = ["phone", "desktop"].flatMap((target) => ["before", "after", "cart", "coupon"].map((state) =>
    join("screenshots", run.id, `${target}-${state}.webp`)))
    .concat(ios.steps.flatMap(({ before, after }) => [before, after]).map((name) => join("screenshots", ios.id, name.split("/")[1])));
  assert.equal(existing.length, 8 + 28);
  const expected = existing.concat([booking, routes, shipping, capture, mobileIos, mobileAndroid].flatMap(({ id, steps }) =>
    steps.flatMap(stepScreenshots).map((name) => join("screenshots", id, name.split("/")[1]))));
  assert.ok(capture.steps[0].design.image && capture.steps[0].capture.final && capture.steps[0].after);
  assert.equal(capture.steps[0].design.frameUrl, undefined);
  assert.ok(capture.steps[2].reference && !capture.steps[2].capture);
  assert.notEqual(mobileIos.git.baseSha, mobileAndroid.git.baseSha);
  assert.notEqual(mobileIos.git.headSha, mobileAndroid.git.headSha);
  for (const [mobile, platform] of [[mobileIos, "ios"], [mobileAndroid, "android"]]) {
    assert.ok(mobile.steps.every(({ capture }) => capture.targetId === `studio-times-${platform}-demo`));
    const [initial, booking] = mobile.steps;
    assert.ok(booking.capture.base && booking.capture.final && booking.after && booking.design.image);
    assert.equal(booking.design.frameUrl, undefined);
    assert.equal(booking.capture.base.sessionId, initial.capture.base.sessionId);
    assert.equal(booking.capture.final.sessionId, initial.capture.final.sessionId);
    assert.notEqual(booking.capture.base.sessionId, booking.capture.final.sessionId);
    const image = await readFile(join(output, "screenshots", mobile.id, "design.png"));
    assert.deepEqual(image, await readFile(join(output, "screenshots", capture.id, capture.steps[0].design.image.split("/")[1])));
  }
  assert.ok(mobileIos.steps[2].after && !mobileIos.steps[2].before);
  const outputFiles = (await readdir(output, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => relative(output, join(entry.parentPath, entry.name)));
  assert.deepEqual(outputFiles.filter((name) => name.startsWith("screenshots")).sort(), expected.sort());
  assert.equal(outputFiles.length, 25 + expected.length);

  const sidecar = join(root, "examples/workshop-booking/comments.json");
  await writeFile(sidecar, JSON.stringify({ unknown: [] }));
  await assert.rejects(buildPages(root), /Invalid comment thread for exhibit unknown/);
  await writeFile(sidecar, JSON.stringify(comments[booking.id]));

  const translationsFile = join(root, "examples/workshop-booking/translations.json");
  const translations = structuredClone(runTranslations[booking.id]);
  delete translations[booking.steps[0].note].ja;
  await writeFile(translationsFile, JSON.stringify(translations));
  await assert.rejects(buildPages(root), /Incomplete en\/ja translations in examples\/workshop-booking/);
  await writeFile(translationsFile, JSON.stringify(runTranslations[booking.id]));

  if (process.platform !== "win32") {
    const source = join(root, "examples/cart-rounding/screenshots");
    await rm(source, { recursive: true });
    await symlink(join(output, "screenshots", run.id), source, "dir");
    await assert.rejects(buildPages(root), /without symlinks/);
  }
});

test("Pages rejects a viewer template without the expected HTML marker", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "alibai-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["viewer", "examples"]) {
    await cp(join(__dirname, "..", name), join(root, name), { recursive: true });
  }
  const index = join(root, "viewer/index.html");
  const html = await readFile(index, "utf8");
  await writeFile(index, html.replace('<html lang="en">', '<html lang="en" dir="ltr">'));

  await assert.rejects(buildPages(root), /Expected <html lang="en"> in viewer\/index\.html/);
});
