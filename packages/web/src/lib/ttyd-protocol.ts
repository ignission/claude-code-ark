/**
 * ttyd の WebSocket プロトコル (ttyd 1.7.x) を直接話すための符号化と復号。
 *
 * ttyd の HTML (xterm.js) を使わず、ブラウザ側の端末 (ghostty-web) から ttyd の
 * `/ws` に直接つなぐために使う。サーバー側の ttyd はそのまま使う。
 *
 * ## プロトコル
 *
 * - 接続: `<base-path>/ws` に、サブプロトコル `tty` で WebSocket を張る
 * - 最初の 1 通: `{"AuthToken":"","columns":N,"rows":M}` の JSON (先頭は `{`)。
 *   これを受けて ttyd がコマンド (`tmux attach-session`) を起動する。
 *   Ark は ttyd に `-c` (Basic 認証) を付けないので AuthToken は空でよい
 * - 以降はすべてバイナリで、先頭 1 バイトが種別
 *   - クライアント → サーバー: `0` 入力 / `1` リサイズ (JSON) / `2` 一時停止 / `3` 再開
 *   - サーバー → クライアント: `0` 端末出力 / `1` ウィンドウタイトル / `2` 設定 (JSON)
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const CLIENT_INPUT = "0".charCodeAt(0);
const CLIENT_RESIZE = "1";

const SERVER_OUTPUT = "0".charCodeAt(0);
const SERVER_TITLE = "1".charCodeAt(0);
const SERVER_PREFERENCES = "2".charCodeAt(0);

/** WebSocket のサブプロトコル。ttyd はこれが無い接続を拒む */
export const TTYD_SUBPROTOCOL = "tty";

/** 接続直後に送る最初の 1 通 */
export function encodeTtydHandshake(
  columns: number,
  rows: number
): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(JSON.stringify({ AuthToken: "", columns, rows }));
}

/** 端末への入力 (キー、貼り付け) */
export function encodeTtydInput(data: string): Uint8Array<ArrayBuffer> {
  const body = textEncoder.encode(data);
  const payload = new Uint8Array(body.length + 1);
  payload[0] = CLIENT_INPUT;
  payload.set(body, 1);
  return payload;
}

/** 端末の大きさが変わったとき */
export function encodeTtydResize(
  columns: number,
  rows: number
): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(CLIENT_RESIZE + JSON.stringify({ columns, rows }));
}

export type TtydServerMessage =
  | { type: "output"; data: Uint8Array }
  | { type: "title"; title: string }
  | { type: "preferences" }
  | { type: "unknown" };

/** サーバーから届いた 1 通を読む */
export function decodeTtydMessage(raw: ArrayBuffer): TtydServerMessage {
  const bytes = new Uint8Array(raw);
  if (bytes.length === 0) return { type: "unknown" };
  const body = bytes.subarray(1);
  switch (bytes[0]) {
    case SERVER_OUTPUT:
      return { type: "output", data: body };
    case SERVER_TITLE:
      return { type: "title", title: textDecoder.decode(body) };
    case SERVER_PREFERENCES:
      // ttyd の `-t` (フォントと色) が入っている。Ark はクライアント側で同じ値を
      // 直接渡しているので読まない
      return { type: "preferences" };
    default:
      return { type: "unknown" };
  }
}

/**
 * ttyd の WebSocket の URL。Ark のサーバーが `/ttyd/<id>/ws` を ttyd へ中継する。
 * トンネル経由のアクセスでは、ページの URL の token を付ける (サーバーの upgrade で検証される)
 */
export function buildTtydWebSocketUrl(
  location: Pick<Location, "protocol" | "host">,
  sessionId: string,
  token: string | null
): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const base = `${scheme}//${location.host}/ttyd/${encodeURIComponent(sessionId)}/ws`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/** 再接続までの待ち時間の上限 (ms) */
export const TTYD_RECONNECT_MAX_DELAY_MS = 10_000;

/**
 * 何回目の再接続か (0 始まり) から、待ち時間を決める。
 * 0.5 秒から倍にしていき、上限で止める
 */
export function ttydReconnectDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.max(0, attempt), TTYD_RECONNECT_MAX_DELAY_MS);
}
