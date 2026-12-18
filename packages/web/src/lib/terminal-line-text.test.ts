import { describe, expect, it } from "vitest";
import {
  endsAtRightEdge,
  mayCrossLineWrap,
  readTerminalLine,
  toCellRange,
} from "./terminal-line-text";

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

describe("mayCrossLineWrap", () => {
  const cellsOf = (text: string) => [...text].map(c => (c === "_" ? null : c));

  it("行の右端に届く範囲は、次の行へ続いているかもしれない", () => {
    const line = lineOf(cellsOf("see a/foo.ts"));
    expect(mayCrossLineWrap({ startX: 4, endX: 11 }, line, undefined)).toBe(
      true
    );
  });

  it("右端まで空白か空のセルなら、続いていない", () => {
    const line = lineOf(cellsOf("see a/foo.ts _ "));
    expect(mayCrossLineWrap({ startX: 4, endX: 11 }, line, undefined)).toBe(
      false
    );
  });

  it("右端まで文字のある行に続いて左端から始まる範囲は、前の行から続いているかもしれない", () => {
    const line = lineOf(cellsOf("x/bar.ts  "));
    const full = lineOf(cellsOf("aaaaaaaaaa"));
    const short = lineOf(cellsOf("aaaaa     "));
    expect(mayCrossLineWrap({ startX: 0, endX: 7 }, line, full)).toBe(true);
    expect(mayCrossLineWrap({ startX: 0, endX: 7 }, line, short)).toBe(false);
    expect(mayCrossLineWrap({ startX: 0, endX: 7 }, line, undefined)).toBe(
      false
    );
  });

  it("右端の列を全角文字が占めていれば、右端に届いている", () => {
    // 全角文字のセルは幅 2、その右隣は幅 0
    const wide = {
      length: 3,
      getCell: (x: number) => ({
        getChars: () => ["a", "あ", ""][x],
        getWidth: () => [1, 2, 0][x],
      }),
    };
    expect(endsAtRightEdge(wide)).toBe(true);
    expect(mayCrossLineWrap({ startX: 1, endX: 1 }, wide, undefined)).toBe(
      true
    );
    expect(endsAtRightEdge(lineOf(["a", " ", null]))).toBe(false);
  });
});
