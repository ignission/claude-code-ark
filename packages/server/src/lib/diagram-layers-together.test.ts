// @vitest-environment jsdom

/**
 * TODO の層と次の一手の層と最後の返答の層を、同じ図で一緒に動かす。どちらも図の書き換えを見張るので、
 * 互いの書き換えに反応すると作り直し合いが止まらず、ボタンが押せなくなる。
 */

import { describe, expect, it } from "vitest";
import { NEXT_LAYER } from "./diagram-next-layer.js";
import { REPLY_LAYER } from "./diagram-reply-layer.js";
import { TODO_LAYER } from "./diagram-todo-layer.js";

const body = (layer: string) =>
  layer.slice(layer.indexOf(">") + 1, layer.lastIndexOf("</script>"));

const sent: unknown[] = [];
const listeners: Array<(event: MessageEvent) => void> = [];

function start() {
  // biome-ignore lint/security/noGlobalEval: 注入するスクリプトをそのまま走らせる
  (0, eval)(body(TODO_LAYER));
  // biome-ignore lint/security/noGlobalEval: 同上
  (0, eval)(body(NEXT_LAYER));
  // biome-ignore lint/security/noGlobalEval: 同上
  (0, eval)(body(REPLY_LAYER));
  const port = {
    postMessage: (message: unknown) => sent.push(message),
    addEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
      listeners.push(fn);
    },
    start: () => {},
  };
  const event = new MessageEvent("message", {
    data: { type: "ark:diagram-init" },
  });
  Object.defineProperty(event, "ports", { value: [port] });
  window.dispatchEvent(event);
}

function send(data: unknown) {
  for (const fn of listeners) fn(new MessageEvent("message", { data }));
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("TODOの層と次の一手の層を一緒に動かす", () => {
  it("互いの書き換えでボタンを作り直し合わず、押せる", async () => {
    document.body.innerHTML =
      '<div data-ark-last-reply></div><div data-ark-next></div><ul><li data-ark-todo="a">枝</li></ul>';
    start();
    send({
      type: "ark:diagram-todos",
      trayTitle: "TODO",
      items: [
        {
          id: "a",
          text: "枝",
          done: false,
          buttons: [{ action: "done", label: "完了", tone: "done" }],
        },
      ],
    });
    send({
      type: "ark:diagram-next",
      toolUseId: "t1",
      items: [{ label: "次へ", reason: null }],
    });
    send({
      type: "ark:diagram-last-reply",
      id: "r1",
      label: "Claudeの最後の返答",
      html: "<p>返答</p>",
    });
    const host = document.querySelector("[data-ark-next-bar]");
    const replyHost = document.querySelector("[data-ark-last-reply-body]");
    const button = host?.shadowRoot?.querySelector("button");
    const todoHost = document.querySelector("li [data-ark-todo-bar]");
    await wait(30);
    // 作り直されていなければ、同じ要素のまま図に残っている
    expect(button?.isConnected).toBe(true);
    expect(todoHost?.isConnected).toBe(true);
    expect(replyHost?.isConnected).toBe(true);
    button?.click();
    expect(sent).toContainEqual({
      type: "ark:diagram-next-pick",
      toolUseId: "t1",
      index: 0,
    });
  });
});
