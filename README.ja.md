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

<p align="center"><strong>AI コーディングエージェントのテスト結果を、証拠として記録・共有できます。</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/alibai"><img alt="npm の最新バージョン" src="https://img.shields.io/npm/v/alibai?color=F2C230&amp;labelColor=14171D&amp;label=npm%20%E3%83%90%E3%83%BC%E3%82%B8%E3%83%A7%E3%83%B3"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/releases"><img alt="GitHub の最新リリース" src="https://img.shields.io/github/v/release/kut7728/alibi-for-ai?color=F2C230&amp;labelColor=14171D&amp;label=GitHub%20%E3%83%AA%E3%83%AA%E3%83%BC%E3%82%B9"></a>
  <a href="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml"><img alt="GitHub Actions CI ステータス" src="https://github.com/kut7728/alibi-for-ai/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node.js 22 以降が必要" src="https://img.shields.io/badge/node-22%20%E4%BB%A5%E9%99%8D-4A5161?labelColor=14171D&amp;label=Node.js">
  <img alt="ビューアーの対応言語は英語、韓国語、日本語" src="https://img.shields.io/badge/viewer-EN%20%C2%B7%20%ED%95%9C%20%C2%B7%20%E6%97%A5-4A5161?labelColor=14171D&amp;label=%E3%83%93%E3%83%A5%E3%83%BC%E3%82%A2%E3%83%BC">
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/LICENSE"><img alt="MIT ライセンス" src="https://img.shields.io/badge/license-MIT-4A5161?labelColor=14171D&amp;label=%E3%83%A9%E3%82%A4%E3%82%BB%E3%83%B3%E3%82%B9"></a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/hero-ja.gif" alt="Alibai の Flutter 通知画面レビューのサンプル: タイムラインで手動登録した Figma フレームと変更前後のスクリーンショットを並べて確認し、拡大比較で左に Figma フレーム、右に変更前後スライダーを表示します。" width="1120" height="960">
</p>

<p align="center">
  上は別サンプルの録画 ·
  <a href="https://kut7728.github.io/alibi-for-ai/?lang=ja">公開デモケースを見る</a> ·
  <a href="https://github.com/kut7728/alibi-for-ai/blob/main/docs/assets/hero.mp4?raw=true">以前の証拠閲覧デモ（MP4）</a>
</p>

<details>
<summary>静止画を見る</summary>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-dark.png">
  <img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/still-light.png" alt="カートのテストの変更前後のスクリーンショット、証拠へのコメント、HTML・PDF のエクスポートツールバー" width="860">
</picture>

</details>

## なぜ alibai か

コードを 1 行ずつレビューし、テストする仕事は AI に任されつつあります。作業量が増え AI が速くなるほど、ボトルネックはテスト結果を確認する人の速度になります。alibai は、AI が「テスト完了しました！」で済ませていた過程をキャプチャし、確認が必要な箇所ごとに前後を比較させます。人は前後の比較を見るだけで、意図どおりに作業されたかを確かめられます。

## Alibai でできること

- スライダーで変更前後の UI を見比べ、ロジック検証の入力値、実際の結果、期待値を確認できます。
- テスト実行ごとにケースを作り、ローカルのブラウザービューアーで確認できます。証拠のタイムラインの上に判定と件数がまとまっており、画面は英語・韓国語・日本語に対応しています。
- 証拠ごとにコメントを書き、上司やクライアントに必要な証拠をレポートで共有できます。

## こんな時に

| 場面 | 得られるもの | エージェントへの頼み方 |
| --- | --- | --- |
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

## クイックスタート

### macOS デスクトップアプリ（macOS 推奨）

[GitHub Releases](https://github.com/kut7728/alibi-for-ai/releases) から最新の macOS アプリをダウンロードし、`Alibai.app` を `/Applications` に移動して起動してください。初回オンボーディングが次の手順を順に案内します。

1. **アプリ同梱 `alibai` CLI の連携**（アプリアップデートと自動同期。既存の npm CLI を無断で上書きしません）。
2. **エージェントスキルのインストール**（Claude Code / Codex / Cursor / Antigravity を検出して選択インストール）。
3. **この Mac の共通テスト機器プリセットを保存**（`~/.config/alibai/config.json` に保存され、すべてのリポジトリ・ワークツリーで共有）。
4. **初回レビューの依頼とリアルタイム受信**（コピー可能な例文から実行し、届いた結果をすぐ開けます）。

設定はいつでも `⌘,` またはメニューバートレイの **Settings…** から開けます。

### クロスプラットフォーム CLI（Node.js / npm）

Linux・Windows・CI 環境、または macOS で npm CLI を利用する場合は Node.js 22 以降と Git が必要です。

1. **CLI とエージェントスキルをインストールします。**

   ```sh
   npm i -g alibai
   alibai skill install
   ```

2. **サンプルのロジック検証を記録します。** Git 作業ツリー内で次のコマンドを実行します。

   ```sh
   alibai run start --title "Cart total rounding"
   alibai check --target calcTotal --input '[0.1,0.2]' --before 0.30000000000000004 --after 0.3 --expected 0.3 --result pass
   alibai run end --verdict pass --summary "The cart total rounds to 0.30."
   ```

3. **ビューアーを開きます。** **Cart total rounding** を選ぶと、判定と記録した検証結果を確認できます。

   ```sh
   alibai open
   ```

<a name="サンプルを試す"></a>

グローバルインストールなしで記録を開くには、どのディレクトリからでも `npx alibai open` を実行できます（Git 作業ツリー内で実行するとそのリポジトリが最初に選ばれます）。スクリーンショット付きの記録やローカルビルドについては、[カートのサンプル](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#try-the-cart-example)と[ソースからのインストール](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#install-from-source)を参照してください。

## エージェントスキルの設定

インストールコマンドは、検出した Claude Code、Codex、Cursor、Antigravity にスキルをインストールします。`alibai skill install --agent codex` のようにエージェント（`claude`、`codex`、`cursor`、`antigravity`）を指定できます。`--project` を追加すると、現在の Git 作業ツリーにインストールします。設定後、エージェントに「alibai でテストして」と依頼してください。Claude Code では `/alibai` でも呼び出せます。同梱スキルは、変更内容に応じて変更前後の UI キャプチャ、Figma デザイン比較、ロジック・API 検証、複数ターゲットの撮影など必要な証拠を 1 つのケースにまとめて記録するようエージェントを案内します。

手動で設定する場合は、`alibai skill path` で `SKILL.md` の場所を確認し、そのファイルが入っている `alibai` ディレクトリをエージェントのスキルディレクトリにコピーしてください。エージェントがスキルを自動検出できない場合は、[プロジェクトの指示にファイルパスを追加してください](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#agent-skill-fallbacks)。

<a name="ブラウザーで証拠を確認する"></a>

## テスト対象を選ぶ

`alibai open` で **テスト対象** を開きます。**アプリのデバイス** で iOS・Android のデバイスと OS の組み合わせを、**Web の表示幅** でブラウザーの表示幅を選びます。選択内容をプリセットに保存し、タブごとに既定のプリセットを設定できます。プリセットはユーザーアカウント単位の共有設定に保存されるため、すべてのリポジトリと Git ワークツリーで同じ一覧を共有できます。ターミナルでは `alibai devices` で対象を確認し、`alibai devices pick` で対話的に選択したり、`alibai devices save` でスクリプトから保存したり、既存の `alibai.config.json` を `alibai devices import` で取り込んだりできます。[テスト対象のコマンド](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#discover-and-save-test-targets)

保存済みプリセットや指定の対象がない状態でテストを依頼すると、エージェントは選択肢を示し、選んだ対象を既定のプリセットに保存します。結果を記録した後は、プロジェクトのローカルビューアーを開くか既存のビューアーを再利用し、URL を共有します。ビューアーを開かないよう依頼することもできます。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/targets-1280-light.png" alt="iOS・Android のデバイスと OS を選ぶアプリのデバイスタブ" width="860">

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/web-widths-1280-light.png" alt="ブラウザーの表示幅を選ぶ Web の表示幅タブ" width="860">

## 対象ごとに証拠を比較する

複数のテスト対象が記録されたケースを開き、証拠のツールバーで **グループ表示** を選びます。Web のケースは表示幅、アプリのケースは **デバイス** または **OS** で比較します。セルを開くと詳細を確認できます。操作や対象のない検証を選び、HTML または PDF レポートにまとめることもできます。

<img src="https://raw.githubusercontent.com/kut7728/alibi-for-ai/main/docs/assets/grouped-view-1280-light.png" alt="カートの丸め処理を 375px と 1440px で比較するグループ表示" width="860">

## チェックポイントの撮影とデザイン比較

`alibai capture start` で、ビルド済みの `.app` を iOS シミュレーターに、単一の APK を Android エミュレーターにインストールして起動します。アプリを操作したら、`alibai capture --session <ID> --checkpoint <名前>` でチェックポイントを記録します。撮影の直前と直後にインストール済みファイルの内容と、起動したプロセスがフォアグラウンドにあることを確認します。選択された Git スナップショットも確認し、成果物をどのソースからビルドしたかは記録者が指定します。 [モバイル用コマンドと Flutter デモ](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-ios-simulators-and-android-emulators)

`alibai capture` で、Git が追跡している単一 HTML のアプリを Chromium で実行します。変更前と変更後のワークツリーで、同じ名前のチェックポイントを同じビューポートで再現します。Alibai は実行したビルドのフィンガープリントを記録し、未撮影の側を表示します。`--chromium` にインストール済みの Chromium 実行ファイルを指定するか、`npx playwright install chromium --only-shell` で Chromium Headless Shell を入手します。

`alibai design --checkpoint <名前> --frame <ファイル> --figma <フレームURL>` で、Figma から書き出した画像とリンクを登録します。デザイン比較にはチェックポイントの変更後画像が使われます。デザインだけをレビューする場合は、`--app <ファイル>` でアプリの画像を登録します。`alibai reference` では参考画像を個別に記録できます。

実機、分割 APK、ローカルやホスティング先のサーバーで実行するウェブアプリは、普段のブラウザーやデバイスのツールで撮影し、`alibai step` で登録します。検証付きの撮影には、iOS で `simctl` と [sim-use](https://github.com/lycorp-jp/sim-use)、Android で `adb` を使います。macOS では `brew install lycorp-jp/tap/sim-use` で sim-use を導入できます。 [撮影の要件と手動での登録方法](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#capture-and-compare-checkpoints)

## 証拠を共有する

1. **証拠にコメントを書きます。** **コメントする** または **⌘/Ctrl+Enter** で投稿し、**⋯** メニューから編集・削除できます。コメントには**太字**、コード、リンクを使えます。
2. **共有する証拠を選びます。** 各証拠を個別にチェックするか、タイムラインの上にある**すべて選択**を使います。画面下部に固定されたツールバーで選択件数を確認したり、選択を解除したりできます。
3. **レポートをエクスポートします。** **HTML レポート**で、ケースの概要、選んだスクリーンショット、ロジック検証、コメントが 1 つのファイルにまとまります。**PDF** を選ぶとブラウザーの印刷ダイアログが開き、**PDF として保存**できます。

記録は `~/.local/share/alibai/runs/<実行ID>/` に一元保存されるため（`XDG_DATA_HOME`、Windows では `%LOCALAPPDATA%\alibai\runs`、または絶対パスの `ALIBAI_DATA_DIR` に対応）、1 つの `alibai open` ビューアーで複数のリポジトリや Git ワークツリーの記録をプロジェクト別に切り替えられます。記録を共有するには、`<実行ID>/` ディレクトリ（`run.json`、`screenshots/`、コメントがある場合は `comments.json`）をコピーします。受け取った側は `alibai runs import --from <パス>` で取り込み、`alibai open` で開けます。既存の作業ツリー内にある `.alibai/runs/` も `alibai runs import` で元ファイルを変更せずに取り込めます。ライブデモに投稿したコメントは、ご利用のブラウザーに保存されます。

<a name="テストの証拠を記録する"></a>

## コマンド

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
| `alibai open` | どのディレクトリからでもビューアーを開きます（macOS デスクトップアプリが入っている場合は `alibai://` または `alibai://run/<id>` で開き、`--browser` でブラウザー表示を強制できます）。 |
| `alibai prune` | 保持件数や経過期間で完了済みの記録を確認・削除します（`--all` で全プロジェクト）。 |

ローカルビューアーでは、完了済みの記録を個別に削除したり、一覧から複数選んで削除したりできます。**設定**には記録の件数とローカルの使用容量が表示されます。`alibai prune --keep 25 --older-than 30d --dry-run` を実行すると、完了済みの最新25件を保持しつつ、30日より古い削除対象を確認できます。[ローカル記録の整理オプション](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md#clean-up-local-records)

<a name="記録形式と-git-の比較基準"></a>
<a name="開発とテスト"></a>

使用例、オプション、開発環境の準備方法は [CLI リファレンス](https://github.com/kut7728/alibi-for-ai/blob/main/docs/cli.md)を参照してください。[バージョン 1・2 のスキーマ](https://github.com/kut7728/alibi-for-ai/blob/main/src/run.schema.json)、Git スナップショット、ハッシュ、ロックについては、[記録形式](https://github.com/kut7728/alibi-for-ai/blob/main/docs/format.md)で説明しています。バージョンごとの変更点は[変更履歴](https://github.com/kut7728/alibi-for-ai/blob/main/CHANGELOG.md)にあります。
