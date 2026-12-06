/**
 * 終わったが、まだ見ていない。
 *
 * 席を外している間に作業を終えたセッションは、一覧では他の「あなたの番」(IDLE) と
 * 同じ札になり、紛れて見落とされる。人がそのセッションを開くまで残る印を一覧の行に出す
 * (webのsession-sections.ts / SessionListRow.tsx)。
 *
 * ## 「終わった」の決め方
 *
 * 遷移を見張って記録するのではなく、読むたびに求める。判定はここ (isUnseenDone) 1か所に寄せる。
 *
 * 1. いまの状態がIDLEかERRでなければ付けない
 * 2. Claude CodeのStop hookの記録があれば、それで決める: Stop (StopFailure) を受けた時刻が
 *    人が最後に見た時刻 (seen_at) より後なら付ける。transcriptは読まない
 * 3. 記録が無ければ、会話の記録で決める: seen_atより後に会話のレコードがJSONL transcriptにあれば付ける
 *
 * hookで決めるのは、Stopが1つのターンの終わりをそのまま指すため。会話の記録だけでは、
 * ターンが終わったかを状態 (画面とCLIの状態ファイル) から推すしかない。
 *
 * 2に入るのは、次のすべてを満たすときだけ。それ以外は3に戻す
 *
 * - 記録にStopの時刻がある。次のターンが始まればnullに戻る (session-hook-status.tsの
 *   getStoppedAt)。Escの中断ではStopが来ないので、作業中の記録のまま止まる。これも3で拾う
 * - その周回の状態の判定がhookの記録を採った (bridge-collector.tsのhookAdopted)。記録は、
 *   CLIの状態ファイルと食い違って捨てられた後もメモリに残る。--settingsを読まずに手で
 *   起動し直したclaudeの古いStopで、印が付かなくならないように
 * - Stopのあと、状態が作業中 (TOOL / THINK / AWAITING) になった周回が無い。Stopの記録が
 *   残ったまま作業中に見えるのは、hookを経ずに次のターンが始まったとき
 *   (UserPromptSubmitのPOSTを落とした。hookは `|| true` で失敗を握りつぶす)。そのまま道具を
 *   使わずにEscで止まると、次のhookが1件も来ず、古いStopで新しい会話を見落とす。作業中を見た
 *   周回で古いStopを捨てる (hookStopForPreview)。誰もpreviewsを読んでいない間に始まって
 *   終わったターンは見えないが、Escで止めた人は画面の前にいる
 * - Stopの時点で裏に残った作業 (backgroundTasks) が0。裏の作業が残るStopは「止まったが、まだ
 *   終わっていない」なので、hookでは決めない。CLIの状態ファイルを読める環境では、裏の作業が
 *   動くあいだ状態がbusyに格上げされて1で落ち、終わってIDLEに戻ると3で付く。読めない環境
 *   (`/proc` の無いmacOS) ではIDLEのまま3で付く (hookを使う前と同じ)
 *
 * 遷移を見張らないのは、状態を読むpreviewsがクライアントの接続ごとのpollingでしか
 * 動かないため。ブラウザを閉じて席を外している間 (印が要るまさにその間) は誰も状態を
 * 読まないので、遷移は見逃される。Stopの時刻はhookを受けたときに記録されるので、
 * 誰も読んでいなくても残る。
 *
 * hookの記録はメモリにだけあり、サーバーの再起動で消える。その間に終わったセッションは、
 * 再起動のあとに3で付く (会話の記録とseen_atはディスクに残る)。デプロイの前から動いている
 * claudeや、--settingsを読んでいない起動も、hookが来ないので3で決まる。
 *
 * - 対象の状態はIDLEとERR。ERRはセッション自体が壊れた画面 (bridge-collector.tsの
 *   detectStatus) で、終わり方の1つとして見るまで残す。AWAITING (確認待ち) は札が
 *   既に別にあり、人の判断を待っているので「終わった」に含めない。READY (会話が無い)、
 *   STOP、作業中も含めない
 * - 3の会話のレコードかどうかとmtimeの扱いは手動の休止と同じ (transcript-conversation-since.ts)。
 *   mtimeは読みに行くかの門にだけ使う
 *
 * ## 「見た」の決め方と保存
 *
 * - クライアントは、人がいま前に出して見ているセッションに印が付いたらsession:seenを送る
 *   (webのlib/attending-session.ts)。開いているセッションが終わっても印は残らない
 * - 保存はサーバーのSQLite (sessions.seen_at)。PCで見たらモバイルでも消え、サーバーの
 *   再起動とリロードをまたいで残る。比べる時刻はどれもサーバーの機械の時計
 * - tmuxセッションを新しく起こしたとき (起動・再起動・復元) はseen_atを今にする (upsertSession)。
 *   起こす前の古いtranscriptで印が付かないように。サーバーの再起動で既存のセッションを
 *   見つけ直す経路はupsertを通らないので、seen_atは残る
 * - 印はpreviewsのunseenDoneで毎秒配る。session:seenのあとは次の周回で全クライアントから消える
 */

import type { BridgeSessionStatus } from "@ark/shared";
import type { HookStatusEntry } from "./session-hook-status.js";

/** 印の対象になる状態 (作業を終えて止まっている状態) */
export function isFinishedStatus(status: BridgeSessionStatus): boolean {
  return status === "IDLE" || status === "ERR";
}

/** Stop hookの記録のうち、「終わった」の判定に使う欄 */
export interface HookStopRecord {
  /** Stop / StopFailureを受けた時刻 (サーバーの時計) */
  stoppedAt: number;
  /** Stopの時点で裏に残っていた作業の数 */
  backgroundTasks: number;
}

/** hookの記録からStopの記録を取り出す。Stopを受けていなければnull */
export function hookStopRecordOf(
  entry: HookStatusEntry | null
): HookStopRecord | null {
  if (!entry || entry.stoppedAt === null) return null;
  return {
    stoppedAt: entry.stoppedAt,
    backgroundTasks: entry.backgroundTasks,
  };
}

/** Stopの記録を捨てる作業中の状態 */
function isWorkingStatus(status: BridgeSessionStatus): boolean {
  return status === "TOOL" || status === "THINK" || status === "AWAITING";
}

export interface HookStopStore {
  get(sessionId: string): HookStatusEntry | null;
  dropStopOnNewTurn(sessionId: string): void;
}

/**
 * previewsの1周回で、isUnseenDoneに渡すStopの記録を決める。
 * 作業中を見たら古いStopを捨て、その周回で状態の判定がhookの記録を採ったときだけ返す
 */
export function hookStopForPreview(
  store: HookStopStore,
  sessionId: string,
  bridgeStatus: BridgeSessionStatus,
  hookAdopted: boolean
): HookStopRecord | null {
  if (isWorkingStatus(bridgeStatus)) store.dropStopOnNewTurn(sessionId);
  return hookAdopted ? hookStopRecordOf(store.get(sessionId)) : null;
}

export interface UnseenDoneInput {
  bridgeStatus: BridgeSessionStatus;
  /** その周回の状態の判定がhookの記録を採ったときだけ渡すStopの記録。無ければnull */
  hookStop: HookStopRecord | null;
  /** 人が最後に見た時刻。記録が無ければnull */
  seenAt: number | null;
  /** transcriptのmtime。読めなければnull */
  lastUpdatedAt: number | null;
  /** sinceより後に会話のレコードが現れたか (transcript-conversation-since.ts) */
  hasConversationSince: (since: number) => boolean;
}

/** 終わったが、まだ見ていないか。「終わった」の判定はここだけで行う */
export function isUnseenDone(input: UnseenDoneInput): boolean {
  if (!isFinishedStatus(input.bridgeStatus)) return false;
  // 記録が無い行はupsertSessionを通っていない古い行だけ。見たものとして扱う
  if (input.seenAt === null) return false;
  const stop = input.hookStop;
  if (stop && stop.backgroundTasks === 0) return stop.stoppedAt > input.seenAt;
  if (input.lastUpdatedAt === null || input.lastUpdatedAt <= input.seenAt) {
    return false;
  }
  return input.hasConversationSince(input.seenAt);
}

export interface SessionUnseenDoneDeps {
  getSeenAts: () => Map<string, number>;
  updateSeenAt: (sessionId: string, seenAt: number) => boolean;
  hasConversationSince: (sessionId: string, since: number) => boolean;
  now?: () => number;
}

/** previewsの各セッションにunseenDoneを求める。sessionId → 印の有無 */
export function resolveUnseenDone(
  previews: ReadonlyArray<{
    sessionId: string;
    bridgeStatus: BridgeSessionStatus;
    lastUpdatedAt: number | null;
    hookStop: HookStopRecord | null;
  }>,
  deps: SessionUnseenDoneDeps
): Map<string, boolean> {
  const result = new Map<string, boolean>();
  if (previews.length === 0) return result;
  const seenAts = deps.getSeenAts();
  for (const { sessionId, bridgeStatus, lastUpdatedAt, hookStop } of previews) {
    result.set(
      sessionId,
      isUnseenDone({
        bridgeStatus,
        hookStop,
        seenAt: seenAts.get(sessionId) ?? null,
        lastUpdatedAt,
        hasConversationSince: since =>
          deps.hasConversationSince(sessionId, since),
      })
    );
  }
  return result;
}

/** session:seenの処理。payloadは外部入力なので形を確かめてから使う */
export function handleSessionSeen(
  payload: unknown,
  deps: SessionUnseenDoneDeps
): void {
  if (typeof payload !== "object" || payload === null) return;
  const { sessionId } = payload as Record<string, unknown>;
  if (typeof sessionId !== "string") return;
  const now = deps.now ?? Date.now;
  deps.updateSeenAt(sessionId, now());
}
