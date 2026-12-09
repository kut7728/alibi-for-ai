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
    -h|--help)
      cat <<'EOF'
Usage: build-sidecar.sh [--mode bun|sea] [--target <rust-target-triple>]

Builds the alibai viewer sidecar binary into desktop/src-tauri/binaries/
and stages static viewer/browser assets into desktop/src-tauri/resources/.
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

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
      *)
        echo "Could not determine target triple; pass --target <triple>." >&2
        exit 1
        ;;
    esac
  fi
fi

echo "==> Building TypeScript CLI and browser modules"
(cd "$REPO_ROOT" && npm run build)

echo "==> Staging viewer, browser, and skill resources into $RESOURCES_DIR"
rm -rf "$RESOURCES_DIR"
mkdir -p "$RESOURCES_DIR/viewer" "$RESOURCES_DIR/browser" "$RESOURCES_DIR/skills" "$BINARIES_DIR"
cp -R "$REPO_ROOT/viewer/." "$RESOURCES_DIR/viewer/"
cp -R "$REPO_ROOT/dist/browser/." "$RESOURCES_DIR/browser/"
cp -R "$REPO_ROOT/skills/." "$RESOURCES_DIR/skills/"

EXT=""
if [[ "$TARGET_TRIPLE" == *windows* ]]; then
  EXT=".exe"
fi
OUT_BIN="$BINARIES_DIR/alibai-sidecar-${TARGET_TRIPLE}${EXT}"

case "$MODE" in
  bun)
    if ! command -v bun >/dev/null 2>&1; then
      echo "bun is required for --mode bun. Install Bun or pass --mode sea." >&2
      exit 1
    fi
    BUN_TARGET_ARGS=()
    case "$TARGET_TRIPLE" in
      aarch64-apple-darwin) BUN_TARGET_ARGS=(--target=bun-darwin-arm64) ;;
      x86_64-apple-darwin) BUN_TARGET_ARGS=(--target=bun-darwin-x64) ;;
      x86_64-unknown-linux-gnu) BUN_TARGET_ARGS=(--target=bun-linux-x64) ;;
      aarch64-unknown-linux-gnu) BUN_TARGET_ARGS=(--target=bun-linux-arm64) ;;
    esac
    echo "==> Compiling sidecar with bun build --compile (${TARGET_TRIPLE})"
    bun build --compile --minify ${BUN_TARGET_ARGS[@]+"${BUN_TARGET_ARGS[@]}"} \
      "$REPO_ROOT/dist/cli.js" --outfile "$OUT_BIN"
    chmod +x "$OUT_BIN"
    if [[ "$(uname -s)" == "Darwin" && "$TARGET_TRIPLE" == *apple-darwin* ]]; then
      # Bun's compiled Mach-O payload invalidates the linker signature; re-sign ad-hoc for local execution.
      CODESIGN_ARGS=(--force --sign -)
      if [[ -f "$TAURI_DIR/Entitlements.plist" ]]; then
        CODESIGN_ARGS+=(--entitlements "$TAURI_DIR/Entitlements.plist")
      fi
      codesign "${CODESIGN_ARGS[@]}" "$OUT_BIN"
      codesign --verify --deep --strict "$OUT_BIN"
    fi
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
    echo "==> Building Node SEA sidecar (${TARGET_TRIPLE})"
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
      codesign --sign - "$OUT_BIN"
      codesign --verify --deep --strict "$OUT_BIN"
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
