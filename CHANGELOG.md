# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Add viewer keyboard shortcuts outside text fields and dialogs: `←` / `→` open the previous or next case (like the case pager) and `j` / `k` focus the next or previous exhibit in the timeline, in the local viewer and the GitHub Pages demo. [#33](https://github.com/kut7728/alibi-for-ai/issues/33)

## [0.10.0] - 2026-12-10

### Added

- Centralize run storage across repositories and linked Git worktrees in a user-scoped data directory (`~/.local/share/alibai/runs/<uuid>/` or `$XDG_DATA_HOME/alibai/runs/<uuid>/` on macOS/Linux, `%LOCALAPPDATA%\alibai\runs\<uuid>\` on Windows, overridable with an absolute `ALIBAI_DATA_DIR`), and record forward-compatible `formatVersion: 2` runs with `project` metadata (`name`, `commonDir`, `worktree`, optional sanitized `remote`) that tolerate unknown future fields while preserving strict validation for known fields and continuing to read both `formatVersion: 1` and `2`. [#79](https://github.com/kut7728/alibi-for-ai/pull/79)
- Add `alibai runs import [--from <dir>] [--json]` so existing `0.9.0` users can explicitly migrate legacy `.alibai/runs/` across all worktrees of the current repository (`git worktree list --porcelain`) or from a supplied `runs/` or single `<uuid>/` directory into central storage without modifying originals, skipping duplicate UUIDs, and enriching copied worktree v1 runs to v2. [#79](https://github.com/kut7728/alibi-for-ai/pull/79)
- Add `--all` to `alibai list` and `alibai prune` (defaulting to the current repository inside a Git worktree, and operating across all runs with `--all` or outside a Git repository), allow `alibai open` outside any Git repository, and add project filtering (`?project=...`), a viewer project selector, and branch/worktree display in the case list. [#79](https://github.com/kut7728/alibi-for-ai/pull/79)
- Add Antigravity (`--agent antigravity`) support to `alibai skill install`, including automatic detection of Antigravity installations (`~/.gemini/config`, `~/.gemini/antigravity`, `~/.gemini/antigravity-cli`, `~/.gemini/antigravity-ide`), global installation to `~/.gemini/config/skills/alibai`, and `--project` installation to `.agents/skills/alibai` with shared-path deduplication alongside Codex and Cursor. [#77](https://github.com/kut7728/alibi-for-ai/pull/77)
- Add a "Choose what to record" evidence-mode selection section and ambiguity defaults (UI, Figma, logic/API checks, multi-target grouped captures, and combined runs) to the bundled agent skill. [#92](https://github.com/kut7728/alibi-for-ai/pull/92)

### Changed

- Apply the finalized `05 Proof` brand logo and multi-format favicon set across the multilingual READMEs (`assets/brand/`), local viewer header and static asset server, standalone HTML export (inline SVG favicon data URI and report header lockup), and GitHub Pages demo. [#98](https://github.com/kut7728/alibi-for-ai/pull/98)
- Scope implicit open-run selection in recording commands (`step`, `capture`, `design`, `reference`, `check`, `run end`) to the exact same Git worktree so concurrent sibling worktrees never interfere with each other's active run. [#79](https://github.com/kut7728/alibi-for-ai/pull/79)

## [0.9.0] - 2026-12-09

### Added

- Share device presets across all repositories and linked Git worktrees for the current user account in a user-scoped config file (`~/.config/alibai/config.json` or `$XDG_CONFIG_HOME/alibai/config.json` on macOS/Linux, `%APPDATA%\alibai\config.json` on Windows, overridable with an absolute `ALIBAI_CONFIG_DIR` path), and run `alibai devices`, `alibai devices pick`, and `alibai devices save` even outside a Git repository. Existing `0.8.2` users can migrate worktree `alibai.config.json` presets once without modifying the original file using `alibai devices import` (including `--from <path>` and `--json`). [#66](https://github.com/kut7728/alibi-for-ai/pull/66)
- Add `--mobile` to `alibai capture` for mobile device and touch emulation (`pointer: coarse`, `hover: none`), and `--dpr <number>` to `alibai step` (plus automatic PNG `pHYs` DPI detection) to record accurate logical CSS viewports on Retina and HiDPI displays. [#63](https://github.com/kut7728/alibi-for-ai/pull/63)
- Add repository community guidelines (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`), issue templates, and pull request CI validation. [#65](https://github.com/kut7728/alibi-for-ai/pull/65), [#72](https://github.com/kut7728/alibi-for-ai/pull/72)

### Changed

- Preserve explicit native device IDs (iOS simulator UDIDs, Android AVD names, and ADB serials) in saved presets so powered-off targets are not silently swapped for a different booted device with the same name and OS, and keep the local viewer's **Test targets** tab aligned with CLI preset resolution and legacy suppression. [#66](https://github.com/kut7728/alibi-for-ai/pull/66)
- Update the bundled agent skill to use shared user presets, explain `alibai devices import` for legacy `alibai.config.json` files, boot installed powered-off iOS simulators and Android AVDs selected by a preset, and follow single-card `alibai design` and Retina/CDP web capture workflows. [#63](https://github.com/kut7728/alibi-for-ai/pull/63), [#64](https://github.com/kut7728/alibi-for-ai/pull/64), [#66](https://github.com/kut7728/alibi-for-ai/pull/66)
- Simplify the viewer and exported reports by removing the browser capture details toggle panel while keeping capture provenance in the record and Figma frame links intact, and show phone, tablet, and desktop icons for web targets. [#63](https://github.com/kut7728/alibi-for-ai/pull/63)

### Fixed

- Validate screenshot dimensions and `--viewport` values in `alibai step`, pass screen metrics to Chromium device emulation, merge `WxH` and `<W>px` web viewports into one grouped column, prevent horizontal cropping of desktop thumbnails in grouped view, and show mismatched legacy screenshot pairs side by side in the comparison dialog with a dimension notice. [#63](https://github.com/kut7728/alibi-for-ai/pull/63)
- Prevent duplicate Figma and app cards when mixing `alibai design`, `alibai capture`, and `alibai step`, and reject Figma mockups or wireframes uploaded through `alibai reference` with guidance to use `alibai design`. [#64](https://github.com/kut7728/alibi-for-ai/pull/64)

## [0.8.2] - 2026-12-04

### Changed

- Refresh the English, Korean, and Japanese README hero recordings with a localized Flutter notifications sample showing a supplied Figma frame alongside Before/After comparisons in the timeline and full-screen slider, and clarify that the README demo links open the separate public demo cases.

### Fixed

- Match exported standalone HTML and PDF reports to the live viewer UI: keep timeline captures in a single horizontal row across wide, narrow, and print widths, collapse metadata and capture detail toggles by default while keeping them interactive in exported HTML, and preserve the active light or dark theme when printing. [#59](https://github.com/kut7728/alibi-for-ai/pull/59)
- Keep live viewer timeline captures on a single horizontal row with aligned captions and thumbnails and no horizontal overflow at narrow widths. [#60](https://github.com/kut7728/alibi-for-ai/pull/60)
- Restore user-facing verified-capture copy to Before/After across English, Korean, and Japanese in the live viewer, comparison sliders, capture details, exported reports, demo fixtures, and READMEs. [#61](https://github.com/kut7728/alibi-for-ai/pull/61)

## [0.8.1] - 2026-12-02

### Changed

- Compare two available screenshots directly in timeline and grouped evidence. When three are available, the submitted design sits beside the code comparison and stacks above it on narrow screens.
- Use Record cleanup to review and permanently delete selected completed records. The confirmation names the records and counts their comments, including records outside the current filter.
- Open the demo case list in the README’s language from a single View demo link.

## [0.8.0] - 2026-12-02

### Added

- Pair named checkpoints on iOS simulators, Android emulators with a single APK, or Chromium running a tracked, self-contained HTML app. Mobile sessions verify the installed files and foreground launch around capture. The recorder declares the artifact’s build origin. [#56](https://github.com/kut7728/alibi-for-ai/pull/56)
- Review code comparisons, supplied design images with optional Figma links, and separate reference captures. Design comparisons can reuse the final app screenshot. [#56](https://github.com/kut7728/alibi-for-ai/pull/56)
- Explore Studio Times on iOS, Android, and web in the public demo, and follow the iOS comparison in the English, Korean, and Japanese README recordings. [#56](https://github.com/kut7728/alibi-for-ai/pull/56)

### Changed

- Replay matching checkpoints across Git worktrees with the bundled skill. The mobile workflow covers sim-use setup and manual capture when verification is unavailable. [#56](https://github.com/kut7728/alibi-for-ai/pull/56)

## [0.7.0] - 2026-12-01

### Added

- Save test target presets noninteractively with `alibai devices save`, including an optional shared default and explicit overwrite. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- See when a run is in progress. The local viewer updates evidence, verdicts, and comments as they are recorded, and reports mark exports made while testing was underway. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- Delete completed records individually or in bulk from the local viewer with an inline warning that includes the comment count. Settings shows local record count and storage usage. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- Preview or delete older completed records with `alibai prune`, using age and newest-record retention filters. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)

### Changed

- The bundled skill asks for test targets when a project has no presets and the request specifies none, then saves the chosen targets as the project default. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- After a run ends, the bundled skill opens or reuses the local viewer for the current checkout and shares the verified URL unless the user opts out. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- Explore all five GitHub Pages demo cases in English, Korean, or Japanese. Links with an explicit language open the demo in that language. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)
- Watch the first-run and local evidence workflows in the README GIFs, with a matching recording and live demo link for each language. [#54](https://github.com/kut7728/alibi-for-ai/pull/54)

## [0.6.3] - 2026-11-29

### Added

- Explore three new public demo cases covering a booking button clipped at 375px, Flutter transit app mockups compared by device and OS, and shipping-fee logic checks that include an empty-order error. [#50](https://github.com/kut7728/alibi-for-ai/pull/50)

### Changed

- Read sample comments in English, Korean, or Japanese across all five public demo cases. Add, edit, or remove comments with changes stored in your browser and reflected in HTML and print exports. [#51](https://github.com/kut7728/alibi-for-ai/pull/51)
- Watch the refreshed README demo to see the 375px booking failure, screenshot comparison, comments, report export, and app grouping by device or OS. The Live demo link opens the booking case in grouped view. [#52](https://github.com/kut7728/alibi-for-ai/pull/52)

## [0.6.2] - 2026-11-29

### Fixed

- Align the Before and After captions and screenshot frames when only one screenshot is available in the viewer or exported reports, including on narrow screens. [#47](https://github.com/kut7728/alibi-for-ai/pull/47)

## [0.6.1] - 2026-11-29

- Use the original change request in Alibai case titles and put the verdict, requests, commits, and uncommitted changes in one-line summaries.

## [0.6.0] - 2026-11-29

### Changed

- Identify web and app cases with platform badges, fold case metadata into Details, and show the target beside each exhibit title.
- Compare web evidence by screen width and app evidence by device or OS. Grouped views and reports list checks without a target below the grid.
- Split Test targets into App devices and Web widths, with defaults and saved selections per tab. Select a device group or OS from its heading and find install commands in the summary bar.

### Removed

- Remove grouped column visibility controls and redundant target selection controls. Existing grouped links still open with every column visible.

## [0.5.0] - 2026-11-29

### Added

- Compare the same action across test targets in the viewer's grouped view. Hide individual columns, page through targets on phones, and open the before-and-after slider from a result cell.
- Select entire action rows and export their screenshots and logic checks to grouped HTML and PDF reports.
- Share case URLs that remember the grouping criterion, timeline filter, view, and hidden columns.
- Record an optional form factor, device, OS, and viewport on logic checks.
- Replay the basket demo at phone and desktop widths to show a coupon rounding failure on the phone.

## [0.4.0] - 2026-11-29

### Added

- Discover installed test targets, select and share named presets, and resolve them for local test runs.
- Record device, form factor, OS, and viewport on screenshot evidence and filter exhibits by test target.
- Serve test target discovery and preset updates through the local viewer API, with sample targets and browser storage on the Pages demo.
- Pick test targets in the viewer, manage presets, and copy setup commands for missing runtimes.
- Filter case evidence by form factor, device, OS, or device and OS, and see target details on each exhibit.

## [0.3.0] - 2026-11-29

### Added

- Bundle the Alibai agent skill in the npm package and install or update it for Claude Code, Codex, and Cursor with `alibai skill install`.
- Find the bundled `SKILL.md` for manual setup with `alibai skill path`.

## [0.2.0] - 2026-11-29

### Added

- Compare screenshots in a full-screen slider, open individual images, and copy them to the clipboard. [#15](https://github.com/kut7728/alibi-for-ai/pull/15), [#16](https://github.com/kut7728/alibi-for-ai/pull/16)
- Add, edit, and delete comments on UI steps and logic checks in the local viewer and GitHub Pages demo. [#23](https://github.com/kut7728/alibi-for-ai/pull/23)
- Select exhibits and use the sticky toolbar to download a self-contained HTML report with comments or save it as a PDF from the browser print dialog. [#23](https://github.com/kut7728/alibi-for-ai/pull/23), [#25](https://github.com/kut7728/alibi-for-ai/pull/25)
- Explore a sample case in the public GitHub Pages demo without installing the CLI. [#9](https://github.com/kut7728/alibi-for-ai/pull/9)
- Install the CLI from npm with `npm i -g alibai` or open the viewer with `npx alibai open`. [#11](https://github.com/kut7728/alibi-for-ai/pull/11)

### Changed

- Group the verdict and counts in the case summary, show metadata in a grid, timestamp exhibit headers, and show a compact case pager on phones. [#25](https://github.com/kut7728/alibi-for-ai/pull/25)
- Show comments as cards with timestamps, in-place editing and delete confirmation, basic Markdown, and a ⌘/Ctrl+Enter shortcut to post. [#25](https://github.com/kut7728/alibi-for-ai/pull/25)
- Streamline the English, Korean, and Japanese READMEs and move the CLI and run format details to dedicated reference pages.
- Refresh the README hero GIF and video to show the screenshot slider, exhibit comments, selection, HTML report, and language switching. [#27](https://github.com/kut7728/alibi-for-ai/pull/27)
- Preview the viewer in the README with screenshots and a video, and use the project under the MIT license. [#10](https://github.com/kut7728/alibi-for-ai/pull/10)
- Publish npm releases with Trusted Publishing and provenance, and run tests and validate the viewer template before deploying the Pages demo. [#12](https://github.com/kut7728/alibi-for-ai/pull/12)
- Read the documentation in English, Korean, or Japanese, with English as the default README. [#13](https://github.com/kut7728/alibi-for-ai/pull/13)

### Fixed

- Style the disabled comment button with a subtle outline and keep the evidence selection bar on one row at 320px in all three languages. [#27](https://github.com/kut7728/alibi-for-ai/pull/27)

## [0.1.0] - 2026-11-27

### Added

- Record UI screenshots, logic checks, and verdicts locally with the `alibai` CLI and its versioned JSON evidence format. [#1](https://github.com/kut7728/alibi-for-ai/pull/1)
- Document the repository's commit, branch, pull request, and release conventions for contributors. [#2](https://github.com/kut7728/alibi-for-ai/pull/2)
- Review evidence in a local browser viewer with a timeline, before-and-after screenshot comparisons, and logic check details. [#3](https://github.com/kut7728/alibi-for-ai/pull/3)
- View case files in English, Korean, or Japanese and choose a language from the viewer or CLI. [#4](https://github.com/kut7728/alibi-for-ai/pull/4)
- Guide Claude Code, Codex, and Cursor through replaying the same checks on baseline and current revisions and recording the results. [#5](https://github.com/kut7728/alibi-for-ai/pull/5)
- Inspect staged, unstaged, and non-ignored untracked paths at run start and end. Dirty snapshots exclude `.alibai` and store paths plus a SHA-256 digest when available. Patch and file contents stay out of the record. [#7](https://github.com/kut7728/alibi-for-ai/pull/7)

### Fixed

- Accept loopback Host headers on the viewer port, show a browser tab icon, recognize regional language tags, and distinguish an omitted expectation from an explicit JSON `null` in exception evidence. [#6](https://github.com/kut7728/alibi-for-ai/pull/6)

[Unreleased]: https://github.com/kut7728/alibi-for-ai/compare/v0.10.0...HEAD
[0.10.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/kut7728/alibi-for-ai/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/kut7728/alibi-for-ai/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/kut7728/alibi-for-ai/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/kut7728/alibi-for-ai/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/kut7728/alibi-for-ai/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/kut7728/alibi-for-ai/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/kut7728/alibi-for-ai/releases/tag/v0.1.0
