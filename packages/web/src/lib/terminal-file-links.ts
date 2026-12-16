/**
 * 端末の出力からファイルパスを見つけ、`ark:open-file` で開いてよいかを決める。
 * iframe 版 (`useTerminalLinkInjection.ts`) と ghostty-web 版 (`GhosttyTerminal.tsx`) の両方で使う
 */

/**
 * 端末出力由来のファイルパスを `ark:open-file` で送信して良いかを判定する。
 * サーバ側 2 系統のポリシーと整合させる (defense in depth):
 *
 * - 非HTML 絶対パス: `socket.on("file:read")` → `resolveSafePath` が
 *   `/tmp/` (macOS は realpath で `/private/tmp/`) 配下のみ許可
 * - HTML 絶対パス: `/api/html-file` → `validateHtmlPath` は worktree 制限なし
 *   (絶対パス + `..` なし + `.html/.htm` のみチェック)。クライアントも
 *   useViewerTabs.ts で HTML 絶対パスは iframe 描画にルーティングする
 * - 相対パスは許可 (サーバ側で worktree 配下に解決される)
 * - `..` を含むパス (パストラバーサル) は常に拒否
 */
export function isAllowedFilePath(filePath: string): boolean {
  if (filePath.includes("..")) return false;
  if (filePath.startsWith("/")) {
    if (filePath.startsWith("/tmp/") || filePath.startsWith("/private/tmp/")) {
      return true;
    }
    // HTML 絶対パスは /api/html-file 経由で iframe 表示するため許可
    return /\.html?$/i.test(filePath);
  }
  return true;
}

/**
 * ファイルパス (`file:<path>` か、`/` を含み拡張子で終わるもの) と、続く `:<行番号>`。
 * g フラグ付きなので、使うたびに作る
 */
export function createFileLinkRegex(): RegExp {
  return /(?:file:([a-zA-Z0-9_.\-/]+)|([a-zA-Z0-9_.\-/]+\/[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+))(?::(\d+))?/g;
}

/** URL の範囲。この中に見つかったパスはリンクにしない (URL のパス部分を誤って拾わない) */
const URL_PATTERN = /https?:\/\/[^\s<>"'()]+/g;

export interface TerminalFileLink {
  /** 行の中の開始位置 (0 始まり) */
  start: number;
  /** 行の中の終了位置 (含まない) */
  end: number;
  path: string;
  line: number | null;
}

/** 1 行の文字列から、開いてよいファイルパスを拾う */
export function findTerminalFileLinks(text: string): TerminalFileLink[] {
  const urlRanges = [...text.matchAll(URL_PATTERN)].map(m => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
  const inUrl = (index: number) =>
    urlRanges.some(r => index >= r.start && index < r.end);

  const links: TerminalFileLink[] = [];
  for (const m of text.matchAll(createFileLinkRegex())) {
    if (inUrl(m.index)) continue;
    const path = (m[1] || m[2])?.replace(/^\/{2,}/, "/");
    if (!path || !isAllowedFilePath(path)) continue;
    links.push({
      start: m.index,
      end: m.index + m[0].length,
      path,
      line: m[3] ? Number.parseInt(m[3], 10) : null,
    });
  }
  return links;
}
