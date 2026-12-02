<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/logo-light.png" alt="Alibi for AI (alibai) logo" width="240">
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.md">English</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ko.md">한국어</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ja.md">日本語</a>
</p>

<p align="center"><strong>Record and share test evidence from your AI coding agent.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/alibai"><img alt="Latest npm version" src="https://img.shields.io/npm/v/alibai?color=F2C230&amp;labelColor=14171D&amp;label=npm%20version"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="Latest GitHub release" src="https://img.shields.io/github/v/release/kut7728/alibi-for-ai?color=F2C230&amp;labelColor=14171D&amp;label=GitHub%20release"></a>
  <img alt="Requires Node.js 22 or later" src="https://img.shields.io/badge/node-%E2%89%A522-4A5161?labelColor=14171D&amp;label=Node.js">
  <img alt="Viewer languages are English, Korean, and Japanese" src="https://img.shields.io/badge/viewer-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=Viewer">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=License"></a>
</p>

<p align="center">
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en#case/ed073185-0276-4b23-b574-bc89c0f1d33f?view=grouped"><img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero.gif" alt="Save 375px and 1440px as the first web test preset, then watch evidence appear and the verdict update in an open case. See a local deletion confirmation and storage usage on sample records, inspect a booking evidence comment and before-and-after slider, and group a Flutter case by device or OS." width="960"></a>
</p>

<p align="center">
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en#case/fdeda722-dc13-4712-b87c-ffbd3de5ff38">Studio Times mobile demo (iOS)</a> ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en#case/7d7e02ab-6381-46b9-a08d-f2ed4065e594">Android demo</a> ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en#case/c76817ea-45af-4e20-b4f9-bce210824973?view=grouped">Studio Times web demo</a> ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en">Browse demo cases</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">Earlier evidence walkthrough (MP4)</a>
</p>

<details>
<summary>View a still image</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="Cart test evidence with before-and-after screenshots, an exhibit comment, and the HTML and PDF export toolbar" width="860">
</picture>

</details>

## Why Alibai?

AI agents now write and test more code, faster, than a person can check. The bottleneck is no longer the work but the human review of it. When your agent says "Tests passed!", Alibai has it capture each step and compare before and after where it matters, so you can confirm the result is what you wanted by looking at the comparisons alone.

- Compare before-and-after UI screenshots with a slider. Review logic checks alongside their inputs, results, and expected values.
- Review each test run as a case in a local-only browser viewer with English, Korean, and Japanese interfaces. Its summary groups the verdict and counts above the evidence timeline.
- Comment on individual exhibits and send managers or clients a report containing the evidence they need.

## Use cases

| When | What you get | Ask your agent |
| --- | --- | --- |
| Your agent says "fixed it" | Before-and-after screenshots and check results from reproducing the change, not just a claim | "Reproduce the bug and test the fix with alibai." |
| Reporting a fix to a manager or client | Selected exhibits with your comments, saved as one PDF or HTML file | "Test the login fix with alibai." |
| Reviewing a UI pull request | A PDF report of the changed screens to attach to the pull request | "Test the screens changed in this branch with alibai." |
| Checking a Flutter app for regressions | The same scenario captured on the base and current code on an iOS simulator or Android emulator | "Test the checkout flow on the iOS simulator with alibai." |
| Changing calculation or validation logic | Return values or errors for the same inputs before and after, next to the expected value | "Test the discount calculation with alibai, including invalid input." |
| Refactoring | Evidence that the same inputs and screens still behave the same | "Test with alibai that this refactor doesn't change behavior." |
| Sharing a design fix | A slider comparison designers and planners can open without setup | "Test the new card layout with alibai." |
| Handing over to QA | A verdict and evidence for each case in one report | "Test each case in this ticket with alibai." |

Real example: a design refresh of an iOS app, with 7 screens in light and dark mode and 14 before-and-after comparisons. [Open the case](https://kut7728.github.io/alibi-for-ai/?lang=en#case/8ee7dc1c-e30b-43b0-9ac9-5e6056f7a33d).

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/example-ios-design.png" alt="Before-and-after slider for a word detail screen: the light screen before the change and the dark mode screen after it" width="450">
</p>

## Quick start

You’ll need Node.js 22 or later and Git.

1. **Install the CLI and the agent skill.**

   ```sh
   npm i -g alibai
   alibai skill install
   ```

2. **Record a sample logic check.** From any Git working tree, run the following commands.

   ```sh
   alibai run start --title "Cart total rounding"
   alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
   alibai run end --verdict pass --summary "The cart total rounds to 0.30."
   ```

3. **Open the viewer.** Select **Cart total rounding** to see the verdict and the recorded check.

   ```sh
   alibai open
   ```

<a name="try-the-example"></a>

To open an existing case without a global install, run `npx alibai open` in its Git working tree. For a case with screenshots or a local build, see the [cart example](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example) and [source installation](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#install-from-source).

## Set up the agent skill

The installer sets up the skill for detected Claude Code, Codex, and Cursor installations. Use `alibai skill install --agent codex` to select an agent or add `--project` to install in the current Git work tree. Then ask your agent to “test this with alibai.” Claude Code also accepts `/alibai`.

For manual setup, use `alibai skill path` to locate `SKILL.md` and copy its enclosing `alibai` directory to your agent’s skills directory. If discovery is unavailable, [reference the bundled file in your project instructions](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks).

<a name="review-evidence-in-the-browser"></a>

## Pick test targets

Open **Test targets** in `alibai open`. Use **App devices** for iOS and Android device and OS combinations, or **Web widths** for browser viewport widths. Save your picks as a preset and choose a default for each tab. In the terminal, use `alibai devices` to list targets, `alibai devices pick` to select them interactively, or `alibai devices save` to save from a script. [Test target commands](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

If you ask the agent to test a project without presets or specified targets, it shows the available options and saves your selection as the default. After recording the result, it opens or reuses the project's local viewer and shares the URL. You can opt out of opening the viewer.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="App devices tab with iOS and Android device and OS grids" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="Web widths tab with selectable viewport widths" width="860">

## Compare evidence by target

Open a case with multiple recorded targets and select **Grouped** in the evidence toolbar. Web cases compare screen widths. App cases compare **Device** or **OS**. Open a cell to inspect it, or select action rows and checks without a target to include them in an HTML or PDF report. [Try the grouped demo](https://kut7728.github.io/alibi-for-ai/?lang=en#case/8b37f2ac-7506-4585-9d86-4a0e21c44c12?view=grouped)

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="Grouped evidence comparing the basket rounding test at 375px and 1440px" width="860">

## Capture checkpoints and compare designs

Use `alibai capture start` to install and launch a built `.app` on an iOS simulator or a single APK on an Android emulator. Drive the app and record a named checkpoint with `alibai capture --session <id> --checkpoint <name>`. Alibai checks the installed file contents and observes the launched process in the foreground before and after each screenshot. It also checks the selected Git snapshot. The recorder declares which source produced the build artifact. [Mobile commands and Flutter demo](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

Use `alibai capture` to run a tracked, self-contained HTML app in Chromium. Replay the same named checkpoint in the base and final Git worktrees at the same viewport. Alibai records each rendered build’s fingerprint and shows any missing side. Pass an installed Chromium executable with `--chromium`, or install Chromium Headless Shell with `npx playwright install chromium --only-shell`.

Use `alibai design --checkpoint <name> --frame <file> --figma <frame-url>` to attach a supplied Figma export and link. The comparison reuses the checkpoint’s final image. Add `--app <file>` for a stand-alone, manually recorded design review. `alibai reference` records a separate reference image.

For physical devices, split APKs, and web apps served by a local or hosted server, capture screenshots with your usual browser or device tools and attach them with `alibai step`. Verified iOS capture uses `simctl` and [sim-use](https://github.com/lycorp-jp/sim-use), available on macOS with `brew install lycorp-jp/tap/sim-use`. Android uses `adb`. [Capture requirements and manual workflow](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## Share evidence

1. **Comment on an exhibit.** Use **Comment** or **⌘/Ctrl+Enter** to post. The **⋯** menu lets you edit or delete comments. Comments support **bold**, code, and links.
2. **Choose what to share.** Check individual exhibits or use **Select all** above the timeline. The sticky toolbar at the bottom shows the selection count and lets you clear it.
3. **Export the report.** Choose **HTML report** to download a self-contained file with the case summary, selected screenshots, logic checks, and comments. Choose **PDF**, then **Save as PDF** in the browser’s print dialog.

To share the case itself, copy its `run.json`, `screenshots/`, and any `comments.json` from `.alibai/runs/<run-id>/`. The recipient can place them in the same location in their Git working tree and run `alibai open`. Comments you write in the live demo stay in your browser.

<a name="record-test-evidence"></a>

## Commands

| Command | Purpose |
| --- | --- |
| `alibai run start` | Start a test case. |
| `alibai step` | Record a UI step with screenshots. |
| `alibai capture start` | Install and launch an app on a simulator or emulator. |
| `alibai capture` | Capture and pair verified mobile or browser checkpoints. |
| `alibai design` | Compare a supplied design frame and an app capture. |
| `alibai reference` | Record a separate reference image. |
| `alibai check` | Record a logic check. |
| `alibai run end` | Save the verdict and summary. |
| `alibai list` | List recorded cases. |
| `alibai open` | Open the local viewer. |
| `alibai prune` | Preview or delete completed records by age or retention count. |

In the local viewer, delete completed records individually or select several from the case list. **Settings** shows the record count and storage used locally. Use `alibai prune --keep 25 --older-than 30d --dry-run` to preview deleting records older than 30 days while protecting the 25 newest completed records. [Local cleanup options](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="evidence-format-and-git-baseline"></a>
<a name="development-and-testing"></a>

See the [CLI reference](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md) for examples, options, and development setup. See the [run format](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md) for the [version 1 schema](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json), Git snapshots, hashing, and locking. Changes by version are in the [changelog](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md).
