import Ajv from "ajv/dist/2020";
import schema from "./run.schema.json";
import type { EvidenceTarget } from "./device-state";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Result = "pass" | "fail" | "info";
export type Platform = "flutter" | "ios" | "android" | "web";
export type ProjectMetadata = {
  name: string;
  commonDir: string;
  worktree: string;
  remote?: string;
};
export type GitChanges = {
  paths: string[];
  diffSha256: string | null;
};
export type GitMetadata = {
  branch: string | null;
  baseSha: string | null;
  headSha: string | null;
  dirty?: boolean;
  startChanges?: GitChanges | null;
  endChanges?: GitChanges | null;
};
export type Acquisition = {
  id: string;
  capturedAt: string;
  sha: string;
  dirty: boolean;
  diffSha256?: string;
  artifactSha256: string;
  sessionId?: string;
};
export type CaptureSide = "base" | "final";
export type SourceIdentity = Pick<Acquisition, "sha" | "dirty" | "diffSha256">;
export type MobileAdapter = "ios-simulator" | "android-emulator";
export type CaptureIdentity = {
  adapter: "chromium-html";
  entry: string;
  replaySha256: string;
  mobile?: boolean;
} | {
  adapter: MobileAdapter;
  appId: string;
  targetId: string;
  osBuild: string;
};
export type Capture = CaptureIdentity & {
  base?: Acquisition;
  final?: Acquisition;
};
export type Step = EvidenceTarget & {
  id: string;
  order: number;
  action: string;
  createdAt?: string;
  before?: string;
  after?: string;
  checkpoint?: string;
  capture?: Capture;
  design?: { image: string; frameUrl?: string };
  reference?: string;
  note: string;
  result: Result;
};
export type Check = EvidenceTarget & {
  id: string;
  target: string;
  createdAt?: string;
  input: Json;
  before: Json;
  expected?: Json;
  result: Result;
} & ({ after: Json; error?: string } | { after?: never; error: string });
export type Run = {
  id: string;
  title: string;
  createdAt: string;
  git: GitMetadata;
  agent?: string;
  preset?: string;
  platform: Platform;
  steps: Step[];
  checks: Check[];
} & (
  | { formatVersion: 1; project?: never }
  | { formatVersion: 2; project: ProjectMetadata }
) & (
  | { verdict?: never; summary?: never; endedAt?: never }
  | { verdict: Result; summary: string; endedAt?: string }
);

export const runId = new RegExp(schema.$defs.id.pattern);
export const checkpointName = new RegExp(schema.$defs.checkpoint.pattern);
export const figmaFrameUrl = new RegExp(schema.$defs.figmaFrameUrl.pattern);

export function stepScreenshots({ before, after, design, reference }: Step): string[] {
  return [before, after, design?.image, reference].filter((path): path is string => path !== undefined);
}
let validate: ReturnType<Ajv["compile"]> | undefined;

export function matchesCaptureSource(git: GitMetadata, side: CaptureSide, source: SourceIdentity): boolean {
  if (side === "base") return source.sha === git.baseSha && !source.dirty;
  return source.sha === git.headSha && source.dirty === git.dirty &&
    source.diffSha256 === (git.startChanges?.diffSha256 ?? undefined);
}

export function capturePlatformMatches(platform: Platform, adapter: CaptureIdentity["adapter"]): boolean {
  if (adapter === "chromium-html") return platform === "web";
  return platform === "flutter" || platform === (adapter === "ios-simulator" ? "ios" : "android");
}

export function assertRun(value: unknown, label: string): asserts value is Run {
  validate ??= new Ajv({ strictRequired: false })
    .addFormat("date-time", (value: string) => {
      const time = Date.parse(value);
      return Number.isFinite(time) && new Date(time).toISOString() === value;
    })
    .compile(schema);
  if (!validate(value)) {
    const error = validate.errors?.[0];
    throw new Error(`${label}: invalid run format at ${error?.instancePath || "/"} (${error?.message}).`);
  }
  const { steps, checks, platform, git } = value as Run;
  const ids = new Set<string>();
  for (const { id } of [...steps, ...checks]) {
    if (ids.has(id)) throw new Error(`${label}: invalid run format (duplicate exhibit id ${id}).`);
    ids.add(id);
  }
  for (const { capture, before, after, design } of steps) {
    if (design && (design.image === before || design.image === after)) {
      throw new Error(`${label}: design evidence needs a separate frame image.`);
    }
    if (!capture) continue;
    const { base, final } = capture;
    if (!capturePlatformMatches(platform, capture.adapter) || (git.baseSha === git.headSha && !git.dirty) ||
        Boolean(base) !== Boolean(before) || Boolean(final) !== Boolean(after) ||
        (base && !matchesCaptureSource(git, "base", base)) || (final && !matchesCaptureSource(git, "final", final)) ||
        (base && final && (before === after || base.artifactSha256 === final.artifactSha256))) {
      throw new Error(`${label}: invalid source or screenshot for a verified capture.`);
    }
    for (const acquisition of [base, final]) {
      if (!acquisition) continue;
      if (Boolean(acquisition.sessionId) !== (capture.adapter !== "chromium-html")) {
        throw new Error(`${label}: invalid managed session for a verified capture.`);
      }
      if (ids.has(acquisition.id)) throw new Error(`${label}: duplicate capture acquisition id ${acquisition.id}.`);
      ids.add(acquisition.id);
    }
  }
}

export function parseJson(value: string, label: string): Json {
  try {
    return JSON.parse(value, (_key, parsed: unknown) => {
      if (typeof parsed === "number" && !Number.isFinite(parsed)) {
        throw new Error("number is outside the supported range");
      }
      return parsed;
    });
  } catch (error) {
    throw new Error(`${label}: invalid JSON (${(error as Error).message}).`);
  }
}
