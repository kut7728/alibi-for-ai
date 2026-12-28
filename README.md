<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-light.svg" />
    <img alt="alibai — Alibi for AI" src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-light.png" width="360" />
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.md">English</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ko.md">한국어</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ja.md">日本語</a>
</p>

<p align="center"><strong>Alibai is a macOS desktop app that collects and reviews AI coding agent test captures and before/after visual proof from all your projects, repositories, and Git worktrees on this Mac — all in one place.</strong></p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.1/Alibai_0.2.1_universal.dmg">
    <img alt="Download Alibai for macOS (Universal DMG)" src="https://img.shields.io/badge/Download_for_macOS-Universal_DMG-B8431C?style=for-the-badge&amp;logo=apple&amp;logoColor=white&amp;labelColor=14171D">
  </a>
</p>

<p align="center">
  macOS 12+ · Apple Silicon &amp; Intel (Universal) · Signed &amp; Notarized ·
  <a href="https://github.com/kut7728/alibi-for-ai/releases">All releases</a>
</p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="Latest macOS app version" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fgithub.com%2Fkut7728%2Falibi-for-ai%2Freleases%2Fdownload%2Fdesktop-latest%2Flatest.json&amp;query=%24.version&amp;prefix=v&amp;color=F2C230&amp;labelColor=14171D&amp;label=macOS%20app"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml"><img alt="GitHub Actions CI status" src="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="App languages are English, Korean, and Japanese" src="https://img.shields.io/badge/app-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=App">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=License"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero.gif" alt="Alibai macOS desktop app showing multiple projects (Studio Times and Kanjiyomi) in one Case files view, opening design and before-and-after UI captures, and comparing screenshots with an interactive slider." width="1120">
</p>

<p align="center">
  Alibai macOS desktop app reviewing Studio Times and Kanjiyomi cases with before/after comparisons ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=en">Explore interactive web demo</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">Watch walkthrough (MP4)</a>
</p>

<details>
<summary>View a still image</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="Cart test evidence with before-and-after screenshots, an exhibit comment, and the HTML and PDF export toolbar" width="860">
</picture>

</details>

<a name="quick-start"></a>

## Install & set up

1. **Download the macOS installer.** Download **[Alibai for macOS (Universal DMG)](https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.1/Alibai_0.2.1_universal.dmg)** (or choose a release from [GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases)). Requires **macOS 12.0 or later** (Universal binary for Apple Silicon and Intel, Developer ID signed and Apple notarized).
2. **Drag to Applications and launch.** Open the `.dmg`, drag **Alibai.app** into **Applications**, and open **Alibai**.
3. **Install the CLI and agent skills from inside the app.** First-run onboarding (and **Settings** anytime via `⌘,` or the menubar tray) sets everything up in one flow:
   - **Install the `alibai` CLI** (`Settings → CLI`): links the bundled `alibai` command for your terminals and AI coding agents.
   - **Install AI agent skills** (`Settings → Agents`): installs the Alibai skill to the shared `~/.agents/skills` path or dedicated paths across supported agents (Claude Code, Codex, Cursor, Antigravity, Gemini CLI, GitHub Copilot CLI, OpenCode, Cline, Kiro, and more).
   - **Save shared test device presets** (`Settings → Test Devices`): pick iOS simulators, Android emulators, and web viewport widths once on this Mac (`~/.config/alibai/config.json`) so every repository and Git worktree reuses them.
   - **Run your first review**: copy the starter prompt to your AI coding agent and watch new cases appear live in the desktop app.

<a name="try-the-example"></a>

### Try a quick case from the terminal

After installing the `alibai` CLI from the Alibai desktop app, you can ask your AI agent to *"test this with alibai"*—or record a sample logic check from any Git working tree:

```sh
alibai run start --title "Cart total rounding"
alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
alibai run end --verdict pass --summary "The cart total rounds to 0.30."
alibai open
```

The recorded case appears automatically in the Alibai desktop app (`alibai open` brings the app forward via `alibai://`). For a case with screenshots, see the [cart example](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example).

## Why Alibai?

AI coding agents now write and test more code, faster, than a person can manually check—often across multiple repositories, branches, and Git worktrees at once. The bottleneck is no longer generating changes, but reviewing whether they actually work. When your agent says *"Tests passed!"*, Alibai has it capture each step and compare before and after where it matters, then brings every case into one macOS desktop app so you can verify results visually at a glance.

- **One desktop app for every project on your Mac:** Every test run recorded with Alibai across different projects, repositories, and linked Git worktrees lands in centralized local storage (`~/.local/share/alibai/runs/`) and refreshes live in one native macOS window, with a menubar tray for recent cases and click-to-open macOS notifications.
- **Strictly local on this Mac:** Alibai collects only the captures and checks recorded through Alibai on your machine—there is no cloud upload, no remote auto-sync across devices, and no background capture of arbitrary OS screenshots.
- **Before/after visual proof & logic checks:** Inspect UI screenshots with a before-and-after slider, compare against Figma frames, group captures across devices/OS versions/viewport widths, and review logic check inputs, results, and expected values side by side.
- **Comment and export shareable reports:** Comment on individual exhibits and export selected evidence as a self-contained HTML report or native macOS PDF. Available in English, Korean, and Japanese.

## Use cases

| When | What you get | Ask your agent |
| --- | --- | --- |
| Working across multiple repos or worktrees | Every agent's captures and verdicts collected in one macOS desktop app, filterable by project | "Test this branch's changes with alibai." |
| Your agent says "fixed it" | Before-and-after screenshots and check results from reproducing the change, not just a claim | "Reproduce the bug and test the fix with alibai." |
| Reporting a fix to a manager or client | Selected exhibits with your comments, exported as one PDF or HTML file | "Test the login fix with alibai." |
| Reviewing a UI pull request | A PDF report of the changed screens to attach to the pull request | "Test the screens changed in this branch with alibai." |
| Checking a Flutter app for regressions | The same scenario captured on the base and current code on an iOS simulator or Android emulator | "Test the checkout flow on the iOS simulator with alibai." |
| Changing calculation or validation logic | Return values or errors for the same inputs before and after, next to the expected value | "Test the discount calculation with alibai, including invalid input." |
| Refactoring | Evidence that the same inputs and screens still behave the same | "Test with alibai that this refactor doesn't change behavior." |
| Sharing a design fix | A slider comparison designers and planners can open without setup | "Test the new card layout with alibai." |
| Handing over to QA | A verdict and evidence for each case in one report | "Test each case in this ticket with alibai." |

Real example: a design refresh of an iOS app, with 7 screens in light and dark mode and 14 before-and-after comparisons.

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/example-ios-design.png" alt="Before-and-after slider for a word detail screen: the light screen before the change and the dark mode screen after it" width="450">
</p>

## Set up the agent skill

Open **Settings → Agents** in the Alibai desktop app to install and keep the bundled Alibai skill up to date—either through the shared `~/.agents/skills` path or agent-specific directories across supported agents (including Claude Code, Codex, Cursor, Antigravity, Gemini CLI, GitHub Copilot CLI, OpenCode, Cline, Kiro, and more).

Once installed, ask your agent to *"test this with alibai."* Claude Code also accepts `/alibai`. The bundled skill guides the agent to choose the evidence that fits the change—before-and-after UI captures, Figma design comparisons, logic or API checks, and multi-target runs—within a single case.

From the terminal (using the CLI installed by the app), you can also manage skills per agent or per project with `alibai skill install --agent codex` or `--project`. For manual setup, use `alibai skill path` to locate `SKILL.md` or [reference the bundled file in your project instructions](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks).

<a name="review-evidence-in-the-browser"></a>

## Pick test targets

Open **Settings → Test Devices** (or **Test targets**) in the Alibai desktop app. Use **App devices** for iOS and Android device and OS combinations, or **Web widths** for browser viewport widths. Save your picks as a preset and choose a default for each tab. Presets are stored in a user-scoped shared config (`~/.config/alibai/config.json`) so every repository and Git worktree on this Mac shares the same list. In the terminal, use `alibai devices` to list targets, `alibai devices pick` to select them interactively, `alibai devices save` to save from a script, or `alibai devices import` to import an existing `alibai.config.json`. [Test target commands](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

If you ask the agent to test without saved presets or specified targets, it shows the available options and saves your selection as the default. After recording the result, the case appears live in Alibai (and `alibai open` focuses the desktop app).

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="App devices tab with iOS and Android device and OS grids" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="Web widths tab with selectable viewport widths" width="860">

## Compare evidence by target

Open a case with multiple recorded targets and select **Grouped** in the evidence toolbar. Web cases compare screen widths. App cases compare **Device** or **OS**. Open a cell to inspect it, or select action rows and checks without a target to include them in an HTML or PDF report.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="Grouped evidence comparing the basket rounding test at 375px and 1440px" width="860">

## Capture checkpoints and compare designs

Use `alibai capture start` to install and launch a built `.app` on an iOS simulator or a single APK on an Android emulator. Drive the app and record a named checkpoint with `alibai capture --session <id> --checkpoint <name>`. Alibai checks the installed file contents and observes the launched process in the foreground before and after each screenshot. It also checks the selected Git snapshot. The recorder declares which source produced the build artifact. [Mobile commands and Flutter demo](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

Use `alibai capture` to run a tracked, self-contained HTML app in Chromium. Replay the same named checkpoint in the before and after Git worktrees at the same viewport. Alibai records each rendered build’s fingerprint and shows any missing side. Pass an installed Chromium executable with `--chromium`, or install Chromium Headless Shell with `npx playwright install chromium --only-shell`.

Use `alibai design --checkpoint <name> --frame <file> --figma <frame-url>` to attach a supplied Figma export and link. The comparison reuses the checkpoint’s after image. Add `--app <file>` for a stand-alone, manually recorded design review. `alibai reference` records a separate reference image.

For physical devices, split APKs, and web apps served by a local or hosted server, capture screenshots with your usual browser or device tools and attach them with `alibai step`. Verified iOS capture uses `simctl` and [sim-use](https://github.com/lycorp-jp/sim-use), available on macOS with `brew install lycorp-jp/tap/sim-use`. Android uses `adb`. [Capture requirements and manual workflow](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## Share evidence

1. **Comment on an exhibit.** Use **Comment** or **⌘/Ctrl+Enter** to post. The **⋯** menu lets you edit or delete comments. Comments support **bold**, code, and links.
2. **Choose what to share.** Check individual exhibits or use **Select all** above the timeline. The sticky toolbar at the bottom shows the selection count and lets you clear it.
3. **Export the report.** Choose **HTML report** to save a self-contained file (with **Reveal in Finder** in the desktop app) containing the case summary, selected screenshots, logic checks, and comments. Choose **PDF** to open the native macOS print dialog and save as PDF.

Outside text fields, **←**/**→** move to the previous or next case and **j**/**k** to the next or previous exhibit in the timeline.

All runs recorded on this Mac are stored locally in `~/.local/share/alibai/runs/<run-id>/` (following `XDG_DATA_HOME` or an absolute `ALIBAI_DATA_DIR`), so the Alibai desktop app automatically collects and filters cases across every repository and linked Git worktree on your machine. To share a case itself with another person, copy its `<run-id>/` folder (`run.json`, `screenshots/`, and any `comments.json`); the recipient can import it with `alibai runs import --from <path>` and view it in Alibai. Existing per-worktree `.alibai/runs/` folders can be imported explicitly without touching the originals using `alibai runs import`. Comments you write in the live web demo stay in your browser.

<a name="record-test-evidence"></a>

## Commands

Once you install the `alibai` CLI from the Alibai desktop app (**Settings → CLI**), both your AI coding agents and terminal workflows can use these commands:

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
| `alibai list` | List recorded cases (current repo by default, `--all` for all projects). |
| `alibai runs import` | Import legacy `.alibai/runs/` or a shared run directory into central storage. |
| `alibai open` | Focus the Alibai desktop app via `alibai://` / `alibai://run/<id>` (pass `--browser` to open the local browser viewer instead). |
| `alibai prune` | Preview or delete completed records by age or retention count (`--all` for all projects). |

In Alibai, delete completed records individually or select several from the case list. **Settings** shows the local record count and storage used. Use `alibai prune --keep 25 --older-than 30d --dry-run` to preview deleting records older than 30 days while protecting the 25 newest completed records. [Local cleanup options](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="evidence-format-and-git-baseline"></a>
<a name="development-and-testing"></a>

## Documentation & development

- **CLI usage & options:** [CLI reference](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)
- **Run schema & Git snapshots:** [Run format](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md) ([schema v1 & v2](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json))
- **Release history:** [Changelog](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)
- **Contributing & building from source:** [CONTRIBUTING.md](https://github.com/kut7728/alibi-for-ai/blob/main/CONTRIBUTING.md) · [Desktop build guide](https://github.com/kut7728/alibi-for-ai/blob/main/desktop/README.md)
