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

test("v2 requires project metadata, accepts optional remote, and v1 rejects project metadata", () => {
  const base = {
    id: randomUUID(),
    title: "Centralized run",
    createdAt: new Date().toISOString(),
    git: { branch: "main", baseSha: null, headSha: "a".repeat(40), dirty: false },
    platform: "web",
    steps: [],
    checks: [],
  };
  const project = {
    name: "alibi-for-ai",
    commonDir: "/tmp/alibi-for-ai/.git",
    worktree: "/tmp/alibi-for-ai",
  };
  assert.doesNotThrow(() => assertRun({ ...base, formatVersion: 1 }, "v1"));
  assert.doesNotThrow(() => assertRun({ ...base, formatVersion: 2, project }, "v2"));
  assert.doesNotThrow(() => assertRun({
    ...base,
    formatVersion: 2,
    project: { ...project, remote: "https://github.com/kut7728/alibi-for-ai.git" },
  }, "v2-remote"));

  for (const invalid of [
    { ...base, formatVersion: 1, project },
    { ...base, formatVersion: 2 },
    { ...base, formatVersion: 3, project },
    { ...base, formatVersion: 2, project: { ...project, name: "   " } },
    { ...base, formatVersion: 2, project: { ...project, commonDir: "" } },
    { ...base, formatVersion: 2, project: { ...project, worktree: undefined } },
    { ...base, formatVersion: 2, project: { ...project, remote: "   " } },
    { ...base, formatVersion: 2, project: { ...project, remote: 123 } },
  ]) {
    assert.throws(() => assertRun(invalid, "invalid"), /invalid run format/);
  }
});

test("v2 schema is forward-compatible with unknown extra fields while keeping known fields strictly typed", () => {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const forwardRun = {
    formatVersion: 2,
    id,
    title: "Forward-compatible v2",
    createdAt,
    platform: "web",
    project: {
      name: "alibi-for-ai",
      commonDir: "/tmp/alibi-for-ai/.git",
      worktree: "/tmp/alibi-for-ai",
      futureProjectTag: "team-qa",
    },
    git: {
      branch: "feat/links",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      dirty: false,
      futureGitMeta: { prNumber: 99 },
    },
    links: [{ type: "github-pr", url: "https://github.com/kut7728/alibi-for-ai/pull/99" }],
    related: [randomUUID()],
    qaChecklist: { id: "qa-123", items: ["header", "footer"] },
    steps: [{
      id: randomUUID(),
      order: 1,
      action: "Open",
      after: "screenshots/after.png",
      note: "",
      result: "pass",
      futureStepField: true,
    }],
    checks: [{
      id: randomUUID(),
      target: "sum",
      input: [1, 2],
      before: 2,
      after: 3,
      result: "pass",
      futureCheckField: "ok",
    }],
  };
  assert.doesNotThrow(() => assertRun(forwardRun, "forward-v2"));

  // Known fields remain strictly validated even when unknown fields are present.
  for (const invalid of [
    { ...forwardRun, title: 123 },
    { ...forwardRun, platform: "desktop" },
    { ...forwardRun, project: { ...forwardRun.project, name: 42 } },
    { ...forwardRun, git: { ...forwardRun.git, dirty: "no" } },
    { ...forwardRun, steps: [{ ...forwardRun.steps[0], order: "1" }] },
    { ...forwardRun, checks: [{ ...forwardRun.checks[0], result: "unknown" }] },
  ]) {
    assert.throws(() => assertRun(invalid, "invalid-known-field"), /invalid run format/);
  }
});
