# Run format

## Files and versions

Alibai writes [version 2 records](../src/run.schema.json) (`formatVersion: 2`) into a user-scoped central data directory:

- macOS and Linux: `$XDG_DATA_HOME/alibai/runs/<run-id>/run.json` (default `~/.local/share/alibai/runs/<run-id>/run.json`)
- Windows: `%LOCALAPPDATA%\alibai\runs\<run-id>\run.json`
- Override: set `ALIBAI_DATA_DIR` to an **absolute** directory path to store runs under `<ALIBAI_DATA_DIR>/runs/<run-id>/run.json` (relative or blank values are rejected upfront).

Alibai copies screenshots into the run’s `screenshots/` directory and stores their paths relative to the run directory. The local viewer saves comments in `comments.json` alongside the evidence. The public demo ships localized sample comments with the cases and stores visitor additions, edits, and deletions in the browser’s local storage.

Version 2 adds a required `project` object (`name`, `commonDir`, `worktree`, and optional `remote` with any embedded userinfo credentials stripped):

- `commonDir` is the canonical absolute path of `git rev-parse --git-common-dir` so sibling linked Git worktrees of the same repository share the same project identity.
- `name` is derived from the main repository folder name.
- `worktree` is the canonical absolute path of the recording worktree (`git rev-parse --show-toplevel`), used to isolate concurrent sibling worktrees during open-run auto-selection.
- `remote` is included only when an `origin` remote URL is configured and sanitized.

Schema validation, `RunStore`, the CLI, and the viewer accept and read both `formatVersion: 1` (without `project`) and `formatVersion: 2` (with `project`). Version 2 is forward-compatible: unknown extra fields (such as future `links`, `related`, or QA metadata on the run, `git`, `project`, or exhibits) are ignored during validation and preserved across mutations while strict type validation remains enforced for all known fields. To share a run another person can open locally, send `run.json`, `screenshots/`, and any `comments.json` under the original `<run-id>/` directory; the recipient can import it with `alibai runs import --from <path>`.

New UI steps and checks have a UTC `createdAt` timestamp. Completed runs also have a UTC `endedAt` timestamp. The viewer accepts older version 1 records that omit these timestamps, `project`, `git.dirty`, and the snapshot fields.

UI steps and logic checks may include `formFactor`, `device`, `os`, and `viewport`. Runs started with `--preset <name>` record the preset name in `preset`. See the [case recording flags and viewport inference rules](cli.md#record-a-case).

The viewer orders UI steps by `order` and logic checks by recording order. It merges the two sequences by comparing the timestamps of their next entries. A UI step comes first when the timestamps match or either timestamp is missing. The case list also reports unreadable runs.

## Checkpoint evidence

New typed UI steps have a stable `checkpoint`. The optional `capture` object records the adapter and the present `base` and `final` acquisitions. The `chromium-html` adapter adds a worktree-relative `entry`, `replaySha256`, and optional `mobile: true` when captured with `--mobile`. The `ios-simulator` and `android-emulator` adapters record the observed `targetId`, `osBuild`, and `appId`. Their acquisitions also have a `sessionId` that identifies the managed installation and launch. Session sidecars live beside `run.json` and contain local verification data, including paths. Share only `run.json`, its screenshots, and any comments when sharing mobile evidence.

Each acquisition has its own UUID and UTC `capturedAt`. Its `sha`, `dirty`, and optional `diffSha256` identify the selected source snapshot. `artifactSha256` identifies the HTML bytes served to Chromium, the installed iOS bundle file contents, or the installed Android base APK bytes. For mobile, the recorder supplies the artifact’s build origin. The step's `before` and `after` paths point to images acquired for `base` and `final`, respectively. A missing acquisition has no image path for that side.

`design.image` points to the original locally supplied frame image and `design.frameUrl`, when present, holds an HTTPS Figma Design file and node link. The design comparison uses the same `after` path as the verified capture when both are on one step. A stand-alone design comparison has `design` and a manually supplied `after` image. `reference` points to an independent image and has no `before`, `after`, `design`, or `capture` fields. Steps with no typed evidence retain their manual screenshot behavior. Use an Alibai viewer that supports typed evidence to open a record that includes these optional fields.

## Git baseline and snapshots

Alibai captures the branch, HEAD commit, baseline commit, and working tree state when a run starts. `git.dirty` is true when Git porcelain status reports any changes, including untracked files.

Use `--base <ref>` to set the baseline to a local commit. An unresolved ref is an error. By default, Alibai looks for a merge base that differs from HEAD, checking `origin/HEAD`, `origin/main`, local `main`, `origin/master`, and local `master` in that order. It falls back to HEAD’s first parent. Missing commits use a `null` SHA, and a detached HEAD uses a `null` branch.

Alibai records uncommitted changes at the start or end in `git.startChanges` or `git.endChanges`, respectively. Each snapshot contains `paths` and `diffSha256`. Paths are relative to the working tree root and include staged and unstaged changes, non-ignored untracked files, and both names of renamed files. The snapshot excludes the root `.alibai` directory. Expand the working tree details in the viewer to inspect the paths.

If Git status cannot be read, the snapshot is `null` and `git.dirty` is omitted if the read failed at run start. The snapshot field is omitted if there are no changed paths to record. Recording commands require a Git working tree.

## Snapshot digest

`diffSha256` is a hexadecimal SHA-256 digest over these bytes, in order.

1. The decimal byte lengths of the HEAD-to-index patch and the index-to-working-tree patch, each followed by a newline.
2. The HEAD-to-index patch bytes, then the index-to-working-tree patch bytes.
3. For each untracked entry sorted by the raw bytes of its root-relative path, the type (`f` for regular files or `l` for symlinks), the decimal path byte length followed by a newline, the raw path bytes, and the 32-byte SHA-256 digest of its contents. For a symlink, the contents are the stored link path.

Both Git patches include binary changes and use default path order, `a/` and `b/` prefixes, the Myers algorithm, three context lines, zero inter-hunk context, the indent heuristic, and full object IDs. Color, rename detection, external diff, and textconv are disabled. See [`src/git.ts`](../src/git.ts) for the full Git options.

Alibai stores only the paths and digest. The digest is `null` when a Git read or an individual untracked file exceeds 32 MiB, an input is unreadable, HEAD does not exist, or there is no input to hash. Git attributes, checkout settings, and concurrent edits can affect the digest.

## Locking and writes

Writers to the same run wait up to five seconds for its `.lock` directory. Alibai writes updated JSON to a temporary file and renames it over the target.

Locks have no automatic expiration. If a forced exit leaves one behind, first confirm that all processes writing to or waiting on that run have exited. Then run the `rmdir -- '<absolute path>/.lock'` command shown in the error and retry the operation.
