// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DIAGRAM_REPLY_LAYER_MARKER,
  injectDiagramReplyLayer,
  REPLY_LAYER,
} from "./diagram-reply-layer.js";

const source = REPLY_LAYER.slice(
  REPLY_LAYER.indexOf(">") + 1,
  REPLY_LAYER.lastIndexOf("</script>")
);

let sent: unknown[];
let toLayer: ((event: MessageEvent) => void) | null = null;

/** 層を1回だけ走らせ、port を渡す (window のリスナーはテストをまたいで残るため) */
let started = false;
function start() {
  if (started) return;
  started = true;
  // biome-ignore lint/security/noGlobalEval: 注入するスクリプトをそのまま走らせる
  (0, eval)(source);
  const port = {
    postMessage: (message: unknown) => sent.push(message),
    addEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
      toLayer = fn;
    },
    start: () => {},
  };
  const event = new MessageEvent("message", {
    data: { type: "ark:diagram-init" },
  });
  Object.defineProperty(event, "ports", { value: [port] });
  window.dispatchEvent(event);
}

function sendReply(id: string, html: string, label = "Claudeの最後の返答") {
  toLayer?.(
    new MessageEvent("message", {
      data: { type: "ark:diagram-last-reply", id, label, html },
    })
  );
}

function shadowOf(el: Element): ShadowRoot | null {
  return el.querySelector("[data-ark-last-reply-body]")?.shadowRoot ?? null;
}

beforeEach(() => {
  sent = [];
  start();
});

afterEach(() => {
  sendReply("", "");
  document.body.innerHTML = "";
});

describe("ボードの最後の返答", () => {
  it("data-ark-last-reply の要素に、見出しと返答を高さの上限付きの枠で描く", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    sendReply("a1", "<p><strong>結論</strong>です</p>");
    const root = shadowOf(
      document.querySelector("[data-ark-last-reply]") as Element
    );
    expect(root?.querySelector(".label")?.textContent).toBe(
      "Claudeの最後の返答"
    );
    expect(root?.querySelector(".box strong")?.textContent).toBe("結論");
    // 高さの上限とスクロールは層の style が持つ
    expect(root?.querySelector("style")?.textContent).toContain(
      "max-height:40vh;overflow:auto"
    );
  });

  it("返答が替わったら描き直し、重ねない。空の HTML なら消す", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    const target = document.querySelector("[data-ark-last-reply]") as Element;
    sendReply("a1", "<p>一つ目</p>");
    sendReply("a2", "<p>二つ目</p>", "Claudeの返答 (作業の途中)");
    expect(target.querySelectorAll("[data-ark-last-reply-body]")).toHaveLength(
      1
    );
    expect(shadowOf(target)?.querySelector(".box")?.textContent).toBe("二つ目");
    expect(shadowOf(target)?.querySelector(".label")?.textContent).toBe(
      "Claudeの返答 (作業の途中)"
    );
    // 返答の枠も、見出しと同じ名前の region にする
    const box = shadowOf(target)?.querySelector(".box");
    expect(box?.getAttribute("role")).toBe("region");
    expect(box?.getAttribute("aria-label")).toBe("Claudeの返答 (作業の途中)");
    sendReply("", "");
    expect(target.querySelector("[data-ark-last-reply-body]")).toBeNull();
  });

  it("同じ返答が届き直しても描き直さない (読んでいた位置を保つ)", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    sendReply("a1", "<p>x</p>");
    const host = document.querySelector("[data-ark-last-reply-body]");
    sendReply("a1", "<p>x</p>");
    expect(host?.isConnected).toBe(true);
  });

  it("目印の要素が無ければ何も足さない", () => {
    document.body.innerHTML = "<p>地図</p>";
    sendReply("a1", "<p>x</p>");
    expect(document.querySelector("[data-ark-last-reply-body]")).toBeNull();
  });

  it("返答の中のリンクは遷移させず、親へ開く知らせを送る", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    sendReply("a1", '<p><a href="src/app.ts">app</a></p>');
    const link = shadowOf(
      document.querySelector("[data-ark-last-reply]") as Element
    )?.querySelector("a");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link?.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(sent).toEqual([
      { type: "ark:diagram-open-link", href: "src/app.ts" },
    ]);
  });

  it("本文を選んでいる最中のクリックでは、遷移を止めるだけで開かない", () => {
    document.body.innerHTML =
      "<div data-ark-last-reply></div><p id='t'>選ぶ文</p>";
    sendReply("a1", '<p><a href="src/app.ts">app</a></p>');
    const range = document.createRange();
    range.selectNodeContents(document.getElementById("t") as Node);
    window.getSelection()?.addRange(range);
    const link = shadowOf(
      document.querySelector("[data-ark-last-reply]") as Element
    )?.querySelector("a");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    link?.dispatchEvent(event);
    window.getSelection()?.removeAllRanges();
    expect(event.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  it("図のスクリプトが目印の中身を空にしたら、描き直す", async () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    sendReply("a1", "<p>x</p>");
    const target = document.querySelector("[data-ark-last-reply]") as Element;
    target.innerHTML = "";
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(shadowOf(target)).not.toBeNull();
  });

  it("中クリックでも親へ開く知らせを送る", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    sendReply("a1", '<p><a href="https://example.com">x</a></p>');
    const link = shadowOf(
      document.querySelector("[data-ark-last-reply]") as Element
    )?.querySelector("a");
    link?.dispatchEvent(
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 })
    );
    expect(sent).toEqual([
      { type: "ark:diagram-open-link", href: "https://example.com" },
    ]);
  });

  it("図のスクリプトが目印の要素を差し替えたら、描き直す", async () => {
    document.body.innerHTML =
      "<section><div data-ark-last-reply></div></section>";
    sendReply("a1", "<p>x</p>");
    const section = document.querySelector("section") as HTMLElement;
    section.innerHTML = "<div data-ark-last-reply></div>";
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(
      shadowOf(section.querySelector("[data-ark-last-reply]") as Element)
    ).not.toBeNull();
  });

  it("形の合わない知らせは無視する", () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    toLayer?.(
      new MessageEvent("message", {
        data: { type: "ark:diagram-last-reply", id: "a1", html: 1 },
      })
    );
    expect(document.querySelector("[data-ark-last-reply-body]")).toBeNull();
  });
});

describe("injectDiagramReplyLayer", () => {
  it("</body> の直前へ1回だけ注入する", () => {
    const once = injectDiagramReplyLayer("<html><body><p>x</p></body></html>");
    expect(once).toContain(`id="${DIAGRAM_REPLY_LAYER_MARKER}"`);
    expect(once.indexOf(DIAGRAM_REPLY_LAYER_MARKER)).toBeLessThan(
      once.indexOf("</body>")
    );
    expect(injectDiagramReplyLayer(once)).toBe(once);
  });
});
