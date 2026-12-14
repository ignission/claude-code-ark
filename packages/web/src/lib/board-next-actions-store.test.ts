import { describe, expect, it, vi } from "vitest";
import {
  boardNextActionsMessage,
  getBoardNextActions,
  readBoardNextPick,
  setBoardNextActions,
  subscribeBoardNextActions,
} from "./board-next-actions-store";

const actions = [
  { label: "PRを作る", prompt: "PRを作って", reason: "実装が終わった" },
  { label: "テスト", prompt: "テストを走らせて" },
];

describe("board-next-actions-store", () => {
  it("置いたものを読め、消すと通知して null に戻る", () => {
    const listener = vi.fn();
    const off = subscribeBoardNextActions(listener);
    setBoardNextActions("s1", { toolUseId: "t1", actions, pick: () => {} });
    expect(getBoardNextActions("s1")?.toolUseId).toBe("t1");
    setBoardNextActions("s1", null);
    expect(getBoardNextActions("s1")).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    // 無いものを消しても通知しない
    setBoardNextActions("s1", null);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });

  it("層へは文と理由だけを送り、無ければ空の一覧を送る", () => {
    expect(
      boardNextActionsMessage({ toolUseId: "t1", actions, pick: () => {} })
    ).toEqual({
      type: "ark:diagram-next",
      toolUseId: "t1",
      items: [
        { label: "PRを作る", reason: "実装が終わった" },
        { label: "テスト", reason: null },
      ],
    });
    expect(boardNextActionsMessage(null)).toEqual({
      type: "ark:diagram-next",
      toolUseId: "",
      items: [],
    });
  });

  it("いま出ている選択肢の番号だけを読む", () => {
    const value = { toolUseId: "t1", actions, pick: () => {} };
    const pick = (data: unknown) => readBoardNextPick(data, value);
    expect(
      pick({ type: "ark:diagram-next-pick", toolUseId: "t1", index: 1 })
    ).toBe(actions[1]);
    expect(
      pick({ type: "ark:diagram-next-pick", toolUseId: "old", index: 0 })
    ).toBeNull();
    expect(
      pick({ type: "ark:diagram-next-pick", toolUseId: "t1", index: 5 })
    ).toBeNull();
    expect(
      pick({ type: "ark:diagram-next-pick", toolUseId: "t1", index: "0" })
    ).toBeNull();
    expect(
      readBoardNextPick(
        { type: "ark:diagram-next-pick", toolUseId: "t1", index: 0 },
        null
      )
    ).toBeNull();
  });
});
