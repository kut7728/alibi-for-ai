import { randomUUID } from "node:crypto";
import type { EvidenceTarget } from "./device-state";
import { checkpointName, figmaFrameUrl, type Run, type Step } from "./report";
import { imageViewport, readEvidenceImage } from "./screenshot";
import type { RunStore } from "./store";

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
  options: { frame: string; figma?: string; app?: string }) {
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const frameUrl = options.figma === undefined ? undefined : frameLink(options.figma);
  const frame = await readEvidenceImage(options.frame);
  const app = options.app === undefined ? undefined : await readEvidenceImage(options.app);
  const viewport = target.viewport ?? (app && imageViewport(app.bytes));
  return store.mutate(id, async (run, screenshot) => {
    const candidates = run.steps.filter((step) => step.capture && step.checkpoint === checkpoint &&
      Object.entries({ ...target, viewport }).every(([key, value]) => value === undefined || step[key as keyof EvidenceTarget] === value));
    if (candidates.length > 1) throw new Error("Several capture targets match. Specify --viewport and, if needed, --device and --os.");
    const capture = candidates[0];
    if (capture && app) throw new Error("This checkpoint already has a verified capture target. Omit --app to share its final image.");
    if (!capture && !app) throw new Error("No verified checkpoint matches. Capture the target first or supply --app for a manual comparison.");
    const step = capture ?? visualStep(run, checkpoint, { ...target, viewport });
    if (step.design) throw new Error("This capture already has a design frame.");
    step.design = { image: (await screenshot(frame, `${step.id}-design`, false)).path, frameUrl };
    if (app) {
      step.after = (await screenshot(app, `${step.id}-after`, false)).path;
      run.steps.push(step);
    }
  });
}

export async function recordReference(store: RunStore, id: string, checkpoint: string, target: EvidenceTarget, path: string) {
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const image = await readEvidenceImage(path);
  return store.mutate(id, async (run, screenshot) => {
    const step = visualStep(run, checkpoint, { ...target, viewport: target.viewport ?? imageViewport(image.bytes) });
    step.reference = (await screenshot(image, `${step.id}-reference`, false)).path;
    run.steps.push(step);
  });
}
