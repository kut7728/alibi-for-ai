import { formFactors, type EvidenceTarget } from "./device-state.js";

export type GroupBy = "formFactor" | "device" | "os" | "deviceOs" | "device+os";
type Target = [kind: "factor" | "device" | "viewport", label: string];
type Column = { key: string; target: Target | null; os: string | null };

type Result = "pass" | "fail" | "info";
type Timed = { createdAt?: string };
type Evidence = Timed & EvidenceTarget & { id: string; result: Result };
type StepEvidence = Evidence & { action: string; order: number };
type CheckEvidence = Evidence & { target: string; input: unknown };
type Exhibit<Step, Check> = { kind: "ui"; item: Step } | { kind: "logic"; item: Check };

const natural = new Intl.Collator("en", { numeric: true });
const factorOrder: readonly string[] = formFactors;

export function groupColumn(platform: string, item: EvidenceTarget, groupBy: GroupBy): Column {
  const viewport: Target | null = platform === "web" && item.viewport ? ["viewport", item.viewport] : null;
  const device: Target | null = item.device ? ["device", item.device] : viewport;
  const target: Target | null = groupBy === "formFactor" ? (item.formFactor ? ["factor", item.formFactor] : viewport)
    : groupBy === "os" ? null : device;
  const os = groupBy === "os" || groupBy === "deviceOs" || groupBy === "device+os" ? item.os ?? null : null;
  return { key: JSON.stringify([target, os]), target, os };
}

function compareColumns(a: Column, b: Column): number {
  if (!a.target && !a.os) return b.target || b.os ? 1 : 0;
  if (!b.target && !b.os) return -1;
  if (a.target?.[0] === "factor" && b.target?.[0] === "factor") {
    return factorOrder.indexOf(a.target[1]) - factorOrder.indexOf(b.target[1]);
  }
  return natural.compare(a.target?.[0] ?? "", b.target?.[0] ?? "") ||
    natural.compare(a.target?.[1] ?? "", b.target?.[1] ?? "") ||
    natural.compare(a.os ?? "", b.os ?? "");
}

// V1 keeps two sequences. Merge their next entries by timestamp when both have one.
export function timeline<Step extends Timed & { order: number }, Check extends Timed>(
  { steps, checks }: { steps: readonly Step[]; checks: readonly Check[] },
) {
  const orderedSteps = [...steps].sort((a, b) => a.order - b.order);
  const exhibits: Exhibit<Step, Check>[] = [];
  let ui = 0;
  let logic = 0;
  while (ui < orderedSteps.length || logic < checks.length) {
    const step = orderedSteps[ui];
    const check = checks[logic];
    if (!step || (step.createdAt && check?.createdAt && check.createdAt < step.createdAt)) {
      exhibits.push({ kind: "logic", item: check });
      logic++;
    } else {
      exhibits.push({ kind: "ui", item: step });
      ui++;
    }
  }
  return exhibits;
}

export function groupEvidence<Step extends StepEvidence, Check extends CheckEvidence>(
  run: { platform: string; steps: readonly Step[]; checks: readonly Check[] }, groupBy: GroupBy, selected?: ReadonlySet<string>,
) {
  type Entry = Exhibit<Step, Check>;
  type Row = { heading: Entry; byTarget: Map<string, Entry[]> };
  const columnsByKey = new Map<string, Column>();
  const rowsByKey = new Map<string, Row>();
  for (const exhibit of timeline(run)) {
    if (selected && !selected.has(exhibit.item.id)) continue;
    const column = groupColumn(run.platform, exhibit.item, groupBy);
    columnsByKey.set(column.key, column);
    const key = exhibit.kind === "ui" ? JSON.stringify(["ui", exhibit.item.action]) :
      JSON.stringify(["logic", exhibit.item.target, exhibit.item.input], (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
    if (!rowsByKey.has(key)) rowsByKey.set(key, { heading: exhibit, byTarget: new Map() });
    const { byTarget } = rowsByKey.get(key)!;
    if (!byTarget.has(column.key)) byTarget.set(column.key, []);
    byTarget.get(column.key)!.push(exhibit);
  }

  const columns = [...columnsByKey.values()].sort(compareColumns);
  const rows = Array.from(rowsByKey, ([key, { heading, byTarget }]) => {
    const results = { pass: 0, fail: 0, info: 0 };
    let taggedCount = 0;
    for (const [columnKey, exhibits] of byTarget) {
      const { target, os } = columnsByKey.get(columnKey)!;
      if (!target && !os) continue;
      const result = exhibits.at(-1)!.item.result;
      results[result]++;
      taggedCount++;
    }
    const onlyOneDiffers = taggedCount >= 3 && Object.values(results).includes(taggedCount - 1);
    const cells = columns.map(({ key, target, os }) => {
      const exhibits = byTarget.get(key);
      if (!exhibits) return null;
      const latest = exhibits.at(-1)!;
      const { result } = latest.item;
      return { exhibits, latest, result, differs: Boolean(target || os) && onlyOneDiffers && results[result] === 1 };
    });
    return { key, heading, cells };
  });
  return { columns, rows };
}
