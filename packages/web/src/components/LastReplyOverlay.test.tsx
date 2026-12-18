// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LastReplyOverlay, lastReplyOverlayStyle } from "./LastReplyOverlay";

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));
  mounted.push({ root, container });
  return container;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe("LastReplyOverlay", () => {
  it("本文をチャットと同じ Markdown で描き、高さの上限を付け、描いた高さを知らせる", () => {
    const onHeightChange = vi.fn();
    const container = mount(
      <LastReplyOverlay
        reply={{ id: "a1", text: "**結論**です\n\n- 1つ目", endTurn: true }}
        sessionId="s1"
        maxHeight={240}
        onHeightChange={onHeightChange}
      />
    );
    const card = container.querySelector('[data-testid="last-reply"]');
    expect(card?.getAttribute("aria-label")).toBe("Claudeの最後の返答");
    expect(card?.querySelector("strong")?.textContent).toBe("結論");
    expect(card?.querySelector("li")?.textContent).toBe("1つ目");
    const body = container.querySelector<HTMLElement>(
      '[data-testid="last-reply-body"]'
    );
    expect(body?.style.maxHeight).toBe("240px");
    expect(body?.className).toContain("overflow-y-auto");
    expect(onHeightChange).toHaveBeenCalled();
  });

  it("作業の途中の文なら、見出しと枠の名前で途中と示す", () => {
    const container = mount(
      <LastReplyOverlay
        reply={{ id: "a2", text: "読みます", endTurn: false }}
        sessionId="s1"
        maxHeight={240}
        onHeightChange={() => {}}
      />
    );
    const card = container.querySelector('[data-testid="last-reply"]');
    expect(card?.getAttribute("aria-label")).toBe("Claudeの返答 (作業の途中)");
    expect(card?.textContent).toContain("Claudeの返答 (作業の途中)");
  });
});

describe("lastReplyOverlayStyle", () => {
  it("目印の位置に拡大率を掛け、中身も同じ拡大率で描く", () => {
    const slot = { x: 10, y: 40, width: 300, viewportHeight: 600 };
    expect(lastReplyOverlayStyle(slot, 1)).toMatchObject({
      left: 10,
      top: 40,
      width: 300,
      transform: undefined,
    });
    expect(lastReplyOverlayStyle(slot, 2)).toMatchObject({
      left: 20,
      top: 80,
      width: 300,
      transform: "scale(2)",
    });
  });
});
