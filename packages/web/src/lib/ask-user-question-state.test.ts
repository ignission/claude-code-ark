import { describe, expect, it } from "vitest";
import { parseAuqInput } from "./ask-user-question-state";

const FRUIT_INPUT = {
  questions: [
    {
      question: "どのフルーツ?",
      header: "フルーツ",
      multiSelect: false,
      options: [
        { label: "りんご", description: "赤い" },
        { label: "ばなな" },
        { label: "みかん" },
      ],
    },
  ],
};

describe("parseAuqInput", () => {
  it("正常な input を正規化する", () => {
    const qs = parseAuqInput(FRUIT_INPUT);
    expect(qs).toHaveLength(1);
    expect(qs?.[0].question).toBe("どのフルーツ?");
    expect(qs?.[0].multiSelect).toBe(false);
    expect(qs?.[0].options.map(o => o.label)).toEqual([
      "りんご",
      "ばなな",
      "みかん",
    ]);
  });

  it("questions が無い/空なら null", () => {
    expect(parseAuqInput({})).toBeNull();
    expect(parseAuqInput({ questions: [] })).toBeNull();
  });

  it("options の label が欠けていれば null", () => {
    expect(
      parseAuqInput({
        questions: [{ question: "q", options: [{ description: "x" }] }],
      })
    ).toBeNull();
  });
});
