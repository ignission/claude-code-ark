// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DIAGRAM_TODO_LAYER_MARKER,
  injectDiagramTodoLayer,
  TODO_LAYER,
} from "./diagram-todo-layer.js";

const source = TODO_LAYER.slice(
  TODO_LAYER.indexOf(">") + 1,
  TODO_LAYER.lastIndexOf("</script>")
);

let sent: Array<{ type: string; id: string; action: string }>;
let toLayer: ((event: MessageEvent) => void) | null = null;

/** 層を1回だけ走らせ、port を渡す (window のリスナーはテストをまたいで残るため) */
let started = false;
function start() {
  if (started) return;
  started = true;
  // biome-ignore lint/security/noGlobalEval: 注入するスクリプトをそのまま走らせる
  (0, eval)(source);
  const port = {
    postMessage: (message: unknown) =>
      sent.push(message as (typeof sent)[number]),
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

function sendState(items: unknown[]) {
  toLayer?.(
    new MessageEvent("message", {
      data: { type: "ark:diagram-todos", trayTitle: "TODO", items },
    })
  );
}

const done = { action: "done", label: "完了", tone: "done" };
const here = { action: "here", label: "話す", tone: "plain" };

/** 要素に付いたボタン (行頭のチェック、末尾の操作の順) */
function barButtons(el: Element): HTMLButtonElement[] {
  return [...el.querySelectorAll("[data-ark-todo-bar]")].flatMap(host =>
    host.shadowRoot ? [...host.shadowRoot.querySelectorAll("button")] : []
  );
}

const labels = (el: Element) =>
  barButtons(el).map(b => b.getAttribute("aria-label"));

function tray(): ShadowRoot | null {
  return document.querySelector("ark-todo-tray")?.shadowRoot ?? null;
}

beforeEach(() => {
  sent = [];
  start();
});

afterEach(() => {
  sendState([]);
  document.body.innerHTML = "";
});

describe("ボードのTODO", () => {
  it("描かれたTODOにボタンを付け、押すと id と action を親へ送る", () => {
    document.body.innerHTML = '<li data-ark-todo="a">地図の枝</li>';
    sendState([
      { id: "a", text: "地図の枝", done: false, buttons: [here, done] },
    ]);
    const li = document.querySelector("li") as Element;
    // 完了は行頭のチェック、ほかの操作は文の後ろ
    expect(li.firstElementChild?.hasAttribute("data-ark-todo-bar")).toBe(true);
    expect(labels(li)).toEqual(["完了", "話す"]);
    barButtons(li)[0]?.click();
    expect(sent).toEqual([
      { type: "ark:diagram-todo-action", id: "a", action: "done" },
    ]);
  });

  it("図の中のボタンは行の文字色を受け継ぎ、明るい図でも暗い図でも読める", () => {
    document.body.innerHTML =
      '<li data-ark-todo="a" style="color: rgb(230, 237, 243)">地図の枝</li>';
    sendState([
      { id: "a", text: "地図の枝", done: false, buttons: [done, here] },
    ]);
    const li = document.querySelector("li") as Element;
    const hosts = li.querySelectorAll<HTMLElement>("[data-ark-todo-bar]");
    for (const h of hosts) {
      expect(h.getAttribute("style")).toContain("color:inherit");
    }
    for (const b of barButtons(li)) {
      expect(b.getAttribute("style")).toContain("color:inherit");
      expect(b.getAttribute("style")).not.toMatch(/#[0-9a-f]{3,6}/i);
    }
  });

  it("状態が届き直してもボタンを重ねず、完了の印を付け替える", () => {
    document.body.innerHTML = '<li data-ark-todo="a">地図の枝</li>';
    sendState([{ id: "a", text: "x", done: false, buttons: [done] }]);
    sendState([
      {
        id: "a",
        text: "x",
        done: true,
        buttons: [{ action: "undone", label: "戻す", tone: "plain" }],
      },
    ]);
    const li = document.querySelector("li") as Element;
    expect(li.querySelectorAll("[data-ark-todo-bar]")).toHaveLength(2);
    expect(labels(li)).toEqual(["戻す"]);
    expect(li.hasAttribute("data-ark-todo-done")).toBe(true);
    sendState([{ id: "a", text: "x", done: false, buttons: [done] }]);
    expect(li.hasAttribute("data-ark-todo-done")).toBe(false);
  });

  it("状態に無い id の要素 (消したTODO) は、ボタンを付けずに隠す", () => {
    document.body.innerHTML = '<li data-ark-todo="zzz">古い枝</li>';
    sendState([{ id: "a", text: "x", done: false, buttons: [done] }]);
    const li = document.querySelector("li") as Element;
    expect(barButtons(li)).toHaveLength(0);
    expect(li.hasAttribute("data-ark-todo-gone")).toBe(true);
    // 同じ id のTODOが状態に戻れば、また見せる
    sendState([{ id: "zzz", text: "x", done: false, buttons: [done] }]);
    expect(li.hasAttribute("data-ark-todo-gone")).toBe(false);
  });

  it("消すは末尾の × で、押すと remove を送る", () => {
    document.body.innerHTML = '<li data-ark-todo="a">x</li>';
    const remove = { action: "remove", label: "消す", tone: "plain" };
    sendState([{ id: "a", text: "x", done: false, buttons: [done, remove] }]);
    const button = barButtons(document.querySelector("li") as Element)[1];
    expect(button?.textContent).toBe("×");
    button?.click();
    expect(sent).toEqual([
      { type: "ark:diagram-todo-action", id: "a", action: "remove" },
    ]);
  });

  it("図に無い未完了のTODOは左下の一覧に出し、開くとボタンを並べる", () => {
    document.body.innerHTML = "<p>地図</p>";
    sendState([
      { id: "a", text: "載っていない", done: false, buttons: [done] },
      { id: "b", text: "完了ずみ", done: true, buttons: [] },
    ]);
    const root = tray();
    expect(root?.querySelector("[data-key=tray]")?.textContent).toBe(
      "TODO (1)"
    );
    expect(root?.querySelector("[data-ark-tray-todo]")).toBeNull();
    root?.querySelector<HTMLButtonElement>("[data-key=tray]")?.click();
    const row = tray()?.querySelector('[data-ark-tray-todo="a"]');
    expect(row?.textContent).toContain("載っていない");
    row?.querySelector("button")?.click();
    expect(sent).toEqual([
      { type: "ark:diagram-todo-action", id: "a", action: "done" },
    ]);
  });

  it("すべて図に描かれていれば一覧を出さない", () => {
    document.body.innerHTML = '<li data-ark-todo="a">x</li>';
    sendState([{ id: "a", text: "x", done: false, buttons: [done] }]);
    expect(document.querySelector("ark-todo-tray")).toBeNull();
  });

  it("継承プロパティの名前の id を、TODOとして扱わない", () => {
    document.body.innerHTML =
      '<li data-ark-todo="constructor">x</li><li data-ark-todo="a">y</li>';
    sendState([{ id: "a", text: "y", done: false, buttons: [done] }]);
    const items = document.querySelectorAll("li");
    expect(barButtons(items[0] as Element)).toHaveLength(0);
    expect(items[0]?.hasAttribute("data-ark-todo-gone")).toBe(true);
    expect(barButtons(items[1] as Element)).toHaveLength(1);
  });

  it("SVG の要素に付けたTODOは、ボタンを左下の一覧に出す", () => {
    document.body.innerHTML = '<svg><text data-ark-todo="a">枝</text></svg>';
    sendState([{ id: "a", text: "枝", done: false, buttons: [done] }]);
    expect(document.querySelector("text [data-ark-todo-bar]")).toBeNull();
    expect(tray()?.querySelector("[data-key=tray]")?.textContent).toBe(
      "TODO (1)"
    );
  });

  it("図のスクリプトが要素を差し替えたら、ボタンを付け直す", async () => {
    document.body.innerHTML = '<ul><li data-ark-todo="a">x</li></ul>';
    sendState([{ id: "a", text: "x", done: false, buttons: [done] }]);
    const list = document.querySelector("ul") as HTMLUListElement;
    list.innerHTML = '<li data-ark-todo="a">x (描き直し)</li>';
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(barButtons(list.querySelector("li") as Element)).toHaveLength(1);
  });

  it("形の合わない状態は無視する", () => {
    document.body.innerHTML = '<li data-ark-todo="a">x</li>';
    sendState([{ id: "a", text: 1, buttons: [done] }]);
    expect(document.querySelector("[data-ark-todo-bar]")).toBeNull();
  });
});

describe("injectDiagramTodoLayer", () => {
  it("</body> の直前へ1回だけ注入する", () => {
    const once = injectDiagramTodoLayer("<html><body><p>x</p></body></html>");
    expect(once).toContain(`id="${DIAGRAM_TODO_LAYER_MARKER}"`);
    expect(once.indexOf(DIAGRAM_TODO_LAYER_MARKER)).toBeLessThan(
      once.indexOf("</body>")
    );
    expect(injectDiagramTodoLayer(once)).toBe(once);
  });
});
