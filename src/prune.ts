import { createInterface } from "node:readline/promises";
import type { RunStore } from "./store";

const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

export function pruneFilters(keep: string | undefined, olderThan: string | undefined) {
  if (keep === undefined && olderThan === undefined) throw new Error("Provide --keep, --older-than, or both.");
  if (keep !== undefined && (!keep || /\D/.test(keep) || !Number.isSafeInteger(Number(keep)))) {
    throw new Error("--keep must be a non-negative safe integer.");
  }
  let age: number | undefined;
  if (olderThan !== undefined) {
    const match = /^(\d+)([smhdw])$/.exec(olderThan);
    age = match && match[0] === olderThan ? Number(match[1]) * units[match[2] as keyof typeof units] : NaN;
    if (!Number.isSafeInteger(age) || age <= 0) {
      throw new Error("--older-than must be a positive whole duration in s, m, h, d, or w (for example, 30d).");
    }
  }
  return { keep: Number(keep ?? 0), age };
}

export async function prune(
  store: RunStore,
  { keep, age }: ReturnType<typeof pruneFilters>,
  { dryRun, yes, json, commonDir }: { dryRun: boolean; yes: boolean; json: boolean; commonDir?: string },
) {
  const cutoff = age === undefined ? Infinity : Date.now() - age;
  const { runs, invalidRuns } = await store.list();
  const scoped = commonDir === undefined ? runs : runs.filter(({ run }) => run.project?.commonDir === commonDir);
  const candidates = scoped.filter(({ run }) => run.verdict !== undefined)
    .map(({ run }) => ({ run, timestamp: run.endedAt ?? run.createdAt }))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp) || b.run.id.localeCompare(a.run.id))
    .slice(keep)
    .filter(({ timestamp }) => Date.parse(timestamp) < cutoff);

  const plan = [];
  const failed: { id: string; error: string }[] = [];
  for (const { run, timestamp } of candidates) {
    try {
      const preview = await store.deletionPreview(run.id, true);
      if (preview.run !== run) throw new Error("Run changed during planning. Try again.");
      plan.push({ run, id: run.id, revision: preview.revision, path: preview.path, title: run.title, timestamp, bytes: preview.bytes });
    } catch (error) {
      failed.push({ id: run.id, error: (error as Error).message });
    }
  }

  let cancelled = false;
  const deleted: { id: string; bytes: number }[] = [];
  if (!dryRun && plan.length && !yes) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new Error("alibai prune requires an interactive terminal or --yes. Use --dry-run to preview.");
    }
    const input = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    try {
      const answer = await input.question(`Permanently delete ${plan.length} run(s), including screenshots and comments? [y/N] `);
      cancelled = !/^y(?:es)?$/i.test(answer.trim());
    } finally {
      input.close();
    }
  }
  if (!dryRun && !cancelled) {
    for (const { id, run, revision } of plan) {
      try {
        deleted.push(await store.deleteRun(id, { run, revision }));
      } catch (error) {
        failed.push({ id, error: (error as Error).message });
      }
    }
  }

  const planned = plan.map(({ run, revision: _revision, ...entry }) => entry);
  const outcomes = dryRun ? planned : deleted;
  const bytes = outcomes.reduce((total, run) => total + run.bytes, 0);
  if (json) console.log(JSON.stringify({ dryRun, cancelled, planned, deleted, bytes, failed, invalidRuns }));
  else {
    for (const { path, error } of invalidRuns) console.error(`alibai: Skipping invalid run at ${path} (${error}).`);
    for (const { id, error } of failed) console.error(`alibai: ${id}\t${error}`);
    for (const run of outcomes) console.log(`${run.id}\t${run.bytes} bytes${"title" in run ? `\t${run.title}` : ""}`);
    console.log(cancelled ? "Prune cancelled." : `${dryRun ? "Would delete" : "Deleted"} ${outcomes.length} run(s) (${bytes} bytes).`);
  }
  if (failed.length) process.exitCode = 1;
}
