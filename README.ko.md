<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-light.svg" />
    <img alt="alibai — Alibi for AI" src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/assets/brand/lockup-light.png" width="360" />
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.md">English</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ko.md">한국어</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ja.md">日本語</a>
</p>

<p align="center"><strong>Alibai는 AI 코딩 에이전트가 남긴 테스트 증거를 한곳에서 보는 데스크톱 앱입니다. 여러 프로젝트와 Git 워크트리의 전후 화면과 로직 검사 결과를 비교할 수 있습니다.</strong></p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.2/Alibai_0.2.2_universal.dmg">
    <img alt="macOS용 Alibai 다운로드 (Universal DMG)" src="https://img.shields.io/badge/Download_for_macOS-Universal_DMG-B8431C?style=for-the-badge&amp;logo=apple&amp;logoColor=white&amp;labelColor=14171D">
  </a>
</p>

<p align="center">
  macOS 12 이상 (Universal) · Windows 11 x64 및 Ubuntu 24.04 LTS x64 미리보기 빌드 ·
  <a href="https://github.com/kut7728/alibi-for-ai/releases">모든 릴리스 보기</a>
</p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="macOS 앱 최신 버전" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fgithub.com%2Fkut7728%2Falibi-for-ai%2Freleases%2Fdownload%2Fdesktop-latest%2Flatest.json&amp;query=%24.version&amp;prefix=v&amp;color=F2C230&amp;labelColor=14171D&amp;label=macOS%20app"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml"><img alt="GitHub Actions CI 상태" src="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="앱 지원 언어 영어, 한국어, 일본어" src="https://img.shields.io/badge/app-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=%EC%95%B1">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT 라이선스" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=%EB%9D%BC%EC%9D%B4%EC%84%A0%EC%8A%A4"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero.gif" alt="Alibai macOS 데스크톱 앱의 하나의 사건 목록(Case files)에서 여러 프로젝트(Studio Times와 Kanjiyomi)를 모아 보고, 디자인·전후 UI 캡처와 인터랙티브 비교 슬라이더로 변경 사항을 검수하는 데모" width="1120">
</p>

<p align="center">
  하나의 사건 목록에서 Studio Times와 Kanjiyomi의 전·후 캡처를 비교하는 Alibai macOS 데스크톱 앱 ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=ko">공개 웹 데모 살펴보기</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">소개 영상 보기 (MP4)</a>
</p>

<details>
<summary>정지 화면 보기</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="장바구니 테스트의 전후 스크린샷, 증거에 달린 댓글, HTML 및 PDF 내보내기 도구 모음" width="860">
</picture>

</details>

<a name="빠른-시작"></a>

## 설치 및 초기 설정

| 운영체제 | 설치 파일 | 설치 방법 |
| --- | --- | --- |
| macOS 12 이상 (Apple Silicon 및 Intel) | Universal `.dmg`, [GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases) | 서명과 공증이 완료된 디스크 이미지를 열고 **Alibai.app**을 **응용 프로그램** 폴더로 옮겨 실행합니다. |
| Windows 11 x64 | NSIS `.exe` 미리보기 | `*-setup.exe`를 실행한 뒤 시작 메뉴에서 **Alibai**를 엽니다. |
| Ubuntu 24.04 LTS x64 | `.deb` 미리보기 | 내려받은 `.deb`의 로컬 경로를 `sudo apt install`에 전달해 설치한 뒤 앱 메뉴에서 **Alibai**를 엽니다. |

Windows와 Ubuntu 설치본은 해당 플랫폼 빌드 검사를 통과한 [PR의 CI 실행](https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml)에서 아티팩트로 받을 수 있습니다. 현재 GitHub Releases에서 제공하는 설치본은 macOS용입니다.

1. 첫 실행 안내 또는 **설정 → CLI**에서 **CLI 설치**를 선택합니다. 새 터미널에서 `alibai --version`을 실행해 확인하세요. Ubuntu에서 재로그인 안내가 뜨면 로그아웃한 뒤 다시 로그인합니다.
2. **설정 → 에이전트**에서 사용할 에이전트에 Alibai 스킬을 설치하고 *“alibai로 테스트해 줘”*라고 요청합니다. UI 테스트에 자주 쓰는 기기와 화면 폭은 **설정 → 테스트 기기**에서 프리셋으로 저장할 수 있습니다.

<a name="예제-실행"></a>

### 터미널에서 빠르게 동작 확인하기

Git과 `alibai` CLI를 설치했다면 Git 작업 트리에서 다음 명령을 실행해 보세요.

```sh
alibai run start --title "Cart total rounding"
alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
alibai run end --verdict pass --summary "The cart total rounds to 0.30."
```

기록을 마치면 Alibai의 **사건 기록**에서 결과를 확인할 수 있습니다. 스크린샷이 포함된 기록은 [장바구니 예제](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example)를 참고하세요.

## 왜 Alibai인가

에이전트가 수정이 끝났다고 하면 사건을 열어 무엇을 검사했고 어떻게 바뀌었는지 확인하세요. 에이전트가 증거를 기록하는 동안 앱에서 결과가 실시간으로 갱신됩니다.

- 여러 저장소와 Git 워크트리의 사건을 한 목록에서 검토합니다. 기록은 테스트를 실행한 기기에 저장됩니다.
- 전후 UI를 슬라이더로 비교하거나 Figma 프레임과 대조합니다. 기기, OS, 화면 폭별로 묶어 보고 로직 검사의 입력값·실제 결과·기댓값을 확인합니다.
- 개별 증거에 댓글을 달고 필요한 항목을 HTML 보고서 하나로 공유합니다. 앱은 영어·한국어·일본어를 지원합니다.

## 이럴 때 쓰세요

| 상황 | 확인할 수 있는 것 | 에이전트에게 이렇게 요청하세요 |
| --- | --- | --- |
| 여러 저장소에서 작업할 때 | 프로젝트별로 필터링할 수 있는 캡처와 판정 | “이 브랜치의 변경 사항을 alibai로 테스트해 줘.” |
| UI 버그 수정을 검토할 때 | 직접 비교하고 공유할 수 있는 수정 전후 화면 | “버그를 재현하고 수정 결과를 alibai로 테스트해 줘.” |
| Flutter 앱을 점검할 때 | 시뮬레이터나 에뮬레이터에서 같은 시나리오의 전후 캡처 | “Android 에뮬레이터에서 결제 흐름을 alibai로 테스트해 줘.” |
| 검증 로직을 고쳤을 때 | 동일한 입력의 결과·에러와 기댓값 | “잘못된 입력도 포함해서 할인 계산을 alibai로 테스트해 줘.” |
| QA에 넘길 때 | 사건별 판정과 필요한 증거를 담은 보고서 | “이 티켓의 케이스를 하나씩 alibai로 테스트해 줘.” |

실제 사례: iOS 앱 디자인 리프레시에서 7개 화면을 라이트·다크 모드로 기록한 전후 비교 14건입니다.

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/example-ios-design.png" alt="단어 상세 화면의 전후 슬라이더: 변경 전 라이트 화면과 변경 후 다크 모드 화면" width="450">
</p>

## 에이전트 스킬 설정

Alibai 데스크톱 앱의 **설정 → 에이전트**에서 번들 Alibai 스킬을 설치하고 최신 상태로 유지할 수 있습니다. 공통 경로(`~/.agents/skills`) 또는 에이전트별 경로를 지원하며 Claude Code, Codex, Cursor, Antigravity, Gemini CLI, GitHub Copilot CLI, OpenCode, Cline, Kiro 등 다양한 AI 코딩 에이전트와 연동됩니다.

설치 후 에이전트에게 *“alibai로 테스트해 줘”*라고 요청하세요. Claude Code에서는 `/alibai`로도 실행할 수 있습니다. 번들 스킬은 변경 내용에 맞춰 전후 UI 캡처, Figma 디자인 비교, 로직·API 검사, 다중 대상 캡처 중 필요한 증거를 한 사건에 함께 기록하도록 에이전트를 안내합니다.

앱에서 설치한 CLI를 통해 터미널에서도 `alibai skill install --agent codex`처럼 에이전트를 지정하거나 `--project`로 현재 Git 작업 트리에 설치할 수 있습니다. 수동 설정이 필요하면 `alibai skill path`로 `SKILL.md` 위치를 확인하거나 [프로젝트 지침에 파일 경로를 추가하세요](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks).

<a name="브라우저에서-증거-보기"></a>

## 테스트 대상 선택

**설정 → 테스트 기기**를 엽니다. **앱 기기**에서는 이 컴퓨터에서 사용할 수 있는 기기를, **웹 폭**에서는 브라우저 화면 폭을 고릅니다. 프리셋을 저장하면 여러 저장소와 Git 워크트리에서 공유합니다. 터미널에서 `alibai devices`로 지원 대상을 확인할 수 있습니다. [테스트 대상 명령어](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

프리셋이나 테스트 대상을 지정하지 않으면 에이전트가 가능한 대상을 보여 주고, 고른 항목을 기본값으로 저장합니다.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="iOS·Android 기기와 OS 조합을 고르는 앱 기기 탭" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="브라우저 표시 폭을 고르는 웹 폭 탭" width="860">

## 대상별 증거 비교

여러 테스트 대상이 기록된 사건을 열고 증거 도구 모음에서 **묶어 보기**를 선택하세요. 웹 사건은 화면 폭으로, 앱 사건은 **기기** 또는 **OS**로 비교합니다. 칸을 눌러 상세 증거를 보거나, 동작과 대상 없는 검사를 선택해 HTML 또는 PDF 보고서에 담을 수 있습니다.

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="장바구니 반올림 테스트의 375px와 1440px 결과를 비교하는 화면" width="860">

## 체크포인트 캡처와 디자인 비교

`alibai capture start`는 빌드한 `.app`을 macOS의 iOS 시뮬레이터에, 단일 APK를 Android 에뮬레이터에 설치하고 실행합니다. 앱을 조작한 뒤 `alibai capture --session <ID> --checkpoint <이름>`으로 체크포인트를 기록합니다. Alibai는 설치 파일, 포그라운드 프로세스, 선택한 Git 스냅샷을 확인합니다. 빌드에 사용한 소스는 기록자가 지정합니다. [모바일 명령과 Flutter 데모](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

`alibai capture`로 Git에서 추적하는 단일 HTML 앱을 Chromium에서 실행합니다. 변경 전과 변경 후 작업 트리에서 같은 이름의 체크포인트를 같은 뷰포트로 재현합니다. Alibai는 실행한 빌드의 지문을 기록하고 누락된 캡처를 표시합니다. 설치된 Chromium 실행 파일을 `--chromium`으로 지정하거나 `npx playwright install chromium --only-shell`로 Chromium Headless Shell을 설치합니다.

`alibai design --checkpoint <이름> --frame <파일> --figma <프레임-URL>`로 Figma 내보내기 이미지와 링크를 등록합니다. 디자인 비교는 같은 체크포인트의 변경 후 이미지를 재사용합니다. 디자인만 검토할 때는 `--app <파일>`로 앱 이미지를 직접 등록합니다. `alibai reference`는 참고 이미지를 별도로 기록합니다.

실기기, 분할 APK, 로컬 또는 호스팅 서버에서 실행하는 웹 앱은 기존 브라우저나 기기 도구로 화면을 캡처한 뒤 `alibai step`으로 등록합니다. 검증 캡처에는 iOS에서 `simctl`과 [sim-use](https://github.com/lycorp-jp/sim-use), Android에서 `adb`를 사용합니다. macOS에서는 `brew install lycorp-jp/tap/sim-use`로 sim-use를 설치할 수 있습니다. [캡처 요구사항과 수동 등록 방법](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## 증거 공유

1. **증거에 댓글을 답니다.** **댓글 달기** 버튼이나 **⌘/Ctrl+Enter**로 등록하고, **⋯** 메뉴로 수정하거나 삭제합니다. 댓글에는 **굵은 글씨**, 코드, 링크를 넣을 수 있습니다.
2. **공유할 증거를 선택합니다.** 개별 증거에 체크하거나 타임라인 위에서 **전체 선택**을 누릅니다. 화면 하단에 고정된 도구 모음에서 선택 개수를 확인하거나 선택을 해제할 수 있습니다.
3. **보고서를 내보냅니다.** **HTML 보고서**는 사건 요약과 선택한 스크린샷, 로직 검사, 댓글을 한 파일에 저장합니다. macOS에서는 **PDF**를 선택해 시스템 인쇄 창에서 PDF로 저장할 수 있습니다.

기록은 로컬에 저장됩니다. 기본 경로는 macOS와 Ubuntu에서는 `~/.local/share/alibai/runs/`, Windows에서는 `%LOCALAPPDATA%\alibai\runs\`입니다. 사건 자체를 공유하려면 `<실행-ID>` 폴더를 `run.json`, `screenshots/`, `comments.json`(있는 경우)과 함께 전달하세요. 받는 사람은 `alibai runs import --from <경로>`로 가져온 뒤 앱에서 열 수 있습니다. 기존 `.alibai/runs/` 기록도 `alibai runs import`로 가져올 수 있습니다. 웹 데모에 쓴 댓글은 현재 브라우저에 저장됩니다.

<a name="기록하기"></a>

## 명령어

Alibai 데스크톱 앱(**설정 → CLI**)에서 `alibai` CLI를 설치하면 AI 코딩 에이전트와 터미널에서 아래 명령어를 사용할 수 있습니다.

| 명령어 | 기능 |
| --- | --- |
| `alibai run start` | 테스트 기록을 시작합니다. |
| `alibai step` | UI 단계와 스크린샷을 기록합니다. |
| `alibai capture start` | 시뮬레이터 또는 에뮬레이터에 앱을 설치하고 실행합니다. |
| `alibai capture` | 검증된 모바일 또는 브라우저 캡처를 기록하고 짝을 맞춥니다. |
| `alibai design` | 직접 등록한 디자인 프레임과 앱 캡처를 비교합니다. |
| `alibai reference` | 참고 이미지를 별도로 기록합니다. |
| `alibai check` | 로직 검사 결과를 기록합니다. |
| `alibai run end` | 판정과 요약을 저장합니다. |
| `alibai list` | 저장한 기록을 나열합니다(기본은 현재 저장소, `--all`로 전체 프로젝트). |
| `alibai runs import` | 기존 `.alibai/runs/` 또는 공유받은 실행 폴더를 중앙 저장소로 가져옵니다. |
| `alibai open` | 로컬 뷰어를 엽니다. macOS에서는 설치된 Alibai 앱을 우선 열며, `--browser`로 브라우저에서 열 수 있습니다. |
| `alibai prune` | 보관할 개수나 기간을 기준으로 완료된 기록을 미리 보거나 삭제합니다(`--all`로 전체 프로젝트). |

Alibai에서 완료된 기록을 하나씩 삭제하거나 목록에서 여러 개를 선택해 삭제할 수 있습니다. **설정**에서 로컬 기록 수와 저장 공간 사용량을 확인할 수 있습니다. `alibai prune --keep 25 --older-than 30d --dry-run`을 실행하면 최근에 완료된 기록 25건을 보존하면서 30일이 지난 기록 중 삭제할 대상을 미리 볼 수 있습니다. [로컬 기록 정리 옵션](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="포맷과-git-기준"></a>
<a name="개발-및-테스트"></a>

## 문서 및 개발

- **CLI 사용법 및 옵션:** [CLI 레퍼런스](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)
- **기록 스키마 및 Git 스냅샷:** [기록 형식 문서](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md) ([버전 1·2 스키마](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json))
- **버전별 변경 사항:** [변경 이력](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)
- **기여 및 소스 빌드:** [CONTRIBUTING.md](https://github.com/kut7728/alibi-for-ai/blob/main/CONTRIBUTING.md) · [데스크톱 빌드 가이드](https://github.com/kut7728/alibi-for-ai/blob/main/desktop/README.md)
