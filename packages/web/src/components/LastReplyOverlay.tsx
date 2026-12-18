/**
 * 会話の地図の目印 (`data-ark-last-reply`) の上に重ねて描く、Claudeの最後の返答。
 *
 * 本文は地図の iframe の中へ入れず、親のこの部品で描く (理由は server の diagram-reply-layer.ts の冒頭)。
 * 置く位置と拡大率は DiagramPane.tsx が図の中の層の知らせから決め (lastReplyOverlayStyle)、
 * この部品の高さを層へ返して、地図の中にその高さを空けさせる。
 * - 本文はチャットと同じ Markdown の描画 (SplitChatPane.tsx の AssistantTextCard)
 * - 高さは図の表示領域の4割まで。長い返答は枠の中でスクロールし、返答が替わると先頭に戻る
 * - 地と文字は Ark のカードの色 (地図と同じくシステムの light / dark に従う)。地を透かすと、
 *   目印が地図の色付きのカードの中にあるとき文字が読めなくなる
 * - 見出しと枠の名前は、作業の途中の文か、ターンを終えた返答かで替える
 */

import type { CSSProperties } from "react";
import { memo, useLayoutEffect, useRef } from "react";
import type {
  BoardLastReply,
  BoardLastReplySlot,
} from "@/lib/board-last-reply-store";
import { m } from "@/lib/i18n";
import { AssistantTextCard } from "./SplitChatPane";

/** 返答の高さの上限 (図の表示領域に対する割合) */
export const LAST_REPLY_MAX_HEIGHT_RATIO = 0.4;

/**
 * 重ねる位置。目印の位置は図の中の座標 (拡大前) なので、拡大率を掛けて図の入れ物の座標にし、
 * 中身も同じ拡大率で描く (地図の文字と大きさをそろえる)
 */
export function lastReplyOverlayStyle(
  slot: BoardLastReplySlot,
  zoom: number
): CSSProperties {
  return {
    position: "absolute",
    left: slot.x * zoom,
    top: slot.y * zoom,
    width: slot.width,
    transform: zoom === 1 ? undefined : `scale(${zoom})`,
    transformOrigin: "0 0",
  };
}

/** 地図のスクロールのたびに親が描き直すので、メモ化して Markdown の描画を巻き込まない */
export const LastReplyOverlay = memo(function LastReplyOverlay({
  reply,
  sessionId,
  maxHeight,
  onHeightChange,
}: {
  reply: BoardLastReply;
  sessionId: string;
  maxHeight: number;
  /** 描いた高さ (拡大前の px)。地図の中にこの高さを空けさせる */
  onHeightChange: (height: number) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const label = reply.endTurn
    ? m.chat.messages.lastReply
    : m.chat.messages.lastReplyInProgress;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // offsetHeight は transform の拡大を含まない (地図の中の px と同じ単位)
    const report = () => onHeightChange(el.offsetHeight);
    report();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => observer.disconnect();
  }, [onHeightChange]);

  return (
    <section
      ref={ref}
      data-testid="last-reply"
      aria-label={label}
      className="rounded-[10px] border border-border bg-card text-foreground shadow-sm"
    >
      <div className="px-4 pt-1.5 text-xs font-medium text-muted-foreground">
        {label}
      </div>
      <div
        key={reply.id}
        data-testid="last-reply-body"
        className="overflow-y-auto"
        style={{ maxHeight }}
      >
        <AssistantTextCard text={reply.text} sessionId={sessionId} />
      </div>
    </section>
  );
});
