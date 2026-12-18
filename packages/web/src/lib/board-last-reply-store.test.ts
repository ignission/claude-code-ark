import { describe, expect, it, vi } from "vitest";
import {
  boardLastReplySpaceMessage,
  getBoardLastReply,
  readBoardLastReplySlot,
  setBoardLastReply,
  subscribeBoardLastReply,
} from "./board-last-reply-store";

describe("board-last-reply-store", () => {
  it("置いたものを読め、同じものを置き直しても通知しない。消すと null に戻る", () => {
    const listener = vi.fn();
    const off = subscribeBoardLastReply(listener);
    const reply = { id: "a1", text: "**x**", endTurn: true };
    setBoardLastReply("s1", reply);
    setBoardLastReply("s1", { ...reply });
    expect(getBoardLastReply("s1")).toEqual(reply);
    expect(listener).toHaveBeenCalledTimes(1);
    setBoardLastReply("s1", null);
    setBoardLastReply("s1", null);
    expect(getBoardLastReply("s1")).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it("層へ送るのは高さの数値だけ", () => {
    expect(boardLastReplySpaceMessage(120.6)).toEqual({
      type: "ark:diagram-last-reply-space",
      height: 121,
    });
    expect(boardLastReplySpaceMessage(-3).height).toBe(0);
  });
});

describe("readBoardLastReplySlot", () => {
  it("目印の位置を読む。目印が無ければ null、ほかの知らせなら undefined", () => {
    expect(
      readBoardLastReplySlot({
        type: "ark:diagram-last-reply-slot",
        present: true,
        x: 10,
        y: 20,
        width: 300,
        viewportHeight: 600,
      })
    ).toEqual({ x: 10, y: 20, width: 300, viewportHeight: 600 });
    expect(
      readBoardLastReplySlot({
        type: "ark:diagram-last-reply-slot",
        present: false,
      })
    ).toBeNull();
    expect(readBoardLastReplySlot({ type: "ark:diagram-scroll" })).toBe(
      undefined
    );
  });

  it("図の中から来るので、形の合わない位置は目印が無いとみなす", () => {
    const base = {
      type: "ark:diagram-last-reply-slot",
      present: true,
      x: 0,
      y: 0,
      width: 300,
      viewportHeight: 600,
    };
    expect(readBoardLastReplySlot({ ...base, x: "1" })).toBeNull();
    expect(readBoardLastReplySlot({ ...base, y: Number.NaN })).toBeNull();
    expect(readBoardLastReplySlot({ ...base, width: 0 })).toBeNull();
  });
});
