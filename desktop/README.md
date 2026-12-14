# Alibai Desktop

macOS Tauri 2 desktop shell for the `alibai` viewer. Spawns the bundled `alibai` viewer sidecar (`alibai serve --port 0 --no-browser --json`), loads `http://127.0.0.1:<port>` inside a native `WKWebView`, and shuts down the sidecar cleanly on exit.

## Desktop Features

- **Menubar Tray & Dock Presence:** Runs with `ActivationPolicy::Regular` (both Dock and monochrome template menubar icon) with a Recent Cases menu (up to 8 newest runs from central storage) that jumps directly to `#case/<id>`.
- **Close-to-Tray Lifecycle:** Closing the main window hides it to the menubar while keeping the sidecar running; clicking the Dock icon, **Open Alibai**, or a recent case reopens it. Explicit quit (**Quit Alibai** or `Cmd+Q`) exits the app and terminates the sidecar cleanly.
- **Launch at Login:** Synced macOS LaunchAgent toggle available in both the menubar tray menu and the viewer's Settings popover (desktop-only).
- **Single Instance & Window State:** Secondary launches focus the existing window without spawning a duplicate sidecar, and window size/position persist across restarts without trapping the window hidden.
- **Central `runs/` Watcher & Live Auto-Refresh:** Watches the central runs directory (or its nearest existing ancestor until `runs/` is created) with 400ms trailing debounce, keeps the menubar Recent Cases list live, and emits `alibai://runs-changed` so the viewer refreshes in place without losing filters, comment drafts, or open dialogs.
- **Native macOS Notifications (Click-to-Open):** Uses `UNUserNotificationCenter` with a `UNUserNotificationCenterDelegate` (plus `tauri-plugin-notification` fallback) to notify on new runs and verdict transitions (`Holds` / `Broken` / `Info`), bringing the window forward and opening `#case/<id>` when clicked. Set `ALIBAI_DESKTOP_DISABLE_OS_NOTIFICATIONS=1` to suppress OS notification delivery during automated runs.
- **Native PDF Export (`NSPrintOperation`):** Clicking **PDF** in the desktop app loads the generated standalone report HTML into a hidden offscreen `WKWebView` (excluded from window-state persistence) and opens a native macOS Print sheet (`WKWebView.printOperation(with:)` / `NSPrintOperation`) attached to the main window, preserving `@media print`, `@page landscape`, and pagination.
- **HTML Download Feedback & Reveal in Finder:** Tracks `on_download` requests and emits `alibai://download-finished` so the viewer displays a localized toast with the saved path and a **Reveal in Finder** button restricted strictly to the app's recently-downloaded allow-list.
- **First-Run Onboarding (5 Steps) & Persisted Desktop Preferences:** Stores desktop UI state (`onboardingCompleted`, `onboardingSkipped`, `autoCheckUpdates`) in `~/.config/alibai/desktop.json` (or `$ALIBAI_CONFIG_DIR/desktop.json`) without altering existing runs or shared presets in `config.json`. Walks first-time macOS users through Welcome, CLI linking/switching/recovery, agent skill installation, shared test device presets, and a live-watched first review.
- **4-Tab macOS Settings (`⌘,` / Tray `Settings…` / Gear button):** 2-column Liquid Glass sidebar (`CLI`, `Agents`, `Test Devices`, `Updates`) with status badges, Reduce Transparency (`NSWorkspace.accessibilityDisplayShouldReduceTransparency`) opaque fallback, Launch at Login, Language, and Theme controls.
- **Install, Switch & Repair `'alibai'` Command:** Inspects `PATH`, `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.local/bin` (with `ALIBAI_CLI_LINK_PATH` and `ALIBAI_CLI_EXTRA_DIRS` overrides for isolated testing). Distinguishes bundled links, broken app symlinks (1-click repair), existing npm CLI (safe opt-in switch or higher-precedence `PATH` conflict guidance with `npm uninstall -g alibai`), and outdated `< 0.10.0` installs (manual `alibai runs import` guidance).
- **Deep-Link (`alibai://`) & `alibai open` Handoff:** Registers the `alibai` URL scheme (`CFBundleURLSchemes`) for `alibai://`, `alibai://open`, and `alibai://run/<id>` across both cold launches and running/tray-hidden instances (including `single-instance` argument forwarding), strictly validating run UUIDs and ignoring malformed URLs. On macOS, `alibai open` (and `alibai open --run <id>`) automatically detects an installed `Alibai.app` and opens it via `alibai://`; pass `--browser` (or set `ALIBAI_NO_DESKTOP_APP=1`, `--port`, `--lang`, or a custom `ALIBAI_DATA_DIR`) to use the browser viewer instead.
- **Auto-Updater (`tauri-plugin-updater`) & Outdated Skill Alert:** Integrates signed update checks, download progress, and install-and-restart into Settings → **Updates** via `alibai://updater-status` IPC events (alongside the background startup check controlled by `autoCheckUpdates` and `ALIBAI_DESKTOP_DISABLE_UPDATER!=1`), shows the bundled CLI auto-sync note, and alerts when installed agent skills lag behind the bundled `SKILL.md` with a direct jump to the **Agents** tab.

## Prerequisites

- Rust toolchain (`rustc`, `cargo`)
- Node.js `>=22` and `npm`
- Bun `>=1.3` (default sidecar bundler; pass `--mode sea` to test Node SEA)
- macOS Xcode Command Line Tools (`codesign`, `xcrun`)

## Build & Run

1. Build the sidecar binary and stage static viewer/browser resources (gitignored under `src-tauri/binaries/` and `src-tauri/resources/`):

```sh
./desktop/scripts/build-sidecar.sh
# Or build both arm64 + x86_64 sidecars for a Universal macOS bundle:
./desktop/scripts/build-sidecar.sh --universal
```

2. Verify the compiled Bun sidecar viewer and API endpoints:

```sh
node desktop/scripts/verify-sidecar.mjs
```

3. Run Rust checks and unit tests:

```sh
cd desktop/src-tauri
cargo check
cargo test
```

4. Build the Apple Silicon `.app` bundle (uses `src-tauri/Entitlements.plist` for macOS Hardened Runtime JIT entitlements):

```sh
cd desktop
npx --yes @tauri-apps/cli@2 build --bundles app
```

5. Launch with an isolated `ALIBAI_DATA_DIR` (optional):

```sh
ALIBAI_DATA_DIR=/path/to/data ALIBAI_CONFIG_DIR=/path/to/config \
  ./desktop/src-tauri/target/release/bundle/macos/Alibai.app/Contents/MacOS/alibai-desktop
```

## Signed Releases & Auto-Updater Setup

See [docs/desktop-release.md](../docs/desktop-release.md) for the complete owner guide covering Apple Developer ID signing, notarization, Tauri updater keypair generation, GitHub Actions Secrets, `desktop-v*` vs npm `v*` release isolation, and `desktop-latest/latest.json` mirroring.
