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

<p align="center"><strong>Alibai は AI コーディングエージェントが残したテスト結果をまとめて確認できるデスクトップアプリです。複数のプロジェクトや Git ワークツリーの変更前後の画面とロジック検証結果を比較できます。</strong></p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.2/Alibai_0.2.2_universal.dmg">
    <img alt="macOS 版 Alibai をダウンロード（Universal DMG）" src="https://img.shields.io/badge/Download_for_macOS-Universal_DMG-B8431C?style=for-the-badge&amp;logo=apple&amp;logoColor=white&amp;labelColor=14171D">
  </a>
</p>

<p align="center">
  macOS 12 以降 (Universal) · Windows 11 x64・Ubuntu 24.04 LTS x64 のプレビュービルド ·
  <a href="https://github.com/kut7728/alibi-for-ai/releases">すべてのリリース</a>
</p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="macOS アプリの最新バージョン" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fgithub.com%2Fkut7728%2Falibi-for-ai%2Freleases%2Fdownload%2Fdesktop-latest%2Flatest.json&amp;query=%24.version&amp;prefix=v&amp;color=F2C230&amp;labelColor=14171D&amp;label=macOS%20app"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml"><img alt="GitHub Actions CI ステータス" src="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="アプリの対応言語は英語、韓国語、日本語" src="https://img.shields.io/badge/app-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=%E3%82%A2%E3%83%97%E3%83%AA">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT ライセンス" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=%E3%83%A9%E3%82%A4%E3%82%BB%E3%83%B3%E3%82%B9"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero.gif" alt="Alibai macOS デスクトップアプリの 1 つのケース一覧（Case files）で複数プロジェクト（Studio Times と Kanjiyomi）をまとめて確認し、デザイン比較や変更前後の UI キャプチャ、インタラクティブスライダーを操作するデモ" width="1120">
</p>

<p align="center">
  1 つのケース一覧で Studio Times と Kanjiyomi の変更前後を比較する Alibai macOS デスクトップアプリ ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=ja">公開 Web デモを見る</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">紹介動画を見る（MP4）</a>
</p>

<details>
<summary>静止画を見る</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="カートのテストの変更前後のスクリーンショット、証拠へのコメント、HTML・PDF のエクスポートツールバー" width="860">
</picture>

</details>

<a name="クイックスタート"></a>

## インストールと初期設定

| OS | インストーラー | インストール方法 |
| --- | --- | --- |
| macOS 12 以降 (Apple Silicon・Intel) | Universal `.dmg`、[GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases) | 署名・公証済みのディスクイメージを開き、**Alibai.app** を **アプリケーション** フォルダーに移動して起動します。 |
| Windows 11 x64 | NSIS `.exe` プレビュー | `*-setup.exe` を実行し、スタートメニューから **Alibai** を開きます。 |
| Ubuntu 24.04 LTS x64 | `.deb` プレビュー | ダウンロードした `.deb` のパスを `sudo apt install` に渡してインストールし、アプリメニューから **Alibai** を開きます。 |

Windows と Ubuntu のプレビュービルドは、各 OS のビルドに成功した [PR の CI 実行結果](https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml)からアーティファクトとして取得できます。現在 GitHub Releases で提供しているインストーラーは macOS 向けです。

1. 初回セットアップまたは **設定 → CLI** で **CLI をインストール** を選びます。新しいターミナルで `alibai --version` を実行してください。Ubuntu で再ログインの案内が表示されたら、ログアウトしてから再度ログインします。
2. **設定 → エージェント** で、利用するエージェントに Alibai のスキルをインストールし、「alibai でテストして」と依頼します。よく使う機器や表示幅は **設定 → テスト機器** からプリセットに保存できます。

<a name="サンプルを試す"></a>

### ターミナルから動作を試す

Git と `alibai` CLI をインストールしたら、Git 作業ツリーで次のコマンドを実行してください。

```sh
alibai run start --title "Cart total rounding"
alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
alibai run end --verdict pass --summary "The cart total rounds to 0.30."
```

記録が終わったら、Alibai の**事件記録**で結果を確認できます。スクリーンショット付きの記録は[カートのサンプル](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example)を参照してください。

## なぜ Alibai か

エージェントから修正完了の報告を受けたら、ケースを開いてテストした内容や変更点を確認できます。エージェントが手順と結果を記録すると、アプリにリアルタイムで反映されます。

- 複数のリポジトリや Git ワークツリーのケースを 1 つの一覧で確認できます。記録はテストを実行した端末に保存されます。
- スライダーで UI の変更前後を見比べ、Figma フレームとも比較できます。デバイス・OS・表示幅ごとのグループ表示や、ロジック検証の入力値・実際の結果・期待値の確認に対応しています。
- 証拠ごとにコメントを書き、必要な項目を 1 つの HTML レポートにまとめて共有できます。アプリは英語・韓国語・日本語に対応しています。

## こんな時に

| 場面 | 得られるもの | エージェントへの頼み方 |
| --- | --- | --- |
| 複数のリポジトリで開発するとき | プロジェクトで絞り込めるキャプチャと判定 | 「このブランチの変更を alibai でテストして」 |
| UI の修正をレビューするとき | 比較・共有できる修正前後の画面 | 「バグを再現して、修正を alibai でテストして」 |
| Flutter アプリを確認するとき | シミュレーターやエミュレーターで撮影した同じシナリオの変更前後 | 「Android エミュレーターで決済フローを alibai でテストして」 |
| 入力チェックのロジックを直したとき | 同じ入力に対する結果やエラーと期待値 | 「不正な入力も含めて割引計算を alibai でテストして」 |
| QA に引き継ぐとき | ケースごとの判定と選んだ証拠をまとめたレポート | 「このチケットのケースを 1 つずつ alibai でテストして」 |

実例: iOS アプリのデザイン刷新で、7 画面をライト・ダークモードで記録した変更前後の比較 14 件です。

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/example-ios-design.png" alt="単語詳細画面の変更前後スライダー: 変更前のライト画面と変更後のダークモード画面" width="450">
</p>

## エージェントスキルの設定

Alibai デスクトップアプリの **設定 → エージェント** から、同梱の Alibai スキルをインストール・更新できます。共通パス（`~/.agents/skills`）と各エージェント専用パスの両方に対応し、Claude Code、Codex、Cursor、Antigravity、Gemini CLI、GitHub Copilot CLI、OpenCode、Cline、Kiro などの AI コーディングエージェントと連携します。

設定後、エージェントに「*alibai でテストして*」と依頼してください。Claude Code では `/alibai` でも呼び出せます。同梱スキルは、変更内容に応じて変更前後の UI キャプチャ、Figma デザイン比較、ロジック・API 検証、複数ターゲットの撮影など必要な証拠を 1 つのケースにまとめて記録するようエージェントを案内します。

アプリから導入した CLI を使い、ターミナルから `alibai skill install --agent codex` や `--project` で個別に導入することもできます。手動で設定する場合は `alibai skill path` で `SKILL.md` の場所を確認するか、[プロジェクトの指示にファイルパスを追加してください](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks)。

<a name="ブラウザーで証拠を確認する"></a>

## テスト対象を選ぶ

**設定 → テスト機器**を開きます。この端末で使える機器や Web 画面幅を選び、プリセットに保存すると、リポジトリや Git ワークツリーをまたいで再利用できます。ターミナルでは `alibai devices` で利用可能な対象を確認できます。[テスト対象のコマンド](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

プリセットやテスト対象を指定せずに依頼すると、エージェントが利用可能な対象を表示し、選んだ項目を既定に設定します。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="iOS・Android のデバイスと OS を選ぶアプリのデバイスタブ" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="ブラウザーの表示幅を選ぶ Web の表示幅タブ" width="860">

## 対象ごとに証拠を比較する

複数のテスト対象が記録されたケースを開き、証拠のツールバーで **グループ表示** を選びます。Web のケースは表示幅、アプリのケースは **デバイス** または **OS** で比較します。セルを開くと詳細を確認できます。操作や対象のない検証を選び、HTML または PDF レポートにまとめることもできます。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="カートの丸め処理を 375px と 1440px で比較するグループ表示" width="860">

## チェックポイントの撮影とデザイン比較

`alibai capture start` で、ビルドした `.app` を macOS の iOS シミュレーターに、単一 APK を Android エミュレーターにインストールして起動できます。アプリを操作した後、`alibai capture --session <ID> --checkpoint <名前>` でチェックポイントを記録します。Alibai はインストールしたファイル、前面のプロセス、選択した Git スナップショットを確認します。ビルドに使ったソースは記録者が指定します。[モバイル向けコマンドと Flutter デモ](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

`alibai capture` で、Git が追跡している単一 HTML のアプリを Chromium で実行します。変更前と変更後のワークツリーで、同じ名前のチェックポイントを同じビューポートで再現します。Alibai は実行したビルドのフィンガープリントを記録し、未撮影の側を表示します。`--chromium` にインストール済みの Chromium 実行ファイルを指定するか、`npx playwright install chromium --only-shell` で Chromium Headless Shell を入手します。

`alibai design --checkpoint <名前> --frame <ファイル> --figma <フレームURL>` で、Figma から書き出した画像とリンクを登録します。デザイン比較にはチェックポイントの変更後画像が使われます。デザインだけをレビューする場合は、`--app <ファイル>` でアプリの画像を登録します。`alibai reference` では参考画像を個別に記録できます。

実機、分割 APK、ローカルやホスティング先のサーバーで実行するウェブアプリは、普段のブラウザーやデバイスのツールで撮影し、`alibai step` で登録します。検証付きの撮影には、iOS で `simctl` と [sim-use](https://github.com/lycorp-jp/sim-use)、Android で `adb` を使います。macOS では `brew install lycorp-jp/tap/sim-use` で sim-use を導入できます。[撮影の要件と手動での登録方法](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## 証拠を共有する

1. **証拠にコメントを書きます。** **コメントする** または **⌘/Ctrl+Enter** で投稿し、**⋯** メニューから編集・削除できます。コメントには**太字**、コード、リンクを使えます。
2. **共有する証拠を選びます。** 各証拠を個別にチェックするか、タイムラインの上にある**すべて選択**を使います。画面下部に固定されたツールバーで選択件数を確認したり、選択を解除したりできます。
3. **レポートをエクスポートします。** **HTML レポート**はケースの概要、選んだスクリーンショット、ロジック検証、コメントを 1 つのファイルに保存します。macOS では **PDF** を選ぶと、システムのプリントダイアログから PDF に保存できます。

記録はローカルに保存されます。既定の保存先は macOS と Ubuntu では `~/.local/share/alibai/runs/`、Windows では `%LOCALAPPDATA%\alibai\runs\` です。ケース自体を共有するときは、`<実行ID>` フォルダーを `run.json`、`screenshots/`、`comments.json`（ある場合）と一緒に渡します。受け取った側は `alibai runs import --from <パス>` で取り込んでからアプリで開けます。既存の `.alibai/runs/` も `alibai runs import` で取り込めます。Web デモのコメントは利用中のブラウザーに保存されます。

<a name="テストの証拠を記録する"></a>

## コマンド

Alibai デスクトップアプリ（**設定 → CLI**）から `alibai` CLI をインストールすると、AI コーディングエージェントやターミナルから次のコマンドを利用できます。

| コマンド | 用途 |
| --- | --- |
| `alibai run start` | テストケースの記録を開始します。 |
| `alibai step` | UI の操作とスクリーンショットを記録します。 |
| `alibai capture start` | シミュレーターまたはエミュレーターにアプリをインストールして起動します。 |
| `alibai capture` | 検証付きのモバイルまたはブラウザーの画像を記録し、比較します。 |
| `alibai design` | 登録したデザインフレームとアプリ画像を比較します。 |
| `alibai reference` | 参考画像を個別に記録します。 |
| `alibai check` | ロジックの検証結果を記録します。 |
| `alibai run end` | 判定と概要を保存します。 |
| `alibai list` | 記録したケースを一覧表示します（既定は現在のリポジトリ、`--all` で全プロジェクト）。 |
| `alibai runs import` | 既存の `.alibai/runs/` や共有された実行ディレクトリを一元保存先に取り込みます。 |
| `alibai open` | ローカルビューアーを開きます。macOS ではインストール済みの Alibai アプリを優先し、`--browser` でブラウザー表示に切り替えられます。 |
| `alibai prune` | 保持件数や経過期間で完了済みの記録を確認・削除します（`--all` で全プロジェクト）。 |

Alibai では、完了済みの記録を個別に削除したり、一覧から複数選んで削除したりできます。**設定**にはローカルの記録件数と使用容量が表示されます。`alibai prune --keep 25 --older-than 30d --dry-run` を実行すると、完了済みの最新 25 件を保持しつつ、30 日より古い削除対象を確認できます。[ローカル記録の整理オプション](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="記録形式と-git-の比較基準"></a>
<a name="開発とテスト"></a>

## ドキュメントと開発

- **CLI の使い方とオプション:** [CLI リファレンス](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)
- **記録スキーマと Git スナップショット:** [記録形式](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md)（[バージョン 1・2 のスキーマ](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json)）
- **バージョンごとの変更点:** [変更履歴](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)
- **コントリビュート・ソースからのビルド:** [CONTRIBUTING.md](https://github.com/kut7728/alibi-for-ai/blob/main/CONTRIBUTING.md) · [デスクトップビルドガイド](https://github.com/kut7728/alibi-for-ai/blob/main/desktop/README.md)
