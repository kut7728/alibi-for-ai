<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/logo-dark.png">
    <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/logo-light.png" alt="Alibi for AI (alibai) 로고" width="240">
  </picture>
</h1>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.md">English</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ko.md">한국어</a> |
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/README.ja.md">日本語</a>
</p>

<p align="center"><strong>AI 코딩 에이전트의 테스트 증거를 기록하고 공유하세요.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/alibai"><img alt="npm 최신 버전" src="https://img.shields.io/npm/v/alibai?color=F2C230&amp;labelColor=14171D&amp;label=npm%20%EB%B2%84%EC%A0%84"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="GitHub 최신 릴리스" src="https://img.shields.io/github/v/release/kut7728/alibi-for-ai?color=F2C230&amp;labelColor=14171D&amp;label=GitHub%20%EB%A6%B4%EB%A6%AC%EC%8A%A4"></a>
  <img alt="Node.js 22 이상 필요" src="https://img.shields.io/badge/node-22%20%EC%9D%B4%EC%83%81-4A5161?labelColor=14171D&amp;label=Node.js">
  <img alt="뷰어 지원 언어 영어, 한국어, 일본어" src="https://img.shields.io/badge/viewer-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=%EB%B7%B0%EC%96%B4">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT 라이선스" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=%EB%9D%BC%EC%9D%B4%EC%84%A0%EC%8A%A4"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero.gif" alt="실패한 장바구니 테스트를 열어 UI 전후 슬라이더와 쿠폰 계산 diff를 확인하고 뷰어 언어를 바꾸는 과정" width="860">
</p>

<p align="center">
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=ko#case/8b37f2ac-7506-4585-9d86-4a0e21c44c12">라이브 데모</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">데모 영상 (MP4 다운로드)</a>
</p>

<details>
<summary>정지 화면 보기</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="장바구니 테스트의 전후 스크린샷, 증거에 달린 댓글, HTML 및 PDF 내보내기 도구 모음" width="860">
</picture>

</details>

## Alibai로 할 수 있는 일

- 슬라이더로 변경 전후 UI 스크린샷을 비교하고, 로직 검사의 입력값과 실제 결과, 기댓값을 함께 확인합니다.
- 각 테스트 실행을 하나의 사건으로 기록하고 로컬 브라우저 뷰어에서 확인합니다. 증거 타임라인 위에 판정과 결과 건수가 표시되며, 영어·한국어·일본어를 지원합니다.
- 개별 증거에 댓글을 달고 팀 리더나 고객에게 필요한 부분만 보고서로 공유합니다.

## 빠른 시작

Node.js 22 이상과 Git이 필요합니다.

1. **CLI와 에이전트 스킬을 설치합니다.**

   ```sh
   npm i -g alibai
   alibai skill install
   ```

2. **예제 로직 검사를 기록합니다.** Git 작업 트리에서 다음 명령을 실행합니다.

   ```sh
   alibai run start --title "Cart total rounding"
   alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
   alibai run end --verdict pass --summary "The cart total rounds to 0.30."
   ```

3. **뷰어를 엽니다.** **Cart total rounding**을 선택하면 판정과 기록한 검사 결과를 확인할 수 있습니다.

   ```sh
   alibai open
   ```

<a name="예제-실행"></a>

기존 기록을 전역 설치 없이 보려면 해당 Git 작업 트리에서 `npx alibai open`을 실행합니다. 스크린샷이 있는 기록이나 로컬 빌드가 필요하면 [장바구니 예제](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example)와 [소스에서 설치하기](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#install-from-source)를 참고하세요.

## 에이전트 스킬 설치

설치 명령은 감지된 Claude Code, Codex, Cursor에 스킬을 설치합니다. `alibai skill install --agent codex`로 에이전트를 지정하거나 `--project`를 추가해 현재 Git 작업 트리에 설치할 수 있습니다. 설치 후 에이전트에게 “alibai로 테스트해 줘”라고 요청하세요. Claude Code에서는 `/alibai`로도 실행할 수 있습니다.

수동으로 설치하려면 `alibai skill path`로 `SKILL.md`의 위치를 확인한 뒤, 파일을 담고 있는 `alibai` 디렉터리를 에이전트의 스킬 디렉터리에 복사하세요. 에이전트가 스킬을 자동으로 찾지 못하면 [프로젝트 지침에 파일 경로를 추가하세요](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks).

<a name="브라우저에서-증거-보기"></a>

## 증거 공유

1. **증거에 댓글을 답니다.** **댓글 달기** 버튼이나 **⌘/Ctrl+Enter**로 등록하고, **⋯** 메뉴로 수정하거나 삭제합니다. 댓글에는 **굵은 글씨**, 코드, 링크를 넣을 수 있습니다.
2. **공유할 증거를 선택합니다.** 개별 증거에 체크하거나 타임라인 위에서 **전체 선택**을 누릅니다. 화면 하단에 고정된 도구 모음에서 선택 개수를 확인하거나 선택을 해제할 수 있습니다.
3. **보고서를 내보냅니다.** **HTML 보고서**는 사건 요약과 선택한 스크린샷, 로직 검사, 댓글을 한 파일에 담습니다. **PDF**를 누르면 브라우저의 인쇄 창에서 **PDF로 저장**을 선택할 수 있습니다.

기록 자체를 공유하려면 `.alibai/runs/`에서 스크린샷과 댓글을 포함한 실행 디렉터리 전체를 복사합니다. 받는 사람은 자신의 Git 작업 트리에서 같은 위치에 넣고 `alibai open`으로 열 수 있습니다. 라이브 데모에 작성한 댓글은 사용 중인 브라우저에 저장됩니다.

<a name="기록하기"></a>

## 명령어

| 명령어 | 기능 |
| --- | --- |
| `alibai run start` | 테스트 기록을 시작합니다. |
| `alibai step` | UI 단계와 스크린샷을 기록합니다. |
| `alibai check` | 로직 검사 결과를 기록합니다. |
| `alibai run end` | 판정과 요약을 저장합니다. |
| `alibai list` | 저장한 기록을 나열합니다. |
| `alibai open` | 로컬 뷰어를 엽니다. |

<a name="포맷과-git-기준"></a>
<a name="개발-및-테스트"></a>

예제, 옵션, 개발 환경 설정은 [CLI 레퍼런스](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)를 참고하세요. [버전 1 스키마](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json), Git 스냅샷, 해시와 잠금은 [기록 형식 문서](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md)에서 설명합니다. 버전별 변경 사항은 [변경 이력](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)에서 볼 수 있습니다.

## 이렇게 만들었습니다

Alibai는 헤드·개발·디자이너·크로스체크·QA로 이루어진 AI 에이전트 팀이 설계·구현·리뷰·배포했고, 사람은 오너 한 명이 결정만 내렸습니다. 4일 동안 PR 30개와 릴리스 3개가 나왔고, 그중 11개는 코드를 쓰지 않은 다른 에이전트가 GitHub에서 리뷰했습니다. [교차검토가 설치기를 세 번 반려한 이야기](https://github.com/kut7728/alibi-for-ai/blob/main/docs/building-with-ai-agents.md)(영어)에서 무엇이 바뀌었는지 볼 수 있습니다.
