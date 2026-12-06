---
name: build-deploy
description: Arkをビルドしてpm2で再起動する
allowed-tools: Bash
---

## 手順

手順の正本は `scripts/deploy.sh` (このスキルのディレクトリ)。ここに書くのは、どの版を出すかの判断だけ。

### 1. 配信元のチェックアウトを決める

配信元は `pm2 describe claude-code-ark` のscript pathが属するチェックアウト (exec cwdではない)。

```bash
git -C "$(dirname "$(pm2 jlist | jq -r '.[] | select(.name=="claude-code-ark") | .pm2_env.pm_exec_path')")" rev-parse --show-toplevel
```

### 2. 自分のworktreeから、配信元のスクリプトを実行する

```bash
<配信元>/.claude/skills/build-deploy/scripts/deploy.sh <PR番号|main> [--wait]
```

- **cwdは自分のworktreeにする。** スクリプトは呼び出し元のworktreeを「本番の持ち主」の札 (`<mainのチェックアウト>/data/deploy-holder.json`) に書き、同じセッションかの判定に使う
- 配信元のcheckoutは自分でしない。スクリプトがfetchして、PRのheadか `origin/main` にdetachで切り替える
- PRを確認に出すなら `deploy.sh <PR番号>`。PRをマージしたら `deploy.sh main` で出し直す

スクリプトは、ロックを取ってから、札の確認、切り替え、install、check、build、再起動、反映の確認までを順に行い、失敗したところで止まる。止まったらエラーの内容を報告する。

- 札が別のworktreeの開いたPRなら、持ち主を出して止まる (そのPRがマージかクローズされると札は切れる)。上書きせず、`--wait` を付けてバックグラウンドで実行し直す。札が切れるまで60秒ごとに見直し、切れたら出す
- 別のデプロイが実行中でも止まる。`--wait` を付けると終わるのを待つ
- 札の持ち主のworktreeが消えたのにPRが開いたままだと、札は切れない。ユーザーに確かめてから、札のファイルを消す
- 札に対応していないdeploy.shの版 (この仕組みより前に分岐したPR) は出さない (スクリプトが止める)。PRをmainにrebaseしてから出す
- 確認が終わったがPRをまだマージしないときは、`deploy.sh main` で戻すか、`deploy.sh --release` で札だけ外す (本番の版はそのまま)
- 配信元でないチェックアウトや、未コミットの変更があるチェックアウトからは出さない (スクリプトが止める)
- pm2のデーモンがsystemdのユニット (`pm2-admin.service`) の外にいたら、ユニットから起動し直す。Arkは一度止まるが、tmuxのセッションはpm2の外にいるので残る。`sudo` が要る
- pm2の保存envが汚れていると止まる。`--fresh` を付けて実行し直すと、登録を消して起動し直す

成功すると、札と同梱claudeのバージョンを出す。それを添えて「ビルド&デプロイ完了」と報告する。

札とロックの判定のテストは `bash scripts/deploy.test.sh` (本番には触れない)。
