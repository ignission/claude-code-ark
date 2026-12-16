/**
 * 端末の 1 行を、文字列と「文字列の位置 → 列」の対応にする。
 *
 * ghostty-web の `translateToString` は、空のセル (カーソル移動で飛ばしたところ) を
 * 詰め、全角文字の 2 セル目も詰める。そのままだとリンクの範囲 (列) が文字列の位置と
 * ずれ、空白で区切られていた語がつながる。ここでは空のセルを空白にし、各文字が
 * 始まる列を覚えておく
 */

interface CellLike {
  getChars(): string;
  getWidth(): number;
}

interface LineLike {
  readonly length: number;
  getCell(x: number): CellLike | undefined;
}

export interface TerminalLineText {
  text: string;
  /** `text` の各位置 (UTF-16) が始まる列 */
  columns: number[];
}

export function readTerminalLine(line: LineLike): TerminalLineText {
  let text = "";
  const columns: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell) continue;
    // 幅 0 は全角文字の 2 セル目 (前のセルの文字が占めている)
    if (cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    text += chars;
    for (let i = 0; i < chars.length; i++) columns.push(x);
  }
  return { text, columns };
}

/** 文字列の範囲 [start, end) を、セルの範囲 (両端を含む列) に直す */
export function toCellRange(
  lineText: TerminalLineText,
  start: number,
  end: number
): { startX: number; endX: number } {
  return {
    startX: lineText.columns[start] ?? start,
    endX: lineText.columns[end - 1] ?? end - 1,
  };
}
