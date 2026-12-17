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

/**
 * 列 x の文字が占める最後の列。全角文字 (幅 2) は右隣の列も占める。
 * 空のセルの幅は当てにしない (幅 2 かどうかだけを見る)
 */
function lastColumnOf(line: LineLike, x: number): number {
  return line.getCell(x)?.getWidth() === 2 ? x + 1 : x;
}

/** 行の右端の列に文字があるか (あれば、次の行へ折り返して続いているかもしれない) */
export function endsAtRightEdge(line: LineLike): boolean {
  const last = line.length - 1;
  if (last < 0) return false;
  if ((line.getCell(last)?.getChars() ?? "").trim() !== "") return true;
  // 右端の列が全角文字の 2 セル目
  return last > 0 && lastColumnOf(line, last - 1) === last;
}

/**
 * リンクの範囲が、折り返しをまたいでいるかもしれないか。
 *
 * 折り返した長いパスは、表示行ごとに見ると手前だけで別の有効なパスに見えることがある
 * (`a/foo.ts` + `x` → `a/foo.ts`)。そのまま開くと別のファイルを開くので、行の右端に
 * 届く範囲と、右端まで文字のある行に続いて左端から始まる範囲はリンクにしない。
 * ghostty-web はスクロールバックの行の折り返しを持たず、tmux は自分で画面を描くので、
 * 端末の折り返しの印 (`isWrapped`) には頼らない
 */
export function mayCrossLineWrap(
  range: { startX: number; endX: number },
  line: LineLike,
  previousLine: LineLike | undefined
): boolean {
  if (lastColumnOf(line, range.endX) >= line.length - 1) return true;
  return (
    range.startX === 0 &&
    previousLine !== undefined &&
    endsAtRightEdge(previousLine)
  );
}
