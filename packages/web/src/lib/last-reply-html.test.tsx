import { describe, expect, it } from "vitest";
import { lastReplyHtml } from "./last-reply-html";

describe("lastReplyHtml", () => {
  it("Markdown を HTML にする (GFM の表と打ち消し線を含む)", () => {
    const html = lastReplyHtml(
      "**結論**です\n\n- 1つ目\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n~~古い~~"
    );
    expect(html).toContain("<strong>結論</strong>");
    expect(html).toContain("<li>1つ目</li>");
    expect(html).toContain("<table>");
    expect(html).toContain("<del>古い</del>");
  });

  it("生の HTML は文字として出し、スクリプトを通さない", () => {
    const html = lastReplyHtml(
      '<script>alert(1)</script><img src=x onerror="y">'
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
  });

  it("画像は描かず alt の文字にする", () => {
    const html = lastReplyHtml("![図](https://example.com/a.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain("[図]");
  });

  it("リンクは http(s)・ページ内・相対パスだけを残し、ほかは href を空にする", () => {
    expect(lastReplyHtml("[a](https://example.com)")).toContain(
      'href="https://example.com"'
    );
    expect(lastReplyHtml("[a](src/app.ts#L3)")).toContain(
      'href="src/app.ts#L3"'
    );
    const bad = lastReplyHtml("[a](javascript:alert(1))");
    expect(bad).not.toContain("javascript:");
  });
});
