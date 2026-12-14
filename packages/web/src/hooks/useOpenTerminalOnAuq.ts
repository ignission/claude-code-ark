/**
 * useOpenTerminalOnAuq - AskUserQuestionの回答待ちが始まったら、端末の窓を開く
 *
 * 質問には端末で答える (選択肢のカードは持たない)。会話ビュー (SplitChatPane) の
 * `onActiveAuqChange` に返り値を渡すと、新しい質問が来たときに `openTerminal` を呼ぶ。
 *
 * - 開くのは質問ごとに1回 (`toolUseId` で見分ける)。サーバーは再購読・再接続のたびに
 *   回答待ちの質問を送り直すので、利用者が閉じた窓を同じ質問で開き直さない
 * - 表示中でない画面では開かない。表示中でない会話ビューは購読をやめて回答待ちを捨て、
 *   表示されると購読し直してサーバーが送るいまの値を渡す。まだ回答待ちなら、そこで開く
 * - 回答が済んでも窓は閉じない (端末での続きの操作を遮らない)
 */

import { useEffect, useRef, useState } from "react";
import type { ActiveAuq } from "@/lib/ask-user-question-state";

export function useOpenTerminalOnAuq(
  isActive: boolean,
  openTerminal: () => void
): (auq: ActiveAuq | null) => void {
  const [auq, setAuq] = useState<ActiveAuq | null>(null);
  const openedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!auq || !isActive) return;
    if (openedRef.current === auq.toolUseId) return;
    openedRef.current = auq.toolUseId;
    openTerminal();
  }, [auq, isActive, openTerminal]);
  return setAuq;
}
