/**
 * 会話ビューが選んだ「Claudeの最後の返答」を、ボードの図へ渡す置き場。セッションの id を鍵にする。
 * 作りは次の一手の置き場 (board-next-actions-store.ts) と同じ。
 *
 * どの返答を出すかは会話ビュー (SplitChatPane.tsx) が last-reply.ts の決まりで選び、
 * Markdown を HTML にしてここへ置く。図 (DiagramPane.tsx) はそれを読み、図の中の層
 * (server の diagram-reply-layer.ts) へ送る。層は `data-ark-last-reply` の要素に描く。
 * 会話ビューが無い (会話を開いていない) ときは何も置かれず、図にも返答は出ない。
 */

import { m } from "./i18n";

export interface BoardLastReply {
  /** 返答のイベントの id。替わったことを層が見分ける (描き直してスクロールを先頭に戻す) */
  id: string;
  /** 本文の HTML (last-reply-html.tsx が Markdown から作る。生の HTML は通さない) */
  html: string;
  /** Claudeがターンを終えた最後の返答か。false なら作業の途中に書いた文 */
  endTurn: boolean;
}

const current = new Map<string, BoardLastReply>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of [...listeners]) listener();
}

/** いまの返答を置く。null なら消す */
export function setBoardLastReply(
  sessionId: string,
  value: BoardLastReply | null
): void {
  const prev = current.get(sessionId) ?? null;
  if (value === null) {
    if (prev === null) return;
    current.delete(sessionId);
  } else {
    if (
      prev !== null &&
      prev.id === value.id &&
      prev.html === value.html &&
      prev.endTurn === value.endTurn
    ) {
      return;
    }
    current.set(sessionId, value);
  }
  notify();
}

export function getBoardLastReply(sessionId: string): BoardLastReply | null {
  return current.get(sessionId) ?? null;
}

/** 変わったときの通知を購読する。戻り値は解除関数 */
export function subscribeBoardLastReply(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 図の中の層へ送る形。返答が無ければ空の HTML (層は描かない) */
export function boardLastReplyMessage(value: BoardLastReply | null) {
  return {
    type: "ark:diagram-last-reply",
    id: value?.id ?? "",
    label:
      value === null || value.endTurn
        ? m.chat.messages.lastReply
        : m.chat.messages.lastReplyInProgress,
    html: value?.html ?? "",
  };
}
