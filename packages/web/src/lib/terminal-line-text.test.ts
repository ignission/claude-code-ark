import { describe, expect, it } from "vitest";
import { readTerminalLine, toCellRange } from "./terminal-line-text";

/** 文字の並びからセルの並びを作る。null は空のセル、"" は全角の 2 セル目 */
function lineOf(cells: Array<string | null>) {
  return {
    length: cells.length,
    getCell: (x: number) => {
      const c = cells[x];
      return {
        getChars: () => c ?? "",
        getWidth: () => (c === "" ? 0 : 1),
      };
    },
  };
}

describe("readTerminalLine", () => {
  it("空のセルを空白にし、語がつながらない", () => {
    expect(readTerminalLine(lineOf(["a", null, "b"])).text).toBe("a b");
  });

  it("全角文字のあとの位置を列に直す", () => {
    // "あ" が 0-1 列、"x/y.ts" が 2 列から
    const line = readTerminalLine(
      lineOf(["あ", "", "x", "/", "y", ".", "t", "s"])
    );
    expect(line.text).toBe("あx/y.ts");
    expect(toCellRange(line, 1, 7)).toEqual({ startX: 2, endX: 7 });
  });
});
