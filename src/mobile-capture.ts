import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { saveCapture, sourceIdentity, sourceWorktree, verifyCaptureArtifact, verifyRole } from "./capture";
import { classify } from "./devices";
import { applicationId, emulatorId, foregroundApp, identifyTarget, inspectArtifact, installApp, installedArtifact, iosForeground, launchApp,
  mobileScreenshot, simulatorId, type Installation, type MobileTarget } from "./mobile-device";
import { checkpointName, type CaptureIdentity, type CaptureSide, type MobileAdapter, type SourceIdentity } from "./report";
import { imageViewport } from "./screenshot";
import type { RunStore } from "./store";

type Session = { adapter: MobileAdapter; appId: string; run: string; side: CaptureSide; sourceRoot: string; source: SourceIdentity;
  target: MobileTarget; installed: Installation; process: Awaited<ReturnType<typeof foregroundApp>>; createdAt: string };

const sha256 = /^[a-f0-9]{64}$/;
const gitSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const identity = (session: Pick<Session, "adapter" | "appId" | "target">): CaptureIdentity => ({ adapter: session.adapter,
  appId: session.appId, targetId: session.adapter === "ios-simulator" ? session.target.id :
    `${session.target.id}/${session.target.model}/${session.target.userdataFingerprint}`,
  osBuild: session.target.build });

function readSession(value: unknown, id: string): Session {
  const item = value as Session | undefined;
  if (!item || item.run !== id || (item.adapter !== "ios-simulator" && item.adapter !== "android-emulator") ||
      typeof item.appId !== "string" || !applicationId.test(item.appId) || (item.side !== "base" && item.side !== "final") ||
      typeof item.sourceRoot !== "string" || !isAbsolute(item.sourceRoot) || typeof item.source?.sha !== "string" ||
      !gitSha.test(item.source.sha) || typeof item.source.dirty !== "boolean" ||
      (item.source.dirty ? typeof item.source.diffSha256 !== "string" || !sha256.test(item.source.diffSha256) : item.source.diffSha256 !== undefined) ||
      !item.target || typeof item.target.id !== "string" || !(item.adapter === "ios-simulator" ? simulatorId : emulatorId).test(item.target.id) ||
      (item.adapter === "android-emulator" && (typeof item.target.userdataFingerprint !== "string" || !sha256.test(item.target.userdataFingerprint))) ||
      typeof item.installed?.digest !== "string" || !sha256.test(item.installed.digest) || typeof item.installed.instance !== "string" ||
      typeof item.process?.pid !== "string" || !/^\d+$/.test(item.process.pid) || typeof item.process.identity !== "string") {
    throw new Error("The managed capture session is unavailable or invalid for this run.");
  }
  return item;
}

function checkSource(session: Pick<Session, "source" | "sourceRoot">) {
  if (!isDeepStrictEqual(session.source, sourceIdentity(session.sourceRoot))) throw new Error("The source worktree changed since the capture session started.");
}

async function checkSession(session: Session, afterShot = false) {
  const { target, adapter, appId } = session;
  async function checkProcess() {
    if (!isDeepStrictEqual(session.process, await foregroundApp(adapter, target, appId, session.process.pid))) {
      throw new Error("The foreground app launch identity changed.");
    }
  }
  if (afterShot) await checkProcess();
  if (!isDeepStrictEqual(target, await identifyTarget(adapter, target.id))) throw new Error("The selected device, OS or emulator boot changed since launch.");
  if (!isDeepStrictEqual(session.installed, await installedArtifact(adapter, target, appId))) {
    throw new Error("The installed app changed or was reinstalled since launch.");
  }
  if (!afterShot) await checkProcess();
}

export async function startMobileCapture(store: RunStore, id: string, runRoot: string, options: {
  adapter: MobileAdapter; appId: string; device: string; artifact: string; aapt?: string; side: CaptureSide; source?: string;
}) {
  const { adapter, appId, side } = options;
  if (!applicationId.test(appId)) throw new Error("--app-id must match the app's bundle or package identifier.");
  if (options.aapt !== undefined && adapter !== "android-emulator") throw new Error("--aapt applies to Android APKs.");
  const { run } = await store.openRecord(id);
  const sourceRoot = await sourceWorktree(runRoot, options.source);
  const source = sourceIdentity(sourceRoot);
  verifyRole(run, side, source, adapter);
  const target = await identifyTarget(adapter, options.device);
  const artifact = await inspectArtifact(adapter, resolve(options.artifact), appId, options.aapt && resolve(options.aapt));
  verifyCaptureArtifact(run, identity({ adapter, appId, target }), side, artifact.digest);
  checkSource({ source, sourceRoot });
  // Confirm the iOS foreground observer works before touching the device's installed apps.
  if (adapter === "ios-simulator") await iosForeground(target);
  await installApp(adapter, target, artifact.path);
  const installed = await installedArtifact(adapter, target, appId);
  if (installed.digest !== artifact.digest) throw new Error("The installed app bytes do not match the supplied artifact.");
  const pid = await launchApp(adapter, target, appId);
  const process = await waitForForeground(adapter, target, appId, pid);
  const session: Session = { adapter, appId, run: id, side, sourceRoot, source, target, installed, process, createdAt: new Date().toISOString() };
  await checkSession(session);
  checkSource(session);
  const sessionId = randomUUID();
  await store.saveCaptureSession(id, sessionId, session);
  return { id, session: sessionId, adapter, side, appId, device: target.id, os: target.os };
}

async function waitForForeground(adapter: MobileAdapter, target: MobileTarget, appId: string, expectedPid?: string) {
  for (let i = 0; ; i++) {
    try { return await foregroundApp(adapter, target, appId, expectedPid); }
    catch (error) {
      if (i === 5) throw error;
      await delay(350);
    }
  }
}

export async function recordMobileCapture(store: RunStore, id: string, runRoot: string, sessionId: string, checkpoint: string) {
  if (!checkpointName.test(checkpoint)) throw new Error("--checkpoint must be a lowercase identifier up to 80 characters.");
  const session = readSession(await store.captureSession(id, sessionId), id);
  const { adapter, side, source, target } = session;
  if (await sourceWorktree(runRoot, session.sourceRoot) !== session.sourceRoot) throw new Error("The capture source worktree changed.");
  const { run } = await store.openRecord(id);
  verifyRole(run, side, source, adapter);
  const descriptor = identity(session);
  verifyCaptureArtifact(run, descriptor, side, session.installed.digest);
  checkSource(session);
  await checkSession(session);
  const image = await mobileScreenshot(adapter, target);
  const capturedAt = new Date().toISOString();
  await checkSession(session, true);
  const viewport = imageViewport(image);
  if (!viewport || image.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" || image.subarray(-8, -4).toString("ascii") !== "IEND") {
    throw new Error("The device returned an invalid PNG screenshot.");
  }
  return saveCapture(store, id, checkpoint, side, descriptor, { device: target.model, os: target.os, viewport,
    formFactor: classify(target.model, target.shortSideDp) }, { id: randomUUID(), capturedAt, artifactSha256: session.installed.digest, sessionId, ...source }, image,
  async () => { checkSource(session); });
}
