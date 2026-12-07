import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { arch, release, type } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { captureBrowser } from "./browser-capture";
import type { EvidenceTarget } from "./device-state";
import { classify } from "./devices";
import { readOptionalFile } from "./files";
import { committedSourceFile, gitCommonDir, gitMetadata, gitRoot, isSourceFile } from "./git";
import { capturePlatformMatches, checkpointName, matchesCaptureSource, parseJson, type Acquisition,
  type CaptureIdentity, type CaptureSide, type Run, type SourceIdentity, type Step } from "./report";
import type { RunStore } from "./store";

type CaptureOptions = { source?: string; entry: string; viewport: string; chromium: string; replay?: string; mobile?: boolean; side: CaptureSide; checkpoint: string };

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function artifact(root: string, entry: string) {
  const path = join(root, entry);
  if (await realpath(path) !== path || !isSourceFile(root, entry.split(sep).join("/"))) {
    throw new Error("Capture entry must be a tracked file inside the source worktree without symlinks or hidden Git changes.");
  }
  // shortcut: capture one self-contained HTML artifact up to 4 MiB, add a bundled-assets adapter for larger apps.
  const file = await lstat(path);
  if (!file.isFile() || file.size > 4 * 1024 * 1024) throw new Error("Capture entry must be a regular HTML file up to 4 MiB.");
  const bytes = await readOptionalFile(path);
  if (!bytes?.length || bytes.length > 4 * 1024 * 1024 || !isUtf8(bytes)) {
    throw new Error("Capture entry must contain UTF-8 HTML up to 4 MiB.");
  }
  return bytes;
}

export async function sourceWorktree(runRoot: string, source?: string): Promise<string> {
  const root = await realpath(gitRoot(resolve(source ?? runRoot)));
  if (gitCommonDir(root) !== gitCommonDir(runRoot)) throw new Error("Capture source must be a worktree of this repository.");
  return root;
}

export function sourceIdentity(root: string): SourceIdentity {
  const { headSha: sha, dirty, startChanges } = gitMetadata(root);
  const diffSha256 = startChanges?.diffSha256;
  if (!sha || dirty === undefined || (dirty && !diffSha256)) throw new Error("The capture source snapshot is unavailable.");
  return { sha, dirty, ...(diffSha256 ? { diffSha256 } : {}) };
}

export function verifyRole(run: Run, side: CaptureSide, source: SourceIdentity, adapter: CaptureIdentity["adapter"]) {
  if (!capturePlatformMatches(run.platform, adapter)) throw new Error(`The run platform does not match the ${adapter} capture adapter.`);
  const { baseSha, headSha, dirty } = run.git;
  if (!matchesCaptureSource(run.git, side, source)) throw new Error(`Capture source does not match the run's ${side} snapshot.`);
  if (baseSha === headSha && !dirty) throw new Error("The run has the same source snapshot for base and final.");
}

export function verifyCaptureArtifact(run: Run, identity: CaptureIdentity, side: CaptureSide, digest: string) {
  for (const { capture } of run.steps) {
    if (!capture || capture.adapter !== identity.adapter) continue;
    if (capture.adapter === "chromium-html" && identity.adapter === "chromium-html" && capture.entry !== identity.entry) {
      throw new Error("This run already records a different capture entry.");
    }
    if (capture.adapter !== "chromium-html" && identity.adapter !== "chromium-html" && capture.appId !== identity.appId) {
      throw new Error("This run already records a different application for this platform.");
    }
    if (capture[side] && capture[side].artifactSha256 !== digest) {
      throw new Error(`The ${side} capture artifact changed within this run.`);
    }
    if (capture[side === "base" ? "final" : "base"]?.artifactSha256 === digest) {
      throw new Error("Base and final use the same capture artifact.");
    }
  }
}

export async function saveCapture(store: RunStore, id: string, checkpoint: string, side: CaptureSide, identity: CaptureIdentity,
  target: EvidenceTarget, acquisition: Acquisition, image: Buffer, verifySource: () => Promise<void>) {
  return store.mutate(id, async (current, screenshot) => {
    verifyRole(current, side, acquisition, identity.adapter);
    await verifySource();
    verifyCaptureArtifact(current, identity, side, acquisition.artifactSha256);
    let step = current.steps.find(({ capture, checkpoint: key, device, os, viewport }) =>
      capture && key === checkpoint && device === target.device && os === target.os && viewport === target.viewport &&
      (capture.adapter === "chromium-html" ? identity.adapter === capture.adapter : identity.adapter === capture.adapter &&
        capture.targetId === identity.targetId && capture.osBuild === identity.osBuild));
    if (step?.capture?.adapter === "chromium-html" && identity.adapter === "chromium-html") {
      if (step.capture.replaySha256 !== identity.replaySha256) {
        throw new Error("Replay script changed for this checkpoint and target.");
      }
      if (Boolean(step.capture.mobile) !== Boolean(identity.mobile)) {
        throw new Error("Mobile emulation mode changed for this checkpoint and target.");
      }
    }
    if (step?.capture?.[side]) return;
    if (!step) {
      const captureIdentity: CaptureIdentity = identity.adapter === "chromium-html"
        ? { adapter: "chromium-html", entry: identity.entry, replaySha256: identity.replaySha256,
            ...(identity.mobile ? { mobile: true } : {}) }
        : { ...identity };
      step = { id: randomUUID(), order: current.steps.length + 1, checkpoint, action: checkpoint,
        createdAt: acquisition.capturedAt, note: "", result: "info", ...target, capture: captureIdentity } satisfies Step;
      current.steps.push(step);
    }
    const field = side === "base" ? "before" : "after";
    step[field] = (await screenshot({ bytes: image, extension: ".png" }, `${step.id}-${field}`, false)).path;
    step.capture![side] = acquisition;
  });
}

export async function recordCapture(store: RunStore, id: string, runRoot: string, options: CaptureOptions) {
  const { checkpoint, chromium, replay, side, viewport } = options;
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const dimensions = /^(\d{2,4})x(\d{2,4})$/.exec(viewport);
  const [width, height] = dimensions?.slice(1).map(Number) ?? [];
  if (!width || !height || width > 2560 || height > 2560 || viewport !== `${width}x${height}`) {
    throw new Error("--viewport must specify WxH from 10 to 2560 pixels per side.");
  }
  const entry = normalize(options.entry);
  if (isAbsolute(entry) || entry.startsWith(`..${sep}`) || !/\.html?$/i.test(entry)) {
    throw new Error("--entry must be an HTML path relative to the source worktree.");
  }
  const root = await sourceWorktree(runRoot, options.source);
  const source = sourceIdentity(root);
  const { run } = await store.openRecord(id);
  verifyRole(run, side, source, "chromium-html");
  const html = await artifact(root, entry);
  const entryName = entry.split(sep).join("/");
  const entryChanged = side === "final" && run.git.startChanges?.paths.includes(entryName);
  if (!entryChanged && !committedSourceFile(root, source.sha, entryName)?.equals(html)) {
    throw new Error("Capture entry bytes differ from the selected commit without a recorded change.");
  }
  const artifactSha256 = digest(html);
  const script = replay === undefined ? Buffer.from("[]") : await readOptionalFile(replay);
  if (!script || script.length > 65_536) throw new Error("--replay must be a local JSON file up to 64 KiB.");
  const clicks = parseJson(script.toString("utf8"), "--replay");
  if (!Array.isArray(clicks) || clicks.length > 100 || clicks.some((selector) => typeof selector !== "string" || !selector.trim())) {
    throw new Error("--replay must contain up to 100 non-empty CSS selectors to click in order.");
  }
  const replaySha256 = digest(script);
  const acquisitionId = randomUUID();
  const mobile = Boolean(options.mobile);
  const { image, product } = await captureBrowser(resolve(chromium), html, clicks as string[], width, height, mobile);
  const capturedAt = new Date().toISOString();
  const os = `${type()} ${release()} (${arch()})`;
  const target = { device: product, os, viewport, formFactor: classify(width >= 1024 ? "desktop" : product, width) };
  return saveCapture(store, id, checkpoint, side,
    { adapter: "chromium-html", entry: entryName, replaySha256, ...(mobile ? { mobile: true } : {}) }, target,
    { id: acquisitionId, capturedAt, artifactSha256, ...source }, image, async () => {
    if (!isDeepStrictEqual(source, sourceIdentity(root)) || artifactSha256 !== digest(await artifact(root, entry))) {
      throw new Error("Capture source or artifact changed during acquisition. Replay from the matching snapshot.");
    }
  });
}
