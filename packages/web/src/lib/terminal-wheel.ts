/**
 * ホイール (とモバイルのスワイプ) を、端末の中のアプリへのマウスの報告に変える。
 *
 * ## なぜ要るか
 *
 * ttyd の先は `tmux attach` で、tmux は `mouse on` で動かしている。tmux は代替画面に
 * 入り、マウスの報告 (mouse tracking) を求める。xterm.js はこのときホイールを
 * マウスの報告として送るので、tmux が自分の履歴をスクロールしていた。
 *
 * ghostty-web (0.4.0) はマウスの報告を送らず、代替画面のホイールを ↑ / ↓ キーに変える。
 * そのままだと Claude Code の入力欄の履歴が動く。そこで、端末がマウスの報告を
 * 求めている間は、ホイールを SGR 形式 (`ESC [ < 64/65 ; 列 ; 行 M`) の報告に変えて送る。
 * tmux は `mouse on` のとき SGR 形式 (1006) を求める
 */

/** 報告 1 回あたりの移動量 (px)。tmux は報告 1 回で数行スクロールするので、細かく送らない */
export const WHEEL_PIXELS_PER_REPORT = 50;

/**
 * モバイルのスワイプで、報告 1 回あたりの指の移動量 (px)。
 * ホイールと同じ 50px では報告が少なすぎ、スクロールが指についてこない
 */
export const SWIPE_PIXELS_PER_REPORT = 8;

/** SGR 形式のホイールの報告。列と行は 1 始まり */
export function encodeSgrWheel(
  direction: "up" | "down",
  column: number,
  row: number
): string {
  const button = direction === "up" ? 64 : 65;
  return `\x1b[<${button};${Math.max(1, column)};${Math.max(1, row)}M`;
}

/**
 * ホイールの移動量を溜め、報告の回数に直す。トラックパッドは小さな移動量を
 * 細かく送ってくるので、端数を次へ持ち越す
 */
export function createWheelAccumulator(
  pixelsPerReport = WHEEL_PIXELS_PER_REPORT
) {
  let pending = 0;
  return {
    /** 移動量 (px、下へが正) を足し、送る報告の向きと回数を返す */
    add(deltaY: number): { direction: "up" | "down"; count: number } | null {
      // 縦に動かないイベント (横だけのホイールやスワイプ) では、端数をそのまま持ち越す
      if (deltaY === 0) return null;
      // 向きが変わったら、前の向きの端数は捨てる
      if (pending !== 0 && Math.sign(pending) !== Math.sign(deltaY)) {
        pending = 0;
      }
      pending += deltaY;
      const count = Math.trunc(Math.abs(pending) / pixelsPerReport);
      if (count === 0) return null;
      const direction = pending > 0 ? "down" : "up";
      pending -= Math.sign(pending) * count * pixelsPerReport;
      return { direction, count };
    },
  };
}

/** WheelEvent の移動量を px に直す */
export function wheelDeltaPixels(
  event: Pick<WheelEvent, "deltaY" | "deltaMode">,
  lineHeight: number,
  rows: number
): number {
  if (event.deltaMode === 1) return event.deltaY * lineHeight;
  if (event.deltaMode === 2) return event.deltaY * lineHeight * rows;
  return event.deltaY;
}
