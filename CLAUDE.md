# Ark

Arkは、ローカルで動く複数のClaude Codeセッションを管理するWeb UI。gitのworktreeごとにセッション (tmux + ttyd) を起動し、PCとモバイルから見て動かす。

機能の一覧、起動オプション、環境変数、前提のツールは `README.ja.md` にある (Node.js >= 22.12.0は、同梱のClaude CodeとVite 8の要件)。Socket.IOのイベントの正本は `packages/shared/src/types.ts`。

## このファイルと `.claude/rules/`

ここに置くのは、どの作業でも要る原則と規約だけ。機能ごとの設計の決まりは、該当するコードの冒頭コメントか `.claude/rules/` にある。rulesは `paths:` に書いたコードを読むと読み込まれ、コードを読んでも分からないもの (持たない理由、設計方針、横断の前提) を置く。**同じ決まりをコードとrulesの2か所に持たない** (片方だけ直されて食い違う)。

| ファイル | 中身 |
|---|---|
| `git-tab.md` | Gitタブの範囲 (ブランチとリモートの操作まで。作業ツリーは書き換えない) |
| `remote-access.md` | 単一ユーザーの前提 (セッション単位の権限は持たない) |

次の機能の決まりは、該当コードのコメント (多くは冒頭) にある: 端末と会話の画面 (`SplitViewPane.tsx` / `FloatingTerminal.tsx` / `GhosttyTerminal.tsx` / `useConversationMap.ts`)、AskUserQuestion (`auq-hook-bridge.ts` / `ask-user-question-state.ts` / `useOpenTerminalOnAuq.ts`)、セッションボード (`diagram-file.ts` / `diagram-image-layer.ts` / `diagram-sketch-layer.ts` / `board-session-start-hook.ts` / `DiagramPane.tsx` / `DiagramSwitcher.tsx`)、ファイルペイン (`file-manager.ts` の `writeFile` / `FileEditor.tsx` / `file-editor-state.ts` / `useFileTabs.ts`)、tmux読み取りの結果型 (`tmux-read-result.ts`)、リモート画面 (`screen-bridge.ts` / `ScreenPane.tsx`)、音声モード (`voice-turn-signals.ts` / `voice-mode-machine.ts` / `browser-speech.ts`)、分岐TODO (`chat-quick-actions.ts` / `todo-handlers.ts` / `board-todo.ts` / `diagram-todo-layer.ts` / `BoardTodoList.tsx`)、次の一手 (`next-actions.ts` / `board-session-start-hook.ts` / `diagram-next-layer.ts` / `board-next-actions-store.ts`)、新しいタスク (`task-start.ts` / `NewTaskDialog.tsx` / `session-sections.ts`)、手動の休止 (`session-rest.ts` / `transcript-conversation-since.ts`)、終わったがまだ見ていない印 (`session-unseen-done.ts` / `attending-session.ts`)、セッションの状態 (`session-hook-status.ts` / `bridge-collector.ts`)、tmuxが消えたセッションの再開 (`session-resume.ts`)、リポジトリメンション (`repo-mention.ts`)。

## アーキテクチャ

エンジンはPCとモバイルで共通の、tmux上の対話版claude。プラン枠の課金を保つため、Agent SDKと `claude -p` は使わない。

```text
表示: <configDir>/projects/<encoded-cwd>/*.jsonl → JsonlTailManager → Socket.IO → チャット描画
入力: チャット入力欄 / ターミナル入力欄 → Socket.IO → tmux send-keys → claude CLI
補助: tmux (セッション) ←→ ttyd (WebSocket) ←→ ghostty-web (ブラウザの端末)
```

- **tmux**: claudeをdetachedセッションで動かす。Arkのサーバーを再起動してもセッションは残る
- **JsonlTailManager**: worktreeごとのJSONLを `fs.watch` と1秒のpollingでtailし、購読中のsocketへ送る。`/clear` でファイルが替わったら空のsnapshotを送る
- **ttyd**: tmuxセッションをWebSocketで出す。セッションごとに1プロセス。ブラウザ側はttydのHTMLを使わず、ghostty-webで直接つなぐ
- **SessionOrchestrator**: tmuxとttydをまとめて持ち、セッションのライフサイクルを制御する

### 情報源分離の原則

会話の内容は100% JSONLのtranscriptから取る。**画面テキストから内容をパースすることは全面禁止** (過去2回の挑戦を断念した原因)。

セッションの状態 (作業中 / 許可や質問の待ち / 終わった) の正本は、Claude Codeのhookが報告するもの (`session-hook-status.ts`)。

`tmux capture-pane` を使ってよいのは次の2つだけ。

- busy / AWAITINGの有無の判定 (`session:previews` の `bridgeStatus`)。hookがまだ来ていないか、CLIの状態ファイルがhookの主張を崩したときの予備
- 画面のverbatim表示。会話ビューに常に出す画面末尾 (`session:previews` の `liveTail`)。解釈しないスクリーンショットのような添付で、`screen-tail.ts` が扱う。末尾の入力欄の枠から下だけは、行の形で見分けて落とす (例外はこの1つで、同じファイルに決まりがある)

### セッションの永続化

- tmuxセッションはサーバーの再起動をまたいで残る (`cleanup()` はttydだけを止める)
- セッションのメタデータ (worktreeId、statusなど) はSQLite (`data/sessions.db`) に持つ
- サーバーは起動時に `ark-` で始まるtmuxセッションを見つけ、ttydを起動し直す
- OSのリブートなどでtmuxセッションが消えても、SQLiteの行は残る。その行のworktreeを押すと、同じ会話を `claude --resume` で戻す (決まりは `session-resume.ts`)

### コンテキスト機構は持たない

Arkはセッションに、task.mdの規約、復唱、失敗の記録、知識の配布のどれも注入しない。セッションが受け取るのは、Claude Codeが標準で与えるものと、リポジトリ自身の `CLAUDE.md` と `.claude/` だけ。作業の記憶や横断知識は、利用者自身の設定 (`~/.claude/CLAUDE.md`、native auto memoryなど) で持つ。

同種の機構を4代目まで作り、4代目とも撤去した (Frontline 8,108行 / Beacon 10,016行 / flow 8,845行 / ark/context 10,350行)。足していたのは既にある機構のこだまだった (#367の対照実験6回、#401で撤去)。機構そのものも「実装済みなのに発火しない / 無音で止まる」不具合を10件生み (#350 #352 #357 #365 #369 #372 #373 #383 #397)、うち9件は配達装置の中にあった。**5代目を作る前に、#367と#401の経緯を読む。**

## Git・PRワークフロー

- **実装が終わったら、確認せずにpushする** (「pushしますか?」と聞かない)
- **コミットの前に現在のブランチを確かめる。** mainや無関係なブランチへ誤ってコミットしない
- **ローカルとリモートのブランチ名を一致させる。** 違う名前でpushすると `gh pr view` がPRを見つけられず、CIの監視とCodeRabbitの取得がすべて失敗する
- **`git push` はフォアグラウンドで実行する。** バックグラウンドだと、pushが終わる前にCodeRabbitへの返信が送られる
- **コードのレビューはCodeRabbitが行う** (下の「CodeRabbitの指摘への対応」)。Codexなど別のAIのレビューは通さない
- **動作確認は、PRのブランチを本番にデプロイし、ユーザーが本番で行う。** 利用者はユーザー1人なので、本番がそのまま確認の場になる。Claudeは `pnpm check` とテストまでを済ませ、検証用のインスタンスを別に立てたE2Eはしない。PRを作ったら、確かめずに本番へ出して確認を頼む (手順は「デプロイ」)
- **push後のCIの結果とCodeRabbitの指摘は自分で確かめる** (`gh pr view <PR#> --json statusCheckRollup` など。自動で取るhookは撤去済み)
- **CIの失敗は自分で直す。** エラーログを読み、根本の原因を直す
- **テストが失敗したときに、`--no-verify` でhookを飛ばす提案をしない。** エラーログを確かめ、根本の原因を直す
- **CodeRabbitのstatusが `error` (処理中) の間は、CIが通っていても監視をやめない。** `completed` かつ未解決スレッド0件を確かめてからやめる

CodeRabbitの指摘への対応:

- **指摘には自分で対応する。** 設計方針の変更を伴う指摘だけ、ユーザーに判断を仰ぐ
- **対応済みでも不要でも、すべてのコメントに返信する**
- **修正のコミット → push → 返信の順で行う。** push前に返信すると、CodeRabbitが修正後のコードを見られない
- **「次回対応」「今後改善」のような先送りの返信は禁止。** このPRで対応するか、対応しないならGitHub Issueを作ってから返信する
- **新しい指摘かどうかは `created_at` で絞る。** `commit_id == HEAD` で絞ると、fixコミットでHEADが変わったあと、前のコミットへの指摘をすべて見落とす
- **1つのコメントに複数の修正点が入っていることがある。** 実装の前に全部を箇条書きにする
- **`resolveReviewThread` で勝手にresolveしない** (resolveはユーザーが判断する)

## デプロイ

`build-deploy` スキル (`.claude/skills/build-deploy/SKILL.md`) で行う。手順の正本はスキルに同梱した `scripts/deploy.sh` で、pnpmやpm2のコマンドを手で打たない (ttydのkillの位置、pm2のデーモンとsystemdのユニット、保存envの汚染など、外すと本番が壊れる細部をスクリプトが持つ)。

PRのブランチを動作確認に出すときも同じスキルで行う。自分のworktreeから `deploy.sh <PR番号>` で出し、PRをマージしたら `deploy.sh main` で出し直す。配信元の切り替えはスクリプトが行い、別のセッションが確認に出している版は上書きせずに止まる (`--wait` で順番を待つ)。配信元の見つけ方はスキルにある。

## 一般規約

- **コマンドの実行を頼まれたら、すぐ実行する。** 説明や注意点だけ述べて実行しない、という振る舞いは禁止。「実行しますか?」の確認も要らない (`CLAUDE.md` や `.claude/rules/` が明示的に確認を求めている場合を除く)
- **曖昧な指示 (「リファクタリングして」「修正して」「改善して」など) を受けたら、実装の前にやることを2文で要約し、ユーザーの確認を得る。** 修正の内容が具体的に書かれた指示なら確認は要らない

## 開発原則: レイヤーをまたぐ変更の検証

- ある機能がレイヤーの境界 (クライアントとサーバー、永続化とメモリなど) をまたいで依存するなら、依存先がそれを供給する経路まで確かめる
- リロード、再接続、再起動のように状態が消えるタイミングで、依存が満たされるかを確かめる
- レビューでは、PRの差分の外に暗黙の前提が無いかを見る。たとえばクライアント側の永続化を実装したら、サーバー側がそのデータを供給する経路も検証の対象に含める
