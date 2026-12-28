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

<p align="center"><strong>Alibai は、この Mac 上の複数のプロジェクト・リポジトリ・Git ワークツリーで AI コーディングエージェントが記録したテストキャプチャと変更前後の視覚的証拠を、1 つの場所に集めて確認できる macOS デスクトップアプリです。</strong></p>

<p align="center">
  <a href="https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.1/Alibai_0.2.1_universal.dmg">
    <img alt="macOS 版 Alibai をダウンロード（Universal DMG）" src="https://img.shields.io/badge/Download_for_macOS-Universal_DMG-B8431C?style=for-the-badge&amp;logo=apple&amp;logoColor=white&amp;labelColor=14171D">
  </a>
</p>

<p align="center">
  macOS 12 以降 · Apple Silicon &amp; Intel（Universal） · 署名・公証済み ·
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

1. **macOS インストーラーをダウンロードします。** **[macOS 版 Alibai をダウンロード（Universal DMG）](https://github.com/kut7728/alibi-for-ai/releases/download/desktop-v0.2.1/Alibai_0.2.1_universal.dmg)** から取得するか、[GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases) からリリースを選択してください。**macOS 12.0 以降**に対応し、Apple Silicon と Intel の両方で動作する Universal バイナリ（Developer ID 署名・Apple 公証済み）です。
2. **Applications へドラッグして起動します。** ダウンロードした `.dmg` を開き、**Alibai.app** を **Applications** にドラッグして起動します。
3. **アプリ内で CLI と AI エージェントスキルを設定します。** 初回オンボーディング（またはいつでも `⌘,` / メニューバートレイの **設定**）から順にセットアップできます。
   - **`alibai` CLI のインストール**（**設定 → CLI**）：ターミナルや AI コーディングエージェントから使う同梱の `alibai` コマンドをアプリから直接リンクします。
   - **AI エージェントスキルのインストール**（**設定 → エージェント**）：共通パス（`~/.agents/skills`）または各エージェント専用パスに Alibai スキルを導入します（Claude Code、Codex、Cursor、Antigravity、Gemini CLI、GitHub Copilot CLI、OpenCode、Cline、Kiro などに対応）。
   - **共通テスト機器プリセットの保存**（**設定 → テスト機器**）：この Mac の iOS シミュレーター、Android エミュレーター、Web 表示幅を `~/.config/alibai/config.json` に保存し、すべてのリポジトリと Git ワークツリーで共有できます。
   - **初回レビューの実行**：用意された例文をエージェントに渡すと、記録された結果がデスクトップアプリにリアルタイムで届きます。

<a name="サンプルを試す"></a>

### ターミナルから動作を試す

Alibai デスクトップアプリから `alibai` CLI をインストールしたら、エージェントに「*alibai でテストして*」と依頼するか、任意の Git 作業ツリーでサンプルのロジック検証を記録できます。

```sh
alibai run start --title "Cart total rounding"
alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
alibai run end --verdict pass --summary "The cart total rounds to 0.30."
alibai open
```

記録したケースは Alibai デスクトップアプリに自動で表示されます（`alibai open` は `alibai://` でデスクトップアプリを前面に表示します）。スクリーンショット付きの記録については [カートのサンプル](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example) を参照してください。

## なぜ Alibai か

コードを 1 行ずつレビューし、テストする仕事は AI に任されつつあり、複数のリポジトリやブランチ・Git ワークツリーで並行して開発が進むことも増えています。作業量が増え AI が速くなるほど、ボトルネックはテスト結果を確認する人の速度になります。Alibai は、AI が「*テスト完了しました！*」で済ませていた過程をキャプチャして必要な箇所ごとに変更前後を比較させ、すべてのプロジェクトの結果を 1 つの macOS デスクトップアプリに集約します。

- **この Mac の全プロジェクトを 1 つのデスクトップアプリで：** 異なるプロジェクト・リポジトリ・Git ワークツリーで Alibai によって記録されたテスト実行が一元ローカル保存先（`~/.local/share/alibai/runs/`）に集まり、macOS ネイティブウィンドウでリアルタイム更新されます。メニューバートレイの最近のケース一覧や、クリックで直接開ける macOS 通知にも対応します。
- **この Mac 内で完結するローカル設計：** Alibai が収集するのは、この Mac 上で Alibai を使って記録されたキャプチャと検証結果のみです。クラウドへの自動同期や、OS 上の任意のスクリーンショットを自動取得する機能はありません。
- **変更前後の視覚的証拠とロジック検証：** スライダーで変更前後の UI を見比べ、Figma フレームと照合し、デバイス・OS・表示幅ごとにグループ表示したり、ロジック検証の入力値・実際の結果・期待値を確認したりできます。
- **コメントと共有レポートのエクスポート：** 証拠ごとにコメントを書き、必要な項目だけを選んで単一の HTML レポートまたは macOS ネイティブの PDF として出力できます。英語・韓国語・日本語に対応しています。

## こんな時に

| 場面 | 得られるもの | エージェントへの頼み方 |
| --- | --- | --- |
| 複数リポジトリ・ワークツリーを並行して進めているとき | 各プロジェクトのキャプチャと判定を 1 つの macOS デスクトップアプリに集約して確認 | 「このブランチの変更を alibai でテストして」 |
| エージェントが「直しました」と言ったとき | 言葉ではなく、実際に再現した修正前後のスクリーンショットとチェック結果 | 「バグを再現して、修正を alibai でテストして」 |
| 上司や取引先に修正結果を報告するとき | 選んだ証拠とコメントを PDF か HTML ファイル 1 つに | 「ログインの修正を alibai でテストして」 |
| UI が変わった PR をレビューするとき | PR に添付できる変更画面の PDF レポート | 「このブランチで変わった画面を alibai でテストして」 |
| Flutter アプリのデグレを確認するとき | iOS シミュレーターや Android エミュレーターで同じシナリオを修正前後で撮影 | 「決済フローを iOS シミュレーターで alibai でテストして」 |
| 計算・バリデーションのロジックを直したとき | 同じ入力に対する修正前後の戻り値やエラーと期待値の比較 | 「割引計算を不正な入力も含めて alibai でテストして」 |
| リファクタリングしたとき | 同じ入力と画面で動作が変わっていない証拠 | 「このリファクタリングで動作が変わっていないか alibai でテストして」 |
| デザイン修正を共有するとき | デザイナーや企画者がセットアップなしで開ける前後スライダー | 「新しいカードレイアウトを alibai でテストして」 |
| QA に引き継ぐとき | ケースごとの判定と証拠をまとめたレポート 1 つ | 「このチケットのケースを 1 つずつ alibai でテストして」 |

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

Alibai デスクトップアプリで **設定 → テスト機器**（または **テスト対象**）を開きます。**アプリのデバイス** で iOS・Android のデバイスと OS の組み合わせを、**Web の表示幅** でブラウザーの表示幅を選びます。選択内容をプリセットに保存し、タブごとに既定のプリセットを設定できます。プリセットはこの Mac の共有設定（`~/.config/alibai/config.json`）に保存されるため、すべてのリポジトリと Git ワークツリーで同じ一覧を共有できます。ターミナルでは `alibai devices` で対象を確認し、`alibai devices pick` で対話的に選択したり、`alibai devices save` でスクリプトから保存したり、既存の `alibai.config.json` を `alibai devices import` で取り込んだりできます。[テスト対象のコマンド](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

保存済みプリセットや指定の対象がない状態でテストを依頼すると、エージェントは選択肢を示し、選んだ対象を既定のプリセットに保存します。結果を記録した後は、Alibai デスクトップアプリに結果がリアルタイムで反映されます。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="iOS・Android のデバイスと OS を選ぶアプリのデバイスタブ" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="ブラウザーの表示幅を選ぶ Web の表示幅タブ" width="860">

## 対象ごとに証拠を比較する

複数のテスト対象が記録されたケースを開き、証拠のツールバーで **グループ表示** を選びます。Web のケースは表示幅、アプリのケースは **デバイス** または **OS** で比較します。セルを開くと詳細を確認できます。操作や対象のない検証を選び、HTML または PDF レポートにまとめることもできます。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="カートの丸め処理を 375px と 1440px で比較するグループ表示" width="860">

## チェックポイントの撮影とデザイン比較

`alibai capture start` で、ビルド済みの `.app` を iOS シミュレーターに、単一の APK を Android エミュレーターにインストールして起動します。アプリを操作したら、`alibai capture --session <ID> --checkpoint <名前>` でチェックポイントを記録します。撮影の直前と直後にインストール済みファイルの内容と、起動したプロセスがフォアグラウンドにあることを確認します。選択された Git スナップショットも確認し、成果物をどのソースからビルドしたかは記録者が指定します。[モバイル用コマンドと Flutter デモ](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

`alibai capture` で、Git が追跡している単一 HTML のアプリを Chromium で実行します。変更前と変更後のワークツリーで、同じ名前のチェックポイントを同じビューポートで再現します。Alibai は実行したビルドのフィンガープリントを記録し、未撮影の側を表示します。`--chromium` にインストール済みの Chromium 実行ファイルを指定するか、`npx playwright install chromium --only-shell` で Chromium Headless Shell を入手します。

`alibai design --checkpoint <名前> --frame <ファイル> --figma <フレームURL>` で、Figma から書き出した画像とリンクを登録します。デザイン比較にはチェックポイントの変更後画像が使われます。デザインだけをレビューする場合は、`--app <ファイル>` でアプリの画像を登録します。`alibai reference` では参考画像を個別に記録できます。

実機、分割 APK、ローカルやホスティング先のサーバーで実行するウェブアプリは、普段のブラウザーやデバイスのツールで撮影し、`alibai step` で登録します。検証付きの撮影には、iOS で `simctl` と [sim-use](https://github.com/lycorp-jp/sim-use)、Android で `adb` を使います。macOS では `brew install lycorp-jp/tap/sim-use` で sim-use を導入できます。[撮影の要件と手動での登録方法](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## 証拠を共有する

1. **証拠にコメントを書きます。** **コメントする** または **⌘/Ctrl+Enter** で投稿し、**⋯** メニューから編集・削除できます。コメントには**太字**、コード、リンクを使えます。
2. **共有する証拠を選びます。** 各証拠を個別にチェックするか、タイムラインの上にある**すべて選択**を使います。画面下部に固定されたツールバーで選択件数を確認したり、選択を解除したりできます。
3. **レポートをエクスポートします。** **HTML レポート**は、ケースの概要、選んだスクリーンショット、ロジック検証、コメントを 1 つのファイルにまとめて保存します（デスクトップアプリでは **Finder で表示** に対応）。**PDF** を選ぶと macOS ネイティブのプリントダイアログが開き、そのまま PDF として保存できます。

入力欄の外では、**←**/**→** で前/次のケースへ、**j**/**k** でタイムラインの次/前の証拠へ移動できます。

この Mac 上で記録されたすべての実行は `~/.local/share/alibai/runs/<実行ID>/` に一元ローカル保存されるため（`XDG_DATA_HOME` または絶対パスの `ALIBAI_DATA_DIR` に対応）、1 つの Alibai デスクトップアプリで複数のリポジトリや Git ワークツリーの記録をプロジェクト別に切り替えられます。ケース自体を他の人へ共有するには、`<実行ID>/` ディレクトリ（`run.json`、`screenshots/`、コメントがある場合は `comments.json`）をコピーして渡してください。受け取った側は `alibai runs import --from <パス>` で取り込み、Alibai で開けます。既存の作業ツリー内にある `.alibai/runs/` も `alibai runs import` で元ファイルを変更せずに取り込めます。公開 Web デモに投稿したコメントは、ご利用のブラウザーに保存されます。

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
| `alibai open` | `alibai://` または `alibai://run/<id>` で Alibai デスクトップアプリを開きます（`--browser` でローカルブラウザー表示を強制できます）。 |
| `alibai prune` | 保持件数や経過期間で完了済みの記録を確認・削除します（`--all` で全プロジェクト）。 |

Alibai では、完了済みの記録を個別に削除したり、一覧から複数選んで削除したりできます。**設定**にはローカルの記録件数と使用容量が表示されます。`alibai prune --keep 25 --older-than 30d --dry-run` を実行すると、完了済みの最新 25 件を保持しつつ、30 日より古い削除対象を確認できます。[ローカル記録の整理オプション](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="記録形式と-git-の比較基準"></a>
<a name="開発とテスト"></a>

## ドキュメントと開発

- **CLI の使い方とオプション:** [CLI リファレンス](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)
- **記録スキーマと Git スナップショット:** [記録形式](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md)（[バージョン 1・2 のスキーマ](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json)）
- **バージョンごとの変更点:** [変更履歴](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)
- **コントリビュート・ソースからのビルド:** [CONTRIBUTING.md](https://github.com/kut7728/alibi-for-ai/blob/main/CONTRIBUTING.md) · [デスクトップビルドガイド](https://github.com/kut7728/alibi-for-ai/blob/main/desktop/README.md)
