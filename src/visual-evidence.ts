import { createHash, randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import type { EvidenceTarget } from "./device-state";
import { viewportWidth } from "./grouped-evidence";
import { checkpointName, figmaFrameUrl, type Platform, type Run, type Step } from "./report";
import { imageViewport, readEvidenceImage } from "./screenshot";
import type { RunStore } from "./store";

export type GuardResult =
  | { action: "allow" }
  | { action: "warn"; message: string }
  | { action: "reject"; message: string };

const figmaToken = /(?:^|[^a-z0-9])figma(?:[^a-z0-9]|$)/i;
const mockupToken = /(?:^|[^a-z0-9])(?:mockup|wireframe)(?:[^a-z0-9]|$)/i;
const designFrameToken = /(?:^|[^a-z0-9])(?:design|frame)(?:[^a-z0-9]|$)/i;
const designOnlyToken = /(?:^|[^a-z0-9])design(?:[^a-z0-9]|$)/i;
const figmaDirName = /^figma(?:[-_](?:exports?|frames?|screens?|designs?|mockups?|assets?|captures?))?$/i;

export function normalizeScreenKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function deviceOsCompatible(existing: EvidenceTarget, incoming: EvidenceTarget): boolean {
  if (existing.device !== undefined && incoming.device !== undefined && existing.device !== incoming.device) return false;
  if (existing.os !== undefined && incoming.os !== undefined && existing.os !== incoming.os) return false;
  return true;
}

export function targetsCompatible(platform: Platform, existing: EvidenceTarget, incoming: EvidenceTarget): boolean {
  if (platform === "web") {
    const a = viewportWidth(existing.viewport) ?? existing.viewport;
    const b = viewportWidth(incoming.viewport) ?? incoming.viewport;
    return a === undefined || b === undefined || a === b;
  }
  if (!deviceOsCompatible(existing, incoming)) return false;
  if (existing.device === undefined && incoming.device === undefined && existing.os === undefined && incoming.os === undefined) {
    if (existing.viewport !== undefined && incoming.viewport !== undefined && existing.viewport !== incoming.viewport) return false;
  }
  return true;
}

export function hasPngFigmaMetadata(bytes: Buffer): boolean {
  if (bytes.length < 24 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const start = offset + 8;
    if (start + length + 4 > bytes.length) break;
    if ((type === "tEXt" || type === "iTXt") && length > 0 && length <= 65_536) {
      const text = bytes.toString("utf8", start, start + length);
      if (figmaToken.test(text)) return true;
    }
    if (type === "IEND") break;
    offset = start + length + 4;
  }
  return false;
}

export async function checkStepDuplicateGuard(
  run: Run,
  incoming: { action: string; target: EvidenceTarget; beforeDigest?: string; afterDigest?: string; hasBefore: boolean },
  screenshotDigest: (relativePath: string) => Promise<string | undefined>,
): Promise<GuardResult> {
  const actionKey = normalizeScreenKey(incoming.action);
  let warning: string | undefined;

  for (const existing of run.steps) {
    if (!existing.checkpoint) continue;
    const targetMatch = targetsCompatible(run.platform, existing, incoming.target);
    const imageCompatible = run.platform === "web" ? deviceOsCompatible(existing, incoming.target) : targetMatch;
    if (!targetMatch && !imageCompatible) continue;

    const nameMatch = targetMatch && actionKey !== "" && actionKey === normalizeScreenKey(existing.checkpoint);

    if (existing.capture || existing.design) {
      let imageMatch = false;
      if (imageCompatible && (incoming.afterDigest || incoming.beforeDigest)) {
        const existingDigests = new Set<string>();
        for (const path of [existing.after, existing.before]) {
          if (!path) continue;
          const hash = await screenshotDigest(path);
          if (hash) existingDigests.add(hash);
        }
        imageMatch = Boolean(
          (incoming.afterDigest && existingDigests.has(incoming.afterDigest)) ||
          (incoming.beforeDigest && existingDigests.has(incoming.beforeDigest)),
        );
      }
      if (!nameMatch && !imageMatch) continue;

      const cp = existing.checkpoint;
      if (existing.capture) {
        const reason = nameMatch && imageMatch
          ? `Checkpoint "${cp}" already has a verified capture with this screenshot.`
          : nameMatch
            ? `Checkpoint "${cp}" already has a verified capture.`
            : `This screenshot is already recorded under verified capture checkpoint "${cp}".`;
        return {
          action: "reject",
          message: `${reason} Do not register it again with alibai step (that creates a duplicate card in the viewer). ` +
            `Use \`alibai capture --checkpoint ${cp} --side <base|final>\` to complete the capture pair, ` +
            `or \`alibai design --checkpoint ${cp} --frame <file>\` to attach a design to that checkpoint.`,
        };
      }

      if (!incoming.hasBefore) {
        const reason = nameMatch && imageMatch
          ? `Checkpoint "${cp}" already groups this final capture with its design frame via alibai design.`
          : nameMatch
            ? `Checkpoint "${cp}" already has a design comparison via alibai design.`
            : `This final capture is already grouped with a design frame under checkpoint "${cp}".`;
        return {
          action: "reject",
          message: `${reason} Do not register the final capture again with alibai step — that creates a duplicate card in the viewer. ` +
            `Keep the single \`alibai design --checkpoint ${cp}\` card, or use \`alibai capture\` + \`alibai design --checkpoint ${cp} --frame <file>\` ` +
            `if you also need a base/final code comparison in the same card.`,
        };
      }

      warning ??= `alibai: Checkpoint "${cp}" already has a design comparison card for this screen. ` +
        `This separate \`alibai step\` will appear as an additional card in the viewer; when supported, ` +
        `use \`alibai capture --checkpoint ${cp}\` + \`alibai design --checkpoint ${cp} --frame <file>\` to combine base, final, and design in one card.`;
    } else if (existing.reference && nameMatch) {
      const hasDesignForCheckpoint = run.steps.some((step) =>
        step.checkpoint === existing.checkpoint && Boolean(step.design) && targetsCompatible(run.platform, step, incoming.target));
      if (!hasDesignForCheckpoint) {
        warning ??= `alibai: Checkpoint "${existing.checkpoint}" already has a separate reference image. ` +
          `If that reference is a Figma or design frame for this screen, use \`alibai design --checkpoint ${existing.checkpoint} --frame <file> --app <file>\` ` +
          `instead of separate \`alibai reference\` and \`alibai step\` commands so both images share one card.`;
      }
    }
  }

  return warning ? { action: "warn", message: warning } : { action: "allow" };
}

export function checkReferenceGuard(
  run: Run,
  checkpoint: string,
  target: EvidenceTarget,
  imagePath: string,
  imageBytes: Buffer,
): GuardResult {
  const file = basename(imagePath);
  const parentDir = dirname(imagePath);
  const parentName = parentDir && parentDir !== "." && parentDir !== "/" ? basename(parentDir) : "";
  const key = normalizeScreenKey(checkpoint);
  const matchingScreenSteps = run.steps.filter((step) =>
    targetsCompatible(run.platform, step, target) &&
    (step.checkpoint === checkpoint || (key !== "" && normalizeScreenKey(step.action) === key)));
  const hasMatchingDesign = matchingScreenSteps.some((step) => Boolean(step.design));
  const matchingCaptureWithoutDesign = matchingScreenSteps.find((step) => Boolean(step.capture && !step.design));
  const matchingStepWithoutDesign = matchingScreenSteps.find((step) => Boolean(!step.reference && !step.design && (step.after || step.before)));
  const runHasDesign = run.steps.some((step) => Boolean(step.design));
  const designHint = hasMatchingDesign
    ? `Checkpoint "${checkpoint}" already has a design frame attached via alibai design. Do not attach another Figma or design image via alibai reference.`
    : matchingCaptureWithoutDesign
      ? `Checkpoint "${checkpoint}" already has a verified capture; use \`alibai design --checkpoint ${checkpoint} --frame <file> [--figma <frame-url>]\` so the design pairs with its final capture in one card.`
      : `Use \`alibai design --checkpoint ${checkpoint} --frame <file> [--figma <frame-url>]\` (with \`--app <file>\` when there is no verified capture) so the design pairs with the app capture in one card.`;

  let rejectReason: string | undefined;
  if (figmaToken.test(checkpoint)) rejectReason = `checkpoint "${checkpoint}" references Figma`;
  else if (figmaToken.test(file)) rejectReason = `filename "${file}" references Figma`;
  else if (parentName && figmaDirName.test(parentName)) rejectReason = `image directory "${parentName}" references Figma`;
  else if (hasPngFigmaMetadata(imageBytes)) rejectReason = "PNG metadata identifies Figma";
  else if (mockupToken.test(file)) rejectReason = `filename "${file}" looks like a design mockup`;
  else if (designFrameToken.test(file) && !hasMatchingDesign && (Boolean(matchingStepWithoutDesign) || runHasDesign)) {
    rejectReason = `filename "${file}" looks like a design frame`;
  }
  if (rejectReason) {
    return {
      action: "reject",
      message: `Refusing to attach a Figma or design image with alibai reference (${rejectReason}). ${designHint}`,
    };
  }
  if (!hasMatchingDesign && matchingStepWithoutDesign && runHasDesign) {
    return {
      action: "warn",
      message: `alibai: Checkpoint "${checkpoint}" already has an app capture without a design frame. ` +
        `If "${file}" is a Figma or design image, ${designHint.charAt(0).toLowerCase()}${designHint.slice(1)}`,
    };
  }
  if (designOnlyToken.test(file) && !hasMatchingDesign) {
    return {
      action: "warn",
      message: `alibai: "${file}" looks like a design image. For Figma or design comparisons, ` +
        `use \`alibai design --checkpoint ${checkpoint} --frame <file> [--app <file>]\` instead of \`alibai reference\` so the design pairs with the app capture in one card.`,
    };
  }
  return { action: "allow" };
}

function frameLink(input: string): string {
  const url = URL.parse(input);
  const file = url?.pathname.match(/^\/(design|file)\/([A-Za-z0-9]+)(?:\/[^/]+)?\/?$/);
  const nodes = url?.searchParams.getAll("node-id") ?? [];
  const node = nodes[0]?.replace(":", "-");
  const canonical = file && node && `https://www.figma.com/${file[1]}/${file[2]}?node-id=${node}`;
  if (url?.protocol !== "https:" || !["figma.com", "www.figma.com"].includes(url.host) || url.username || url.password ||
      nodes.length !== 1 || !canonical || !figmaFrameUrl.test(canonical) || url.pathname.includes("\\")) {
    throw new Error("--figma must be an HTTPS Figma Design link to a frame with one node-id.");
  }
  return canonical;
}

function visualStep(run: Run, checkpoint: string, target: EvidenceTarget): Step {
  return { id: randomUUID(), order: run.steps.length + 1, action: checkpoint, checkpoint,
    createdAt: new Date().toISOString(), note: "", result: "info", ...target };
}

export async function recordDesign(store: RunStore, id: string, checkpoint: string, target: EvidenceTarget,
  options: { frame: string; figma?: string; app?: string }): Promise<{ path: string; run: Run; warning?: string }> {
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const frameUrl = options.figma === undefined ? undefined : frameLink(options.figma);
  const frame = await readEvidenceImage(options.frame);
  const app = options.app === undefined ? undefined : await readEvidenceImage(options.app);
  const viewport = target.viewport ?? (app && imageViewport(app.bytes));
  let warning: string | undefined;
  const saved = await store.mutate(id, async (run, screenshot, screenshotDigest) => {
    const candidates = run.steps.filter((step) => step.capture && step.checkpoint === checkpoint &&
      Object.entries({ ...target, viewport }).every(([key, value]) => value === undefined || step[key as keyof EvidenceTarget] === value));
    if (candidates.length > 1) throw new Error("Several capture targets match. Specify --viewport and, if needed, --device and --os.");
    const capture = candidates[0];
    if (capture && app) throw new Error("This checkpoint already has a verified capture target. Omit --app to share its final image.");
    if (!capture && !app) throw new Error("No verified checkpoint matches. Capture the target first or supply --app for a manual comparison.");
    if (!capture && app) {
      const resolvedTarget = { ...target, viewport };
      const existingDesign = run.steps.find((step) =>
        !step.capture && step.design && step.checkpoint === checkpoint &&
        targetsCompatible(run.platform, step, resolvedTarget));
      if (existingDesign) throw new Error(`Checkpoint "${checkpoint}" already has a design frame for this target.`);
      const appDigest = createHash("sha256").update(app.bytes).digest("hex");
      const cpKey = normalizeScreenKey(checkpoint);
      for (const existing of run.steps) {
        if (existing.checkpoint || existing.capture || existing.design || existing.reference) continue;
        const targetMatch = targetsCompatible(run.platform, existing, resolvedTarget);
        const imageCompatible = run.platform === "web" ? deviceOsCompatible(existing, resolvedTarget) : targetMatch;
        if (!targetMatch && !imageCompatible) continue;
        const nameMatch = targetMatch && cpKey !== "" && normalizeScreenKey(existing.action) === cpKey;
        const existingAfterDigest = imageCompatible && existing.after ? await screenshotDigest(existing.after) : undefined;
        const imageMatch = Boolean(existingAfterDigest && existingAfterDigest === appDigest);
        if (!nameMatch && !imageMatch) continue;
        if (!existing.before) {
          throw new Error(
            `A manual \`alibai step\` ("${existing.action}") already recorded this final capture without a checkpoint. ` +
            `Adding \`alibai design --checkpoint ${checkpoint} --app ...\` would create a duplicate card in the viewer. ` +
            `Record each Figma comparison once with \`alibai design --checkpoint ${checkpoint} --frame <file> --app <file>\` ` +
            `(without a separate \`alibai step\`), or use \`alibai capture\` + \`alibai design\`.`,
          );
        }
        warning ??= `alibai: Manual step "${existing.action}" already records this screen with --before. ` +
          `This \`alibai design\` card will appear separately; when supported, use \`alibai capture --checkpoint ${checkpoint}\` + ` +
          `\`alibai design --checkpoint ${checkpoint} --frame <file>\` to group base, final, and design in one card.`;
      }
    }
    const step = capture ?? visualStep(run, checkpoint, { ...target, viewport });
    if (step.design) throw new Error("This capture already has a design frame.");
    step.design = { image: (await screenshot(frame, `${step.id}-design`, false)).path, frameUrl };
    if (app) {
      step.after = (await screenshot(app, `${step.id}-after`, false)).path;
      run.steps.push(step);
    }
  });
  return warning ? { ...saved, warning } : saved;
}

export async function recordReference(store: RunStore, id: string, checkpoint: string, target: EvidenceTarget, path: string): Promise<{ path: string; run: Run; warning?: string }> {
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const image = await readEvidenceImage(path);
  let warning: string | undefined;
  const saved = await store.mutate(id, async (run, screenshot) => {
    const resolvedTarget = { ...target, viewport: target.viewport ?? imageViewport(image.bytes) };
    const guard = checkReferenceGuard(run, checkpoint, resolvedTarget, path, image.bytes);
    if (guard.action === "reject") throw new Error(guard.message);
    if (guard.action === "warn") warning = guard.message;
    const step = visualStep(run, checkpoint, resolvedTarget);
    step.reference = (await screenshot(image, `${step.id}-reference`, false)).path;
    run.steps.push(step);
  });
  return warning ? { ...saved, warning } : saved;
}
