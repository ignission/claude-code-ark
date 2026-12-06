#!/bin/bash
#
# deploy.sh の札とロックの判定を、一時ディレクトリで確かめる。
# 本番 (pm2 / systemd / ビルド) には触れない。gh は関数で差し替える。
#
# 実行: bash .claude/skills/build-deploy/scripts/deploy.test.sh
#

set -uo pipefail

# shellcheck source=SCRIPTDIR/deploy.sh
source "$(dirname "${BASH_SOURCE[0]}")/deploy.sh"
set +e

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
HOLDER_FILE="$TMP/data/deploy-holder.json"
LOCK_FILE="$TMP/data/deploy.lock"
mkdir -p "$TMP/data"
# shellcheck disable=SC2034 # deploy.sh の acquire_turn が読む
WAIT_INTERVAL=1

ME=/work/ark-feature-a
OTHER=/work/ark-feature-b

# gh の代わり。PR_STATE_FILE の中身を PR の状態として返す。空なら失敗する。
PR_STATE_FILE="$TMP/pr-state"
pr_state() {
  local s
  s="$(cat "$PR_STATE_FILE" 2>/dev/null)"
  [[ -n "$s" ]] || return 1
  echo "$s"
}

pass=0 fail=0
ok() { echo "ok   $1"; pass=$((pass + 1)); }
ng() { echo "FAIL $1${2:+: $2}"; fail=$((fail + 1)); }

# 札が通すことを確かめる。
expect_free() {
  local name="$1" out
  if out="$(holder_blocks "$ME")"; then ng "$name" "止められた ($out)"; else ok "$name"; fi
}
# 札が止めることと、理由に $2 を含むことを確かめる。
expect_blocked() {
  local name="$1" want="$2" out
  if out="$(holder_blocks "$ME")"; then
    if [[ "$out" == *"$want"* ]]; then ok "$name"; else ng "$name" "理由に '$want' が無い ($out)"; fi
  else
    ng "$name" "通された"
  fi
}

# 札を置く (write_holder で書く。書き方の検査も兼ねる)。
put_holder() { # $1: main か PR 番号  $2: worktree
  rm -f "$HOLDER_FILE"
  write_holder "$1" 0123456789abcdef0123456789abcdef01234567 "$2"
}

# --- 札の判定 -------------------------------------------------------------

rm -f "$HOLDER_FILE"
expect_free "札が無ければ通す"

put_holder main "$OTHER"
expect_free "札が main なら、別の worktree のものでも通す"

echo OPEN >"$PR_STATE_FILE"
put_holder 42 "$OTHER"
expect_blocked "別の worktree が開いた PR を出していたら止める" "PR #42 (0123456) を ark-feature-b"

put_holder 42 "$ME"
expect_free "自分の worktree が出した PR なら通す (同じ PR の出し直し、別の PR)"

put_holder 42 "$OTHER"
echo MERGED >"$PR_STATE_FILE"
expect_free "札の PR がマージ済みなら切れたものとして通す"
echo CLOSED >"$PR_STATE_FILE"
expect_free "札の PR がクローズ済みなら切れたものとして通す"

: >"$PR_STATE_FILE"
expect_blocked "PR の状態が取れなければ止める" "gh で確かめられません"

echo '{broken' >"$HOLDER_FILE"
expect_blocked "札が壊れていたら止める" "読めません"

# --- 札の中身 -------------------------------------------------------------

ARK_SESSION_ID=sess-1 write_holder 42 abc "$ME"
got="$(jq -c '{target, pr, sha, worktree, worktree_name, ark_session_id, has_at: (.deployed_at | length > 0)}' "$HOLDER_FILE")"
want='{"target":"pr","pr":42,"sha":"abc","worktree":"/work/ark-feature-a","worktree_name":"ark-feature-a","ark_session_id":"sess-1","has_at":true}'
if [[ "$got" == "$want" ]]; then ok "PR の札の中身"; else ng "PR の札の中身" "$got"; fi

(unset ARK_SESSION_ID; write_holder main def "$ME")
got="$(jq -c '{target, pr, ark_session_id}' "$HOLDER_FILE")"
if [[ "$got" == '{"target":"main","pr":null,"ark_session_id":null}' ]]; then ok "main の札の中身 (ARK_SESSION_ID が無ければ null)"; else ng "main の札の中身" "$got"; fi

if [[ -z "$(find "$TMP/data" -name 'deploy-holder.json.*')" ]]; then ok "書いたあとに一時ファイルを残さない"; else ng "一時ファイルが残った"; fi

# --- ロックと順番待ち -----------------------------------------------------

rm -f "$HOLDER_FILE"

# 別のプロセスがロックを持っているあいだ、--wait なしは止まる。
flock "$LOCK_FILE" sleep 3 &
locker=$!
sleep 0.3
out="$( (acquire_turn "$ME" false) 2>&1)"
rc=$?
if [[ $rc -ne 0 && "$out" == *"別のデプロイが実行中"* ]]; then ok "ロック中は --wait なしで止まる"; else ng "ロック中は --wait なしで止まる" "rc=$rc $out"; fi

# --wait はロックが空くまで待って通す。
start=$SECONDS
(acquire_turn "$ME" true) >/dev/null 2>&1
rc=$?
wait "$locker"
if [[ $rc -eq 0 && $((SECONDS - start)) -ge 1 ]]; then ok "--wait はロックが空くまで待つ"; else ng "--wait はロックが空くまで待つ" "rc=$rc"; fi

# 札が止めるとき、--wait なしは持ち主を出して止まる。
echo OPEN >"$PR_STATE_FILE"
put_holder 42 "$OTHER"
out="$( (acquire_turn "$ME" false) 2>&1)"
rc=$?
if [[ $rc -ne 0 && "$out" == *"ark-feature-b"* ]]; then ok "札が止めるとき --wait なしは持ち主を出して止まる"; else ng "札で止まる" "rc=$rc $out"; fi

# --wait は札が切れるまで見直し、切れたら通す。待つあいだロックを手放す。
(sleep 2.5; echo MERGED >"$PR_STATE_FILE") &
flipper=$!
start=$SECONDS
out="$( (
  acquire_turn "$ME" true
  # 戻ったときにロックを持っていることを確かめる (別の fd では取れない)。
  if flock -n "$LOCK_FILE" true; then echo "LOCK-NOT-HELD"; else echo "LOCK-HELD"; fi
) 2>&1)"
rc=$?
wait "$flipper"
if [[ $rc -eq 0 && "$out" == *"秒後に見直す"* && "$out" == *"LOCK-HELD"* && $((SECONDS - start)) -ge 2 ]]; then ok "--wait は札が切れるまで待ち、ロックを持って戻る"; else ng "--wait で札を待つ" "rc=$rc $out"; fi

# 待っているあいだはロックを手放している (別のデプロイが進められる)。
echo OPEN >"$PR_STATE_FILE"
(acquire_turn "$ME" true) >/dev/null 2>&1 &
waiter=$!
sleep 1.5
if flock -n "$LOCK_FILE" true; then ok "札を待つあいだはロックを手放す"; else ng "札を待つあいだもロックを持っている"; fi
kill "$waiter" 2>/dev/null
wait "$waiter" 2>/dev/null

# --- 配信元の切り替え -----------------------------------------------------

# origin (bare) と、その clone を配信元 (ROOT) にする。PR は refs/pull/<N>/head に置く。
git init -q --bare -b main "$TMP/origin.git"
git clone -q "$TMP/origin.git" "$TMP/src" 2>/dev/null
g() { git -C "$TMP/src" -c user.name=t -c user.email=t@example.com "$@"; }
g commit -q --allow-empty -m main1
g push -q origin HEAD:main
g commit -q --allow-empty -m pr7
PR_SHA="$(g rev-parse HEAD)"
g push -q origin "HEAD:refs/pull/7/head"
g reset -q --hard origin/main
g commit -q --allow-empty -m main2
g push -q origin HEAD:main
MAIN_SHA="$(g rev-parse HEAD)"
git clone -q "$TMP/origin.git" "$TMP/root" 2>/dev/null
git -C "$TMP/root" reset -q --hard HEAD~1 # 配信元は古い main にいる
ROOT="$TMP/root"
gh() { [[ "$*" == *headRefOid* ]] && echo "$PR_SHA"; }

echo OPEN >"$PR_STATE_FILE"
got="$(checkout_target 7 2>/dev/null)"
if [[ "$got" == "$PR_SHA" && "$(git -C "$ROOT" rev-parse HEAD)" == "$PR_SHA" ]] &&
  ! git -C "$ROOT" symbolic-ref -q HEAD >/dev/null; then
  ok "PR の head へ detach で切り替える"
else ng "PR の head へ切り替える" "got=$got"; fi

got="$(checkout_target main 2>/dev/null)"
if [[ "$got" == "$MAIN_SHA" && "$(git -C "$ROOT" rev-parse HEAD)" == "$MAIN_SHA" ]]; then
  ok "main は fetch した origin/main へ切り替える"
else ng "main へ切り替える" "got=$got"; fi

echo MERGED >"$PR_STATE_FILE"
out="$( (checkout_target 7) 2>&1)"
rc=$?
if [[ $rc -ne 0 && "$out" == *"MERGED"* && "$(git -C "$ROOT" rev-parse HEAD)" == "$MAIN_SHA" ]]; then
  ok "開いていない PR は出さない (配信元を動かさない)"
else ng "開いていない PR を出した" "rc=$rc $out"; fi

echo
echo "$pass passed, $fail failed"
((fail == 0))
