#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <path-to-Alibai_amd64.deb>" >&2
  exit 1
fi

DEB_PATH="$1"
if [[ ! -f "$DEB_PATH" ]]; then
  echo "Debian package not found: $DEB_PATH" >&2
  exit 1
fi

if ! command -v dpkg-deb >/dev/null 2>&1; then
  echo "dpkg-deb is required to inspect .deb packages." >&2
  exit 1
fi

echo "==> Inspecting .deb metadata: $DEB_PATH"
INFO="$(dpkg-deb -I "$DEB_PATH")"
printf '%s\n' "$INFO"

for dep in libwebkit2gtk-4.1-0 libgtk-3-0 libayatana-appindicator3-1 xdg-utils; do
  if ! printf '%s\n' "$INFO" | grep -E "^[[:space:]]*Depends:" | grep -qw "$dep"; then
    echo "Missing required Ubuntu 24.04 dependency in .deb metadata: $dep" >&2
    exit 1
  fi
done

echo "==> Inspecting .deb file listing"
CONTENTS="$(dpkg-deb -c "$DEB_PATH")"

for required_path in \
  "usr/bin/alibai-desktop" \
  "usr/bin/alibai-sidecar" \
  "usr/share/applications/Alibai.desktop" \
  "usr/lib/Alibai/viewer/index.html" \
  "usr/lib/Alibai/browser/grouped-evidence.js" \
  "usr/lib/Alibai/skills/alibai/SKILL.md"; do
  if ! printf '%s\n' "$CONTENTS" | grep -Eq "(\./)?${required_path}$"; then
    echo "Missing expected file inside .deb: $required_path" >&2
    exit 1
  fi
done

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
dpkg-deb -x "$DEB_PATH" "$TMP_DIR"

DESKTOP_FILE="$TMP_DIR/usr/share/applications/Alibai.desktop"
echo "==> Verifying desktop entry: $DESKTOP_FILE"
cat "$DESKTOP_FILE"

if ! grep -Eq "^MimeType=.*x-scheme-handler/alibai(;|$)" "$DESKTOP_FILE"; then
  echo "Alibai.desktop is missing x-scheme-handler/alibai MIME type" >&2
  exit 1
fi

if ! grep -Eq "^Exec=alibai-desktop( %[uUfF])?$" "$DESKTOP_FILE"; then
  echo "Alibai.desktop has unexpected Exec line" >&2
  exit 1
fi

echo "==> Verified .deb metadata, binaries, resources, and Alibai.desktop successfully."
