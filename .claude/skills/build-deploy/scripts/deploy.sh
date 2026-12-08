#!/bin/bash
#
# Ark の本番 (pm2 + systemd の pm2-admin.service) へ、PR か main の版をビルドして出す。
# デプロイの手順の正本はこのファイル。いつ・どの版を出すかの判断は SKILL.md にある。
#
# 使い方 (呼び出し元の worktree から、配信元のこのスクリプトを絶対パスで呼ぶ):
#   deploy.sh <PR番号>        PR の head を配信元に detach で切り替えて出す
#   deploy.sh main            origin/main を出す (本番の持ち主の札を main にする)
#   deploy.sh --release       自分の札を外す (ビルドはしない)
#
# オプション:
#   --wait    別のセッションが札を持っているあいだ、札が切れるまで待ってから出す
#   --fresh   pm2 の登録を消してから起動し直す (保存 env の浄化)
#
# 配信元の切り替え (fetch / checkout) からビルド、再起動、反映の確認までを
# flock で 1 本にする。出したら $MAIN/data/deploy-holder.json に札を書く。
# 札が main 以外の PR で、別の worktree が出したものなら、そのPRが開いているあいだは止まる。
#

set -euo pipefail

APP=claude-code-ark
UNIT=pm2-admin.service
PM2_HOME_DIR="${PM2_HOME:-$HOME/.pm2}"
PORT="${ARK_PORT:-4001}"
WAIT_INTERVAL="${DEPLOY_WAIT_INTERVAL:-60}"

# このスクリプトが属するチェックアウトを出す (配信元)。
ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# Ark は cwd の .env.production と data/ を使うので、cwd は常に main のチェックアウトにする。
# 配信元が worktree でも、共通の .git の親が main のチェックアウト。
MAIN="$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)")"
# 配信元の中でのこのスクリプトのパス (出す版が札に対応しているかを見る)。
SCRIPT_PATH=.claude/skills/build-deploy/scripts/deploy.sh
LOCK_FILE="$MAIN/data/deploy.lock"
HOLDER_FILE="$MAIN/data/deploy-holder.json"

log() { echo "[deploy] $*"; }
die() { echo "[deploy] エラー: $*" >&2; exit 1; }

usage() { sed -n '3,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

# --- 本番の持ち主の札 -----------------------------------------------------
#
# 札は「いま本番に出ている版と、それを出した worktree」。呼び出し元の識別は
# スクリプトの位置 (配信元) ではなく、呼び出し元の cwd が属する worktree で行う。
# ARK_SESSION_ID は記録だけで、同じセッションかの判定には使わない
# (同じ worktree で会話をやり直しても、同じ作業の続きとして通す)。

# 呼び出し元の worktree の絶対パス。
# 配信元と main のチェックアウトは、どのセッションからも同じ持ち主に見えるので受け付けない。
caller_worktree() {
  local wt
  wt="$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null)" ||
    die "呼び出し元の worktree が分かりません。作業中の worktree の中から実行してください (cwd: $PWD)"
  [[ "$wt" != "$ROOT" && "$wt" != "$MAIN" ]] ||
    die "$wt は配信元か main のチェックアウトです。作業中の worktree の中から実行してください"
  echo "$wt"
}

# PR の状態 (OPEN / MERGED / CLOSED)。取れなければ失敗を返す。
pr_state() {
  (cd "$ROOT" && gh pr view "$1" --json state -q .state) 2>/dev/null
}

# 札の要約 (人に見せる 1 行)。
holder_summary() {
  jq -r '"\(if .target == "main" then "main" else "PR #\(.pr)" end) (\(.sha[0:7]))"
    + " を \(.worktree_name)"
    + (if .ark_session_id then " [ARK_SESSION_ID=\(.ark_session_id)]" else "" end)
    + " が \(.deployed_at) に出した"' "$HOLDER_FILE"
}

# 札が呼び出し元のデプロイを止めるか。止めるなら理由を標準出力に書いて 0 を返す。
#   $1: 呼び出し元の worktree の絶対パス
holder_blocks() {
  local caller="$1" target pr worktree state
  [[ -s "$HOLDER_FILE" ]] || return 1
  if ! target="$(jq -er '.target' "$HOLDER_FILE" 2>/dev/null)"; then
    echo "札 ($HOLDER_FILE) が読めません。中身を確かめてください"
    return 0
  fi
  [[ "$target" == "main" ]] && return 1
  worktree="$(jq -r '.worktree' "$HOLDER_FILE")"
  [[ "$worktree" == "$caller" ]] && return 1
  pr="$(jq -r '.pr' "$HOLDER_FILE")"
  if ! state="$(pr_state "$pr")" || [[ -z "$state" ]]; then
    echo "本番は $(holder_summary)。PR #$pr の状態を gh で確かめられません"
    return 0
  fi
  case "$state" in
    MERGED | CLOSED) return 1 ;; # 札は切れている
  esac
  echo "本番は $(holder_summary) (PR #$pr は $state)。持ち主の確認が終わるまで上書きしない"
  return 0
}

# 札を書く。
#   $1: main か PR 番号  $2: sha  $3: 呼び出し元の worktree の絶対パス
write_holder() {
  local target="$1" sha="$2" caller="$3" tmp
  tmp="$(mktemp "$HOLDER_FILE.XXXXXX")"
  jq -n \
    --arg target "$target" --arg sha "$sha" --arg worktree "$caller" \
    --arg session "${ARK_SESSION_ID:-}" --arg at "$(date -Iseconds)" \
    '{
      target: (if $target == "main" then "main" else "pr" end),
      pr: (if $target == "main" then null else ($target | tonumber) end),
      sha: $sha,
      worktree: $worktree,
      worktree_name: ($worktree | split("/") | last),
      ark_session_id: (if $session == "" then null else $session end),
      deployed_at: $at
    }' >"$tmp"
  mv "$tmp" "$HOLDER_FILE"
}

# ロックを取り、札が通すまで待つ。戻ったときロックは fd 9 で持っている。
#   $1: 呼び出し元の worktree の絶対パス  $2: 待つなら true
acquire_turn() {
  local caller="$1" wait="$2" reason
  mkdir -p "$(dirname "$LOCK_FILE")"
  exec 9>"$LOCK_FILE"
  while true; do
    if $wait; then
      flock 9
    else
      flock -n 9 || die "別のデプロイが実行中です (--wait を付けると終わるのを待つ)"
    fi
    reason="$(holder_blocks "$caller")" || return 0
    $wait || die "$reason (--wait を付けると札が切れるまで待つ)"
    flock -u 9
    log "$reason。${WAIT_INTERVAL}秒後に見直す"
    sleep "$WAIT_INTERVAL"
  done
}

# 自分の札を外す。別の worktree の生きた札は外せない (acquire_turn が止める)。
#   $1: 呼び出し元の worktree の絶対パス  $2: 待つなら true
release_holder() {
  acquire_turn "$1" "$2"
  rm -f "$HOLDER_FILE"
  log "札を外した (本番の版はそのまま。main に戻すなら deploy.sh main)"
}

# --- 配信元の切り替え -----------------------------------------------------

# 出す版の sha を求め、配信元をそこへ detach で切り替える。sha を標準出力に書く。
# コマンド置換の中では set -e が効かないので、失敗はすべて明示して die する。
#   $1: main か PR 番号
checkout_target() {
  local target="$1" sha state
  if [[ "$target" == "main" ]]; then
    git -C "$ROOT" fetch --quiet origin main >&2 || die "origin/main を fetch できません"
    sha="$(git -C "$ROOT" rev-parse origin/main)" || die "origin/main が分かりません"
  else
    state="$(pr_state "$target")" || die "PR #$target を gh で取れません"
    [[ "$state" == "OPEN" ]] ||
      die "PR #$target は $state です (マージ済みなら main を出す)"
    sha="$(cd "$ROOT" && gh pr view "$target" --json headRefOid -q .headRefOid)" || sha=""
    [[ -n "$sha" ]] || die "PR #$target の head を gh で取れません"
    # フォークの PR も取れるよう、ブランチ名ではなく pull/<N>/head を取る。
    git -C "$ROOT" fetch --quiet origin main "pull/$target/head" >&2 ||
      die "PR #$target を fetch できません"
    git -C "$ROOT" cat-file -e "$sha^{commit}" 2>/dev/null ||
      die "PR #$target の head ($sha) を fetch できません"
  fi
  # 配信元のこのスクリプトも版と一緒に入れ替わる。札を知らない古い版に戻すと、
  # 次の呼び出しがロックも札も無しで出せてしまうので、その版は出さない。
  # grep -q は一致した時点で抜け、git show が SIGPIPE で失敗して pipefail に拾われるので使わない。
  git -C "$ROOT" show "$sha:$SCRIPT_PATH" 2>/dev/null | grep 'deploy-holder\.json' >/dev/null ||
    die "$target の版の deploy.sh は札に対応していません (PR なら main に rebase してから出す)"
  git -C "$ROOT" checkout --quiet --detach "$sha" >&2 || die "$sha に切り替えられません"
  echo "$sha"
}

# --- pm2 のデーモンの状態 -------------------------------------------------
#
# pm2 のコマンドは、デーモンが無いと呼び出し元の下に新しいデーモンを立てる。
# ユニットの外にデーモンがあると、ユニットの起動は pm2.pid を待って 90 秒で
# タイムアウトし、再起動を繰り返す (syslog が膨らみ、デーモンが落ちても起き直らない)。
# そのため、デーモンの有無を pgrep で見るまで pm2 のコマンドを打たない。

daemon_alive() { pgrep -u "$(id -u)" -f 'PM2 v[0-9.]+: God Daemon' >/dev/null; }

daemon_under_unit() {
  systemctl is-active --quiet "$UNIT" || return 1
  local pid
  pid="$(cat "$PM2_HOME_DIR/pm2.pid" 2>/dev/null)" || return 1
  grep -q "$UNIT" "/proc/$pid/cgroup" 2>/dev/null
}

# 配信中のスクリプトのパス。デーモンが無ければ、resurrect が読む dump.pm2 を見る。
served_script() {
  if daemon_alive; then
    pm2 jlist | jq -r --arg n "$APP" '[.[] | select(.name == $n)] | first | .pm2_env.pm_exec_path // empty'
  else
    jq -r --arg n "$APP" '[.[] | select(.name == $n)] | first | .pm_exec_path // empty' \
      "$PM2_HOME_DIR/dump.pm2" 2>/dev/null || true
  fi
}

# --- 再起動 ---------------------------------------------------------------
#
# ttyd はセッションごとのプロセスで、残すと再起動後の Ark が同じポート (7680〜) を
# 取れず EADDRINUSE になる。ビルドの間もターミナルを使えるよう、kill は再起動の直前に置く。
# -f は "ttyd" を含む無関係なコマンドラインに当たるので -x にする。
kill_ttyd() { pkill -x ttyd || true; }

# 初回と --fresh の起動。pm2 は呼び出し元のシェルの env をアプリの env として保存し、
# 以後の restart で使い回す。Claude Code のセッションから打つと CLAUDE_CONFIG_DIR などが
# 混ざり、Ark の配下のセッションへ伝わるので、env -i で HOME / PATH / LANG だけ渡す
# (LANG を落とすと ttyd / tmux の日本語が化ける)。アプリの設定は .env.production にある。
# interpreter は PATH の node を絶対パスで固定する。PATH の先頭に古い /usr/bin/node が
# 来ると --env-file を受け付けずに落ち続ける (cli.ts のガードより手前で死ぬ)。
fresh_start() {
  local node
  node="$(cd "$MAIN" && command -v node)" || die "node が見つかりません"
  pm2 delete "$APP" >/dev/null 2>&1 || true
  kill_ttyd
  (cd "$MAIN" && env -i HOME="$HOME" PATH="$PATH" LANG="${LANG:-en_US.UTF-8}" \
    pm2 start "$ROOT/packages/server/dist/cli.js" \
    --name "$APP" \
    --interpreter "$node" \
    --node-args="--env-file=.env.production" \
    -- --remote)
}

# --- 本体 -----------------------------------------------------------------
#
# 配信元の checkout はこのファイル自身も差し替える。bash はスクリプトを読みながら
# 実行するので、本体を関数にして、切り替える前に全体を読み終えておく。

main() {
  local fresh=false wait=false release=false target=""
  while (($# > 0)); do
    case "$1" in
      --fresh) fresh=true ;;
      --wait) wait=true ;;
      --release) release=true ;;
      -h | --help) usage; exit 0 ;;
      main) target=main ;;
      -*) die "不明なオプション: $1" ;;
      *)
        [[ "$1" =~ ^[0-9]+$ ]] || die "出す版は PR 番号か main で指定します: $1"
        target="$1"
        ;;
    esac
    shift
  done
  if $release; then
    [[ -z "$target" ]] || die "--release に出す版は付けません"
  else
    [[ -n "$target" ]] || { usage >&2; die "出す版 (PR 番号か main) を指定してください"; }
  fi

  local caller
  caller="$(caller_worktree)"

  if $release; then
    release_holder "$caller" "$wait"
    return 0
  fi

  systemctl cat "$UNIT" >/dev/null 2>&1 || die "$UNIT がありません (pm2 startup で作る)"

  acquire_turn "$caller" "$wait"

  # --- 事前の確認 ---------------------------------------------------------

  # 未コミットの変更がある配信元は切り替えない。
  [[ -z "$(git -C "$ROOT" status --porcelain)" ]] ||
    die "$ROOT に未コミットの変更があります"

  # 別のチェックアウトが配信元なら、ここでビルドしても本番は変わらない。
  local served served_root
  served="$(served_script)"
  if [[ -n "$served" ]]; then
    served_root="$(git -C "$(dirname "$served")" rev-parse --show-toplevel 2>/dev/null || true)"
    [[ "$served_root" == "$ROOT" ]] ||
      die "配信元は ${served_root:-$served} で、このチェックアウト ($ROOT) ではありません"
  fi

  local sha
  sha="$(checkout_target "$target")"
  [[ "$(git -C "$ROOT" rev-parse HEAD)" == "$sha" ]] || die "配信元が $sha に切り替わっていません"
  log "$ROOT を出す ($(git -C "$ROOT" log --oneline -1))"

  # --- ビルド -------------------------------------------------------------

  cd "$ROOT"

  # .mise.toml の版の pnpm が mise から入らないとき (no asset found) は corepack を使う。
  local -a PNPM
  if pnpm --version >/dev/null 2>&1; then PNPM=(pnpm); else PNPM=(corepack pnpm); fi

  # 同梱の @anthropic-ai/claude-code の更新は install で初めて node_modules に入る。
  "${PNPM[@]}" install --frozen-lockfile
  # esbuild のビルドは型を検査しないので、先に check を通す。
  "${PNPM[@]}" check
  "${PNPM[@]}" build

  # ビルドが dist を書き換えた時点で、次に起動する Ark はこの版になる。
  # 再起動や反映の確認で止まっても持ち主が分かるよう、札はここで書く。
  write_holder "$target" "$sha" "$caller"
  log "札: $(holder_summary)"

  # --- 再起動 -------------------------------------------------------------

  local resurrected=false
  if ! daemon_under_unit; then
    log "pm2 のデーモンが $UNIT の配下にないので、ユニットから起動し直す"
    if daemon_alive; then
      pm2 save # いまの登録を dump.pm2 に残し、ユニットの resurrect で戻す
      pm2 kill
    fi
    kill_ttyd
    sudo -n systemctl restart "$UNIT" || die "sudo systemctl restart $UNIT に失敗しました"
    daemon_under_unit || die "再起動後もデーモンが $UNIT の配下にありません"
    resurrected=true
  fi

  if $fresh || ! pm2 describe "$APP" >/dev/null 2>&1; then
    log "pm2 に登録し直して起動する"
    fresh_start
    pm2 save
  elif ! $resurrected; then
    kill_ttyd
    pm2 restart "$APP"
  fi

  # --- 反映の確認 ---------------------------------------------------------

  local polluted
  polluted="$(pm2 jlist | jq -c --arg n "$APP" '[.[] | select(.name == $n)] | first | .pm2_env.env
    | {CLAUDE_CONFIG_DIR, CLAUDECODE, CLAUDE_CODE_ENTRYPOINT} | with_entries(select(.value != null))')"
  [[ "$polluted" == "{}" ]] || die "pm2 の保存 env が汚れています: $polluted (--fresh で浄化する)"

  for _ in $(seq 30); do
    curl -fsS -o /dev/null "http://localhost:$PORT/" && break
    sleep 1
  done
  curl -fsS -o /dev/null "http://localhost:$PORT/" || die "Ark が :$PORT で応答しません (pm2 logs $APP を見る)"

  log "完了: 同梱 claude $(packages/server/node_modules/.bin/claude --version)"
}

# テストは source して関数だけを使う。
# exit で、差し替わったあとのファイルを bash が読み進めないようにする。
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
  exit
fi
