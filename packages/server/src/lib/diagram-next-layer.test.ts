// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DIAGRAM_NEXT_LAYER_MARKER,
  injectDiagramNextLayer,
  NEXT_LAYER,
} from "./diagram-next-layer.js";

const source = NEXT_LAYER.slice(
  NEXT_LAYER.indexOf(">") + 1,
  NEXT_LAYER.lastIndexOf("</script>")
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

function sendState(toolUseId: string, items: unknown[]) {
  toLayer?.(
    new MessageEvent("message", {
      data: { type: "ark:diagram-next", toolUseId, items },
    })
  );
}

function buttons(el: Element): HTMLButtonElement[] {
  const host = el.querySelector("[data-ark-next-bar]");
  return host?.shadowRoot
    ? [...host.shadowRoot.querySelectorAll("button")]
    : [];
}

beforeEach(() => {
  sent = [];
  start();
});

afterEach(() => {
  sendState("", []);
  document.body.innerHTML = "";
});

describe("ボードの次の一手", () => {
  it("data-ark-next の要素にボタンを並べ、押すと toolUseId と番号を送る", () => {
    document.body.innerHTML = "<div data-ark-next></div>";
    sendState("t1", [
      { label: "PRを作る", reason: "実装が終わった" },
      { label: "テスト", reason: null },
    ]);
    const target = document.querySelector("[data-ark-next]") as Element;
    const list = buttons(target);
    expect(list.map(b => b.textContent)).toEqual([
      "↳ PRを作る実装が終わった",
      "↳ テスト",
    ]);
    list[1]?.click();
    expect(sent).toEqual([
      { type: "ark:diagram-next-pick", toolUseId: "t1", index: 1 },
    ]);
  });

  it("空の一覧が届いたらボタンを消し、届き直しても重ねない", () => {
    document.body.innerHTML = "<div data-ark-next></div>";
    const target = document.querySelector("[data-ark-next]") as Element;
    sendState("t1", [{ label: "a", reason: null }]);
    sendState("t2", [{ label: "b", reason: null }]);
    expect(target.querySelectorAll("[data-ark-next-bar]")).toHaveLength(1);
    expect(buttons(target).map(b => b.textContent)).toEqual(["↳ b"]);
    sendState("t2", []);
    expect(target.querySelector("[data-ark-next-bar]")).toBeNull();
  });

  it("目印の要素が無ければ何も足さない", () => {
    document.body.innerHTML = "<p>地図</p>";
    sendState("t1", [{ label: "a", reason: null }]);
    expect(document.querySelector("[data-ark-next-bar]")).toBeNull();
  });

  it("図のスクリプトが目印の要素を差し替えたら、ボタンを付け直す", async () => {
    document.body.innerHTML = "<section><div data-ark-next></div></section>";
    sendState("t1", [{ label: "a", reason: null }]);
    const section = document.querySelector("section") as HTMLElement;
    section.innerHTML = "<div data-ark-next></div>";
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(
      buttons(section.querySelector("[data-ark-next]") as Element)
    ).toHaveLength(1);
  });

  it("形の合わない状態は無視する", () => {
    document.body.innerHTML = "<div data-ark-next></div>";
    sendState("t1", [{ label: 1 }]);
    expect(document.querySelector("[data-ark-next-bar]")).toBeNull();
  });
});

describe("injectDiagramNextLayer", () => {
  it("</body> の直前へ1回だけ注入する", () => {
    const once = injectDiagramNextLayer("<html><body><p>x</p></body></html>");
    expect(once).toContain(`id="${DIAGRAM_NEXT_LAYER_MARKER}"`);
    expect(once.indexOf(DIAGRAM_NEXT_LAYER_MARKER)).toBeLessThan(
      once.indexOf("</body>")
    );
    expect(injectDiagramNextLayer(once)).toBe(once);
  });
});
