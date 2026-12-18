<div align="center">
  <h1>Ark</h1>
  <p><strong>手元で動くClaude Codeセッションの運転席</strong></p>
  <p>
    <a href="https://github.com/ignission/claude-code-ark/releases">Releases</a> ·
    <a href="https://github.com/ignission/claude-code-ark/issues">Issues</a> ·
    <a href="README.md">English</a>
  </p>
</div>

Arkは、git worktreeごとにClaude Codeのセッションを1つ動かし、そのすべてを1つの画面で見られるようにするセルフホストのWeb UIです。机のPCからもスマホからも同じセッションを操作できます。

動かしているのは、tmuxの中の対話版 `claude` CLIそのものです。プランも設定も `CLAUDE.md` も、ターミナルで使うときと同じように働きます。Agent SDKもAPIキーも使いません。

<p align="center">
  <img
    src=".github/assets/ark-board.ja.png"
    width="880"
    alt="PCのArk。左にセッション一覧、中央に会話、右のボードにClaudeが描いた図"
  />
</p>

> [!WARNING]
> Arkは実験的なプロジェクトで、**1人で使う**ことを前提にしています。認証を通過したクライアントはすべてのセッションに到達でき、Arkがトークンを求めるのはQuick Tunnel経由のアクセスだけです。サーバーへ直接届くアクセスにはArkの認証がかからないため、既定では127.0.0.1だけで待ち受けます。`ARK_HOST` で待ち受けを広げると、同じLANの相手も認証なしで操作できます。Named Tunnelの認証はCloudflare Accessに任せています。複数人での共有は想定していません。トンネルで外に公開するときは十分に注意してください。

## Quickstart

1. Arkを入れます。macOS (Apple Silicon) では `brew install --cask ignission/tap/ark`、それ以外では[ソースから起動](#ソースから起動-macos--linux)します (cloneして1コマンド)。
2. Arkを開き (ソースから起動した場合は http://localhost:4001)、リポジトリを選んで、worktreeでセッションを始めます。
3. Claudeに話しかけます。入力欄の上の帯にターミナルの末尾が出ていて、押すと生のターミナルが窓で開きます。

Claude Codeにログイン済みである必要があります。その機械でClaude Codeを初めて使う場合は、最初のセッションで入力欄の上の帯を押して端末を開き、Claude Codeの初回設定 (配色の選択とログイン) を済ませます。

## 最初に試すこと

**変更の説明をボードに描かせる。** 図の矢印や行から、その裏のコードを開けます。

> セッションを始めたとき、socketのイベントからブラウザに端末が出るまでに何が起きるかを、シーケンス図でボードに描いて。

**スマホから答える。** `./scripts/start.sh --quick` で起動してQRコードを読み取り、Claudeの質問には、自動で開くターミナルから答えます。

## Arkを使う理由

### 開かなくても、各セッションの状況が分かる

サイドバーは、セッションをリポジトリごとにまとめて並べ、リポジトリの順はドラッグで自由に入れ替えられます。行はworktreeごとに1つで、どの行も同じ高さに並びます。mainのworktreeは一覧に出しません (作業は毎回新しいworktreeで始めます。例外は[ホーム](#ホーム)だけです)。行のアイコンで、あなたの番か、作業中か、休止中かが分かります。席を外している間に作業を終えたセッションは、開くまで名前の横に点が残ります (PCとモバイルのどちらで開いても消えます)。Claudeが質問をすると、ターミナルが自動で開き、そこでClaude Codeの選択肢にそのまま答えます。

セッションのブランチにGitHubのPRがあれば、行にPRの番号とチェックの結果 (✓ / ✕ / 待ち、マージ済み、クローズ) が出て、押すとPRが開きます。読み取りには [GitHub CLI](https://cli.github.com/) (`gh`) を使い、1分ごとに更新します。

### 動いているのは本物のClaude Code

Arkはエージェントを作り直していません。各セッションは、detachedなtmuxセッションの中の対話版 `claude` CLIで、画面は [ttyd](https://github.com/tsl0922/ttyd) を通して見せています。会話の表示は、Claude自身が書くtranscriptのファイルから描きます。Arkのサーバーを再起動してもセッションは動き続け、起動し直したArkがつなぎ直します。OSのリブートでtmuxごと消えたセッションは、一覧の行を押すと同じ会話から再開します (`claude --resume`)。

### 長い説明は、会話ではなくボードに出る

Claudeは、図、画面のイメージ、触れるモックなど、文章より絵のほうが伝わるものを、決まった形式なしのHTMLで会話の隣のボードに描きます。図の中のリンクを押すと、図を見たまま横にコードが開きます。

ボードの中の画像 (`<img>` と `<svg>`) は、押すと画面いっぱいに拡大します。どこかを押すと閉じます。

図の上には手で描き込めます。ボードの右下の「描く」を押すと、Apple Pencilやマウスで図の上に囲みや矢印を描けます (指はスクロールのまま)。消しゴムで線を消せます。「Claudeに見せる」を押すと、見えている範囲を図ごと1枚の画像にして会話の入力欄に添付します。

ボードの上部のコピーのボタンを押すと、図の全体を1枚の画像にしてクリップボードにコピーします。クリップボードに書けない環境 (httpでのアクセスなど) では、PNGとして保存します。

### 画面を離れずにレビューできる

<p align="center">
  <img
    src=".github/assets/ark-git.ja.png"
    width="880"
    alt="Gitタブ。上にブランチの札つきのコミットグラフ、下に選んだコミットの差分"
  />
</p>

- **Gitタブ**: ブランチの札つきのコミットグラフ、各コミットの差分、未コミットの変更を見られます。Claudeがコミットすると一覧が追従します。右クリックからブランチの作成・名前変更・削除ができ、fetch / pull (fast-forwardだけ) / pushも画面から実行できます。
- **ファイルタブ**: worktreeのファイルをツリーから開き、CodeMirrorで編集できます。編集中にClaudeが同じファイルを書き換えた場合は、黙ってマージせず、再読込か上書きかを選ばせます。

### スマホから使える

<p align="center">
  <img
    src=".github/assets/ark-mobile-sessions.ja.png"
    width="260"
    alt="スマホのセッション一覧。3つのセッションが「あなたの番」に並んでいる"
  />
</p>

モバイルには専用のセッション一覧、会話の表示、クイックキーつきのターミナルがあり、日本語のIME入力にも対応しています。iPhoneの音声モードでは、話した指示を送り、Claudeの返答を読み上げます。外からのアクセスには、Arkが起動するCloudflare Tunnelを使います。

### そのほか

- 画像、PDF、テキスト、Excelのファイルを、貼り付け・ドラッグ&ドロップ・ファイル選択でClaudeに送れます。
- SSHで届くホストのVNC画面 (macOSの画面共有など) を、ブラウザで開けます。Arkはサーバーの実行ユーザーで `ssh -o BatchMode=yes` を起動するので、そのユーザーにパスフレーズ無しの鍵 (またはssh-agentに登録済みの鍵) があり、接続先が `known_hosts` に登録済みである必要があります。
- リポジトリごとに別のClaudeアカウントを使えます (Linuxのみ)。
- 画面は日本語と英語で使えます。ブラウザの言語に合わせて出し、セッション一覧の上のArkメニューから切り替えられます。macOSアプリ自身のダイアログは、OSの言語に合わせます。
- Claudeが作業を終えると、次に取れる行動が会話の入力欄の上にボタンで出ます (最大3つ)。押すと、その指示がそのまま送られます。[次の一手](#次の一手)を参照してください。
- 会話の途中で保留にした話題を、TODOとしてボードの図に残せます。入力欄の左のTODOボタンを押すと、ClaudeがTODOとして書き留めます。完了と削除は人間だけが行います。[分岐TODO](#分岐todo)を参照してください。
- プロンプトだけで、新しいworktreeのセッションを起動できます (名前は省けます)。一覧の上とリポジトリの見出しからは親なしで、セッションの行からは子タスクとして分離できます。[新しいタスク](#新しいタスク)を参照してください。

## 仕組み

```text
表示: <config dir>/projects/<cwd>/*.jsonl → tail → Socket.IO → 会話の表示
入力: 入力欄 → Socket.IO → tmux send-keys → claude CLI
端末: tmuxセッション ←→ ttyd (WebSocket) ←→ ghostty-web
```

- **tmux** が各 `claude` プロセスをdetachedなセッションで保つので、Arkのサーバーより長く動き続けます。
- **ttyd** がそのtmuxセッションをWebSocketで出します。セッションごとに1プロセスです。ブラウザ側では [ghostty-web](https://github.com/coder/ghostty-web) が端末を描きます。
- 会話の内容は、すべてClaudeのtranscriptファイルから読みます。ターミナルの画面を解析して会話を復元することはしません。
- セッションのメタデータはSQLite (`data/sessions.db`) に保存します。

## インストール

### macOSアプリ (Apple Silicon)

```bash
brew install --cask ignission/tap/ark
```

[GitHub Releases](https://github.com/ignission/claude-code-ark/releases) から直接ダウンロードもできます。要件はmacOS 12 (Monterey) 以降のarm64で、これ未満は未検証です。

<details>
<summary>「Arkは壊れているため開けません」と表示された場合</summary>

現在の `.app` は **Developer ID署名とAppleのnotarizationに未対応**です (追跡Issue: [#193](https://github.com/ignission/claude-code-ark/issues/193))。このためmacOSは、ダウンロードした `.app` をquarantineの対象とし、壊れていると表示します。

> [!CAUTION]
> 以下の手順はGatekeeperの検証を意図的に迂回します。実行する前に、**入手元が正規であること**を必ず確認してください。
>
> - 配布元が `https://github.com/ignission/claude-code-ark/releases` であること
> - Homebrew Cask経由でインストールした場合は、`brew` が `.zip` のsha256をCask定義 ([`Casks/ark.rb`](https://github.com/ignission/homebrew-tap/blob/main/Casks/ark.rb)) と自動で照合しているので、改ざんは検知されています
> - 直接ダウンロードした場合は、GitHub Releasesのページに載っているsha256と `shasum -a 256 Ark-*.zip` の出力を手元で比べてください

確認を済ませたうえで、quarantine属性を手で削除します。

```bash
# Caskのインストール先 (/Applications/Ark.app) を前提にしています。別の場所にある場合は読み替えてください。
APP="/Applications/Ark.app"
if [ ! -d "$APP" ]; then
  echo "ERROR: $APP が見つかりません。インストール先を確認してください。" >&2
  exit 1
fi
xattr -dr com.apple.quarantine "$APP"
```

Homebrew 4.5で `--no-quarantine` スイッチと環境変数 `HOMEBREW_CASK_OPTS=--no-quarantine` が代替なしで廃止されたため ([Homebrew/brew#19046](https://github.com/Homebrew/brew/pull/19046))、インストールの時点では回避できず、あとから属性を削除する手順だけが残っています。

</details>

### ソースから起動 (macOS / Linux)

```bash
git clone https://github.com/ignission/claude-code-ark.git
cd claude-code-ark
./scripts/start.sh
```

ブラウザで http://localhost:4001 を開きます。

自分で用意するのは、Node.js 22.12.0以上と [tmux](https://github.com/tmux/tmux) だけです。`start.sh` が依存の導入とビルドを済ませ (初回は数分かかります)、起動のたびに前提を調べます。足りないものがあれば、その機械での入れ方を表示して止まります。

- **pnpm**: 無ければ `start.sh` が調達します。
- **ttyd**: Linuxでは、見つからなければ[公式のバイナリ](https://github.com/tsl0922/ttyd/releases)を取得して `data/bin/` に置きます (sha256を照合します)。macOSでは `brew install ttyd` を案内します。
- **Claude Code**: 依存として入るので、別に入れる必要はありません。
- **Chromium**: 任意です。ファイルビューアのHTMLのスクリーンショットだけが使います。Playwrightのブラウザキャッシュ (`PLAYWRIGHT_BROWSERS_PATH` も含む) を先に探し、なければシステムのChromiumかChromeを使います。
- **GitHub CLI (`gh`)**: 任意です。セッションの行にPRとチェックの結果を出す機能だけが使います。サーバーを動かすユーザーで `gh auth login` を済ませておきます。

更新するときは `git pull` して、もう一度 `./scripts/start.sh` を実行します。コミットが変わっていれば、依存の導入とビルドをやり直します。ポートは `PORT` で変えられます (既定は4001)。オプションの一覧は `./scripts/start.sh --help` で見られます。

## リモートアクセス

[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) をインストールしたうえで、次のように起動します。

```bash
./scripts/start.sh --quick
```

ターミナルにQRコードと一時URL (`*.trycloudflare.com`) が表示されます。URLはランダムなトークンで保護されます。Cloudflare Accessつきの固定ドメインを使う場合は、`ARK_PUBLIC_DOMAIN` を設定して `pnpm start:remote` で起動します。

## 分岐TODO

会話の途中で保留にした話題を、TODOとして残します。会話の入力欄の左にあるTODOボタンを押すと、Claudeがその会話で保留にした話題をMCPツール `todo_add` で書き留めます。入力欄に文を書いてから押すと、その文をTODOにします。隣の図解ボタンも同じ使い方で、直前の説明 (入力欄に文があればその文) を、コマ割りと吹き出しの漫画にしてボードに描かせます。

TODOはタブでは一覧にせず、ボードの図の上で見ます。Claudeが図にTODOを描くとき、その要素に `data-ark-todo="<id>"` を付けると、Arkがそこへボタンを付けます。図に描かれていない未完了のTODOは、図の左下の「地図に無いTODO」に並びます。図を開いていないときは、ボードのペインに同じ一覧が出ます。未完了の件数は、一覧の行と「図」のタブの横に出ます。ClaudeはTODOを完了も削除もできません。

TODOのボタンからは、その話題の会話を元のセッション (「ここで話す」) か新しいworktree (「別worktreeで」) で始められます。元のセッションで始めると、チャットの入力欄に下書きが入るだけで、送信は人間が押します。新しいworktreeで始めると[新しいタスク](#新しいタスク)のダイアログが開き、タスク名にはClaudeがTODOを足すときに付けた英語の名前が入ります (付いていなければ `todo-<id先頭6文字>`)。起動するとTODOの本文が最初の文として送られ、元のworktreeが親になります。新しいworktreeで始めたセッションが残っている間は、始めるボタンが黄色の「<名前> へ移動」に替わり、押すとそのセッションを開きます (同じTODOからもう1つは始まりません)。隣の「完了」を押すと、確認のダイアログのあとで、始めた先のセッションとworktreeを削除してTODOを完了にします (コミットしていない変更は失われます)。セッションを消すと、元の始めるボタンに戻ります。

既存のセッションは、`claude` を起動し直すまで分岐TODOが効きません。`claude` はMCPのツール一覧を起動時に取るためです。

## 次の一手

Claudeは作業を終えるとき、次に取れる行動を1〜3個、MCPツール `next_actions` で出します。会話の入力欄の上にボタンとして並び、ボタンにはラベルと理由が出ます。押すと、Claudeが用意した指示の文がそのまま送られるので、打たずに次へ進めます。入力欄に書きかけの文があれば、そのまま残ります。

ボタンは、返事をすると消えます (会話の入力欄、端末、別の端末のどこから送っても同じです)。Claudeが動いている間と、確認や質問への回答を待っている間は出ません。次に取れる行動が無いときと、単に質問に答えただけのときは、Claudeはボタンを出しません。

ボタンを出すよう促す説明は、ArkがSessionStartのhookでセッションに伝えます。既存のセッションは、`claude` を起動し直すまで次の一手が出ません。`claude` はMCPのツール一覧とhookの説明を起動時に取るためです。

## 新しいタスク

タスク名とプロンプトだけで、worktreeの作成、セッションの起動、最初の文の送信をまとめて行います。タスク名はブランチ名になります。タスク名は省けます。空にすると、プロンプトの先頭の行の英数字の語からブランチ名を作り (英数字が無ければ `task-<月日>-<時分>`、同名のブランチがあれば末尾に `-2` などを付けます)、プロンプトの先頭の行をworktreeの表示名にします。入口は2つあります。

- **一覧の上の「新しいタスク」と、リポジトリの見出しの「+」:** 親なしで作ります。リポジトリを選び (見出しの「+」からはそのリポジトリが入ります)、ベースブランチを空にしておくと、リポジトリの既定のブランチ (`origin/HEAD`) から作ります。
- **セッションの行のメニューの「子タスクを分離」** (PCは右クリックか `…`、モバイルは `⋮`): その行のworktreeが親になり、ベースブランチには親の今のブランチが入ります。空にすると、リポジトリの既定のブランチから作ります。

セッションの中のClaudeも、MCPツール `task_start` で同じことをできます。呼び出したセッションのworktreeが親になり、ベースブランチの既定は親の今のブランチです。`repo` に別のリポジトリ (絶対パスか、`owner/name` のようなパスの末尾) を渡すと、そのリポジトリに子を作ります。ベースはそのリポジトリのリモートの既定ブランチの最新 (fetchしてから `origin/main` などを使います) で、指定できるのはArkのリポジトリ選択に出るリポジトリだけです。1つのセッションを入口にして、各リポジトリの仕事を切り出せます。子の結果は親に戻りません。親が子の今の状態を知りたいときは `task_list` を呼びます (状態の区分、ブランチ、PRを返し、会話の中身は返しません)。claudeの起動が遅いと、`task_start` は最初の文を送り終える前に `firstPrompt: pending` で返し、送信はArkが続けます。届いたかは `task_list` の `firstPrompt` で分かります。子もサイドバーでは他の行と同じ高さに並びます (親子で寄せたり字下げしたりしません)。

最初の文は、claudeが起動して入力を待っているのを確かめてから送ります (CLIの状態ファイルを見るのでLinuxのみ)。確かめられないとき (起動時の確認ダイアログが出たままのときなど) は送らずに知らせます。worktreeとセッションは残るので、開いて手で送れます。

## ホーム

リポジトリごとのセッションを渡り歩く代わりに、1本のセッションを入口にできます。一覧のリポジトリの見出しの `…` (モバイルは `⋮`) で「mainをホームにする」を選ぶと、そのリポジトリのmainのworktreeがホームになります。mainは一覧に出しませんが、ホームだけは一覧の先頭に出ます。

- PCでは、会話が左、タスクの一覧が右に入れ替わります。ホームは一覧の先頭に固定され、開いたセッションのタブは出ません。タスクを開いている間は、会話の上の「ホームへ戻る」で戻れます
- Arkを開くと、ホームの会話から始まります。ホームのセッションが無ければ起動します
- ホームに仕事を頼むと、ホームのClaudeが `task_start` の `repo` で各リポジトリへ子タスクを切り出し、`task_list` で進み具合を答えます
- 会話の入力欄で `@` を打つと、Arkが知っているリポジトリの候補が出ます。選ぶと `@名前` が入り、送るときにリポジトリの絶対パスへ置き換わります (会話には `@名前` のまま表示します)。どの会話でも使えます
- ホームのClaudeが `todo_add` で置いたTODOは、ホームの会話のボードに出ます。`repo` を付けたTODOは、「<リポジトリ名> で始める」を押すと、そのリポジトリの新しいタスクとして始められます
- ホームの行のメニューの「ホームを解除」で、元の画面に戻ります

Arkがホームのセッションへ指示を足すことはありません。ホームが何をするかは、そのディレクトリの `CLAUDE.md` と `.claude/` が決めます。

## 設定

| オプション              | 説明                                                  |
| ----------------------- | ----------------------------------------------------- |
| `--skip-permissions`    | Claudeを `--dangerously-skip-permissions` 付きで起動  |
| `--repos /path1,/path2` | 許可するリポジトリを制限                              |
| `--quick` / `-q`        | Quick Tunnel (一時URL + トークン認証) を起動          |
| `--remote` / `-r`       | Named Tunnel (固定URL + Cloudflare Access) を起動     |

| 環境変数                    | 説明                                              |
| --------------------------- | ------------------------------------------------- |
| `PORT`                      | サーバーのポート (既定: 4001)                     |
| `ARK_HOST`                  | 待ち受けるアドレス (既定: `127.0.0.1`)            |
| `SKIP_PERMISSIONS`          | `true` で権限確認をスキップ                       |
| `ARK_PUBLIC_DOMAIN`         | Named Tunnel用の固定ドメイン                      |
| `ARK_TUNNEL_NAME`           | Named Tunnelの名前 (既定: `claude-code-ark`)      |

Named Tunnelの転送先は、cloudflaredの設定 (`~/.cloudflared/config.yml` のingress) で決まります。Arkは既定で127.0.0.1だけで待ち受けるので、転送先は `http://127.0.0.1:4001` と書きます。`localhost` は環境によって `::1` に解決され、届かないことがあります。

## 分かっている制限

- **1人用です。** セッション単位の権限は無く、足す計画もありません。
- **macOSアプリは未署名です** ([#193](https://github.com/ignission/claude-code-ark/issues/193))。LinuxとWindows向けのパッケージはありません。Linuxではソースから起動します。
- **Gitタブは作業ツリーの中身を書き換えません。** ブランチの操作とfetch、pull (fast-forwardだけ)、pushはできますが、ステージ、コミット、破棄、チェックアウトはできません。worktreeで使用中のブランチを削除すると、確認のあとでそのworktreeごと消え、セッションも止まります。
- **ファイルタブが編集できるのは既存のファイルだけです。** 新規作成、削除、リネームはできません。
- **Gitタブとファイルの編集はPCだけです。** スマホではファイルを読み取り専用で開きます。
- **リポジトリごとのアカウント切り替えはLinuxだけです。** macOSはClaudeの認証情報をKeychainに保存するためです。
- **音声モードはiPhone向けです。** 画面を点けてArkを前面に出している間だけ動きます。

## 開発

| コマンド          | 説明                         |
| ----------------- | ---------------------------- |
| `pnpm dev`        | フロントエンドの開発サーバー |
| `pnpm dev:server` | バックエンドの開発サーバー   |
| `pnpm dev:full`   | 両方                         |
| `pnpm dev:quick`  | Quick Tunnel付きのバックエンド |
| `pnpm build`      | 本番ビルド                   |
| `pnpm start`      | 本番ビルドを起動             |
| `pnpm check`      | lintと型チェック             |
| `pnpm test`       | ユニットテスト               |

## ライセンス

[Apache License 2.0](LICENSE)
