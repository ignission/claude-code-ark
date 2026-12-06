/**
 * tmux が消えたあとのセッションを、同じ会話 (`claude --resume <id>`) で起こし直す。
 *
 * tmux のセッションは Ark のサーバーの再起動では残るが、OS のリブートや pm2 のユニットの
 * 再起動 (cgroup ごと止まる) では全部消える。会話の JSONL と SQLite の行 (`sessions`) は残るので、
 * そこから同じ会話へ戻す。
 *
 * ## 戻す対象 (dormant)
 *
 * SQLite に行があり、tmux のセッションが無い worktree。人がセッションを止めると
 * stopSession が行を消すので、行が残っているのは外から殺されたセッションだけである
 * (リブート、tmux の異常終了)。人が止めたセッションは戻さない。
 *
 * tmux が無いことは、サーバーが起動時に見つけ直したセッションの一覧 (TmuxManager) で見る。
 * サーバーが動いたまま tmux だけが死んだ場合、一覧には死んだセッションが残るので、
 * サーバーが起動し直すまでは戻す対象にならない (リブートと pm2 のユニットの再起動では
 * サーバーも起動し直す)。
 *
 * ## いつ戻すか: 人が行を押したとき
 *
 * サーバーの起動時に全部を自動で戻すことはしない。
 * - 行は tmux が消えたまま何日も残りうる (本番の DB にも、何週間も前に消えた行があった)。
 *   自動だとデプロイや再起動のたびに、忘れていたセッションまで起こしてしまう
 * - claude を一斉に起こすと、起動の負荷が重なる
 * - 一覧は worktree ごとに 1 行で、セッションの無い worktree も行として出ている。
 *   その行を押すと session:start が届くので、そこで戻せば UI を足さずに済む
 *
 * そのため startSession の `resumeIfDormant` を立てる呼び出し元は session:start だけにする
 * (行を押す、ホームを開く、TODO をここで始める)。新しい worktree を作るときと task_start は
 * 立てない。task_start は最初の文を送るので、古い会話に混ぜてはいけない。
 *
 * ## どの会話を戻すか
 *
 * チャットビュー (JsonlTailManager) と同じ選び方で、worktree の現行 JSONL を選ぶ
 * (`projectsDirFor` → `encodeProjectDir` → `pickLatestJsonl(dir, worktreePath)`)。
 * ファイル名 (拡張子を除く) が claude のセッション ID になる。
 * - `/clear` のあとの JSONL には会話が無い。戻しても空なので、新しく起動する
 *   (試したことにもしない)
 * - 起動しただけでプロンプトを受けていない claude は JSONL を作らないので、その前の会話が選ばれる。
 *   チャットビューもその会話を映していたので、見えていたものと同じ会話が戻る
 * - 見るのは既定の設定ディレクトリ (~/.claude) だけ。Ark が起動する claude は
 *   CLAUDE_CONFIG_DIR を外して起動する。別の設定ディレクトリで動いていたセッションの記録は
 *   メモリにしか無く、tmux と一緒に消える
 * - ID は UUID の形に限る。シェルへ渡す文字列になるうえ、UUID でない値を `--resume` に渡すと
 *   claude は名前で検索して選択画面を開く。UUID の形の ID が見つからなければ
 *   「No conversation found」を出して終了する (実測 v2.1.330)
 *
 * ## 戻すのは claude 本体だけ
 *
 * 起動するコマンドは、通常の起動と同じ組み立て (tmux-manager.ts の buildClaudeLaunchCommand) に
 * `--resume <id>` を足したもの。tmux で前に動いていたコマンドを記録して再生することはしない。
 *
 * ## 試すのは 1 回だけ
 *
 * 戻せない会話を、押すたび・リブートのたびに試し直さない。
 * 1. 起動の前に、試す ID を行 (`sessions.resume_attempt_id`) に書く
 * 2. RESUME_CONFIRM_DELAY_MS 後に pane の前面のコマンドを見て、シェルでなければ (claude が
 *    動き続けていれば) 書いた ID を消す。確かめる前にサーバーが止まったら、起動し直したときに
 *    見つけ直したセッションで確かめ直す (試行で起動した tmux の ID を記録しておき、その tmux だけ)。
 *    claude を起動する前に Ark 側で失敗したら、すぐ消す。再起動 (replaceSession) では記録を引き継ぐ
 * 3. 次に戻すとき、行の ID が戻す対象と同じなら、前の試行は確かめられなかった (claude が
 *    すぐ終了した、確かめる前にサーバーが止まった) ので、`--resume` を付けずに新しく起動する
 *
 * 成否を transcript では決めない。`--resume` は同じ ID の JSONL に追記を続け、起動しただけでも
 * 会話でないレコード (session-owner など) を書く (実測 v2.1.330)。戻せたが話しかけなかった
 * 会話と、戻せなかった会話を transcript では見分けられない。
 */

import path from "node:path";
import {
  encodeProjectDir,
  pickLatestJsonl,
  projectsDirFor,
} from "./claude-projects.js";
import {
  readTranscriptConversationState,
  type TranscriptConversationState,
} from "./transcript-conversation.js";

/** 起動から成否を確かめるまでの時間。シェルの起動 (プロンプトの描画) を待ってから見る */
export const RESUME_CONFIRM_DELAY_MS = 15_000;

/** claude のセッション ID (JSONL のファイル名) の形 */
const SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeSessionId(value: string): boolean {
  return SESSION_ID_RE.test(value);
}

export type ResumeDecision =
  | { kind: "resume"; claudeSessionId: string }
  | {
      kind: "fresh";
      reason:
        | "not-dormant"
        | "no-worktree-path"
        | "no-transcript"
        | "invalid-session-id"
        | "no-conversation"
        | "already-attempted";
    };

/** fs を差し替えてテストするための入出力 */
export interface ResumeTargetIo {
  /** worktree の現行 JSONL の絶対パス。無ければ null */
  pickCurrentTranscript(worktreePath: string): string | null;
  /** 選んだ JSONL (`<claudeSessionId>.jsonl`) に会話があるか。選び直さず同じファイルを見る */
  conversationState(
    worktreePath: string,
    claudeSessionId: string
  ): TranscriptConversationState;
}

const defaultIo: ResumeTargetIo = {
  pickCurrentTranscript: worktreePath =>
    pickLatestJsonl(
      path.join(projectsDirFor(null), encodeProjectDir(worktreePath)),
      worktreePath
    ),
  // cliSessionId に選んだ ID を渡すと、pickLatestJsonl で選び直さずそのファイルを見る
  conversationState: (worktreePath, claudeSessionId) =>
    readTranscriptConversationState(worktreePath, null, claudeSessionId),
};

/**
 * tmux の無い worktree を、どの会話で起こすかを決める。
 *
 * @param dormantRow SQLite に残っている行。無ければ null (戻す対象ではない)
 */
export function chooseResumeTarget(
  worktreePath: string,
  dormantRow: { resumeAttemptId: string | null } | null,
  io: ResumeTargetIo = defaultIo
): ResumeDecision {
  if (!dormantRow) return { kind: "fresh", reason: "not-dormant" };
  // 空のまま進むと pickLatestJsonl が cwd を確かめずに選んでしまう
  if (!worktreePath) return { kind: "fresh", reason: "no-worktree-path" };
  const file = io.pickCurrentTranscript(worktreePath);
  if (!file) return { kind: "fresh", reason: "no-transcript" };
  const claudeSessionId = path.basename(file, ".jsonl");
  if (!isClaudeSessionId(claudeSessionId)) {
    return { kind: "fresh", reason: "invalid-session-id" };
  }
  // unknown (先頭だけでは判定できない) は会話がある側に倒す。会話の無い JSONL は小さい
  if (
    io.conversationState(worktreePath, claudeSessionId) === "no-conversation"
  ) {
    return { kind: "fresh", reason: "no-conversation" };
  }
  if (dormantRow.resumeAttemptId === claudeSessionId) {
    return { kind: "fresh", reason: "already-attempted" };
  }
  return { kind: "resume", claudeSessionId };
}

/** pane の前面に出ていたら「claude は終了した」とみなすシェル */
const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "mksh",
  "tcsh",
  "csh",
  "nu",
]);

/**
 * `#{pane_current_command}` から、claude が動き続けているかを見る。
 * claude が終了するとシェルが前面に戻る。ログインシェルは `-zsh` の形で出ることがある
 */
export function isClaudeStillRunning(paneCurrentCommand: string): boolean {
  const name = paneCurrentCommand.trim().replace(/^-/, "");
  if (name === "") return false;
  return !SHELL_COMMANDS.has(name);
}
