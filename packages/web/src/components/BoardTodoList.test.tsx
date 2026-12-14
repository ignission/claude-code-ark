// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardTodoItem } from "@/lib/board-todo";
import { BoardTodoList } from "./BoardTodoList";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const items: BoardTodoItem[] = [
  {
    id: "a",
    text: "地図の枝",
    done: false,
    buttons: [
      { action: "here", label: "ここで話す", tone: "plain" },
      { action: "done", label: "完了", tone: "done" },
    ],
  },
  { id: "b", text: "済んだ話", done: true, buttons: [] },
];

describe("BoardTodoList", () => {
  it("未完了のTODOだけを並べ、押したボタンの id と action を渡す", () => {
    const onAction = vi.fn();
    const el = mount(<BoardTodoList items={items} onAction={onAction} />);
    const list = el.querySelector('[data-testid="board-todo-list"]');
    expect(list?.textContent).toContain("地図の枝");
    expect(list?.textContent).not.toContain("済んだ話");
    const done = [...el.querySelectorAll("button")].find(
      b => b.textContent === "完了"
    );
    act(() => done?.click());
    expect(onAction).toHaveBeenCalledWith("a", "done");
  });

  it("未完了が無ければ何も出さない", () => {
    const el = mount(
      <BoardTodoList items={[items[1] as BoardTodoItem]} onAction={vi.fn()} />
    );
    expect(el.querySelector('[data-testid="board-todo-list"]')).toBeNull();
  });
});
