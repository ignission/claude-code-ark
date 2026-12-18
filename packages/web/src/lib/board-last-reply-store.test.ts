import { describe, expect, it, vi } from "vitest";
import {
  boardLastReplyMessage,
  getBoardLastReply,
  setBoardLastReply,
  subscribeBoardLastReply,
} from "./board-last-reply-store";

describe("board-last-reply-store", () => {
  it("置いたものを読め、同じものを置き直しても通知しない。消すと null に戻る", () => {
    const listener = vi.fn();
    const off = subscribeBoardLastReply(listener);
    const reply = { id: "a1", html: "<p>x</p>", endTurn: true };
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

  it("層へは id・見出し・HTML を送る。見出しは途中かどうかで替わり、無ければ空の HTML", () => {
    expect(
      boardLastReplyMessage({ id: "a1", html: "<p>x</p>", endTurn: true })
    ).toEqual({
      type: "ark:diagram-last-reply",
      id: "a1",
      label: "Claudeの最後の返答",
      html: "<p>x</p>",
    });
    expect(
      boardLastReplyMessage({ id: "a2", html: "<p>y</p>", endTurn: false })
        .label
    ).toBe("Claudeの返答 (作業の途中)");
    expect(boardLastReplyMessage(null)).toMatchObject({ id: "", html: "" });
  });
});
