"use strict";

const assert = require("node:assert/strict");
const { copyFile, mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { RunMutationError, RunStore } = require("../dist/store");

const sampleImg = join(__dirname, "..", "examples", "cart-rounding", "screenshots", "phone-after.webp");

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const STEP_1 = "22222222-2222-4222-8222-222222222222";
const STEP_2 = "33333333-3333-4333-8333-333333333333";
const CHECK_1 = "44444444-4444-4444-8444-444444444444";
const COMMENT_1 = "55555555-5555-4555-8555-555555555555";
const COMMENT_2 = "66666666-6666-4666-8666-666666666666";

function makeCompletedRun() {
  return {
    formatVersion: 1,
    id: RUN_ID,
    title: "Comments crash-safety regression case",
    createdAt: "2026-12-16T10:00:00.000Z",
    endedAt: "2026-12-16T10:05:00.000Z",
    git: {
      branch: "feat/win-linux-installer-first-launch",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      dirty: false,
    },
    agent: "Test Agent",
    platform: "web",
    verdict: "pass",
    summary: "Completed run with timeline comments",
    steps: [
      {
        id: STEP_1,
        order: 1,
        action: "Step 1",
        createdAt: "2026-12-16T10:01:00.000Z",
        after: "screenshots/step1.webp",
        note: "Step 1 note",
        result: "pass",
      },
      {
        id: STEP_2,
        order: 2,
        action: "Step 2",
        createdAt: "2026-12-16T10:02:00.000Z",
        after: "screenshots/step2.webp",
        note: "Step 2 note",
        result: "pass",
      },
    ],
    checks: [
      {
        id: CHECK_1,
        order: 3,
        target: "health()",
        input: "[]",
        before: "0",
        after: "1",
        expected: "1",
        result: "pass",
        createdAt: "2026-12-16T10:03:00.000Z",
      },
    ],
  };
}

function makeLockError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function seedStore(t) {
  const dataDir = await mkdtemp(join(tmpdir(), "alibai-comments-recovery-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const store = new RunStore(dataDir);
  const run = makeCompletedRun();
  await store.start(run);
  await copyFile(sampleImg, join(dataDir, "runs", RUN_ID, "screenshots", "step1.webp"));
  await copyFile(sampleImg, join(dataDir, "runs", RUN_ID, "screenshots", "step2.webp"));

  const initialComments = {
    [STEP_1]: [
      { id: COMMENT_1, text: "Critical step 1 review note", createdAt: "2026-12-16T10:06:00.000Z" },
    ],
    [STEP_2]: [
      { id: COMMENT_2, text: "Critical step 2 review note", createdAt: "2026-12-16T10:07:00.000Z" },
    ],
  };
  await writeFile(
    join(dataDir, "runs", RUN_ID, "comments.json"),
    `${JSON.stringify(initialComments, null, 2)}\n`,
    "utf8",
  );
  return { dataDir, run, initialComments };
}

test("deleteItems preserves original comments across run.json + rollback EPERM/EBUSY failures and RunStore restart", async (t) => {
  for (const lockCode of ["EPERM", "EBUSY"]) {
    await t.test(`persistent ${lockCode} during run.json write and comments.json rollback`, async (st) => {
      const { dataDir, initialComments } = await seedStore(st);
      const runDir = join(dataDir, "runs", RUN_ID);
      const pendingRoot = join(dataDir, "runs", ".cleanup-pending");

      let commentsSaveCalls = 0;
      let lockActive = true;

      class DoubleFaultRunStore extends RunStore {
        async saveCommentsFile(directory, comments) {
          commentsSaveCalls++;
          // Call 1 succeeds (mutating comments.json); rollback call 2+ fails with persistent Windows-style lock error.
          if (commentsSaveCalls >= 2 && lockActive) {
            throw makeLockError(lockCode, `Simulated ${lockCode} lock on comments.json during rollback`);
          }
          return super.saveCommentsFile(directory, comments);
        }

        async saveRunFile() {
          throw makeLockError(lockCode, `Simulated ${lockCode} lock on run.json during replace`);
        }
      }

      const faultStore = new DoubleFaultRunStore(dataDir);
      const preview = await faultStore.previewDeleteItems(RUN_ID, [STEP_1]);

      let caught;
      try {
        await faultStore.deleteItems(RUN_ID, [STEP_1], preview.revision);
        assert.fail("Expected deleteItems to fail when run.json and comments.json rollback both fail");
      } catch (err) {
        caught = err;
      }

      // 1. Honest failure with tracked pending_leftover metadata (never claims success).
      assert.ok(caught instanceof RunMutationError, "Expected RunMutationError");
      assert.equal(caught.code, "pending_leftover");
      assert.equal(caught.status, 500);
      assert.ok(caught.pendingLeftover, "Expected pendingLeftover metadata");
      assert.equal(caught.pendingLeftover.kind, "comments_recovery");
      assert.equal(caught.pendingLeftover.runId, RUN_ID);
      assert.equal(caught.pendingLeftover.relPath, "comments.json");

      // 2. Original run.json and exclusive screenshot are completely intact on disk.
      const runAfterFail = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
      assert.deepEqual(runAfterFail.steps.map((s) => s.id), [STEP_1, STEP_2]);
      assert.equal(await stat(join(runDir, "screenshots", "step1.webp")).then(() => true, () => false), true);

      // 3. Original comments backup is durably preserved on disk and recorded in manifest.json.
      const manifest = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
      const recoveryId = caught.pendingLeftover.id;
      assert.ok(manifest.commentRecoveries?.[recoveryId], "manifest.json must record durable comments recovery entry");
      const backupContents = JSON.parse(
        await readFile(join(pendingRoot, manifest.commentRecoveries[recoveryId].backupFile), "utf8"),
      );
      assert.deepEqual(backupContents, initialComments, "Durable backup must match original comments byte-for-byte");

      // 4. Simulate a full RunStore / process restart while lock is STILL active.
      class StillLockedRestartStore extends RunStore {
        async saveCommentsFile(directory, comments) {
          if (lockActive) {
            throw makeLockError(lockCode, `Simulated persistent ${lockCode} lock during recovery retry`);
          }
          return super.saveCommentsFile(directory, comments);
        }
      }

      const restartedLockedStore = new StillLockedRestartStore(dataDir);
      const leftoversBeforeUnlock = await restartedLockedStore.listPendingLeftovers();
      assert.equal(leftoversBeforeUnlock.length, 1);
      assert.equal(leftoversBeforeUnlock[0].kind, "comments_recovery");
      assert.equal(leftoversBeforeUnlock[0].id, recoveryId);

      // Attempting another deleteItems while recovery is pending must fail honestly without clobbering backup.
      const currentPreview = await restartedLockedStore.previewDeleteItems(RUN_ID, [STEP_2]);
      await assert.rejects(
        () => restartedLockedStore.deleteItems(RUN_ID, [STEP_2], currentPreview.revision),
        (err) => err instanceof RunMutationError && err.code === "pending_leftover",
      );

      // Recovery while lock is still held must preserve the backup and report failure honestly.
      const blockedCleanup = await restartedLockedStore.cleanupPendingRuns();
      assert.equal(blockedCleanup.restored.length, 0);
      assert.equal(blockedCleanup.failed.length, 1);
      assert.equal(blockedCleanup.pendingLeftovers.length, 1);
      assert.equal(blockedCleanup.pendingLeftovers[0].kind, "comments_recovery");

      // 5. Release the simulated lock and start a brand-new stock RunStore (simulating fresh process after restart).
      lockActive = false;
      const freshStore = new RunStore(dataDir);
      const recovered = await freshStore.cleanupPendingRuns();
      assert.equal(recovered.failed.length, 0);
      assert.equal(recovered.skipped.length, 0);
      assert.equal(recovered.pendingLeftovers.length, 0);
      assert.equal(recovered.restored.length, 1);
      assert.equal(recovered.restored[0].id, recoveryId);
      assert.equal(recovered.restored[0].runId, RUN_ID);
      assert.equal(recovered.restored[0].relPath, "comments.json");

      // 6. Both original comments and run are completely restored/intact, and pending artifacts are cleaned up.
      const restoredComments = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
      assert.deepEqual(restoredComments, initialComments, "Original comments must be completely restored");
      const restoredRun = JSON.parse(await readFile(join(runDir, "run.json"), "utf8"));
      assert.deepEqual(restoredRun.steps.map((s) => s.id), [STEP_1, STEP_2]);
      assert.deepEqual(await freshStore.comments(RUN_ID), initialComments);
      assert.deepEqual(await freshStore.listPendingLeftovers(), []);

      // 7. Normal timeline deletion still works cleanly after recovery and leaves no pending leftovers.
      const nextPreview = await freshStore.previewDeleteItems(RUN_ID, [STEP_1]);
      const deleted = await freshStore.deleteItems(RUN_ID, [STEP_1], nextPreview.revision);
      assert.deepEqual(deleted.deletedIds, [STEP_1]);
      assert.equal(deleted.removedComments, 1);
      assert.deepEqual(deleted.run.steps.map((s) => s.id), [STEP_2]);
      assert.deepEqual(await freshStore.comments(RUN_ID), { [STEP_2]: initialComments[STEP_2] });
      assert.deepEqual(await freshStore.listPendingLeftovers(), []);
    });
  }
});
