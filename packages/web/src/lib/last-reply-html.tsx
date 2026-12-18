/**
 * 最後の返答の Markdown を、ボードの図の中の層 (server の diagram-reply-layer.ts) へ送る HTML にする。
 *
 * 層は図の iframe の中で HTML をそのまま描くので、ここで作るものに危ない中身を入れない。
 * - 生の HTML は通さない (react-markdown は rehype-raw 無しでは HTML を文字として出す)
 * - 画像は描かず、alt の文字に置き換える (チャットと同じ。外部の画像を読ませない)
 * - リンクは http / https、ページ内 (#)、スキームの無い相対パスだけを残す。相対パスは
 *   worktree のファイルとして、図のリンクと同じく親が開く。それ以外 (javascript: など) は空にする
 * チャットの描画 (SplitChatPane.tsx の AssistantTextCard) と違い、ファイルパスのボタンや
 * コードのコピー、Mermaid は持たない (図の中では React の部品が動かない)
 */

import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { m } from "./i18n";

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function urlTransform(url: string): string {
  if (/^(https?:|#)/i.test(url)) return url;
  if (!SCHEME_RE.test(url) && !url.startsWith("//")) return url;
  return "";
}

const COMPONENTS: Components = {
  img: ({ alt }) => <span>[{alt || m.chat.messages.image}]</span>,
};

export function lastReplyHtml(markdown: string): string {
  return renderToStaticMarkup(
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={urlTransform}
      components={COMPONENTS}
    >
      {markdown}
    </ReactMarkdown>
  );
}
