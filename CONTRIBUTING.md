# Contributing to Alibi for AI (`alibai`)

Thank you for your interest in contributing to Alibi for AI!

- **한국어:** 이슈와 PR 논의는 한국어·영어·일본어 모두 환영합니다. 커밋 메시지와 PR 제목은 영문 Conventional Commits 규칙을 따라 주세요. ([한국어 README](README.ko.md))
- **日本語:** Issue や PR の議論は日本語・英語・韓国語のいずれでも歓迎します。コミットメッセージと PR タイトルは英語の Conventional Commits 形式に従ってください。（[日本語 README](README.ja.md)）

Issues and pull request discussions are welcome in English, Korean, or Japanese. Commit messages and pull request titles must use English Conventional Commits.

## Code of Conduct and Security

- Please read and follow our [Code of Conduct](CODE_OF_CONDUCT.md) in all interactions.
- Do **not** report security vulnerabilities in public issues or pull requests. Follow [SECURITY.md](SECURITY.md) to submit a private report via GitHub Security Advisories.

## Local Development Setup

### Prerequisites

- **Node.js 22 or later** (see `engines.node` in `package.json`)
- **Git**

### Install Dependencies

```sh
git clone https://github.com/kut7728/alibi-for-ai.git
cd alibi-for-ai
npm ci
```

## Verification Before Opening a Pull Request

Run the following checks locally from the repository root:

```sh
npx tsc --noEmit
npm test
npm run build
npm run build:pages
git diff --check
```

To also run the Chromium browser rendering tests in `test/viewer.test.js`, set `ALIBAI_TEST_CHROMIUM` to a local Chromium-based browser executable (see [Development and testing](docs/cli.md#development-and-testing)):

```sh
ALIBAI_TEST_CHROMIUM='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' npm test
```

## Branch and Commit Conventions

### Branches

Create a focused branch off the latest `main` using one of these prefixes:

- `feat/<slug>`
- `fix/<slug>`
- `docs/<slug>`
- `chore/<slug>`

### Commits

- Use [Conventional Commits](https://www.conventionalcommits.org/) in English.
- Start the description after `type:` or `type(scope):` with a lowercase imperative verb and omit the trailing period.
- Allowed types: `feat`, `fix`, `docs`, `test`, `refactor`, `chore`, `ci`, `build`, `perf`.
- Scopes are optional (omit for repository-wide changes). Common scopes include `cli`, `format`, `store`, `viewer`, `skill`, and `docs`.
- Keep commits small and coherent. Split implementation, tests, and documentation where helpful, and tidy WIP or review-fix commits before requesting final review.

## Pull Requests and Merge Workflow

- **PR title:** Use the same English Conventional Commits format. The PR title becomes the squash commit subject on `main`.
- **PR description:** Follow the repository's [pull request template](.github/pull_request_template.md). Summarize why the change is needed, list what changed, report the exact verification commands you ran and their outcomes, and attach screenshots for UI changes.
- **Localized READMEs:** Whenever you update `README.md`, update `README.ko.md` and `README.ja.md` in the same PR so all three languages stay in sync.
- **CI checks:** Opening or updating a pull request automatically runs the GitHub Actions CI workflow (`npm ci`, typecheck, tests, and build) for verification.
- **Reviews:** Answer each review comment directly on the pull request.
- **Merging:** Pull requests are **squash-merged** into `main` only after verification is complete and the repository maintainer approves the change, keeping `main` history linear with one commit per PR.
