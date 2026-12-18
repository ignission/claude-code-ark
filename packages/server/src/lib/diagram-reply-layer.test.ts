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

const sent: Array<Record<string, unknown>> = [];
let toLayer: ((event: MessageEvent) => void) | null = null;

const frame = () => new Promise(resolve => setTimeout(resolve, 30));

/** 層を1回だけ走らせ、port を渡す (window のリスナーはテストをまたいで残るため) */
let started = false;
function start() {
  if (started) return;
  started = true;
  // biome-ignore lint/security/noGlobalEval: 注入するスクリプトをそのまま走らせる
  (0, eval)(source);
  const port = {
    postMessage: (message: Record<string, unknown>) => sent.push(message),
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

function sendSpace(height: unknown) {
  toLayer?.(
    new MessageEvent("message", {
      data: { type: "ark:diagram-last-reply-space", height },
    })
  );
}

const lastSlot = () =>
  sent.filter(m => m.type === "ark:diagram-last-reply-slot").at(-1);

// 層は同じ知らせを送り直さないので、送られたものはテストをまたいで持ち、最後のものを見る
beforeEach(() => {
  start();
});

afterEach(async () => {
  sendSpace(0);
  document.body.innerHTML = "";
  await frame();
});

describe("ボードの最後の返答の層", () => {
  it("目印の位置と表示領域の高さを知らせる。本文は受け取らず、図の中に返答の文字を入れない", async () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    await frame();
    expect(lastSlot()).toMatchObject({
      type: "ark:diagram-last-reply-slot",
      present: true,
      viewportHeight: window.innerHeight,
    });
    // 層へ送るのは高さだけ。本文を送られても目印の中身は空のまま
    toLayer?.(
      new MessageEvent("message", {
        data: { type: "ark:diagram-last-reply", html: "<p>秘密</p>" },
      })
    );
    await frame();
    expect(document.body.textContent).not.toContain("秘密");
  });

  it("親が知らせた高さだけ目印に場所を空け、0 で戻す", async () => {
    document.body.innerHTML = "<span data-ark-last-reply></span>";
    await frame();
    const mark = document.querySelector("[data-ark-last-reply]") as HTMLElement;
    // 高さの知らせより前に、幅を持てる形にする (幅が0だと親が重ねられず、高さも届かない)
    expect(mark.style.display).toBe("block");
    expect(mark.style.width).toBe("100%");
    sendSpace(120.4);
    expect(mark.style.height).toBe("120px");
    sendSpace(0);
    expect(mark.style.height).toBe("");
  });

  it("目印が無ければ present: false を知らせる。あとから置かれたら知らせ直す", async () => {
    document.body.innerHTML = "<p>地図</p>";
    await frame();
    expect(lastSlot()).toEqual({
      type: "ark:diagram-last-reply-slot",
      present: false,
    });
    document.body.insertAdjacentHTML(
      "beforeend",
      "<div data-ark-last-reply></div>"
    );
    await frame();
    expect(lastSlot()?.present).toBe(true);
  });

  it("SVG の要素の目印は使わない", async () => {
    document.body.innerHTML = '<svg><g data-ark-last-reply=""></g></svg>';
    await frame();
    expect(lastSlot()?.present).toBe(false);
  });

  it("形の合わない高さは無視する", async () => {
    document.body.innerHTML = "<div data-ark-last-reply></div>";
    await frame();
    const mark = document.querySelector("[data-ark-last-reply]") as HTMLElement;
    sendSpace("100");
    sendSpace(-5);
    sendSpace(Number.POSITIVE_INFINITY);
    expect(mark.style.height).toBe("");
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
