/**
 * 会話の地図を出している間、地図の上に出す「Claudeの最後の返答」を、会話ビューのJSONLのイベント列から選ぶ。
 * 地図は会話の履歴を隠すので、返答の本文だけは端末を開かずに読めるようにする
 * (PCは SplitViewPane.tsx、モバイルは MobileSessionView.tsx の会話モード。地図かどうかは useConversationMap.ts)。
 *
 * 決まり:
 * - 出すのは、主系列 (サブエージェントの対話を除く) の最新の `assistant-text` 1つだけ。
 *   中身が空白だけのものは飛ばす。画面テキストは読まない (情報源はJSONLだけ)
 * - 作業の途中の文 (ツール呼び出しの合間に書いた文。`endTurn` が立っていない) も出す。
 *   ターンが進めば次の文に替わり、ターンが終われば最後の返答になる。`endTurn` の文だけに絞ると、
 *   許可や質問を待っている間に、その直前の説明ではなく前のターンの返答が出てしまう。
 *   途中の文には、カードの見出しで途中であることを示す (`endTurn` を見る)
 * - ユーザーが次の発言を送っても、Claudeが新しい文を書くまでは前の返答を出したままにする
 *   (送ったあとも、答えていた返答を読み返せるように)
 * - 読み込んだ列に返答が無ければ何も出さない (地図だけになる)
 */

import type { JsonlParsedEvent } from "./jsonl-event-parser";

export interface LastReply {
  /** イベントの id。返答が替わったことを見分ける (カードのスクロールを先頭へ戻す) */
  id: string;
  text: string;
  /** Claudeがターンを終えた最後の返答か。false なら作業の途中に書いた文 */
  endTurn: boolean;
}

export function lastReplyOf(
  events: readonly JsonlParsedEvent[]
): LastReply | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind !== "assistant-text" || event.isSidechain === true) continue;
    if (event.text.trim() === "") continue;
    return { id: event.id, text: event.text, endTurn: event.endTurn === true };
  }
  return null;
}

/** 同じ返答なら前の値を返す (イベント列が届くたびに描画し直させない) */
export function sameLastReply(
  a: LastReply | null,
  b: LastReply | null
): boolean {
  if (a === null || b === null) return a === b;
  return a.id === b.id && a.text === b.text && a.endTurn === b.endTurn;
}
