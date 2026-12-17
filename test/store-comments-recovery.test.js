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
const COMMENT_3 = "77777777-7777-4777-8777-777777777777";
const COMMENT_4 = "88888888-8888-4888-8888-888888888888";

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

async function triggerPendingCommentsRecovery(dataDir, lockCode = "EPERM") {
  let commentsSaveCalls = 0;

  class DoubleFaultRunStore extends RunStore {
    async saveCommentsFile(directory, comments) {
      commentsSaveCalls++;
      if (commentsSaveCalls >= 2) {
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
    assert.fail("Expected deleteItems to fail with pending_leftover");
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof RunMutationError);
  assert.equal(caught.code, "pending_leftover");
  assert.equal(caught.pendingLeftover.kind, "comments_recovery");
  return caught.pendingLeftover.id;
}

test("comments recovery merges only pruned deletedIds and preserves newer edits on surviving items", async (t) => {
  const { dataDir, initialComments } = await seedStore(t);
  const runDir = join(dataDir, "runs", RUN_ID);
  const pendingRoot = join(dataDir, "runs", ".cleanup-pending");

  const recoveryId = await triggerPendingCommentsRecovery(dataDir, "EBUSY");

  // User edits an existing comment and adds new comments on surviving items while recovery is pending.
  const editorStore = new RunStore(dataDir);
  await editorStore.changeComment(RUN_ID, STEP_2, {
    id: COMMENT_2,
    action: "edit",
    text: "Updated step 2 note after failed delete",
  });
  await editorStore.changeComment(RUN_ID, STEP_2, {
    id: COMMENT_3,
    action: "add",
    text: "Brand-new follow-up note on surviving step 2",
  });
  await editorStore.changeComment(RUN_ID, CHECK_1, {
    id: COMMENT_4,
    action: "add",
    text: "Brand-new note on surviving check 1",
  });

  const beforeRecovery = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
  assert.equal(beforeRecovery[STEP_1], undefined, "STEP_1 comments were pruned by the failed delete");
  assert.equal(beforeRecovery[STEP_2].length, 2);
  assert.equal(beforeRecovery[CHECK_1].length, 1);

  // Restart RunStore and run recovery: must restore STEP_1 while preserving ALL edits on STEP_2 & CHECK_1.
  const restartedStore = new RunStore(dataDir);
  const recovered = await restartedStore.cleanupPendingRuns();
  assert.equal(recovered.failed.length, 0);
  assert.equal(recovered.skipped.length, 0);
  assert.equal(recovered.pendingLeftovers.length, 0);
  assert.equal(recovered.restored.length, 1);
  assert.equal(recovered.restored[0].id, recoveryId);

  const afterRecovery = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
  assert.deepEqual(afterRecovery[STEP_1], initialComments[STEP_1], "Pruned STEP_1 comments must be restored");
  assert.deepEqual(afterRecovery[STEP_2], beforeRecovery[STEP_2], "Surviving STEP_2 edits/additions must be preserved");
  assert.deepEqual(afterRecovery[CHECK_1], beforeRecovery[CHECK_1], "Surviving CHECK_1 additions must be preserved");
  assert.deepEqual(await restartedStore.comments(RUN_ID), afterRecovery);
  assert.deepEqual(await restartedStore.listPendingLeftovers(), []);

  // Repeating cleanup after restart is a clean no-op and never touches comments.json again.
  const secondStore = new RunStore(dataDir);
  const repeat = await secondStore.cleanupPendingRuns();
  assert.equal(repeat.alreadyAbsent, true);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "comments.json"), "utf8")), afterRecovery);
  assert.equal(await stat(join(pendingRoot, "manifest.json")).then(() => true, () => false), false);
});

test("comments recovery persists restored=true before backup unlink so post-restore edits survive backup cleanup retry across restart", async (t) => {
  for (const lockCode of ["EPERM", "EBUSY"]) {
    await t.test(`backup unlink fails with ${lockCode} after comments.json restore`, async (st) => {
      const { dataDir, initialComments } = await seedStore(st);
      const runDir = join(dataDir, "runs", RUN_ID);
      const pendingRoot = join(dataDir, "runs", ".cleanup-pending");

      const recoveryId = await triggerPendingCommentsRecovery(dataDir, lockCode);

      // 1st recovery restores comments.json, persists restored=true, then fails ONLY on backup unlink.
      class BackupUnlinkLockedStore extends RunStore {
        async unlinkFile(path) {
          if (path.includes(".comments-recovery-")) {
            throw makeLockError(lockCode, `Simulated ${lockCode} lock on comments backup unlink`);
          }
          return super.unlinkFile(path);
        }
      }

      const firstRecoveryStore = new BackupUnlinkLockedStore(dataDir);
      const firstAttempt = await firstRecoveryStore.cleanupPendingRuns();
      assert.equal(firstAttempt.restored.length, 1);
      assert.equal(firstAttempt.failed.length, 1);
      assert.equal(firstAttempt.pendingLeftovers.length, 1);
      assert.equal(firstAttempt.pendingLeftovers[0].kind, "comments_recovery");

      // Manifest must durably record restored: true before unlink failed.
      const manifestAfterFirst = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
      assert.equal(manifestAfterFirst.commentRecoveries?.[recoveryId]?.restored, true);
      assert.deepEqual(await firstRecoveryStore.comments(RUN_ID), initialComments);

      // User now edits comments on BOTH the restored item (STEP_1) and surviving item (STEP_2)
      // before backup cleanup retries (for EBUSY, deletes STEP_1's comment entirely to prove
      // cleanup-only mode never resurrects deleted comments either).
      const editStore = new RunStore(dataDir);
      if (lockCode === "EPERM") {
        await editStore.changeComment(RUN_ID, STEP_1, {
          id: COMMENT_1,
          action: "edit",
          text: "Edited restored step 1 comment AFTER 1st recovery",
        });
        await editStore.changeComment(RUN_ID, STEP_1, {
          id: COMMENT_3,
          action: "add",
          text: "Second comment added on restored step 1",
        });
      } else {
        await editStore.changeComment(RUN_ID, STEP_1, {
          id: COMMENT_1,
          action: "delete",
        });
      }
      await editStore.changeComment(RUN_ID, STEP_2, {
        id: COMMENT_2,
        action: "edit",
        text: "Edited surviving step 2 comment AFTER 1st recovery",
      });

      const expectedLatest = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));

      // Restart RunStore, clear lock, and run 2nd recovery -> must ONLY clean up backup & manifest,
      // and NEVER write or overwrite comments.json!
      let commentsSavesOnSecondAttempt = 0;
      class TrackingFreshStore extends RunStore {
        async saveCommentsFile(directory, comments) {
          commentsSavesOnSecondAttempt++;
          return super.saveCommentsFile(directory, comments);
        }
      }

      const restartedStore = new TrackingFreshStore(dataDir);
      assert.equal((await restartedStore.listPendingLeftovers()).length, 1);
      const secondAttempt = await restartedStore.cleanupPendingRuns();
      assert.equal(commentsSavesOnSecondAttempt, 0, "cleanup-only retry must never rewrite comments.json");
      assert.equal(secondAttempt.failed.length, 0);
      assert.equal(secondAttempt.skipped.length, 0);
      assert.equal(secondAttempt.pendingLeftovers.length, 0);
      assert.equal(secondAttempt.removed.length, 1);
      assert.equal(secondAttempt.removed[0].id, recoveryId);

      // All latest edits on BOTH restored and surviving items are 100% preserved and pending artifacts are gone.
      assert.deepEqual(JSON.parse(await readFile(join(runDir, "comments.json"), "utf8")), expectedLatest);
      assert.deepEqual(await restartedStore.comments(RUN_ID), expectedLatest);
      assert.deepEqual(await restartedStore.listPendingLeftovers(), []);
      assert.equal(
        await stat(join(pendingRoot, manifestAfterFirst.commentRecoveries[recoveryId].backupFile)).then(
          () => true,
          () => false,
        ),
        false,
      );
    });
  }
});

test("comments recovery preserves edits on restored item even if persisting restored=true fails after saving comments.json", async (t) => {
  const { dataDir } = await seedStore(t);
  const runDir = join(dataDir, "runs", RUN_ID);
  const recoveryId = await triggerPendingCommentsRecovery(dataDir, "EPERM");

  // 1st recovery saves comments.json, then fails when persisting restored=true in manifest.json.
  class ManifestUpdateFailStore extends RunStore {
    async updatePendingCleanupManifest() {
      throw makeLockError("EBUSY", "Simulated EBUSY lock updating manifest.json");
    }
  }

  const failManifestStore = new ManifestUpdateFailStore(dataDir);
  const firstAttempt = await failManifestStore.cleanupPendingRuns();
  assert.equal(firstAttempt.failed.length, 1);
  assert.equal(firstAttempt.pendingLeftovers.length, 1);

  // User edits the already-restored comment on STEP_1 before recovery retries.
  const editStore = new RunStore(dataDir);
  await editStore.changeComment(RUN_ID, STEP_1, {
    id: COMMENT_1,
    action: "edit",
    text: "User edit made when manifest restored=true write failed",
  });
  const expectedLatest = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));

  // Restart RunStore and retry recovery: merge must NOT overwrite non-empty STEP_1 thread.
  let commentsSavesOnRetry = 0;
  class TrackingRetryStore extends RunStore {
    async saveCommentsFile(directory, comments) {
      commentsSavesOnRetry++;
      return super.saveCommentsFile(directory, comments);
    }
  }

  const retryStore = new TrackingRetryStore(dataDir);
  const secondAttempt = await retryStore.cleanupPendingRuns();
  assert.equal(commentsSavesOnRetry, 0, "Retry must not overwrite existing/modified target item comments");
  assert.equal(secondAttempt.failed.length, 0);
  assert.equal(secondAttempt.pendingLeftovers.length, 0);
  assert.equal(secondAttempt.removed.length, 1);
  assert.equal(secondAttempt.removed[0].id, recoveryId);
  assert.deepEqual(JSON.parse(await readFile(join(runDir, "comments.json"), "utf8")), expectedLatest);
  assert.deepEqual(await retryStore.listPendingLeftovers(), []);
});

test("comments recovery does not resurrect user-deleted last comment after manifest restored=true write fails with persistent EBUSY across restarts", async (t) => {
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  const execFileAsync = promisify(execFile);

  const { dataDir, initialComments } = await seedStore(t);
  const runDir = join(dataDir, "runs", RUN_ID);
  const pendingRoot = join(dataDir, "runs", ".cleanup-pending");
  const recoveryId = await triggerPendingCommentsRecovery(dataDir, "EBUSY");

  const manifestBefore = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
  const backupFile = manifestBefore.commentRecoveries[recoveryId].backupFile;

  // 1st recovery restores comments.json cleanly, then fails with persistent EBUSY writing restored=true to manifest.json.
  class ManifestEbusyStore extends RunStore {
    async updatePendingCleanupManifest() {
      throw makeLockError("EBUSY", "Simulated persistent EBUSY lock updating manifest.json");
    }
  }

  const firstRecoveryStore = new ManifestEbusyStore(dataDir);
  const firstAttempt = await firstRecoveryStore.cleanupPendingRuns();
  assert.equal(firstAttempt.restored.length, 0);
  assert.equal(firstAttempt.removed.length, 0);
  assert.equal(firstAttempt.failed.length, 1);
  assert.equal(firstAttempt.failed[0].code, "locked");
  assert.equal(firstAttempt.pendingLeftovers.length, 1);
  assert.deepEqual(await firstRecoveryStore.comments(RUN_ID), initialComments);

  // Manifest still does not record restored=true because the write failed.
  const manifestAfterFirst = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
  assert.notEqual(manifestAfterFirst.commentRecoveries?.[recoveryId]?.restored, true);

  // Separate Node process deletes the LAST comment on restored STEP_1 and edits surviving STEP_2.
  const storeModulePath = join(__dirname, "..", "dist", "store.js");
  await execFileAsync(
    process.execPath,
    [
      "-e",
      `
        const { RunStore } = require(${JSON.stringify(storeModulePath)});
        (async () => {
          const store = new RunStore(${JSON.stringify(dataDir)});
          const deleted = await store.changeComment(${JSON.stringify(RUN_ID)}, ${JSON.stringify(STEP_1)}, {
            id: ${JSON.stringify(COMMENT_1)},
            action: "delete",
          });
          if (!Array.isArray(deleted) || deleted.length !== 0) {
            throw new Error("Expected empty thread after deleting last comment");
          }
          const edited = await store.changeComment(${JSON.stringify(RUN_ID)}, ${JSON.stringify(STEP_2)}, {
            id: ${JSON.stringify(COMMENT_2)},
            action: "edit",
            text: "Edited surviving step 2 note after deleting restored step 1 comment",
          });
          if (!Array.isArray(edited) || edited.length !== 1) {
            throw new Error("Expected edited thread on step 2");
          }
        })().catch((err) => { console.error(err); process.exit(1); });
      `,
    ],
    { cwd: join(__dirname, "..") },
  );

  // Public comments() view already reflects STEP_1 as empty (absent) and STEP_2 as edited.
  const readerStore = new RunStore(dataDir);
  const visibleBeforeRetry = await readerStore.comments(RUN_ID);
  assert.equal(visibleBeforeRetry[STEP_1], undefined, "User-deleted STEP_1 thread must appear empty");
  assert.equal(visibleBeforeRetry[STEP_2].length, 1);
  assert.equal(
    visibleBeforeRetry[STEP_2][0].text,
    "Edited surviving step 2 note after deleting restored step 1 comment",
  );

  // Even if another retry hits persistent EBUSY on manifest.json again, STEP_1 must remain deleted.
  const blockedRetryStore = new ManifestEbusyStore(dataDir);
  const blockedRetry = await blockedRetryStore.cleanupPendingRuns();
  assert.equal(blockedRetry.restored.length, 0);
  assert.equal(blockedRetry.failed.length, 1);
  assert.equal((await blockedRetryStore.comments(RUN_ID))[STEP_1], undefined);

  // Release EBUSY and run recovery in a brand-new Node process -> must NOT resurrect COMMENT_1,
  // must preserve STEP_2 edit, and must clean up stale backup, manifest, and empty tombstone.
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "-e",
      `
        const { RunStore } = require(${JSON.stringify(storeModulePath)});
        (async () => {
          const store = new RunStore(${JSON.stringify(dataDir)});
          const result = await store.cleanupPendingRuns();
          process.stdout.write(JSON.stringify(result));
        })().catch((err) => { console.error(err); process.exit(1); });
      `,
    ],
    { cwd: join(__dirname, "..") },
  );
  const finalResult = JSON.parse(stdout);
  assert.equal(finalResult.restored.length, 0, "Deleted comment must never be resurrected");
  assert.equal(finalResult.removed.length, 1);
  assert.equal(finalResult.removed[0].id, recoveryId);
  assert.equal(finalResult.failed.length, 0);
  assert.equal(finalResult.skipped.length, 0);
  assert.equal(finalResult.pendingLeftovers.length, 0);

  const finalOnDisk = JSON.parse(await readFile(join(runDir, "comments.json"), "utf8"));
  assert.deepEqual(finalOnDisk, visibleBeforeRetry, "Disk comments.json must have no resurrected thread and no leftover empty array");
  assert.equal(Object.hasOwn(finalOnDisk, STEP_1), false);
  const freshCheckStore = new RunStore(dataDir);
  assert.deepEqual(await freshCheckStore.comments(RUN_ID), visibleBeforeRetry);
  assert.deepEqual(await freshCheckStore.listPendingLeftovers(), []);
  assert.equal(await stat(join(pendingRoot, backupFile)).then(() => true, () => false), false);
  assert.equal(await stat(join(pendingRoot, "manifest.json")).then(() => true, () => false), false);
});

test("comments recovery preserves backup and manifest when run directory lstat returns EACCES/EPERM/EBUSY", async (t) => {
  for (const errCode of ["EACCES", "EPERM", "EBUSY"]) {
    await t.test(`run directory lstat fails with ${errCode}`, async (st) => {
      const { dataDir, initialComments } = await seedStore(st);
      const runDir = join(dataDir, "runs", RUN_ID);
      const pendingRoot = join(dataDir, "runs", ".cleanup-pending");

      const recoveryId = await triggerPendingCommentsRecovery(dataDir, "EPERM");
      const manifestBefore = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
      const backupFile = manifestBefore.commentRecoveries[recoveryId].backupFile;
      const backupPath = join(pendingRoot, backupFile);

      // Simulate EACCES/EPERM/EBUSY on runDir lstat (including across a RunStore restart).
      class RunDirAccessErrorStore extends RunStore {
        async lstatPath(path) {
          if (path === runDir) {
            throw makeLockError(errCode, `Simulated ${errCode} on run directory lstat`);
          }
          return super.lstatPath(path);
        }
      }

      const blockedStore = new RunDirAccessErrorStore(dataDir);
      const blockedResult = await blockedStore.cleanupPendingRuns();
      assert.equal(blockedResult.removed.length, 0, "Must never delete backup on access/lock error");
      assert.equal(blockedResult.restored.length, 0);
      assert.equal(blockedResult.failed.length, 1);
      assert.equal(
        blockedResult.failed[0].code,
        errCode === "EBUSY" ? "locked" : "permission_denied",
      );
      assert.equal(blockedResult.pendingLeftovers.length, 1);
      assert.equal(blockedResult.pendingLeftovers[0].kind, "comments_recovery");
      assert.equal(blockedResult.pendingLeftovers[0].id, recoveryId);

      // Verify BOTH the backup file and pending manifest entry remain intact on disk.
      assert.equal(await stat(backupPath).then(() => true, () => false), true, "Backup file must remain on disk");
      const manifestStillPresent = JSON.parse(await readFile(join(pendingRoot, "manifest.json"), "utf8"));
      assert.ok(manifestStillPresent.commentRecoveries?.[recoveryId], "Manifest entry must remain intact");

      // Simulate RunStore restart while error still active -> pending leftover still surfaced, backup still preserved.
      const restartedBlockedStore = new RunDirAccessErrorStore(dataDir);
      const leftoversWhileBlocked = await restartedBlockedStore.listPendingLeftovers();
      assert.equal(leftoversWhileBlocked.length, 1);
      assert.equal(leftoversWhileBlocked[0].id, recoveryId);
      const blockedAgain = await restartedBlockedStore.cleanupPendingRuns();
      assert.equal(blockedAgain.removed.length, 0);
      assert.equal(blockedAgain.failed.length, 1);
      assert.equal(await stat(backupPath).then(() => true, () => false), true);

      // Clear the access/lock error and restart RunStore -> recovery restores original comments and cleans up!
      const freshStore = new RunStore(dataDir);
      const recovered = await freshStore.cleanupPendingRuns();
      assert.equal(recovered.failed.length, 0);
      assert.equal(recovered.skipped.length, 0);
      assert.equal(recovered.pendingLeftovers.length, 0);
      assert.equal(recovered.restored.length, 1);
      assert.equal(recovered.restored[0].id, recoveryId);

      assert.deepEqual(JSON.parse(await readFile(join(runDir, "comments.json"), "utf8")), initialComments);
      assert.deepEqual(await freshStore.comments(RUN_ID), initialComments);
      assert.deepEqual(await freshStore.listPendingLeftovers(), []);
      assert.equal(await stat(backupPath).then(() => true, () => false), false);
    });
  }
});
