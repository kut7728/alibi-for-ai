# CLI reference

[Quick start](../README.md#quick-start) covers downloading the Alibai macOS Desktop App and installing the `alibai` CLI and agent skills from inside the app (**Settings → CLI** and **Settings → Agents**). Run recording commands (`run start`, `step`, `capture`, `design`, `reference`, `check`, `run end`) in the Git working tree you want to test; `alibai open`, `alibai list`, `alibai prune`, `alibai devices`, and `alibai runs import --from <dir>` also work outside a Git repository.

## Install the agent skill

In the Alibai desktop app, open **Settings → Agents** (or first-run onboarding) to install and update the bundled Alibai skill via the shared `~/.agents/skills` path or agent-specific paths across supported AI coding agents.

From the terminal, `alibai skill install` copies the bundled skill for every agent detected in your home directory. Repeat `--agent` or pass a comma-separated list such as `--agent claude,codex` to choose agents explicitly.

| Agent | Detected by | User install path | `--project` path |
| --- | --- | --- | --- |
| Claude Code (`claude`) | `~/.claude` | `~/.claude/skills/alibai` | `.claude/skills/alibai` |
| Codex (`codex`) | `~/.codex` or `~/.agents` | `~/.agents/skills/alibai` | `.agents/skills/alibai` |
| Cursor (`cursor`) | `~/.cursor` | `~/.cursor/skills/alibai` | `.agents/skills/alibai` |
| Antigravity (`antigravity`) | `~/.gemini/config`, `~/.gemini/antigravity`, `~/.gemini/antigravity-cli`, or `~/.gemini/antigravity-ide` | `~/.gemini/config/skills/alibai` | `.agents/skills/alibai` |

If no agent is detected, the installer uses the shared `.agents/skills/alibai` directory and prints a notice. With `--project`, paths are relative to the Git work tree root. Codex, Cursor, and Antigravity share one project copy, which is reported once under the first selected agent for that path.

Repeat the command to update an installed skill. An identical copy is `up to date`. An existing skill whose `SKILL.md` has `name: alibai` in its frontmatter is `replaced` when its contents differ. Replacement copies the bundled directory in full, including removing any previous files that are absent from the bundle. To replace any other entry at the target path, explicitly pass `--force`.

The agent configuration directories along the target path and the `skills` directory must be real directories, even with `--force`. If the swap fails, the installer tries to restore the previous copy from that attempt. Staging directories and backups from earlier attempts stay in place, and the installer warns with their paths. If an interruption leaves the skill missing, the reported staging directory may contain the old copy under `previous` for manual restoration.

`alibai skill path` prints the absolute path to the bundled `SKILL.md`. User-level installs and the path command also work outside a Git work tree.

## Record a case

Replace `before.png` and `after.png` with screenshots you have already captured. Relative screenshot paths resolve from the directory where you run the command.

```sh
alibai run start --title "Login fix" --platform flutter --agent Codex
alibai step --action "Tap Sign in" --before before.png --after after.png --result pass
alibai check --target validateLogin --input '{"email":"a@example.com"}' \
  --before false --after true --expected true --result pass
alibai run end --verdict pass --summary "Login succeeds with a valid email."
```

| Command | Required | Optional |
| --- | --- | --- |
| `alibai run start` | `--title <title>` | `--platform <flutter\|ios\|android\|web>` (default `web`), `--agent <name>`, `--base <ref>`, `--preset <name>` to record the preset used |
| `alibai step` | `--action <action>` and at least one of `--before <file>` and `--after <file>` | `--note <text>`, `--result <result>`, `--dpr <number>`, target flags, `--run <id>` |
| `alibai capture` | `--checkpoint <name>`, `--side <base\|final>`, `--entry <file>`, `--viewport <WxH>`, `--chromium <executable>` | `--source <worktree>`, `--replay <selectors.json>`, `--mobile`, `--run <id>` |
| `alibai capture start` | `--platform <ios\|android>`, `--side <base\|final>`, `--device <id>`, `--app-id <id>`, `--artifact <app-or-apk>` | `--source <worktree>`, `--aapt <aapt2-executable>` for Android, `--run <id>` |
| `alibai capture` with a mobile session | `--session <id>`, `--checkpoint <name>` | `--run <id>` |
| `alibai design` | `--checkpoint <name>`, `--frame <file>` | `--figma <frame-url>`, `--app <file>` for a stand-alone comparison, target flags, `--run <id>` |
| `alibai reference` | `--checkpoint <name>`, `--image <file>` | Target flags, `--run <id>` |
| `alibai check` | `--target <target>`, `--input <json>`, `--before <json>`, and at least one of `--after <json>` and `--error <text>` | `--expected <json>`, `--result <result>`, `--run <id>` |
| `alibai run end` | `--verdict <result>` | `--summary <text>`, `--run <id>` |

- **Central storage.** Runs are stored centrally in a user-scoped data directory (`$XDG_DATA_HOME/alibai/runs/<run-id>/` or `~/.local/share/alibai/runs/<run-id>/` on macOS and Linux; `%LOCALAPPDATA%\alibai\runs\<run-id>\` on Windows) so one viewer can browse every repository and linked Git worktree without writing `.alibai/runs/` inside repositories. Set `ALIBAI_DATA_DIR` to an **absolute** directory path to override `<ALIBAI_DATA_DIR>/runs/<run-id>/` (relative or blank values are rejected upfront across the CLI and viewer).
- **Run selection.** Recording commands and `run end` auto-select the most recently started open run from the **exact same Git worktree** so concurrent linked worktrees of the same repository never hijack each other's active run. Pass `--run <id>` to target any open run UUID in central storage directly. Ended runs cannot accept new exhibits.
- **Screenshots.** Supported extensions are PNG, JPG, JPEG, and WebP, regardless of case. Step numbering starts at 1. Omit `--note` to leave it blank.
- **Check values.** Use a JSON value, including `null` when you mean an explicit null result. Quote JSON strings as in `--after '"ok"'` and pass negative numbers as in `--before=-1`. To preserve integers outside JavaScript’s safe range (±9,007,199,254,740,991), pass them as JSON strings.
- **Results and verdicts.** Use `pass`, `fail`, or `info`. Exhibit results default to `info`. The run verdict is required and Alibai generates a one-line summary if you omit `--summary`. Use one or two sentences on one line for observed results and important verification gaps. Leave out metadata already shown elsewhere in the viewer.

For a check that threw an exception, record the error code, name, or message.

```sh
alibai check --target parseAge --input '"invalid"' --before null --error TypeError --result fail
```

Use `--form-factor`, `--device`, `--os`, and `--viewport` to record the target for a UI step or logic check. Form factors are `small-phone`, `large-phone`, `tablet`, `foldable`, `desktop`, and `custom`. Use an OS label such as `"iOS 17.5"` or `"Android 14 (API 34)"`. The viewport can be dimensions such as `375x667`, a width such as `375px`, or a label such as `"mobile 375px"`. `alibai step` checks that `--before` and `--after` screenshots have matching dimensions and that numeric `--viewport` values (`WxH` or `<W>px`) match the actual image dimensions at a valid device pixel ratio (or the explicit `--dpr <number>`). For Retina/HiDPI web captures, pass explicit CSS `--viewport` dimensions (for example `--viewport 375x812`) or `--dpr 2`, and use CDP device emulation (or Playwright `viewport`) instead of macOS `--window-size`, which clamps narrow browser windows. When a step omits `--viewport`, Alibai derives logical CSS dimensions from `--dpr` or PNG `pHYs` DPI metadata when present, otherwise falling back to physical pixel dimensions (and warning on stderr for `web` runs). The viewer filters web evidence by viewport and app evidence by device or OS. It displays stored viewport labels as recorded and normalizes dimensions such as `375x667` and width labels such as `375px` into the same `375px` width column. The platform set by `alibai run start --platform` determines how all evidence in a case is displayed. Select All applies to the visible exhibits when a filter is active.

See the [run format](format.md#git-baseline-and-snapshots) for baseline selection and the Git data captured at run start and end.

## Capture and compare checkpoints

`alibai capture` runs a tracked, self-contained UTF-8 HTML app in a fresh Chromium profile with external resources blocked. It supports inline CSS and JavaScript and inlined images and fonts. The HTML file can be up to 4 MiB. Use an installed Chromium executable, such as Chrome, or download the [Playwright Chromium Headless Shell](https://playwright.dev/docs/browsers#chromium-headless-shell) with `npx playwright install chromium --only-shell`. Set `chromium` to the absolute path to the executable. Alibai keeps the browser sandbox enabled.

Run these commands in the final worktree. This example assumes both revisions contain a tracked `index.html` with a `#booking` button. Choose a baseline commit that differs from the final source. Keep the final snapshot stable from `run start` through capture. Store replay files outside the worktree if you generate them after starting a run.

```sh
base_sha=$(git merge-base HEAD origin/main)
scratch=$(mktemp -d)
git worktree add --detach "$scratch/base" "$base_sha"
printf '%s\n' '["#booking"]' > "$scratch/replay.json"
alibai run start --title "Review booking" --platform web --base "$base_sha"
alibai capture --checkpoint open-booking --side base --source "$scratch/base" \
  --entry index.html --viewport 375x640 --chromium "$chromium" --replay "$scratch/replay.json"
alibai capture --checkpoint open-booking --side final \
  --entry index.html --viewport 375x640 --chromium "$chromium" --replay "$scratch/replay.json"
```

Checkpoint names use lowercase letters, digits, hyphens, and underscores. The optional replay file lists CSS selectors to click in order. Each selector must match one visible, enabled element when the click runs. Omit `--replay` to capture the initial screen. Use the same replay bytes for both sides. The adapter uses a CSS-pixel viewport with device pixel ratio 1, sets `screenWidth` and `screenHeight` to the viewport dimensions, and supports sides of 10–2560 pixels. By default (`mobile: false`), a narrow viewport tests responsive width on the host browser; pass `--mobile` to enable mobile device and touch emulation (such as `(pointer: coarse)` and `(hover: none)` media queries).

Alibai checks the clean base commit and the final commit plus any recorded dirty fingerprint against the actual worktrees. For an unchanged file, the checkout bytes must match the committed file. It records a SHA-256 fingerprint of the HTML Chromium executed, capture time, browser version, host kernel and architecture, and viewport. Matching checkpoint and target captures share one exhibit. A different target or absent side shows missing evidence. Identical screenshot pixels are valid when independently captured from distinct build artifacts. An exact retry keeps the first saved acquisition. A changed snapshot, build artifact, or replay for that target is rejected. Verification describes the browser acquisition and its executed file. Use `--verdict` separately to report the outcome of your test.

To compare the same final image to a design, attach the original local export to the capture checkpoint. Use the exact `--viewport`, `--device`, or `--os` if needed to select a target. Use Figma Design’s **Copy link to selection** on the frame and pass the resulting URL as `frame_url`. Alibai stores only the file and node identifiers from the supplied link. It stores the original raster image bytes and labels both the link and image as supplied. Opening the link requires the viewer to click it. [Figma frame sharing](https://help.figma.com/hc/en-us/articles/360040531773-Share-files-and-prototypes)

```sh
alibai design --checkpoint open-booking --viewport 375x640 --frame frame.png --figma "$frame_url"
alibai reference --checkpoint open-booking --image initial-state.png --viewport 375x640
alibai run end --verdict info --summary "Booking evidence is ready for review."
git worktree remove "$scratch/base"
```

For a design-only run, use `alibai design --checkpoint open-booking --frame frame.png --app current.png --figma "$frame_url"`. Omit `--figma` for a locally supplied design image without a Figma link. Supply PNG, JPEG, or WebP files up to 32 MiB. Upload Figma exports and design mockups with `alibai design`, not `alibai reference`: `alibai reference` records an ungrouped reference exhibit and rejects clearly Figma- or mockup-identified inputs (or warns when attaching a reference to an undesigned checkpoint in a design run). Do not register the same checkpoint or final capture again with `alibai step`; each checkpointed `alibai capture` or `alibai design` already groups its screen into a single viewer card, and duplicate `alibai step` or reverse-order `alibai design --app` registrations on the same target are rejected. A reference is a separate exhibit and cannot complete a code pair. `alibai step` continues to register manually supplied screenshots, including one-sided screenshots, for any platform.

For hosted web apps, multi-file web builds, and other unsupported targets, replay with your existing UI tests or browser/device tools. Register their saved screenshots using `alibai step`.

### Capture iOS simulators and Android emulators

Build the base and final apps independently. From the final worktree, start a `flutter`, `ios`, or `android` run. Use a booted iOS simulator UUID or an online Android emulator serial. `capture start` installs or updates the supplied app on that target and starts a new app process. Pick a test target with suitable app data and replay equivalent initial state on both sides.

On iOS, the session uses Xcode’s `simctl` and `sim-use` with a working bundle identifier in the structured foreground response. On Android, put `adb` on `PATH` and set `ANDROID_HOME` to an SDK that includes Android build-tools, or pass `--aapt` with the path to `aapt2`. The Android adapter handles a single APK for the emulator's primary user. Check `command -v sim-use` when using mobile automation. If needed, choose whether to install [sim-use](https://github.com/lycorp-jp/sim-use) with `brew install lycorp-jp/tap/sim-use` on macOS. For Android interaction through sim-use, run `sim-use android init --device <serial>` once on the selected emulator. The Android capture adapter uses `adb` and works independently of that bridge.

```sh
run_id=$(alibai run start --platform flutter --base "$base_sha" --title "Review booking" --json | jq -r .id)
base_session=$(alibai capture start --run "$run_id" --platform ios --side base \
  --source "$base_worktree" --device "$simulator_uuid" --app-id "$bundle_id" --artifact "$base_app")
sim-use ui --device "$simulator_uuid"
sim-use tap --label 'Show booking details' --device "$simulator_uuid" --wait-timeout 3
sim-use ui --device "$simulator_uuid"
alibai capture --run "$run_id" --session "$base_session" --checkpoint open-booking

final_session=$(alibai capture start --run "$run_id" --platform ios --side final \
  --device "$simulator_uuid" --app-id "$bundle_id" --artifact "$final_app")
sim-use ui --device "$simulator_uuid"
sim-use tap --label 'Show booking details' --device "$simulator_uuid" --wait-timeout 3
sim-use ui --device "$simulator_uuid"
alibai capture --run "$run_id" --session "$final_session" --checkpoint open-booking
alibai design --run "$run_id" --checkpoint open-booking --frame frame.png
```

For an Android run, use `--platform android` on `capture start`, `--device <emulator-serial>`, `--app-id <package-id>`, and the single APK on each side. If driving it with sim-use, omit `--wait-timeout` for Android taps. The agent or tester controls builds, input data, and actions. Pairing uses the same checkpoint, actual app ID, device identity and OS build, and observed screenshot dimensions. Android combines the emulator serial and AVD name with a fingerprint of its persisted userdata ID. Record a usable side even if the other is missing.

The session attests the selected worktree’s commit and dirty fingerprint at session creation and checks that snapshot again when capturing. **The artifact’s origin from that worktree is supplied by the recorder.** Alibai observes the local artifact, matches the installed bytes, and checks the installation and foreground process before and after acquisition. iOS uses the file paths and contents in the `simctl` app bundle. Android fingerprints the installed base APK found by the package manager. Installation and process identities invalidate old sessions after detectable reinstalls, relaunches or reboots. These are sampled checks around a device screenshot. Keep the app active and restart the session after a rebuild, reload or relaunch. Flutter hot reload and live updates can change running state without changing the installed artifact and fall outside the verification scope.

Use `alibai step` for physical devices, split APKs, unsupported app or window states, and environments without usable verification tools. Replay with existing UI tests or available device tools, then save PNGs with `xcrun simctl io "$device_id" screenshot "$path"` or `adb -s "$device_id" exec-out screencap -p > "$path"`. If launching manually in an FVM project, use `fvm flutter run -d <id>` and the DevTools URL printed by Flutter.

### Reproduce the Studio Times mobile demo

The public iOS and Android cases come from separate recordings with their own base and final commits. Their device and session identifiers use public aliases. Both cases compare the booking screen with the same locally supplied synthetic design. [iOS demo](https://kut7728.github.io/alibi-for-ai/?lang=en#case/fdeda722-dc13-4712-b87c-ffbd3de5ff38) · [Android demo](https://kut7728.github.io/alibi-for-ai/?lang=en#case/7d7e02ab-6381-46b9-a08d-f2ed4065e594) · [Web demo](https://kut7728.github.io/alibi-for-ai/?lang=en#case/c76817ea-45af-4e20-b4f9-bce210824973?view=grouped)

Use a fresh test simulator or emulator. Set `repo` to this clone’s absolute path. Install FVM’s Flutter `3.50.1` with `fvm install 3.50.1` if it is missing, then prepare two Git worktrees from the synthetic app source.

```sh
npm ci
npm run build
demo=$(node scripts/prepare-mobile-demo.js)
project=$(printf '%s' "$demo" | jq -r .root)
base_worktree=$(printf '%s' "$demo" | jq -r .base)
base_sha=$(printf '%s' "$demo" | jq -r .baseSha)
xcconfig=$(printf '%s' "$demo" | jq -r .xcodeConfig)
```

For iOS on Apple Silicon with Xcode 27.2, build both artifacts before starting a case. The supplied Xcode configuration selects ARM64 for the simulator.

```sh
(cd "$base_worktree" && XCODE_XCCONFIG_FILE="$xcconfig" fvm flutter build ios --simulator --debug --no-codesign)
(cd "$project" && XCODE_XCCONFIG_FILE="$xcconfig" fvm flutter build ios --simulator --debug --no-codesign)
base_app="$base_worktree/build/ios/iphonesimulator/Runner.app"
final_app="$project/build/ios/iphonesimulator/Runner.app"
bundle_id=org.alibai.studioTimes
```

For Android, run `fvm flutter build apk --debug` in both worktrees. Use `build/app/outputs/flutter-apk/app-debug.apk` and `org.alibai.studio_times`. From `$project`, run the capture commands above with `node "$repo/dist/cli.js"` in place of `alibai`. Record `initial-screen` before opening the booking details and `open-booking` after opening them. Attach the repo’s [supplied synthetic design image](https://github.com/kut7728/alibi-for-ai/blob/main/examples/studio-times-capture/screenshots/7f97e6fe-367c-4aaa-92df-2964b239d6de-design.png) at `open-booking` without a Figma URL. End the run and open it with `node "$repo/dist/cli.js" open` from `$project`. This supplies original mobile evidence for recording while keeping the web demo runnable.

### Reproduce the Studio Times demo

From a clone of this repository with Node.js 22 or later, run the following commands. The script creates a temporary Git project and prints its `root`, run `id`, and `path`. Use `node /absolute/path/to/alibi-for-ai/dist/cli.js open` from that project root to open the actual recorded case.

```sh
npm ci
npm run build
npx playwright install chromium --only-shell
chromium=/absolute/path/to/chrome-headless-shell
node scripts/record-capture-demo.js "$chromium"
```

The demo uses an original synthetic app and a locally rendered design image. A public Figma frame can be added after an original Studio Times frame is approved for public sharing. Verify its share link in a signed-out browser, then attach its original raster export with `alibai design` before ending the run. [Studio Times demo case](https://kut7728.github.io/alibi-for-ai/?lang=en#case/c76817ea-45af-4e20-b4f9-bce210824973?view=grouped)

## Discover and save test targets

```sh
alibai devices
alibai devices pick
alibai devices save --name release --target 'iPhone SE' --web-width 375 --web-width 1440 --default --json
alibai devices import [--from <path>] [--json]
alibai devices --preset release --json
```

`alibai devices` lists available iOS simulators on macOS, installed iOS runtimes and Android system images, Android AVDs, and devices visible to a running ADB server. It includes web widths of 375, 768, and 1440 CSS pixels. Discovery leaves simulators and emulators in their current state. Missing tools are reported in `notes`. Installed runtimes and system images indicate available OS packages. Create a simulator or AVD with the platform tools to make one available for a preset.

Presets are stored in a user-scoped shared config file so every repository and linked Git worktree under the same user account sees the exact same presets, with no upper limit on preset count:

- macOS and Linux: `$XDG_CONFIG_HOME/alibai/config.json` (default `~/.config/alibai/config.json`)
- Windows: `%APPDATA%\alibai\config.json`
- Override for isolated environments or tests: set `ALIBAI_CONFIG_DIR` to an **absolute** directory path to store `config.json` there (relative paths are rejected so reads and writes never diverge across working directories).

`alibai devices`, `alibai devices pick`, and `alibai devices save` also work outside a Git working tree, starting with an empty preset list on a fresh install and creating the user config directory and file automatically on the first save.

In a terminal, `alibai devices pick` uses Up/Down to move, Space to toggle, and Enter to save into the shared user config. Choose a name and optionally make it the default.

`alibai devices save --name <name> [--target <id|name>]... [--web-width <px>]... [--default] [--force] [--json]` saves a preset directly into the shared user config without an interactive terminal or extra flags. Supply at least one target or width. Use exact IDs or unique device names from `alibai devices --json`, and positive whole CSS pixel values for custom widths. Repeat either flag to select multiple targets. Saved native targets preserve the selected device ID (simulator UDID, Android AVD name, or ADB serial) so a powered-off target is not silently swapped for another booted device with the same name and OS. An existing name in either the shared config or the worktree's legacy `alibai.config.json` requires `--force`, which writes the replacement to the shared config without modifying `alibai.config.json`. With no `--default`, the existing default assignments stay in effect.

`alibai devices import [--from <path>] [--json]` performs a one-time import of presets from a legacy worktree `alibai.config.json` (or an explicit `--from <path>`) into the shared user config without re-selecting devices. It leaves the original `alibai.config.json` intact. Entries that already match identically in the shared config are skipped cleanly; if any imported preset name collides with an existing shared preset that has different content, the command exits with code 1, reports the conflicting names, and writes no changes. Missing app and web defaults are imported independently: existing shared defaults are kept while any unset app or web default from the legacy config is imported into the shared config.

For compatibility, before import, both `alibai devices` and the local viewer (`GET /api/devices`) fall back to presets and defaults in that worktree's legacy `alibai.config.json` when they are absent from the shared config (visible only inside that worktree until imported). Whenever a preset name or default exists in the shared user config, the shared value takes precedence everywhere so the same preset name resolves consistently across repositories and worktrees. Once a legacy file is imported (or a legacy preset is renamed, deleted, or has its default cleared via the viewer), the original `alibai.config.json` stays untouched on disk, and neither subsequent reads nor repeated `alibai devices import` runs on that file resurrect the removed name or cleared default.

```json
{
  "defaultPreset": "release",
  "presets": {
    "release": {
      "targets": [
        {
          "platform": "ios",
          "formFactor": "small-phone",
          "device": "iPhone SE (3rd generation)",
          "os": "iOS 16.4"
        }
      ],
      "web": { "widths": [375, 1440] }
    }
  }
}
```

The config accepts `presets`, an optional shared `defaultPreset`, and optional `defaultPresets` with `app` and `web` preset names. An individual default takes precedence on its screen. Setting a shared default through `alibai devices pick` or `alibai devices save --default` applies it to both screens and clears the per-screen overrides. Each preset accepts `targets` and optional `web.widths`. Both viewer tabs list every preset. Saving, clearing, or moving targets affects only the active tab’s selection. An empty selection keeps the preset and both defaults. Use Set as default to change the current tab’s default. Extra keys make the config invalid. Fix the shared user config file to resume discovery and editing.

Alibai matches a saved native target's optional `id` (simulator UDID, Android AVD name, or ADB serial) first so an installed powered-off target is never silently swapped for a different booted device with the same name and OS. When a saved `id` is no longer present or is incompatible on the current host, Alibai reports the reason and marks any fallback as `substituted` (or `missing` if no compatible target exists). Without `id` (such as legacy configs), Alibai prefers an exact device and OS match. Substitutions keep the platform and form factor. iOS prefers the same OS major and the nearest version. Android matches and ranks by API level, using the release name as a display label. `min` selects the lowest available compatible version and reports a substitution if it exceeds the project minimum. `latest` selects the highest available version for the form factor.

Discovery reads literal iOS app-target deployment settings and inherited project defaults when they can be determined, or a top-level Podfile platform when no Xcode project exists. For Android, it reads a simple integer `minSdk` or `minSdkVersion` in the app's `android.defaultConfig`. When the Android app has a computed or ambiguous minimum, including `flutter.minSdkVersion`, Alibai reports it as unknown (`minimums.android: null`) and skips Android target selection until it can verify the minimum.

Form factors use device names and available Android logical screen dimensions. Foldable and tablet model names take precedence. A shortest side of at least 600 dp is tablet and 375 dp or less is small phone. Web form factors use the viewport width. Unknown device models with no dimensions use `custom`.

Pass `--preset <name>` to select a named preset. With no name, the CLI combines app targets and web widths from their respective defaults, falling back to `defaultPreset` for either screen. If there is no app default, it uses currently booted iOS simulators and Android emulators. If the screens use different defaults, `selection.presets` gives the source names. `selection.targets` lists rows with `requested` and `status`. The `ok` and `substituted` rows contain a runnable `target`. The `missing` rows contain `reason` and `installCommand`, which contains an install command or guidance for creating the target on a compatible host. Native target IDs are a simulator UDID, an AVD name, or an ADB serial, according to `kind`. Web targets provide a `width`.

### Viewer API

The loopback viewer serves `GET /api/devices` with `targets`, `iosRuntimes`, `androidSystemImages`, `minimums`, `notes`, `presets`, optional `defaultPreset` and `defaultPresets`, host platform and ABI in `host`, and `resolvedPresets` keyed by preset name, matching the effective shared + legacy-fallback preset list shown by `alibai devices`. Its `revision` is the SHA-256 digest of the shared user config file, or of an empty string if the file is absent.

Send same-origin JSON to `PUT /api/devices` with the quoted revision in the `If-Match` header. Writes go only to the shared user config and leave any legacy `alibai.config.json` untouched. Include `screen: "app"` or `screen: "web"` to limit the change to that screen’s targets or default. It returns the effective updated config and shared revision. A stale revision returns 409 with the current effective config and revision. A rename or create-only conflict against any effective (shared or legacy) preset name returns 409 with a text message. A missing preset returns 404, and invalid data or an invalid or missing `If-Match` returns 400.

| Operation | Request body |
| --- | --- |
| Create/update | `{"action":"save","name":"release","preset":{"targets":[],"web":{"widths":[375]}},"setDefault":true}` |
| Create only | Use `"createOnly":true` with `save` |
| Rename | `{"action":"rename","name":"release","newName":"release-check"}` |
| Delete | `{"action":"delete","name":"release"}` |
| Set default | `{"action":"set-default","name":"release"}` |
| Clear default | `{"action":"set-default","name":null}` |

The Pages demo feeds the same helpers sample discovery data and stores preset edits in the browser's localStorage.

## List cases, import runs, and open the viewer

- `alibai list [--all] [--json]` lists recorded runs, newest first. Inside a Git working tree it defaults to the current repository (matching the repository's shared Git common directory across linked worktrees); pass `--all` (or run outside a Git repository) to list runs across all projects.
- `alibai open [--lang <en|ko|ja>] [--run <id>] [--port <port>] [--browser] [--json]` opens the Alibai viewer from any directory, including outside a Git repository.
  - On macOS, when `Alibai.app` is installed in `/Applications` or `~/Applications` (and `--browser`, `--port`, `--lang`, a custom `ALIBAI_DATA_DIR`, and `ALIBAI_NO_DESKTOP_APP=1` are not set), `alibai open` hands off directly to the desktop app via `alibai://` (or `alibai://run/<id>` when `--run <id>` is passed) and exits immediately. If opening the desktop app fails, it automatically falls back to the browser viewer.
  - When the desktop app is not installed (or on Linux/Windows, or when `--browser`, `--port`, `--lang`, a custom `ALIBAI_DATA_DIR`, or `ALIBAI_NO_DESKTOP_APP=1` is used), it starts the viewer on `127.0.0.1` and opens your default browser (jumping to `#case/<id>` when `--run <id>` is given). When launched inside a Git working tree, the browser viewer defaults to that repository's project while letting you switch to **All projects** or any other project; each case row shows its branch and worktree. The local viewer refreshes as you record evidence. Press **Ctrl+C** in the terminal to stop the server.
  - The macOS desktop app also accepts `alibai://`, `alibai://open`, and `alibai://run/<id>` deep links directly from any terminal or app.
- `alibai runs import [--from <dir>] [--json]` copies legacy `.alibai/runs/` records or a shared run directory into central storage without modifying or deleting the originals.
  - Without `--from`, it discovers all linked worktrees of the current repository via `git worktree list --porcelain` and imports runs from each worktree's `.alibai/runs/`.
  - With `--from <dir>`, it accepts either a `runs/` folder containing `<uuid>/run.json` subdirectories or a single `<uuid>/` run directory containing `run.json` directly.
  - Duplicate run UUIDs already present in central storage are skipped idempotently. Legacy `formatVersion: 1` runs imported from a Git worktree have their copied central `run.json` enriched with that worktree's `project` metadata (`formatVersion: 2`) while leaving the source file untouched; external v1 runs outside a Git repository remain valid as `formatVersion: 1`.
  - Runs are validated, checked against symlinks and path traversal, staged in a temporary directory inside central storage, and renamed atomically.
- The viewer uses the URL’s `lang` parameter, then its saved language preference, then the browser’s preferences. It falls back to English. Switch languages in the viewer with **EN / 한 / 日** or set the initial language with `alibai open --lang ko`.

After finishing a run, the bundled skill starts the local viewer in the background or reuses a verified local viewer connected to the same central run store. The agent shares the viewer URL with the run ID, verdict, and summary. Ask the agent to skip opening the viewer if you prefer.

See [Share evidence](../README.md#share-evidence) for comments, selection, and HTML and PDF reports.

To preview grouped exports, append `?view=grouped&by=formFactor` to the case URL fragment so it reads `#case/<run-id>?view=grouped&by=formFactor`. Select exhibits and choose **HTML report** or **PDF**.

## Clean up local records

In the local viewer, use **Record cleanup** to select completed records and choose **Delete selected**. The confirmation dialog shows how many comments will be erased. If a record’s comment count changes after preview, review the confirmation again before retrying. Deletion removes the entire record directory under central run storage (`~/.local/share/alibai/runs/` or `$ALIBAI_DATA_DIR/runs/`), including screenshots and comments. In-progress records stay available.

Open **Settings** to see the number of record directories and their combined file size. The count includes in-progress and unreadable records with a run UUID directory. The viewer measures regular files such as screenshots and comments without following symbolic links. Record deletion and storage usage are available in the local viewer.

```sh
alibai prune --keep 25 --older-than 30d --dry-run
alibai prune --keep 25 --older-than 30d --yes
alibai prune --all --keep 25 --older-than 30d --dry-run
```

`alibai prune [--keep <n>] [--older-than <duration>] [--all] [--dry-run] [--yes] [--json]` requires at least one filter. Inside a Git working tree, it scopes to completed runs belonging to the current repository by default; pass `--all` (or run outside a Git repository) to prune across all projects. It considers valid records with a verdict, ordered newest first by `endedAt` (or `createdAt` for records that lack `endedAt`), then by descending run UUID when timestamps tie.

- `--keep <n>` protects the first `n` completed records in that order. Use a non-negative safe integer. With `--keep 0`, this filter protects zero records.
- `--older-than <duration>` selects records whose timestamp is strictly earlier than the command's start time minus the duration. Use a positive whole number and one lowercase unit: `s` for seconds, `m` for minutes, `h` for hours, `d` for 24-hour days, and `w` for seven-day weeks. The duration in milliseconds must be a safe integer.
- With both filters, a record must be outside the protected newest group and strictly older than the cutoff.

`--dry-run` lists the planned runs and their logical file sizes without changing anything or prompting. An execution with eligible records and no `--yes` prompts in a terminal and defaults to no. Use `--yes` for non-interactive execution. Execution rechecks each planned record under its lock and reports successful deletions separately from records that disappeared, changed, were locked, or could not be removed. If file removal fails after staging a record, the error includes the staging path. Invalid run files are reported as skipped. Cleanup runs only when you request it.

The local viewer serves `GET /api/usage` with `records` and `bytes`. It sends same-origin JSON to `POST /api/runs/delete` with `{"action":"preview","runs":["<run-id>"]}` to get per-run comment counts. To confirm, it posts `{"action":"delete","runs":[{"id":"<run-id>","comments":0}]}` with the reviewed count for each record. The `results` array preserves request order and includes each run's `id` plus `comments`, `deleted: true`, or an `error` for that run.

## Output and exit codes

Add `--json` to any command for machine-readable output. `alibai --help` lists all commands and flags.

| Command | Standard output with `--json` |
| --- | --- |
| `run start`, `step`, `check`, `run end` | `{"id":"…","path":"…"}` with the run ID and absolute path to `run.json` |
| `list` | `{"runs":[…],"invalidRuns":[…]}` (each run includes `project` when recorded) |
| `runs import` | `{"target":"…","sources":[…],"imported":[…],"skipped":[…],"invalid":[…]}` (exits with code 1 if `invalid` is non-empty) |
| `prune` | `{"dryRun":false,"cancelled":false,"planned":[…],"deleted":[…],"bytes":0,"failed":[…],"invalidRuns":[…]}`. Planned entries include `id`, `path` to `run.json`, `title`, `timestamp`, and `bytes`. Deleted entries include `id` and `bytes`. The total counts planned bytes in a dry run and bytes from successful deletions otherwise. Per-record errors in `failed` include `id` and `error` and set exit code 1 after processing the batch. |
| `devices` | The same fields as `GET /api/devices` plus `selection: { source, preset, targets }`. Source is `named`, `default`, or `booted`. |
| `devices pick` | `{"name":"…","preset":{…},"setDefault":true}` after saving in a TTY |
| `devices save` | `{"name":"…","preset":{…},"setDefault":true}` after saving to the shared user config. `setDefault` reflects whether `--default` was supplied. |
| `devices import` | `{"source":"…","target":"…","imported":[…],"unchanged":[…],"conflicts":[…],"defaultsImported":false}` (includes `"error":"…"` and exits with code 1 when `conflicts` is non-empty, leaving the shared config untouched). |
| `open` | `{"url":"…"}` |
| `skill install` | `{"installed":[{"agent":"…","path":"…","status":"…"}]}` with status `installed`, `up to date`, or `replaced`. Reports install warnings in a `warnings` array when present. If a destination fails, adds `"failed":[{"agent":"…","path":"…","error":"…"}]` and exits with code 1 after trying all destinations. |
| `skill path` | `{"path":"…"}` with the absolute path to the bundled `SKILL.md` |
| `--help` | `{"usage":"…"}` |

The `runs` array is newest first. Each entry has `id`, `path`, `title`, `createdAt`, `platform`, and `verdict` (`null` for open runs). Each `invalidRuns` entry contains `id`, `path`, and `error` for a run that could not be read or validated.

Plain `list` and recording commands that select a run automatically skip unreadable runs and warn on stderr. Recording commands still emit warnings in JSON mode. Use `--run <id>` to access a particular run directly.

A command-level error exits with code 1 and writes `{"error":"…"}` to stderr in JSON mode. Individual skill installation failures appear in the `failed` array described above. Successfully recording a `fail` result or verdict exits with code 0.

## Try the cart example

After installing the `alibai` CLI from the Alibai desktop app, clone this repository, copy the [sample case](https://github.com/kut7728/alibi-for-ai/blob/main/examples/cart-rounding/run.json) and its screenshots into a temporary `ALIBAI_DATA_DIR`, and open it in the browser viewer.

```sh
example_data="$(mktemp -d)"
mkdir -p "$example_data/runs"
cp -R examples/cart-rounding "$example_data/runs/8b37f2ac-7506-4585-9d86-4a0e21c44c12"
ALIBAI_DATA_DIR="$example_data" alibai open --browser
```

## Agent skill fallbacks

To install manually, run `alibai skill path` and copy the enclosing `alibai` directory to the user or project skills directory listed above. If skill discovery is unavailable, add the printed absolute path to your agent’s project instructions. Tell the agent to read and follow the file whenever you ask it to test with Alibai.

- **Codex.** Add the instruction to the project’s `AGENTS.md`.
- **Cursor.** Create an **Apply Intelligently** rule in `.cursor/rules/alibai.mdc`. State in the description that it applies to Alibai test requests and put the instruction in the rule body. [Cursor rules documentation](https://cursor.com/docs/rules)
- **Antigravity.** Add the instruction to the project’s `GEMINI.md` or `AGENTS.md`.

## Development and testing

For contributors working from a clone of this repository (requires Node.js 22 or later and Git):

```sh
git clone https://github.com/kut7728/alibi-for-ai.git
cd alibi-for-ai
npm ci
npm run build
npm test
```

To include the browser rendering tests, set `ALIBAI_TEST_CHROMIUM` to a Chromium-based browser executable. For Chrome on macOS, run the following command.

```sh
ALIBAI_TEST_CHROMIUM='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm test
```

To build and test the macOS desktop app and bundled sidecar from source, see [desktop/README.md](../desktop/README.md) and [CONTRIBUTING.md](../CONTRIBUTING.md).
