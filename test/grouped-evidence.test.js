const assert = require("node:assert/strict");
const { test } = require("node:test");
const { groupEvidence } = require("../dist/grouped-evidence");

const step = (order, formFactor, result = "pass", action = "Open basket") =>
  ({ id: `step-${order}`, order, formFactor, result, action });
const check = (id, input, extra = {}) => ({ id, target: "total()", input, result: "pass", ...extra });

test("grouped evidence orders first appearances and form factors, preserving repeats and gaps", () => {
  const first = step(1, "desktop");
  const retry = step(6, "desktop", "fail");
  const steps = [retry, step(4, "foldable"), step(5, "tablet", "info", "Apply coupon"), first,
    step(3, "large-phone"), step(2, "small-phone")];
  const { columns, rows } = groupEvidence({ platform: "web", steps, checks: [] }, "formFactor");
  assert.deepEqual(columns.map(({ target }) => target[1]), ["small-phone", "large-phone", "tablet", "foldable", "desktop"]);
  assert.deepEqual(rows.map(({ heading }) => heading.item.action), ["Open basket", "Apply coupon"]);
  assert.deepEqual(rows[0].cells.map((cell) => cell && [cell.result, cell.differs]),
    [["pass", false], ["pass", false], null, ["pass", false], ["fail", true]]);
  assert.deepEqual(rows[0].cells[4].exhibits.map(({ item }) => item), [first, retry]);
  assert.equal(rows[0].cells[4].latest.item, retry);
  assert.equal(steps[0], retry);
  assert.deepEqual(rows[1].cells.map((cell) => cell?.result ?? null), [null, null, "info", null, null]);
});

test("checks group by target and equivalent JSON input in timeline order", () => {
  const ios16 = { device: "iPhone", os: "iOS 16.9", createdAt: "2026-11-26T04:05:00.000Z" };
  const ios18 = { device: "iPhone", os: "iOS 16.10", createdAt: "2026-11-26T04:05:02.000Z" };
  const input = { a: { toString: null, z: [3, 1] }, b: 2 };
  const old = check("old", input, { ...ios16, result: "fail", expected: 17.99 });
  const updated = check("updated", { b: 2, a: { z: [3, 1], toString: null } }, { ...ios18, expected: 17.99 });
  const other = check("other", { a: { toString: null, z: [1, 3] }, b: 2 });
  const steps = [{ ...step(1, "small-phone", "pass", "total()"), ...ios16, createdAt: "2026-11-26T04:05:01.000Z" }];
  const run = { platform: "ios", steps, checks: [old, updated, other] };
  const expected = ["iOS 16.9", "iOS 16.10", null];
  const { columns, rows } = groupEvidence(run, "device+os");
  assert.deepEqual(columns.map(({ os }) => os), expected);
  assert.deepEqual(groupEvidence(run, "os").columns.map(({ os }) => os), expected);
  assert.deepEqual(rows.map(({ heading }) => heading.kind), ["logic", "ui", "logic"]);
  assert.deepEqual(rows[0].cells.map((cell) => cell?.latest.item ?? null), [old, updated, null]);
  assert.ok(rows[0].cells.every((cell) => !cell?.differs));
  assert.deepEqual(groupEvidence(run, "device", new Set(["updated", "step-1"])).rows
    .map(({ heading }) => heading.item.id), ["step-1", "updated"]);
});

test("fall back to a web viewport and distinguish it from a named device", () => {
  const steps = [{ ...step(1), viewport: "1440x900" }, { ...step(2), viewport: "375x667" },
    { ...step(3), viewport: "375x667", device: "375x667" }, step(4)];
  const run = { platform: "web", steps, checks: [] };
  assert.deepEqual(groupEvidence(run, "device").columns.map(({ target }) => target),
    [["device", "375x667"], ["viewport", "375x667"], ["viewport", "1440x900"], null]);
  assert.deepEqual(groupEvidence(run, "formFactor").columns.map(({ target }) => target),
    [["viewport", "375x667"], ["viewport", "1440x900"], null]);
  assert.deepEqual(groupEvidence({ ...run, platform: "ios" }, "device").columns.map(({ target }) => target),
    [["device", "375x667"], null]);
  assert.deepEqual(groupEvidence(run, "device", new Set()), { columns: [], rows: [] });
});

test("only an outlier against a unanimous majority differs", () => {
  const factors = ["small-phone", "large-phone", "tablet", "desktop", "custom"];
  for (const [results, differs] of [
    [["fail", "pass", "pass"], [true, false, false]],
    [["fail", "pass"], [false, false]],
    [["fail", "pass", "info"], [false, false, false]],
    [["fail", "fail", "pass", "pass", "pass"], [false, false, false, false, false]],
    [["pass", "pass", "pass"], [false, false, false]],
  ]) {
    const steps = results.map((result, index) => step(index + 1, factors[index], result));
    assert.deepEqual(groupEvidence({ platform: "ios", steps, checks: [] }, "formFactor").rows[0].cells
      .map((cell) => cell.differs), differs);
  }
});

test("evidence without the selected grouping metadata neither votes nor differs", () => {
  for (const [tagged, legacy, differs] of [
    [["pass", "pass"], "fail", [false, false, false]],
    [["pass", "fail"], "pass", [false, false, false]],
    [["pass", "pass", "fail"], "fail", [false, false, true, false]],
  ]) {
    const checks = tagged.map((result, i) => check(`ios-${i}`, [], { os: `iOS ${16 + i}`, result }));
    checks.push(check("legacy", [], { result: legacy }), check("no-os", [], { device: "iPhone", result: legacy }));
    const { columns, rows } = groupEvidence({ platform: "ios", steps: [], checks }, "os");
    assert.equal(columns.at(-1).os, null);
    assert.deepEqual(rows[0].cells.at(-1).exhibits.map(({ item }) => item.id), ["legacy", "no-os"]);
    assert.deepEqual(rows[0].cells.map((cell) => cell.differs), differs);
  }
});
