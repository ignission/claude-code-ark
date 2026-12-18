import { describe, expect, it } from "vitest";
import type { JsonlParsedEvent } from "./jsonl-event-parser";
import { lastReplyOf, nextLastReply, sameLastReply } from "./last-reply";

const user = (id: string, text: string): JsonlParsedEvent => ({
  id,
  kind: "user-input",
  text,
});
const reply = (
  id: string,
  text: string,
  extra: { endTurn?: boolean; isSidechain?: boolean } = {}
): JsonlParsedEvent => ({ id, kind: "assistant-text", text, ...extra });
const tool = (id: string): JsonlParsedEvent => ({
  id,
  kind: "tool-call",
  tool: "Read",
  input: {},
  status: "done",
  toolUseId: `tu-${id}`,
});

describe("lastReplyOf", () => {
  it("主系列の最新のアシスタントの文を返す", () => {
    expect(
      lastReplyOf([
        user("u1", "質問1"),
        reply("a1", "答え1", { endTurn: true }),
        user("u2", "質問2"),
        reply("a2", "答え2", { endTurn: true }),
      ])
    ).toEqual({ id: "a2", text: "答え2", endTurn: true });
  });

  it("作業の途中の文 (後ろにツール呼び出しが続く) も、途中として返す", () => {
    expect(
      lastReplyOf([user("u1", "質問"), reply("a1", "読みます"), tool("t1")])
    ).toEqual({ id: "a1", text: "読みます", endTurn: false });
  });

  it("サブエージェントの文と、空白だけの文は飛ばす", () => {
    expect(
      lastReplyOf([
        reply("a1", "主の返答", { endTurn: true }),
        reply("s1", "サブの返答", { isSidechain: true }),
        reply("a2", "  \n"),
      ])
    ).toEqual({ id: "a1", text: "主の返答", endTurn: true });
  });

  it("ユーザーが次を送っても、新しい文が来るまでは前の返答を返す", () => {
    expect(
      lastReplyOf([reply("a1", "答え", { endTurn: true }), user("u2", "次")])
    ).toEqual({ id: "a1", text: "答え", endTurn: true });
  });

  it("返答が無ければ null", () => {
    expect(lastReplyOf([])).toBeNull();
    expect(lastReplyOf([user("u1", "質問"), tool("t1")])).toBeNull();
  });
});

describe("sameLastReply", () => {
  it("id・本文・endTurn が同じなら同じとみなす", () => {
    const a = { id: "a1", text: "x", endTurn: false };
    expect(sameLastReply(a, { ...a })).toBe(true);
    expect(sameLastReply(a, { ...a, endTurn: true })).toBe(false);
    expect(sameLastReply(a, { ...a, text: "y" })).toBe(false);
    expect(sameLastReply(null, null)).toBe(true);
    expect(sameLastReply(a, null)).toBe(false);
  });
});

describe("nextLastReply", () => {
  const a = { id: "a1", text: "x", endTurn: true };
  it("列に返答が無くなっても、前の返答を残す", () => {
    expect(nextLastReply(a, null)).toBe(a);
    expect(nextLastReply(null, null)).toBeNull();
  });
  it("同じ返答なら前の値を、違えば新しい値を返す", () => {
    expect(nextLastReply(a, { ...a })).toBe(a);
    const b = { id: "a2", text: "y", endTurn: false };
    expect(nextLastReply(a, b)).toBe(b);
  });
});
