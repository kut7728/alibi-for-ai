const assert = require("node:assert/strict");
const { test } = require("node:test");
const { groupEvidence } = require("../dist/grouped-evidence");

const step = (order, viewport, result = "pass", action = "Open basket") =>
  ({ id: `step-${order}`, order, viewport, result, action });
const check = (id, input, extra = {}) => ({ id, target: "total()", input, result: "pass", ...extra });

test("grouped evidence orders first appearances and screen widths, preserving repeats and gaps", () => {
  const first = step(1, "1440x900");
  const retry = step(6, "1440x900", "fail");
  const steps = [retry, step(4, "1024x768"), step(5, "768x1024", "info", "Apply coupon"), first,
    step(3, "430x932"), step(2, "375x667")];
  const { columns, rows } = groupEvidence({ platform: "web", steps, checks: [] }, "width");
  assert.deepEqual(columns.map(({ target }) => target[1]), ["375", "430", "768", "1024", "1440"]);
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
  const steps = [{ ...step(1, "375x667", "pass", "total()"), ...ios16, createdAt: "2026-11-26T04:05:01.000Z" }];
  const run = { platform: "ios", steps, checks: [old, updated, other] };
  const expected = ["iOS 16.9", "iOS 16.10"];
  const { columns, rows, withoutTarget } = groupEvidence(run, "os");
  assert.deepEqual(columns.map(({ os }) => os), expected);
  assert.deepEqual(rows.map(({ heading }) => heading.kind), ["logic", "ui"]);
  assert.deepEqual(rows[0].cells.map((cell) => cell?.latest.item ?? null), [old, updated]);
  assert.deepEqual(withoutTarget.map(({ item }) => item), [other]);
  assert.ok(rows[0].cells.every((cell) => !cell?.differs));
  assert.deepEqual(groupEvidence(run, "device", new Set(["updated", "step-1"])).rows
    .map(({ heading }) => heading.item.id), ["step-1", "updated"]);
});

test("the declared platform controls grouping and preserves stored web labels", () => {
  const steps = [
    { ...step(1, "600x900"), device: "iPhone SE", os: "iOS 16.4" },
    step(2, "375 x 667"), step(3, "375 × 812"),
    step(4, "Desktop 1440"), step(5, "mobile 375px"), step(6, "custom label"),
    step(7, "375px"), step(8, "375 PX"),
  ];
  const run = { platform: "web", steps, checks: [] };
  const { columns, rows, withoutTarget } = groupEvidence(run, "os");
  assert.deepEqual(columns.map(({ target }) => target), [
    ["width", "375"], ["width", "600"], ["viewport", "custom label"], ["viewport", "Desktop 1440"], ["viewport", "mobile 375px"],
  ]);
  assert.deepEqual(rows[0].cells[0].exhibits.map(({ item }) => item.id), ["step-2", "step-3", "step-7", "step-8"]);
  assert.deepEqual(withoutTarget, []);
  for (const platform of ["ios", "android", "flutter"]) {
    const app = groupEvidence({ ...run, platform }, "device");
    assert.deepEqual(app.columns.map(({ target }) => target), [["device", "iPhone SE"]]);
    assert.deepEqual(app.withoutTarget.map(({ item }) => item), steps.slice(1));
    assert.deepEqual(groupEvidence({ ...run, platform }, "os").columns.map(({ os }) => os), ["iOS 16.4"]);
  }
  assert.deepEqual(groupEvidence(run, "width", new Set()), { columns: [], rows: [], withoutTarget: [] });
});

test("only an outlier against a unanimous majority differs", () => {
  const devices = ["Phone A", "Phone B", "Tablet C", "Tablet D", "Tablet E"];
  for (const [results, differs] of [
    [["fail", "pass", "pass"], [true, false, false]],
    [["fail", "pass"], [false, false]],
    [["fail", "pass", "info"], [false, false, false]],
    [["fail", "fail", "pass", "pass", "pass"], [false, false, false, false, false]],
    [["pass", "pass", "pass"], [false, false, false]],
  ]) {
    const steps = results.map((result, index) => ({ ...step(index + 1, undefined, result), device: devices[index] }));
    assert.deepEqual(groupEvidence({ platform: "ios", steps, checks: [] }, "device").rows[0].cells
      .map((cell) => cell.differs), differs);
  }
});

test("evidence without the selected grouping metadata neither votes nor differs", () => {
  for (const [tagged, legacy, differs] of [
    [["pass", "pass"], "fail", [false, false]],
    [["pass", "fail"], "pass", [false, false]],
    [["pass", "pass", "fail"], "fail", [false, false, true]],
  ]) {
    const checks = tagged.map((result, i) => check(`ios-${i}`, [], { os: `iOS ${16 + i}`, result }));
    checks.push(check("legacy", [], { result: legacy }), check("no-os", [], { device: "iPhone", result: legacy }));
    const { columns, rows, withoutTarget } = groupEvidence({ platform: "ios", steps: [], checks }, "os");
    assert.equal(columns.length, tagged.length);
    assert.deepEqual(withoutTarget.map(({ item }) => item.id), ["legacy", "no-os"]);
    assert.deepEqual(rows[0].cells.map((cell) => cell.differs), differs);
  }
});
