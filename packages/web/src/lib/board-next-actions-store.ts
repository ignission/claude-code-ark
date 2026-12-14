/**
 * 入力欄の上にいま出ている「次の一手」を、ボードの図へ渡す置き場。セッションの id を鍵にする。
 *
 * どの選択肢を出すか (Claude が止まっているか、答え済みか) と、押したときの送り方は
 * 会話の入力欄 (SplitChatPane.tsx) が持つ。ここには、入力欄がいま出しているものと
 * 押す関数をそのまま置き、図 (DiagramPane.tsx) はそれを読んで層へ送る。
 * 入力欄で答えれば図からも消え、図で押せば入力欄で押したのと同じになる。
 * 入力欄が無い (会話を開いていない) ときは何も置かれず、図にもボタンは出ない。
 */

import type { NextAction } from "./next-actions";

export interface BoardNextActions {
  /** この選択肢を出した tool_use の id。図から押されたのが今の選択肢かを見分ける */
  toolUseId: string;
  actions: NextAction[];
  /** 入力欄のボタンを押したのと同じことをする */
  pick: (action: NextAction) => void;
}

const current = new Map<string, BoardNextActions>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of [...listeners]) listener();
}

/** いま出ている次の一手を置く。null なら消す */
export function setBoardNextActions(
  sessionId: string,
  value: BoardNextActions | null
): void {
  if (value === null) {
    if (!current.has(sessionId)) return;
    current.delete(sessionId);
  } else {
    current.set(sessionId, value);
  }
  notify();
}

export function getBoardNextActions(
  sessionId: string
): BoardNextActions | null {
  return current.get(sessionId) ?? null;
}

/** 変わったときの通知を購読する。戻り値は解除関数 */
export function subscribeBoardNextActions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 図の中の層 (server の diagram-next-layer.ts) へ送る形。無ければ空の一覧 (ボタンを消す) */
export function boardNextActionsMessage(value: BoardNextActions | null) {
  return {
    type: "ark:diagram-next",
    toolUseId: value?.toolUseId ?? "",
    items: (value?.actions ?? []).map(action => ({
      label: action.label,
      reason: action.reason ?? null,
    })),
  };
}

/**
 * 図で押された次の一手。図の中から来るので形を確かめ、いま出ている選択肢
 * (toolUseId が同じもの) の番号のときだけ、その選択肢を返す
 */
export function readBoardNextPick(
  data: unknown,
  value: BoardNextActions | null
): NextAction | null {
  if (typeof data !== "object" || data === null || value === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== "ark:diagram-next-pick") return null;
  if (record.toolUseId !== value.toolUseId) return null;
  const index = record.index;
  if (typeof index !== "number" || !Number.isInteger(index)) return null;
  return value.actions[index] ?? null;
}

/** 図で押された次の一手の知らせか (選択肢が古くて読めなくても、ほかの層へ回さない) */
export function isBoardNextPickMessage(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as Record<string, unknown>).type === "ark:diagram-next-pick"
  );
}
