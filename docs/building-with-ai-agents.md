# How Alibai was built with a team of AI agents

Alibai is a tool for checking what AI coding agents claim to have tested. It was itself designed, built, reviewed, and released by a small team of AI agents, with one human owner making the decisions. This page records how that worked, using only what is visible in this repository's pull requests, reviews, and releases.

## The team

Each agent is a separate bot with one job. The owner talks to the lead; the lead turns decisions into work items and hands them out.

| Agent | Runs on | Job |
| --- | --- | --- |
| Lead | Claude Code | Discusses ideas with the owner, sets direction, and hands work to the other agents. |
| Developer | Codex | Implements features on a branch and owns each pull request until it is ready to merge. |
| Designer | Claude Code | Designs the viewer UI, the brand, the README demo, and the GitHub Pages demo. |
| Cross-check | Claude Code | Reviews pull requests from a different angle than the author. Comment reviews only; it never approves or merges. |
| QA | Cursor | Uses Alibai on a real Flutter app and simulator and records the results as Alibai reports. |

## The workflow

1. **Item.** The owner and the lead agree on a change. The lead records it as a work item with a clear "done means".
2. **Worker.** A worker agent gets its own Git worktree and a written spec, then opens a pull request that follows the [contribution rules](https://github.com/kut7728/alibi-for-ai/blob/main/AGENTS.md).
3. **Independent cross-check.** A second agent, which did not write the code, reviews the pull request. It reproduces problems instead of reading the diff alone, and posts a verdict: *needs fixes* or *mergeable*.
4. **Fix and answer.** The author fixes each finding and answers it in a pull request comment. The reviewer checks again.
5. **Merge.** The owner approves a squash merge. `main` stays linear, one commit per pull request.
6. **Ship.** Merges to `main` deploy the [GitHub Pages demo](https://kut7728.github.io/alibi-for-ai/). Publishing a GitHub release publishes to npm through [Trusted Publishing with provenance](https://github.com/kut7728/alibi-for-ai/pull/12), so no npm token is stored anywhere.

## What the cross-check caught

### Pull request #23: three findings before merge

[#23](https://github.com/kut7728/alibi-for-ai/pull/23) added exhibit comments and HTML/PDF report export. The [first review](https://github.com/kut7728/alibi-for-ai/pull/23#pullrequestreview-6098443870) returned *needs fixes* with three findings:

1. **A deleted comment could come back.** The reviewer opened the same comment in two browser tabs, deleted it in one, and saved an edit in the other. The deleted comment reappeared. The fix separated add, edit, and delete, and an edit to a missing comment now returns a conflict while keeping the draft.
2. **Duplicate exhibit IDs could export the wrong evidence.** Runs with duplicate IDs are now rejected as invalid before they can be selected.
3. **A damaged `comments.json` could break export.** Reports now include the selected evidence with a notice that comments were omitted, and the damaged file is preserved for recovery.

The second review rechecked each case and returned *mergeable*.

### Pull request #30: the installer rejected three times

[#30](https://github.com/kut7728/alibi-for-ai/pull/30) added `alibai skill install`. The cross-check returned *needs fixes* three times in a row:

1. Four findings, including a backup cleanup failure that blocked every retry and an interrupted update that could leave the skill missing.
2. After the fixes, recovery could recursively delete an unrelated sibling directory that only looked like installer state. A filesystem guard in the review setup kept the test files safe.
3. After stricter ownership checks, recovery could still delete a user's file placed inside a recognized staging directory.

Each round made the recovery logic more clever, and each round found a new way for it to touch files it did not own. The fourth version took the opposite approach: **it stopped recovering old runs automatically.** The installer now cleans up only the staging directory it created itself, reports leftovers as warnings, and documents manual restoration. The fourth review returned *mergeable*.

The lesson: when review keeps finding edge cases in clever code, the fix may be less code.

## By the numbers

As of [v0.3.0](https://github.com/kut7728/alibi-for-ai/releases/tag/v0.3.0):

- **30** pull requests, all squash-merged, from 2026-11-26 to 2026-11-29. **11** of them have cross-check reviews on GitHub.
- **3** releases: [v0.1.0](https://github.com/kut7728/alibi-for-ai/releases/tag/v0.1.0) (MVP), [v0.2.0](https://github.com/kut7728/alibi-for-ai/releases/tag/v0.2.0) (comments and reports), and [v0.3.0](https://github.com/kut7728/alibi-for-ai/releases/tag/v0.3.0) (one-command skill install).
- **45** automated tests, run with Chromium on Node.js 22.
- **3** languages for the viewer and READMEs: English, Korean, and Japanese.

## Why this matters for Alibai

AI agents are good at saying "tested, works". The cross-check above only worked because the reviewer reproduced each problem and left evidence a human could follow. Alibai brings the same idea to your own agents: before-and-after screenshots, logic checks with inputs and expected values, and a report you can hand to someone else.
