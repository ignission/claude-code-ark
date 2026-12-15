import { describe, expect, it } from "vitest";
import {
  CONVERSATION_MAP_REL_PATH,
  isConversationMapFresh,
} from "./useConversationMap";

const map = (mtimeMs?: number) => ({
  relPath: CONVERSATION_MAP_REL_PATH,
  displayName: "会話の地図",
  tracked: false,
  mtimeMs,
});

describe("isConversationMapFresh", () => {
  it("会話の最初の行より後に書かれた地図だけを、いまの会話のものとみなす", () => {
    expect(isConversationMapFresh([map(2000)], 1000)).toBe(true);
    expect(isConversationMapFresh([map(1000)], 1000)).toBe(true);
    // /clear のあとや次の会話に残った、前の会話の地図
    expect(isConversationMapFresh([map(500)], 1000)).toBe(false);
  });

  it("地図が無い、時刻が読めない、会話の始まりが分からないときは出さない", () => {
    expect(isConversationMapFresh([], 1000)).toBe(false);
    expect(isConversationMapFresh([map(undefined)], 1000)).toBe(false);
    expect(isConversationMapFresh([map(2000)], null)).toBe(false);
  });

  it("ほかの図は地図とみなさない", () => {
    const other = {
      ...map(2000),
      relPath: ".claude/diagrams/other.diagram.html",
    };
    expect(isConversationMapFresh([other], 1000)).toBe(false);
  });
});
