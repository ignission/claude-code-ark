/**
 * 会話ビューが選んだ「Claudeの最後の返答」を、ボードの図へ渡す置き場。セッションの id を鍵にする。
 * 作りは次の一手の置き場 (board-next-actions-store.ts) と同じ。
 *
 * どの返答を出すかは会話ビュー (SplitChatPane.tsx) が last-reply.ts の決まりで選び、ここへ置く。
 * 図 (DiagramPane.tsx) はそれを読み、図の目印 (`data-ark-last-reply`) の位置に iframe の外から重ねて描く
 * (LastReplyOverlay.tsx)。本文は図の中へは送らない (理由は server の diagram-reply-layer.ts の冒頭)。
 * 会話ビューが無い (会話を開いていない) ときは何も置かれず、図にも返答は出ない。
 */

export interface BoardLastReply {
  /** 返答のイベントの id。替わったことを見分ける (スクロールを先頭に戻す) */
  id: string;
  /** 本文 (Markdown) */
  text: string;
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
      prev.text === value.text &&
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

/** 図の中の層が知らせる、目印の位置 (図の表示領域の座標、拡大前の px) */
export interface BoardLastReplySlot {
  x: number;
  y: number;
  width: number;
  /** 図の表示領域の高さ。返答の高さの上限を決めるのに使う */
  viewportHeight: number;
}

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * 図の中の層 (server の diagram-reply-layer.ts) からの目印の知らせを読む。
 * 知らせでなければ undefined、目印が無ければ null。図の中から来るので形を確かめる
 */
export function readBoardLastReplySlot(
  data: unknown
): BoardLastReplySlot | null | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  if (record.type !== "ark:diagram-last-reply-slot") return undefined;
  if (record.present !== true) return null;
  const { x, y, width, viewportHeight } = record;
  if (!finite(x) || !finite(y) || !finite(width) || !finite(viewportHeight)) {
    return null;
  }
  if (width <= 0 || viewportHeight <= 0) return null;
  return { x, y, width, viewportHeight };
}

/** 図の中の層へ、目印に空けてほしい高さを送る形 (本文は送らない) */
export function boardLastReplySpaceMessage(height: number) {
  return {
    type: "ark:diagram-last-reply-space",
    height: Math.max(0, Math.round(height)),
  };
}
