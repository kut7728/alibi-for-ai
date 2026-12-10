---
name: alibai
description: Run tests and record local evidence with Alibi for AI, including UI screenshots and logic outputs from base and current code. Use when asked to test with Alibai, for example "alibai로 테스트해줘".
---

## Choose what to record

Match the recorded evidence to the kind of change before choosing targets or starting a run:

- **UI changed**: Capture matching checkpoints on `base` and `head` using identical reproduction steps (Before/After UI comparison via `alibai capture`, or `alibai step` when verified capture does not apply).
- **Figma frame or link provided**: Attach the design export to the same checkpoint with `alibai design` (reusing the checkpoint's final capture for Figma + Before/After comparison; never use `alibai reference` or add a duplicate `alibai step`).
- **Calculation or validation logic changed**: Record same-input before/after checks with `alibai check`.
- **Multiple devices or viewports**: Repeat the same checkpoints for each target so the viewer compares them side by side in **Grouped** view.
- **No before screen (design-only review)**: Record the Figma export and current app screenshot together with `alibai design --app` (and target flags) in a single command, without a separate `alibai step`.
- **Change spans multiple types**: Record all applicable evidence (UI, design, and logic checks) together inside a single run/case.

When the scope is ambiguous, apply these defaults:

- Even for a logic change, if visible screen output changes, capture UI screenshots in addition to `alibai check`.
- If a Figma link appears in the conversation, ticket, or PR description, find and attach it with `alibai design`; if none exists, omit design comparison without asking.
- For backend or API changes, record before and after responses (HTTP status code and response body as JSON) for the same request via `alibai check`.

## Choose test targets

1. Follow the targets and OS versions explicitly requested in the prompt. Verify their availability with `alibai devices --json`.
2. If the prompt names a preset, read its resolved run targets with `alibai devices --preset <name> --json`.
3. Otherwise read `alibai devices --json` before testing. Device presets are shared across all repositories and Git worktrees for the current user account (stored in the user-scoped alibai config, overridable via an absolute `ALIBAI_CONFIG_DIR` path); as an exception, before import, presets that exist only in a legacy worktree `alibai.config.json` are visible only inside that worktree until imported with `alibai devices import`. If `presets` is nonempty, use `selection.targets`. Alibai applies the app and web defaults or the shared default. Without an app default it selects currently booted iOS simulators and Android emulators.

If the prompt gives no targets or preset and `presets` is empty, briefly show the available device and OS combinations and web widths, then ask once which to test. Recommend one eligible booted device and, when available, a different form factor on the same platform. For web, recommend 375px and 1440px and ask for the browser in the same prompt if needed. Tell the user they can also choose directly in the viewer's **Test targets** tab (which reads and saves the same shared user presets).

Save the user's choices into the shared user preset store with `alibai devices save --name <name> --default --json` (no extra flags needed; the config file is created automatically on first save), repeating `--target <id>` for native devices and `--web-width <px>` for web widths. If a repository still has presets in a legacy `alibai.config.json`, run `alibai devices import` to copy them once into the shared preset store without modifying the original file (shared presets take precedence on same-name collisions, and import reports conflicts instead of overwriting). If the user says “just run it,” use the eligible booted targets in `selection.targets` and save those IDs as the default. Report when that fallback finds no eligible booted devices. Use the same first prompt to resolve any web viewport choice. If the reply leaves no applicable targets, report the gap and record any checks that can run without those targets. Skip saving an empty selection. If saving fails, report the error and continue with verified targets.

Read the `selection.targets` rows for preset runs. Use `target` from each `ok` or `substituted` row, report substitutions, and skip and report every `missing` row with its install hint. Run each resolved target ID once. Use the prompt's exact selection when it specifies devices or versions and report any unavailable targets. Keep devices, OS versions, and web widths within the selected set. For a web test outside the first-use flow that has no selected web target, ask for the intended browser and viewport.

When a named or app-default preset resolves to an installed, powered-off iOS simulator or Android AVD (`booted: false`), boot it, confirm it is ready (for Android, identify the booted AVD's actual ADB serial after boot), and continue with `alibai capture start` and verification; use already-ready targets immediately, report any uninstalled targets or boot failures with their reason and continue with the remaining targets, follow the device control guidance below, and use `fvm` for Flutter commands.

When starting a run that uses a single preset, pass its name to `alibai run start --preset <name>`. When `selection.preset` is null because the app and web defaults differ, use the resolved targets and omit `--preset`.

For Android, skip and report targets when `minimums.android` is `null`, the target API is unknown, or the target API is below the reported minimum.

Build once per platform for each tested revision and reuse its build for the selected devices. Run devices sequentially. Use the resolved ID for device commands and the selected width for browser setup. Pass `--form-factor`, `--device`, and `--os` on every screenshot step with the resolved device and OS. For web, pass the selected `--viewport` label or dimensions along with the form factor. Use the browser or emulated device name and the test environment's OS when known.

## Start the run

Use the user's original change request as `--title`, even if they later ask you to run Alibai. Shorten it only as needed and keep their voice. For multiple requests, choose one representative request and append `외 N건` in Korean or the equivalent in the user's language, with N counting the other requests. If the original wording is unavailable, describe the actual change in one line without inventing a quote. Omit or redact personal and secret values in titles and summaries, including in copied requests and commit subjects.

```sh
base_sha=$(git merge-base HEAD origin/main) &&
evidence_dir=$(mktemp -d "${TMPDIR:-/tmp}/alibai.XXXXXXXX") &&
base_worktree="$evidence_dir/base" &&
alibai run start --title "Round the cart subtotal to the nearest 10 cents (and 1 other request)" --platform web --base "$base_sha" &&
git worktree add --detach "$base_worktree" "$base_sha"
```

By default, the comparison covers all changes since the checkout branched from main, including multiple fixes.

Run from the root of the checkout under test (head) and use a temporary directory outside it. For a known pre-change commit, replace the first assignment with `base_sha=$(git rev-parse --verify 'YOUR_REF^{commit}')`, substituting the actual local ref. Use that same SHA for both the run and the detached worktree. If the baseline is unavailable, report the gap and record what you can verify on head.

When authorized, commit the changes under test before starting the run. For a single test commit at HEAD, use its parent with `base_sha=$(git rev-parse HEAD^)`. When testing uncommitted changes, the run records `git.dirty: true`.

Set `--platform flutter` for Flutter on an iOS simulator or Android emulator, `--platform ios` or `--platform android` for the corresponding native app, and `--platform web` for a web app.

Keep all recording `alibai` commands in the head checkout. Runs are stored centrally in `~/.local/share/alibai/runs/<run-id>/` (or `$XDG_DATA_HOME/alibai/runs/`, `%LOCALAPPDATA%\alibai\runs` on Windows, or an absolute `ALIBAI_DATA_DIR`) with `project` metadata (`commonDir` and `worktree`), so implicit open-run selection stays scoped to the exact same Git worktree. Pass `--run <id>` for `step`, `check`, and `run end` if multiple runs may be open in the same worktree. Use `alibai list` (current repository) or `alibai list --all` (all projects) to inspect recorded runs, and `alibai runs import` to copy any legacy `.alibai/runs/` records into central storage without touching originals.

## Replay and register UI checkpoints

The detached worktree starts without ignored local prerequisites such as `.env` and `assets/.env.*`. Copy only the files the base app needs, keeping them out of Git and their contents out of screenshots and recorded check values.

```sh
(cd "$base_worktree" && npm ci && npm run dev)
```

Use the project's pinned tools and documented start commands in the isolated base and head checkouts. Write one replay script with stable checkpoint names such as `open-cart`. Run that same script against each build, using the same fixture data, initial app state, device, OS, viewport and actions. Start each side with fresh test state. Stop base before starting head on the same device or port. Give the script a separate capture directory per side and target.

For a booted iOS simulator or Android emulator, build each revision outside the capture session. In Flutter projects use `fvm flutter build ios --simulator` or `fvm flutter build apk`. Use `alibai capture start --platform <ios|android> --side <base|final> --device <id> --app-id <id> --artifact <app-or-apk>` and pass `--source "$base_worktree"` on base. Replay from matching state and call `alibai capture --session <id> --checkpoint <name>` at each checkpoint. The session verifies the installed artifact and foreground launch. The recorder declares where the artifact was built. Start a new session after a rebuild or relaunch and keep hot reload out of verified sessions. [Mobile commands](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

For mobile automation, check `command -v sim-use` and follow the sim-use skill if available. If it is missing and needed, offer installation as a choice using the [official instructions](https://github.com/lycorp-jp/sim-use). On macOS use `brew install lycorp-jp/tap/sim-use`. For Android UI control, run `sim-use android init --device <serial>` only on the selected emulator. The iOS verifier needs sim-use; Android verification uses adb. For unsupported targets or unavailable tools, replay with existing UI tests or device tools and register captures from `xcrun simctl io "$device_id" screenshot "$path"` or `adb -s "$device_id" exec-out screencap -p > "$path"`. For manual Flutter launches use `fvm flutter run -d <id>` and open the printed DevTools URL.

For a tracked, self-contained HTML web app, use `alibai capture` with the same checkpoint, viewport, and replay selectors on each side (add `--mobile` when testing coarse-pointer/touch media queries). Select the base worktree with `--source` and use the final checkout for the other acquisition. For server-backed or multi-file web apps, capture screenshots using CDP device emulation (for example `Emulation.setDeviceMetricsOverride` or Playwright `viewport`) instead of macOS `--window-size`, which clamps narrow windows (such as `375x812` clamped to `500x725`). On Retina/HiDPI displays, always pass explicit CSS `--viewport` dimensions (for example `--viewport 375x812` or `--viewport 1440x900`) or `--dpr <n>` so physical pixels are not misclassified, and batch-register the manually captured files as below. [Capture and comparison commands](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

```sh
for checkpoint in open-cart confirm-order; do
  set --
  for side in base head; do
    path="$capture_dir/$side/$checkpoint.png"
    if [ -s "$path" ]; then
      flag=--after
      if [ "$side" = base ]; then flag=--before; fi
      set -- "$@" "$flag" "$path"
    fi
  done
  if [ "$#" -eq 0 ]; then continue; fi
  note="Screenshots captured by the replay script."
  if [ "$#" -eq 2 ]; then note="Missing base or final capture for $checkpoint."; fi
  alibai step --run "$run_id" --action "$checkpoint" "$@" \
    --form-factor "$test_form_factor" --device "$test_browser" --os "$test_os" --viewport "$test_viewport" \
    --note "$note" --result info || break
done
```

Batch-register from the script's checkpoint list, using only files acquired during that replay. Set `capture_dir` to a fresh directory for the selected target, `run_id` to the started run, and target fields to observed values. Use the same checkpoint even when one side is missing and record the reason in its note or run summary. If neither side exists, record the gap in the summary. Independently acquired screenshots can have identical pixels. Keep both and never copy a capture into a missing side. `alibai step` records manually supplied images and does not verify their build identity.

### Figma and design comparisons

- Always upload Figma frames and design mockups with `alibai design`, **never** `alibai reference`. `alibai reference` creates an ungrouped standalone exhibit and is only for supplementary non-design material that does not belong to a code or design pair.
- Group each verification point **once** with `alibai design` so the Figma image and the final app capture appear together in one viewer card:
  - When the checkpoint already has a verified `alibai capture`, attach the design export with `alibai design --run "$run_id" --checkpoint <name> --frame <figma.png> [--figma <frame-url>]` (omitting `--app` so it reuses the checkpoint's final capture).
  - For manual captures without `alibai capture`, pass both images in a single `alibai design --run "$run_id" --checkpoint <name> --frame <figma.png> --app <final.png> [--figma <frame-url>]` command along with the target flags (`--form-factor`, `--device`, `--os`, `--viewport`).
- Do **not** register the same screen or final capture again as a separate `alibai step`. Registering a final screenshot both in `alibai design` (or `alibai capture`) and again in `alibai step` splits one screen into two viewer cards and is rejected by the CLI.

## Record each changed logic check

```sh
input='{"cents":125}'
probe='const { roundSubtotal } = require("./cart.cjs");
console.log(JSON.stringify(roundSubtotal(JSON.parse(process.argv[1]))));'
before=$(cd "$base_worktree" && node -e "$probe" "$input") &&
after=$(node -e "$probe" "$input") &&
alibai check --target roundSubtotal --input="$input" \
  --before="$before" --after="$after" --expected 130 --result pass
```

Use a throwaway command or focused test with each checkout's pinned tooling. This Node example imports the actual target in each checkout and prints its JSON result for the same input. Set `--result` from the observed output and add `--expected` when you know the expected value. Keep JSON strings quoted inside shell quotes.

```sh
alibai check --target roundSubtotal --input '"invalid"' \
  --before null --expected null --error 'TypeError: cents must be a number' --result fail
```

Run both probes again for an exception case. The example assumes base returned JSON `null` and head threw the shown error. For a head exception, pass the observed exception with `--error` and omit `--after`. If base throws or a required value is unavailable, describe the gap in the run summary. Use `null` only for an observed JSON null.

If the requirement is to throw that exception, record the expected error as a JSON string and mark the match as `pass` instead.

```sh
alibai check --target roundSubtotal --input '"invalid"' --before null \
  --error 'TypeError: cents must be a number' \
  --expected '"TypeError: cents must be a number"' --result pass
```

## Finish and share the result

Use `pass` for verified expectations, `fail` for observed mismatches, and `info` when an observation is inconclusive. Pass the result in `--verdict`. Write one or two sentences on a single `--summary` line about the observed results and any important verification gaps. Omit metadata already visible elsewhere in the viewer. Include context the requester needs to interpret the result if it appears nowhere else.

```sh
alibai run end --verdict fail --summary "Cart rounding returned 0.30. Invalid input threw where the test expected null, and keyboard submission still needs verification." &&
git worktree remove "$base_worktree"
```

Stop the base app before removing its clean worktree.

After `alibai run end` succeeds, make the viewer available unless the requester opts out.

On macOS when `Alibai.app` is installed (and `ALIBAI_DATA_DIR` is not customized), `alibai open --run <id> --json` opens the case directly in the desktop app via `alibai://run/<id>` (or `alibai://` without `--run`), prints `{"url":"alibai://run/<id>","target":"desktop",...}`, and exits immediately with code `0`—no background HTTP server is needed. Pass `--browser` to force the browser viewer instead.

When the desktop app is not installed (or on Linux/Windows, or when using `--browser` or a custom `ALIBAI_DATA_DIR`), `alibai open` serves the local browser viewer. Because runs are stored centrally, one live `alibai open` viewer serves every repository and linked worktree. Reuse a live `alibai open` session when possible: inspect running `alibai open` processes and listening ports (for example, `ps` and `lsof` on macOS or Linux) and verify that its loopback `/api/runs` returns the just-ended run ID (confirming it points to the same central run store).

If no verified browser viewer is running (and no desktop app handled `alibai open`), start `alibai open --browser --json` (or `alibai open --json` when no desktop app is installed) in a background session that survives the shell command. Running it from head defaults the viewer's project selector to the current repository (while still allowing switching to other projects or all projects), and `alibai open` also works outside any Git repository:

```sh
viewer_log=$(mktemp "${TMPDIR:-/tmp}/alibai-viewer.XXXXXXXX") &&
node -e '
  const log = require("node:fs").openSync(process.argv[1], "a");
  const child = require("node:child_process").spawn("alibai", ["open", "--browser", "--json"], {
    detached: true, stdio: ["ignore", log, log]
  });
  child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
  child.unref();
' "$viewer_log" &&
printf '%s\n' "$viewer_log"
```

Read the emitted `url` from the log or session output. If the output has `"target":"desktop"` (`alibai://...`), share the run ID, verdict, summary, and deep link directly. Otherwise allow a few seconds for startup, then check `/api/runs` at the emitted `http://127.0.0.1:...` URL with a short HTTP timeout. Always give the requester the run ID, verdict, and summary. Include the verified viewer URL when available. If the browser could not open but the URL responds, offer the URL for manual opening. If the server fails to start or the run is missing, report the failure.
