/**
 * 終わったが、まだ見ていない。
 *
 * 席を外している間に作業を終えたセッションは、一覧では他の「あなたの番」(IDLE) と
 * 同じ札になり、紛れて見落とされる。人がそのセッションを開くまで残る印を一覧の行に出す
 * (web の session-sections.ts / SessionListRow.tsx)。
 *
 * ## 「終わった」の決め方
 *
 * 作業中 (TOOL / THINK) から IDLE に移ったことを、遷移を見張って記録するのではなく、
 * 読むたびに状態から求める:
 *
 *   いまの状態が IDLE か ERR で、かつ人が最後に見た時刻 (seen_at) より後に会話の
 *   レコードが JSONL transcript にある
 *
 * 遷移を見張らないのは、状態を読む previews がクライアントの接続ごとの polling でしか
 * 動かないため。ブラウザを閉じて席を外している間 (印が要るまさにその間) は誰も状態を
 * 読まないので、遷移は見逃される。サーバーの再起動でも直前の状態を失う。会話の記録は
 * 残るので、戻ってきて最初に読んだときに印が付く。
 *
 * - 対象の状態は IDLE と ERR。ERR はセッション自体が壊れた画面 (bridge-collector.ts の
 *   detectStatus) で、終わり方の1つとして見るまで残す。AWAITING (確認待ち) は札が
 *   既に別にあり、人の判断を待っているので「終わった」に含めない。READY (会話が無い)、
 *   STOP、作業中も含めない
 * - 会話のレコードかどうかと mtime の扱いは手動の休止と同じ (transcript-conversation-since.ts)。
 *   mtime は読みに行くかの門にだけ使う
 * - 判定はここ (isUnseenDone) 1か所に寄せる。Claude Code の Stop hook で「終わった」を
 *   受け取れるようになったら、ここを差し替える
 *
 * ## 「見た」の決め方と保存
 *
 * - クライアントは、人がいま前に出して見ているセッションに印が付いたら session:seen を送る
 *   (web の lib/attending-session.ts)。開いているセッションが終わっても印は残らない
 * - 保存はサーバーの SQLite (sessions.seen_at)。PCで見たらモバイルでも消え、サーバーの
 *   再起動とリロードをまたいで残る。比べる時刻はどれもサーバーの機械の時計
 * - tmux セッションを新しく起こしたとき (起動・再起動・復元) は seen_at を今にする (upsertSession)。
 *   起こす前の古い transcript で印が付かないように。サーバーの再起動で既存のセッションを
 *   見つけ直す経路は upsert を通らないので、seen_at は残る
 * - 印は previews の unseenDone で毎秒配る。session:seen のあとは次の周回で全クライアントから消える
 */

import type { BridgeSessionStatus } from "@ark/shared";

/** 印の対象になる状態 (作業を終えて止まっている状態) */
export function isFinishedStatus(status: BridgeSessionStatus): boolean {
  return status === "IDLE" || status === "ERR";
}

export interface UnseenDoneInput {
  bridgeStatus: BridgeSessionStatus;
  /** 人が最後に見た時刻。記録が無ければ null */
  seenAt: number | null;
  /** transcript の mtime。読めなければ null */
  lastUpdatedAt: number | null;
  /** since より後に会話のレコードが現れたか (transcript-conversation-since.ts) */
  hasConversationSince: (since: number) => boolean;
}

/** 終わったが、まだ見ていないか。「終わった」の判定はここだけで行う */
export function isUnseenDone(input: UnseenDoneInput): boolean {
  if (!isFinishedStatus(input.bridgeStatus)) return false;
  // 記録が無い行は upsertSession を通っていない古い行だけ。見たものとして扱う
  if (input.seenAt === null) return false;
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

/** previews の各セッションに unseenDone を求める。sessionId → 印の有無 */
export function resolveUnseenDone(
  previews: ReadonlyArray<{
    sessionId: string;
    bridgeStatus: BridgeSessionStatus;
    lastUpdatedAt: number | null;
  }>,
  deps: SessionUnseenDoneDeps
): Map<string, boolean> {
  const result = new Map<string, boolean>();
  if (previews.length === 0) return result;
  const seenAts = deps.getSeenAts();
  for (const { sessionId, bridgeStatus, lastUpdatedAt } of previews) {
    result.set(
      sessionId,
      isUnseenDone({
        bridgeStatus,
        seenAt: seenAts.get(sessionId) ?? null,
        lastUpdatedAt,
        hasConversationSince: since =>
          deps.hasConversationSince(sessionId, since),
      })
    );
  }
  return result;
}

/** session:seen の処理。payload は外部入力なので形を確かめてから使う */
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
