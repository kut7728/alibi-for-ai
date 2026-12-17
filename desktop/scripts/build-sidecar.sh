#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$DESKTOP_DIR/.." && pwd)"
TAURI_DIR="$DESKTOP_DIR/src-tauri"
BINARIES_DIR="$TAURI_DIR/binaries"
RESOURCES_DIR="$TAURI_DIR/resources"
BUILD_TMP="$DESKTOP_DIR/.build"

MODE="bun"
TARGET_TRIPLE=""
UNIVERSAL="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --target)
      TARGET_TRIPLE="${2:-}"
      shift 2
      ;;
    --universal)
      UNIVERSAL="true"
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: build-sidecar.sh [--mode bun|sea] [--target <rust-target-triple> | --universal]

Builds the alibai viewer sidecar binary into desktop/src-tauri/binaries/
and stages static viewer/browser/skill assets into desktop/src-tauri/resources/.

Options:
  --mode bun|sea      Bundler mode (default: bun).
  --target <triple>   Build for a single Rust target triple (default: host).
  --universal         Build aarch64-apple-darwin, x86_64-apple-darwin, and
                      lipo-combined universal-apple-darwin sidecar binaries
                      (macOS only, requires --mode bun).

Signing (macOS targets on Darwin):
  When APPLE_SIGNING_IDENTITY is set, signs with Developer ID + Hardened Runtime
  (--options runtime --timestamp) and desktop/src-tauri/Entitlements.plist.
  Optional APPLE_KEYCHAIN_PATH (or APPLE_SIGNING_KEYCHAIN) scopes codesign to a
  specific keychain.
  When unset, re-signs ad-hoc (codesign --force --sign -) for local execution.
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$UNIVERSAL" == "true" ]]; then
  if [[ -n "$TARGET_TRIPLE" ]]; then
    echo "--universal cannot be combined with --target." >&2
    exit 1
  fi
  if [[ "$MODE" != "bun" ]]; then
    echo "--universal is only supported with --mode bun." >&2
    exit 1
  fi
  if [[ "$(uname -s)" != "Darwin" ]] || ! command -v lipo >/dev/null 2>&1; then
    echo "--universal requires macOS with lipo installed." >&2
    exit 1
  fi
  TARGETS=("aarch64-apple-darwin" "x86_64-apple-darwin")
else
  if [[ -z "$TARGET_TRIPLE" ]]; then
    if command -v rustc >/dev/null 2>&1; then
      TARGET_TRIPLE="$(rustc -vV | awk '/^host:/ { print $2 }')"
    elif [[ -x "$HOME/.cargo/bin/rustc" ]]; then
      TARGET_TRIPLE="$("$HOME/.cargo/bin/rustc" -vV | awk '/^host:/ { print $2 }')"
    else
      case "$(uname -s)-$(uname -m)" in
        Darwin-arm64) TARGET_TRIPLE="aarch64-apple-darwin" ;;
        Darwin-x86_64) TARGET_TRIPLE="x86_64-apple-darwin" ;;
        Linux-x86_64) TARGET_TRIPLE="x86_64-unknown-linux-gnu" ;;
        Linux-aarch64) TARGET_TRIPLE="aarch64-unknown-linux-gnu" ;;
        MINGW*-x86_64|MSYS*-x86_64|CYGWIN*-x86_64) TARGET_TRIPLE="x86_64-pc-windows-msvc" ;;
        *)
          echo "Could not determine target triple; pass --target <triple>." >&2
          exit 1
          ;;
      esac
    fi
  fi
  TARGETS=("$TARGET_TRIPLE")
fi

sign_macos_binary() {
  local out_bin="$1"
  local target_triple="$2"
  local entitlements="$TAURI_DIR/Entitlements.plist"

  if [[ "$(uname -s)" != "Darwin" || "$target_triple" != *apple-darwin* ]]; then
    return 0
  fi

  local signing_identity="${APPLE_SIGNING_IDENTITY:-}"
  signing_identity="${signing_identity#"${signing_identity%%[![:space:]]*}"}"
  signing_identity="${signing_identity%"${signing_identity##*[![:space:]]}"}"
  local signing_keychain="${APPLE_KEYCHAIN_PATH:-${APPLE_SIGNING_KEYCHAIN:-}}"

  if [[ -n "$signing_identity" ]]; then
    if [[ ! -f "$entitlements" ]]; then
      echo "Missing required entitlements file for signed macOS sidecar: $entitlements" >&2
      exit 1
    fi
    echo "==> Signing sidecar (${target_triple}) with Developer ID + Hardened Runtime"
    local codesign_args=(
      --force
      --options runtime
      --timestamp
      --entitlements "$entitlements"
      --sign "$signing_identity"
    )
    if [[ -n "$signing_keychain" ]]; then
      codesign_args+=(--keychain "$signing_keychain")
    fi
    codesign "${codesign_args[@]}" "$out_bin"
    codesign --verify --deep --strict --verbose=2 "$out_bin"
  else
    # Bun's compiled Mach-O payload invalidates the linker signature; re-sign ad-hoc for local execution.
    local codesign_args=(--force --sign -)
    if [[ -f "$entitlements" ]]; then
      codesign_args+=(--entitlements "$entitlements")
    fi
    codesign "${codesign_args[@]}" "$out_bin"
    codesign --verify --deep --strict "$out_bin"
  fi
}

echo "==> Building TypeScript CLI and browser modules"
(cd "$REPO_ROOT" && npm run build)

echo "==> Staging viewer, browser, and skill resources into $RESOURCES_DIR"
rm -rf "$RESOURCES_DIR"
mkdir -p "$RESOURCES_DIR/viewer" "$RESOURCES_DIR/browser" "$RESOURCES_DIR/skills" "$BINARIES_DIR"
cp -R "$REPO_ROOT/viewer/." "$RESOURCES_DIR/viewer/"
cp -R "$REPO_ROOT/dist/browser/." "$RESOURCES_DIR/browser/"
cp -R "$REPO_ROOT/skills/." "$RESOURCES_DIR/skills/"

for target in "${TARGETS[@]}"; do
  EXT=""
  if [[ "$target" == *windows* ]]; then
    EXT=".exe"
  fi
  OUT_BIN="$BINARIES_DIR/alibai-sidecar-${target}${EXT}"

  case "$MODE" in
    bun)
      if ! command -v bun >/dev/null 2>&1; then
        echo "bun is required for --mode bun. Install Bun or pass --mode sea." >&2
        exit 1
      fi
      BUN_TARGET_ARGS=()
      case "$target" in
        aarch64-apple-darwin) BUN_TARGET_ARGS=(--target=bun-darwin-arm64) ;;
        x86_64-apple-darwin) BUN_TARGET_ARGS=(--target=bun-darwin-x64) ;;
        x86_64-unknown-linux-gnu) BUN_TARGET_ARGS=(--target=bun-linux-x64) ;;
        aarch64-unknown-linux-gnu) BUN_TARGET_ARGS=(--target=bun-linux-arm64) ;;
        x86_64-pc-windows-msvc) BUN_TARGET_ARGS=(--target=bun-windows-x64) ;;
      esac
      echo "==> Compiling sidecar with bun build --compile (${target})"
      bun build --compile --minify ${BUN_TARGET_ARGS[@]+"${BUN_TARGET_ARGS[@]}"} \
        "$REPO_ROOT/dist/cli.js" --outfile "$OUT_BIN"
      chmod +x "$OUT_BIN"
      sign_macos_binary "$OUT_BIN" "$target"
      ;;
    sea)
      if ! command -v node >/dev/null 2>&1; then
        echo "node is required for --mode sea." >&2
        exit 1
      fi
      if ! command -v bun >/dev/null 2>&1; then
        echo "bun is used to bundle dist/cli.js into a single CJS file for Node SEA." >&2
        exit 1
      fi
      echo "==> Building Node SEA sidecar (${target})"
      rm -rf "$BUILD_TMP"
      mkdir -p "$BUILD_TMP"
      bun build --bundle --target=node --format=cjs --minify \
        "$REPO_ROOT/dist/cli.js" --outfile "$BUILD_TMP/sea-bundle.cjs"
      cat > "$BUILD_TMP/sea-config.json" <<EOF
{
  "main": "$BUILD_TMP/sea-bundle.cjs",
  "output": "$BUILD_TMP/sea-prep.blob",
  "disableExperimentalSEAWarning": true,
  "useCodeCache": false
}
EOF
      node --experimental-sea-config "$BUILD_TMP/sea-config.json"
      cp "$(command -v node)" "$OUT_BIN"
      if [[ "$(uname -s)" == "Darwin" ]]; then
        codesign --remove-signature "$OUT_BIN"
        npx --yes postject "$OUT_BIN" NODE_SEA_BLOB "$BUILD_TMP/sea-prep.blob" \
          --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 \
          --macho-segment-name NODE_SEA
        sign_macos_binary "$OUT_BIN" "$target"
      else
        npx --yes postject "$OUT_BIN" NODE_SEA_BLOB "$BUILD_TMP/sea-prep.blob" \
          --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2
      fi
      rm -rf "$BUILD_TMP"
      ;;
    *)
      echo "Unsupported --mode: $MODE (expected bun or sea)" >&2
      exit 1
      ;;
  esac

  SIZE_BYTES="$(wc -c < "$OUT_BIN" | tr -d ' ')"
  echo "==> Sidecar ready: $OUT_BIN ($SIZE_BYTES bytes)"
done

if [[ "$UNIVERSAL" == "true" ]]; then
  ARM64_BIN="$BINARIES_DIR/alibai-sidecar-aarch64-apple-darwin"
  X64_BIN="$BINARIES_DIR/alibai-sidecar-x86_64-apple-darwin"
  UNIVERSAL_BIN="$BINARIES_DIR/alibai-sidecar-universal-apple-darwin"

  echo "==> Combining universal macOS sidecar with lipo"
  rm -f "$UNIVERSAL_BIN"
  lipo -create "$ARM64_BIN" "$X64_BIN" -output "$UNIVERSAL_BIN"
  chmod +x "$UNIVERSAL_BIN"
  sign_macos_binary "$UNIVERSAL_BIN" "universal-apple-darwin"
  lipo -info "$UNIVERSAL_BIN"

  SIZE_BYTES="$(wc -c < "$UNIVERSAL_BIN" | tr -d ' ')"
  echo "==> Sidecar ready: $UNIVERSAL_BIN ($SIZE_BYTES bytes)"
fi
