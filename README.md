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

<p align="center"><strong>Review your AI coding agents’ test evidence in one desktop app. See before-and-after screenshots and logic checks from your local projects and Git worktrees.</strong></p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.2/Alibai_0.2.2_universal.dmg">
    <img alt="Download Alibai for macOS (Universal DMG)" src="https://img.shields.io/badge/Download_for_macOS-Universal_DMG-B8431C?style=for-the-badge&amp;logo=apple&amp;logoColor=white&amp;labelColor=14171D">
  </a>
</p>

<p align="center">
  macOS 12+ (Universal) · Windows 11 x64 and Ubuntu 24.04 LTS x64 preview builds ·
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

| Platform | Installer | How to install |
| --- | --- | --- |
| macOS 12+ (Apple Silicon and Intel) | Universal `.dmg`, [GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases) | Open the signed and notarized disk image, drag **Alibai.app** to **Applications**, and launch it. |
| Windows 11 x64 | NSIS `.exe` preview | Run the `*-setup.exe` installer and open **Alibai** from Start. |
| Ubuntu 24.04 LTS x64 | `.deb` preview | Run `sudo apt install` with the local path to the downloaded `.deb`, then open **Alibai** from your app menu. |

Find Windows and Ubuntu preview installers in the artifacts of [pull-request CI runs](https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml) where the corresponding desktop job passed. GitHub Releases currently provides the macOS installer.

1. In the app’s first-run setup or **Settings → CLI**, select **Install CLI**. Open a new terminal and run `alibai --version`. On Ubuntu, sign out and back in if the app prompts you to do so.
2. In **Settings → Agents**, install the Alibai skill for your coding agent. Ask it to *“test this with alibai.”* For UI checks, you can save device and viewport presets in **Settings → Test Devices**.

<a name="try-the-example"></a>

### Try a quick case from the terminal

With Git and the `alibai` CLI installed, run these commands from a Git working tree.

```sh
alibai run start --title "Cart total rounding"
alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
alibai run end --verdict pass --summary "The cart total rounds to 0.30."
```

Open **Case files** in Alibai to review the result. For a case with screenshots, see the [cart example](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example).

## Why Alibai?

When an agent says a fix passed, open the case to see what it checked and what changed. Cases update live as your agents record steps and results.

- Review cases from multiple repositories and Git worktrees in one view. Recordings stay on the machine where they were made.
- Compare UI screenshots with a slider or a Figma frame. Group captures by device, OS, or viewport width and check logic inputs, actual results, and expected values.
- Comment on individual exhibits and share selected evidence in a standalone HTML report. The app supports English, Korean, and Japanese.

## Use cases

| When | What you get | Ask your agent |
| --- | --- | --- |
| Working across repositories | Captures and verdicts in one case list, filterable by project | "Test this branch's changes with alibai." |
| Reviewing a UI fix | Before-and-after screenshots you can compare and share | "Reproduce the bug and test the fix with alibai." |
| Checking a Flutter app | The same scenario captured before and after on a simulator or emulator | "Test checkout on the Android emulator with alibai." |
| Changing validation logic | Results and errors for the same inputs, alongside the expected values | "Test the discount calculation with alibai, including invalid input." |
| Handing over to QA | Case verdicts and selected evidence in one report | "Test each case in this ticket with alibai." |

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

Open **Settings → Test Devices**. Choose from the devices available on your machine in **App devices**, or pick viewport widths in **Web widths**. Save a preset to reuse it across your repositories and Git worktrees. Run `alibai devices` to see available targets from your terminal. [Test target commands](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

If you ask the agent to test without a preset or a target, it shows the available options and saves your selection as the default.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="App devices tab with iOS and Android device and OS grids" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="Web widths tab with selectable viewport widths" width="860">

## Compare evidence by target

Open a case with multiple recorded targets and select **Grouped** in the evidence toolbar. Web cases compare screen widths. App cases compare **Device** or **OS**. Open a cell to inspect it, or select action rows and checks without a target to include them in an HTML or PDF report.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="Grouped evidence comparing the basket rounding test at 375px and 1440px" width="860">

## Capture checkpoints and compare designs

Use `alibai capture start` to install and launch a built `.app` on an iOS simulator (macOS) or a single APK on an Android emulator. Drive the app and record a named checkpoint with `alibai capture --session <id> --checkpoint <name>`. Alibai checks the installed file contents, the foreground process, and the selected Git snapshot. The recorder declares which source produced the build artifact. [Mobile commands and Flutter demo](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

Use `alibai capture` to run a tracked, self-contained HTML app in Chromium. Replay the same named checkpoint in the before and after Git worktrees at the same viewport. Alibai records each rendered build’s fingerprint and shows any missing side. Pass an installed Chromium executable with `--chromium`, or install Chromium Headless Shell with `npx playwright install chromium --only-shell`.

Use `alibai design --checkpoint <name> --frame <file> --figma <frame-url>` to attach a supplied Figma export and link. The comparison reuses the checkpoint’s after image. Add `--app <file>` for a stand-alone, manually recorded design review. `alibai reference` records a separate reference image.

For physical devices, split APKs, and web apps served by a local or hosted server, capture screenshots with your usual browser or device tools and attach them with `alibai step`. Verified iOS capture uses `simctl` and [sim-use](https://github.com/lycorp-jp/sim-use), available on macOS with `brew install lycorp-jp/tap/sim-use`. Android uses `adb`. [Capture requirements and manual workflow](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## Share evidence

1. **Comment on an exhibit.** Use **Comment** or **⌘/Ctrl+Enter** to post. The **⋯** menu lets you edit or delete comments. Comments support **bold**, code, and links.
2. **Choose what to share.** Check individual exhibits or use **Select all** above the timeline. The sticky toolbar at the bottom shows the selection count and lets you clear it.
3. **Export the report.** Choose **HTML report** to save the case summary, selected screenshots, logic checks, and comments in one file. On macOS, choose **PDF** to save through the system print dialog.

Runs are stored locally. The default is `~/.local/share/alibai/runs/` on macOS and Ubuntu and `%LOCALAPPDATA%\alibai\runs\` on Windows. To share a case itself, send its `<run-id>` folder with `run.json`, `screenshots/`, and any `comments.json`. The recipient can open it after running `alibai runs import --from <path>`. Use `alibai runs import` to bring in legacy `.alibai/runs/` folders. Comments in the web demo stay in your browser.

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
| `alibai open` | Open the local viewer. On macOS it opens an installed Alibai app by default. Use `--browser` to open the browser viewer. |
| `alibai prune` | Preview or delete completed records by age or retention count (`--all` for all projects). |

In Alibai, delete completed records individually or select several from the case list. **Settings** shows the local record count and storage used. Use `alibai prune --keep 25 --older-than 30d --dry-run` to preview deleting records older than 30 days while protecting the 25 newest completed records. [Local cleanup options](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="evidence-format-and-git-baseline"></a>
<a name="development-and-testing"></a>

## Documentation & development

- **CLI usage & options:** [CLI reference](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)
- **Run schema & Git snapshots:** [Run format](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md) ([schema v1 & v2](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json))
- **Release history:** [Changelog](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)
- **Contributing & building from source:** [CONTRIBUTING.md](https://github.com/kut7728/alibi-for-ai/blob/main/CONTRIBUTING.md) · [Desktop build guide](https://github.com/kut7728/alibi-for-ai/blob/main/desktop/README.md)
