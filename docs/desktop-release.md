# Alibai Desktop Release & Signing Guide (macOS)

> **한국어 요약:** 이 문서는 `Alibai.app` (Universal macOS: Apple Silicon `arm64` + Intel `x86_64`)의 코드 서명, Apple 공증(Notarization), Tauri 자동 업데이트 서명 키 설정, GitHub Secrets 등록, 그리고 npm 릴리스(`v*`)와 완전히 분리된 데스크톱 릴리스(`desktop-v*`) 배포 절차를 정리한 오너용 가이드입니다.

## 1. GitHub Actions Secrets Reference

Register the following secrets in GitHub under **Settings → Secrets and variables → Actions → Repository secrets**.

| Secret Name | Required | Format / Example | Purpose |
| --- | --- | --- | --- |
| `APPLE_CERTIFICATE` | Required | Base64-encoded `.p12` file (`base64 -i Certificates.p12 \| tr -d '\n'`) | Exports your `Developer ID Application` signing certificate + private key into CI's temporary keychain for both `alibai-sidecar` and `Alibai.app`. |
| `APPLE_CERTIFICATE_PASSWORD` | Required | Plaintext export password | Password you set when exporting `Certificates.p12` from Keychain Access. |
| `APPLE_SIGNING_IDENTITY` | Required | `Developer ID Application: Your Name (TEAMID1234)` | Exact code-signing identity common name used by `codesign` and Tauri bundler. |
| `APPLE_ID` | Required | `you@example.com` | Apple Developer account email used by `xcrun notarytool` for notarization. |
| `APPLE_PASSWORD` | Required | `xxxx-xxxx-xxxx-xxxx` | Apple **App-Specific Password** (never your main Apple ID password) for `notarytool`. |
| `APPLE_TEAM_ID` | Required | `A1B2C3D4E5` (10 characters) | Apple Developer Team ID used for notarization and verified against `codesign -dv` `TeamIdentifier` on both `Alibai.app` and `alibai-sidecar`. |
| `TAURI_SIGNING_PRIVATE_KEY` | Required | Full contents of `~/.tauri/alibai.key` | Private minisign key used by `tauri build` to sign `.app.tar.gz` updater bundles (`.sig` + `latest.json`). |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Optional | Password string (omit or leave empty if key has no password) | Passphrase protecting `TAURI_SIGNING_PRIVATE_KEY`, if set during key generation. |

> **Never commit** `.p12` files, `alibai.key`, passwords, or tokens to Git. Only the **public** updater key (`alibai.key.pub`) goes into `desktop/src-tauri/tauri.conf.json`.

---

## 2. Owner Preparation Checklist (오너 사전 준비 절차)

Complete these one-time steps on your Mac before pushing the first `desktop-v*` tag.

### Step 1: Export your `Developer ID Application` certificate as `.p12`

1. Open **Keychain Access** (`키체인 접근`) → **login** → **My Certificates**.
2. Locate your **Developer ID Application: ... (TEAMID)** certificate (expand it to verify the private key is attached underneath).
3. Right-click the certificate → **Export "Developer ID Application: ..."** → save as `Certificates.p12` with a strong export password (save this password for `APPLE_CERTIFICATE_PASSWORD`).
4. Confirm the exact identity string (`APPLE_SIGNING_IDENTITY`):

```sh
security find-identity -v -p codesigning | grep "Developer ID Application"
```

Copy the quoted name, e.g. `Developer ID Application: Your Name (A1B2C3D4E5)`.

5. Base64-encode the `.p12` file to your clipboard for `APPLE_CERTIFICATE`:

```sh
base64 -i Certificates.p12 | tr -d '\n' | pbcopy
```

Delete the temporary `Certificates.p12` file once safely stored in your password manager / GitHub Secrets.

### Step 2: Create an Apple App-Specific Password & locate `APPLE_TEAM_ID`

1. Sign in to [https://appleid.apple.com](https://appleid.apple.com) → **Sign-In and Security** → **App-Specific Passwords** → **Generate an app-specific password** (label it e.g. `Alibai GitHub Actions Notarization`).
2. Copy the generated `xxxx-xxxx-xxxx-xxxx` value for `APPLE_PASSWORD`, and use your Apple Developer email for `APPLE_ID`.
3. Copy your 10-character **Team ID** from [Apple Developer Membership](https://developer.apple.com/account#MembershipDetailsCard) (also visible inside parentheses in `APPLE_SIGNING_IDENTITY`) for `APPLE_TEAM_ID`.

### Step 3: Generate the Tauri updater signing keypair locally

Run on your local machine (do **not** commit the private key):

```sh
mkdir -p ~/.tauri
npx --yes @tauri-apps/cli@2 signer generate -w ~/.tauri/alibai.key
```

This writes two files:
- `~/.tauri/alibai.key` — **PRIVATE key** (copy its full contents into GitHub Secret `TAURI_SIGNING_PRIVATE_KEY`; if you entered a password, also store it in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`).
- `~/.tauri/alibai.key.pub` — **PUBLIC key** (safe to commit).

Copy the public key value into `desktop/src-tauri/tauri.conf.json`:

```json
"plugins": {
  "updater": {
    "pubkey": "<paste contents of ~/.tauri/alibai.key.pub here>",
    "endpoints": [
      "https://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json"
    ]
  }
}
```

Commit that public key change (and never `~/.tauri/alibai.key`).

### Step 4: Register all Secrets in GitHub

Open **Repository → Settings → Secrets and variables → Actions** and create each secret from the table in Section 1:

- `APPLE_CERTIFICATE`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_ID`
- `APPLE_PASSWORD`
- `APPLE_TEAM_ID`
- `TAURI_SIGNING_PRIVATE_KEY`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (if your key has a password)

---

## 3. Workflow Isolation, Updater Feed, and Signing Verification

### npm (`v*`) vs Desktop (`desktop-v*`) Release Isolation

| Workflow | Trigger | Tag Guard | GitHub `Latest` Badge |
| --- | --- | --- | --- |
| `.github/workflows/publish-npm.yml` | `release: [published]` | `if: startsWith(github.event.release.tag_name, 'v') && !startsWith(github.event.release.tag_name, 'desktop-v')` | Preserved for npm `v*` releases |
| `.github/workflows/release-desktop.yml` | `push: tags: ['desktop-v*']`, `workflow_dispatch` | Only builds & publishes on `desktop-v*` tags (`workflow_dispatch` never publishes) | Always `make_latest: false` |

- Publishing a `desktop-v*` release or updating `desktop-latest` **never** runs `publish-npm.yml`.
- Publishing an npm `v*` release **never** runs `release-desktop.yml`.

### Collision-Free Auto-Updater Endpoint (`desktop-latest/latest.json`)

Because this repository publishes both npm (`v*`) and desktop (`desktop-v*`) GitHub Releases, GitHub's `/releases/latest/download/latest.json` URL would return `404` whenever an npm `v*` release becomes the repository's Latest release.

To prevent collisions:
1. `tauri-apps/tauri-action` always runs in **build-only** mode (no GitHub Release upload before verification), so failing builds or re-runs never touch existing published releases or leave unverified assets public.
2. Only after post-build signature, entitlement, Universal `lipo`, and Gatekeeper (`spctl`) verification passes does `release-desktop.yml` generate `latest.json` from the verified Universal `.app.tar.gz` + `.sig`, upload `.dmg`, `.app.tar.gz`, `.app.tar.gz.sig`, and `latest.json` (via draft-then-publish on fresh tags or `--clobber` on re-runs, always enforcing `draft: false` and `make_latest: "false"`), and mirror `latest.json` to the dedicated rolling GitHub Release tag **`desktop-latest`** (always enforcing `make_latest: "false"`). If upload or publication fails partway through, any incomplete draft `desktop-v*` release is deleted while preserving the git tag and any pre-existing published release.
3. `desktop/src-tauri/tauri.conf.json` points `plugins.updater.endpoints` to:
   `https://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json`
4. The URLs inside `latest.json` point directly to the immutable versioned `desktop-v*` assets, and `tauri-plugin-updater` cryptographically verifies every downloaded archive against `plugins.updater.pubkey` before installing.

### Why `createUpdaterArtifacts` is `false` in base `tauri.conf.json`

Tauri CLI v2 fails local unsigned `tauri build` runs when `bundle.createUpdaterArtifacts` is `true` and `TAURI_SIGNING_PRIVATE_KEY` is unset (`A public key has been found, but no private key`). Keeping `"createUpdaterArtifacts": false` in `desktop/src-tauri/tauri.conf.json` ensures local developer builds and unsigned `workflow_dispatch` dry-runs succeed cleanly, while `release-desktop.yml` explicitly enables updater artifacts on signed builds via:

```sh
--config '{"bundle":{"createUpdaterArtifacts":true}}'
```

### Sidecar Code Signing & Post-Build Verification (`사이드카 동일 인증서 서명 검증`)

1. `desktop/scripts/build-sidecar.sh --universal` compiles both `alibai-sidecar-aarch64-apple-darwin` (`--target=bun-darwin-arm64`) and `alibai-sidecar-x86_64-apple-darwin` (`--target=bun-darwin-x64`), combines them with `lipo -create` into `desktop/src-tauri/binaries/alibai-sidecar-universal-apple-darwin`, and signs the resulting binaries (after `lipo -create`). When `APPLE_SIGNING_IDENTITY` is set, each binary is signed with `--options runtime --timestamp --entitlements desktop/src-tauri/Entitlements.plist` using an isolated temporary keychain that is deleted before `tauri-action` runs (preventing duplicate-certificate ambiguity).
2. `tauri-apps/tauri-action` bundles `alibai-sidecar-universal-apple-darwin` as `Alibai.app/Contents/MacOS/alibai-sidecar`, signs all nested executables and `Alibai.app` inside-out with the same `APPLE_SIGNING_IDENTITY` + Hardened Runtime + `Entitlements.plist`, and notarizes + staples `Alibai.app`.
3. For all signed builds (both `desktop-v*` tag releases and signed `workflow_dispatch` dry-runs), `release-desktop.yml` then submits `Alibai_<version>_universal.dmg` to Apple's notary service (`xcrun notarytool submit --wait --output-format json`), requires `"status": "Accepted"` (printing `xcrun notarytool log` on failure), and staples + validates the ticket in place (`xcrun stapler staple` / `xcrun stapler validate`).
4. The post-build verification step fails the workflow before any artifact upload or GitHub Release creation/modification (blocking `desktop-v*` asset upload/publication and `desktop-latest` mirroring, and leaving any pre-existing published release untouched) unless ALL checks pass:
   - `codesign --verify --deep --strict --verbose=2 Alibai.app`
   - `codesign -dvv --entitlements -` confirms `Alibai.app` and `Alibai.app/Contents/MacOS/alibai-sidecar` share the exact same `Authority` and `TeamIdentifier == $APPLE_TEAM_ID`
   - Sidecar entitlements include both `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory`
   - `lipo -info` confirms both `alibai-desktop` and `alibai-sidecar` contain `arm64` and `x86_64`
   - `spctl -a -vvv -t exec Alibai.app` passes Gatekeeper / notarization verification
   - `xcrun stapler validate` and `spctl -a -vvv -t open --context context:primary-signature` pass on `Alibai_<version>_universal.dmg`

### Behavior When Secrets Are Missing

| Trigger | Missing Secrets / Empty `pubkey` Behavior |
| --- | --- |
| `push` of `desktop-v*` tag | **Fails fast** in `Check signing and updater secrets`, listing every missing secret / config item and linking to `docs/desktop-release.md`. No unsigned or broken release is published. |
| Manual `workflow_dispatch` | Logs a clear summary of missing secrets, **skips signing, notarization, and release upload**, and runs an unsigned Universal macOS (`arm64` + `x86_64`) build + sidecar verification cleanly. |
| Manual `workflow_dispatch` (with all secrets configured) | Runs a signed & notarized Universal dry-run build (including DMG notarization and stapling) + full `codesign`/`lipo`/`stapler`/`spctl` verification, uploads the verified Universal DMG as a 7-day GitHub Actions artifact (`alibai-desktop-macos-universal-dmg`), and finishes **without** creating or publishing a GitHub Release. |

---

## 4. Cutting a Desktop Release

Once all Secrets are registered and `plugins.updater.pubkey` is committed:

1. Bump the desktop version in `desktop/src-tauri/tauri.conf.json` and `desktop/src-tauri/Cargo.toml` (for example `0.1.0` → `0.2.0`), commit, and merge.
2. Optionally run a dry-run first via **Actions → Release Desktop (macOS) → Run workflow** (`workflow_dispatch`). When all signing secrets are configured, the run uploads the verified Universal DMG as a 7-day GitHub Actions artifact (`alibai-desktop-macos-universal-dmg`) for local QA without publishing a release:

```sh
gh run download <run-id> -n alibai-desktop-macos-universal-dmg
```
3. Create and push the matching `desktop-v*` tag:

```sh
git tag desktop-v0.1.0
git push origin desktop-v0.1.0
```

4. Monitor **Actions → Release Desktop (macOS)** until signing, notarization, verification, and `desktop-latest/latest.json` mirroring all succeed.
5. Verify the published versioned Universal DMG and auto-updater feed live:

```sh
curl -fsIL "https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v<version>/Alibai_<version>_universal.dmg"
curl -fsSL "https://github.com/kut7728/alibi-for-ai/releases/download/desktop-latest/latest.json"
```

6. Verify that existing `Alibai.app` installs detect the update via **Settings → Updates** (or **Menubar → Check for Updates…**) and that the repo's **Latest** release badge still points to the latest npm `v*` release.
7. Update the versioned official DMG links in `README.md`, `README.ko.md`, and `README.ja.md`:
   - Before a new desktop release is published, `README.md`, `README.ko.md`, and `README.ja.md` link to the current live official versioned Universal DMG (currently `desktop-v0.2.1/Alibai_0.2.1_universal.dmg`).
   - After a new desktop release (`desktop-v0.2.2`, and each future `desktop-vX.Y.Z`) publishes and its versioned DMG passes HTTP 200 plus Developer ID signing and Apple notarization verification, update the download links in `README.md`, `README.ko.md`, and `README.ja.md` to `https://github.com/kut7728/alibi-for-ai/releases/download/desktop-vX.Y.Z/Alibai_X.Y.Z_universal.dmg`.
