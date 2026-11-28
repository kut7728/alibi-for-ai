# CLI reference

[Quick start](../README.md#quick-start) covers installation and recording your first case. Run recording and viewer commands in the Git working tree you want to test.

## Install the agent skill

`alibai skill install` copies the bundled skill for every agent detected in your home directory. Repeat `--agent` or pass a comma-separated list such as `--agent claude,codex` to choose agents explicitly.

| Agent | Detected by | User install path | `--project` path |
| --- | --- | --- | --- |
| Claude Code (`claude`) | `~/.claude` | `~/.claude/skills/alibai` | `.claude/skills/alibai` |
| Codex (`codex`) | `~/.codex` or `~/.agents` | `~/.agents/skills/alibai` | `.agents/skills/alibai` |
| Cursor (`cursor`) | `~/.cursor` | `~/.cursor/skills/alibai` | `.agents/skills/alibai` |

If no agent is detected, the installer uses the shared `.agents/skills/alibai` directory and prints a notice. With `--project`, paths are relative to the Git work tree root. Codex and Cursor share one project copy, which is reported once under the first selected agent for that path.

Repeat the command to update an installed skill. An identical copy is `up to date`. An existing skill whose `SKILL.md` has `name: alibai` in its frontmatter is `replaced` when its contents differ. Replacement copies the bundled directory in full, including removing any previous files that are absent from the bundle. To replace any other entry at the target path, explicitly pass `--force`.

The agent configuration directory and its `skills` directory must be real directories, even with `--force`. If the swap fails, the installer tries to restore the previous copy from that attempt. Staging directories and backups from earlier attempts stay in place, and the installer warns with their paths. If an interruption leaves the skill missing, the reported staging directory may contain the old copy under `previous` for manual restoration.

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
| `alibai run start` | `--title <title>` | `--platform <flutter\|ios\|android\|web>` (default `web`), `--agent <name>`, `--base <ref>` |
| `alibai step` | `--action <action>` and at least one of `--before <file>` and `--after <file>` | `--note <text>`, `--result <result>`, `--run <id>` |
| `alibai check` | `--target <target>`, `--input <json>`, `--before <json>`, and at least one of `--after <json>` and `--error <text>` | `--expected <json>`, `--result <result>`, `--run <id>` |
| `alibai run end` | `--verdict <result>` | `--summary <text>`, `--run <id>` |

- **Run selection.** `step`, `check`, and `run end` use the most recently started open run unless you specify `--run <id>`. Ended runs cannot accept new exhibits.
- **Screenshots.** Supported extensions are PNG, JPG, JPEG, and WebP, regardless of case. Step numbering starts at 1. Omit `--note` to leave it blank.
- **Check values.** Use a JSON value, including `null` when you mean an explicit null result. Quote JSON strings as in `--after '"ok"'` and pass negative numbers as in `--before=-1`. To preserve integers outside JavaScript’s safe range (±9,007,199,254,740,991), pass them as JSON strings.
- **Results and verdicts.** Use `pass`, `fail`, or `info`. Exhibit results default to `info`. The run verdict is required and Alibai generates a one-line summary if you omit `--summary`.

For a check that threw an exception, record the error code, name, or message.

```sh
alibai check --target parseAge --input '"invalid"' --before null --error TypeError --result fail
```

See the [run format](format.md#git-baseline-and-snapshots) for baseline selection and the Git data captured at run start and end.

## List cases and open the viewer

- `alibai list` lists recorded runs, newest first.
- `alibai open [--lang <en|ko|ja>]` starts the viewer on `127.0.0.1` and opens your default browser. You can also visit the URL printed in the terminal. Refresh after recording evidence and press **Ctrl+C** in the terminal to stop the server.
- The viewer uses the URL’s `lang` parameter, then its saved language preference, then the browser’s preferences. It falls back to English. Switch languages in the viewer with **EN / 한 / 日** or set the initial language with `alibai open --lang ko`.

See [Share evidence](../README.md#share-evidence) for comments, selection, and HTML and PDF reports.

## Output and exit codes

Add `--json` to any command for machine-readable output. `alibai --help` lists all commands and flags.

| Command | Standard output with `--json` |
| --- | --- |
| `run start`, `step`, `check`, `run end` | `{"id":"…","path":"…"}` with the run ID and absolute path to `run.json` |
| `list` | `{"runs":[…],"invalidRuns":[…]}` |
| `open` | `{"url":"…"}` |
| `skill install` | `{"installed":[{"agent":"…","path":"…","status":"…"}]}` with status `installed`, `up to date`, or `replaced`. Reports install warnings in a `warnings` array when present. If a destination fails, adds `"failed":[{"agent":"…","path":"…","error":"…"}]` and exits with code 1 after trying all destinations. |
| `skill path` | `{"path":"…"}` with the absolute path to the bundled `SKILL.md` |
| `--help` | `{"usage":"…"}` |

The `runs` array is newest first. Each entry has `id`, `path`, `title`, `createdAt`, `platform`, and `verdict` (`null` for open runs). Each `invalidRuns` entry contains `id`, `path`, and `error` for a run that could not be read or validated.

Plain `list` and recording commands that select a run automatically skip unreadable runs and warn on stderr. Recording commands still emit warnings in JSON mode. Use `--run <id>` to access a particular run directly.

A command-level error exits with code 1 and writes `{"error":"…"}` to stderr in JSON mode. Individual skill installation failures appear in the `failed` array described above. Successfully recording a `fail` result or verdict exits with code 0.

## Try the cart example

From a clone of this repository, copy the [sample case](https://github.com/kut7728/alibi-for-ai/blob/main/examples/cart-rounding/run.json) and its screenshots into a temporary Git working tree and open the viewer.

```sh
example_root="$(mktemp -d)"
git init -q "$example_root"
mkdir -p "$example_root/.alibai/runs"
cp -R examples/cart-rounding "$example_root/.alibai/runs/8b37f2ac-7506-4585-9d86-4a0e21c44c12"
(cd "$example_root" && npx alibai open)
```

## Agent skill fallbacks

To install manually, run `alibai skill path` and copy the enclosing `alibai` directory to the user or project skills directory listed above. If skill discovery is unavailable, add the printed absolute path to your agent’s project instructions. Tell the agent to read and follow the file whenever you ask it to test with Alibai.

- **Codex.** Add the instruction to the project’s `AGENTS.md`.
- **Cursor.** Create an **Apply Intelligently** rule in `.cursor/rules/alibai.mdc`. State in the description that it applies to Alibai test requests and put the instruction in the rule body. [Cursor rules documentation](https://cursor.com/docs/rules)

## Install from source

```sh
git clone https://github.com/kut7728/alibi-for-ai.git
cd alibi-for-ai
npm ci
pack_dir="$(mktemp -d)"
npm pack --pack-destination "$pack_dir"
npm install --global "$pack_dir"/alibai-*.tgz
alibai skill install
```

## Development and testing

Run `npm test` from the repository root. To include the browser rendering tests, set `ALIBAI_TEST_CHROMIUM` to a Chromium-based browser executable. For Chrome on macOS, run the following command.

```sh
ALIBAI_TEST_CHROMIUM='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm test
```
