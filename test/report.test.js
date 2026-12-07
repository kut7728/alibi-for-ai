const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { assertRun } = require("../dist/report");

test("v1 accepts optional evidence and arbitrary JSON, and rejects invalid records", () => {
  const id = randomUUID();
  const run = {
    formatVersion: 1,
    id,
    title: "Sample",
    createdAt: new Date().toISOString(),
    git: { branch: null, baseSha: null, headSha: "a".repeat(64) },
    platform: "ios",
    steps: [{ id, order: 1, action: "Tap", after: "screenshots/after.png", note: "", result: "pass" }],
    checks: [{ id: randomUUID(), target: "validate", input: null, before: [false], after: {}, expected: 42, result: "pass" }],
    verdict: "pass",
    summary: "Verified.",
  };
  assert.doesNotThrow(() => assertRun(run, "test"));
  const changes = { paths: ["new\nfile.txt"], diffSha256: "f".repeat(64) };
  assert.doesNotThrow(() => assertRun({
    ...run, git: { ...run.git, startChanges: changes, endChanges: null },
  }, "test"));
  assert.doesNotThrow(() => assertRun({
    ...run,
    endedAt: run.createdAt,
    git: { ...run.git, dirty: false },
    steps: [{ ...run.steps[0], createdAt: run.createdAt }],
    checks: [{ ...run.checks[0], createdAt: run.createdAt, after: undefined, error: "TypeError" }],
  }, "test"));
  const [step] = run.steps;
  for (const invalid of [
    { ...run, formatVersion: 2 },
    { ...run, createdAt: "yesterday" },
    { ...run, createdAt: "2026-02-31T00:00:00.000Z" },
    { ...run, git: { ...run.git, headSha: "short" } },
    { ...run, git: { ...run.git, dirty: "false" } },
    ...[
      { ...changes, diffSha256: "short" },
      { ...changes, paths: [] },
      { ...changes, paths: ["bad\0path"] },
      { ...changes, diff: "patch contents" },
    ].map((startChanges) => ({ ...run, git: { ...run.git, startChanges } })),
    { ...run, verdict: undefined },
    { ...run, endedAt: "yesterday" },
    { ...run, summary: "two\nlines" },
    { ...run, summary: "trailing newline\n" },
    { ...run, steps: [{ ...step, after: undefined }] },
    { ...run, steps: [{ ...step, after: "../outside.png" }] },
    { ...run, steps: [{ ...step, createdAt: "yesterday" }] },
    { ...run, checks: [{ ...run.checks[0], before: undefined }] },
    { ...run, checks: [{ ...run.checks[0], after: undefined }] },
  ]) {
    assert.throws(() => assertRun(invalid, "test"), /invalid run format/);
  }
});

test("v1 capture schema accepts optional mobile flag on chromium-html and rejects invalid usages", () => {
  const createdAt = new Date().toISOString();
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const webRun = (capture) => ({
    formatVersion: 1,
    id: randomUUID(),
    title: "Capture schema",
    createdAt,
    git: { branch: "main", baseSha, headSha, dirty: false },
    platform: "web",
    steps: [{
      id: randomUUID(), order: 1, action: "home", checkpoint: "home",
      after: "screenshots/after.png", formFactor: "small-phone",
      device: "HeadlessChrome/130", os: "Darwin", viewport: "375x600",
      note: "", result: "info", capture,
    }],
    checks: [],
  });
  const finalAcquisition = {
    id: randomUUID(), capturedAt: createdAt, sha: headSha, dirty: false, artifactSha256: "c".repeat(64),
  };
  const chromiumBase = {
    adapter: "chromium-html", entry: "app.html", replaySha256: "d".repeat(64), final: finalAcquisition,
  };

  assert.doesNotThrow(() => assertRun(webRun(chromiumBase), "test"));
  assert.doesNotThrow(() => assertRun(webRun({ ...chromiumBase, mobile: true }), "test"));
  assert.throws(() => assertRun(webRun({ ...chromiumBase, mobile: "true" }), "test"), /invalid run format/);

  const iosRun = {
    ...webRun({
      adapter: "ios-simulator", appId: "com.example.app", targetId: "sim-1", osBuild: "21F79",
      mobile: true, final: { ...finalAcquisition, sessionId: randomUUID() },
    }),
    platform: "ios",
  };
  assert.throws(() => assertRun(iosRun, "test"), /invalid run format/);
});
