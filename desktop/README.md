# Alibai Desktop (Stage 0 Spike)

Minimal macOS Tauri 2 + sidecar viewer spike. Spawns the bundled `alibai` viewer server (`alibai serve --port 0 --no-browser --json`), loads `http://127.0.0.1:<port>` inside a native `WKWebView`, and shuts down the sidecar cleanly on exit.

## Prerequisites

- Rust toolchain (`rustc`, `cargo`)
- Node.js `>=22` and `npm`
- Bun `>=1.3` (default sidecar bundler; pass `--mode sea` to test Node SEA)
- macOS Xcode Command Line Tools (`codesign`, `xcrun`)

## Build & Run

1. Build the sidecar binary and stage static viewer/browser resources (gitignored under `src-tauri/binaries/` and `src-tauri/resources/`):

```sh
./desktop/scripts/build-sidecar.sh
```

2. Run Rust checks and unit tests:

```sh
cd desktop/src-tauri
cargo check
cargo test
```

3. Build the Apple Silicon `.app` bundle:

```sh
cd desktop
npx --yes @tauri-apps/cli@2 build --bundles app
```

4. Launch with an isolated `ALIBAI_DATA_DIR` (optional):

```sh
ALIBAI_DATA_DIR=/path/to/data ALIBAI_CONFIG_DIR=/path/to/config \
  ./desktop/src-tauri/target/release/bundle/macos/Alibai.app/Contents/MacOS/alibai-desktop
```
