import type { Todo } from "@ark/shared";
import { describe, expect, it } from "vitest";
import {
  type BoardTodoEnv,
  buildBoardTodoItems,
  readBoardTodoActionMessage,
} from "./board-todo";

const HERE = "/repo-wt/here";
const CHILD = "/repo-wt/child";

function todo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: "t1",
    worktreePath: HERE,
    text: "地図の枝",
    note: null,
    createdAt: 0,
    doneAt: null,
    startedWorktreePath: null,
    startedAt: null,
    branchName: null,
    repoPath: null,
    ...overrides,
  };
}

const env: BoardTodoEnv = {
  worktreeLabel: path =>
    path === HERE ? "here" : path === CHILD ? "child" : null,
  canOpenWorktree: path => path === HERE || path === CHILD,
  canStartHere: true,
  canStartInNewWorktree: () => true,
};

const actions = (t: Todo, e: BoardTodoEnv = env) =>
  buildBoardTodoItems([t], HERE, e)[0]?.buttons.map(b => b.action);

describe("buildBoardTodoItems", () => {
  it("この worktree のTODOだけを送る", () => {
    const items = buildBoardTodoItems(
      [todo(), todo({ id: "other", worktreePath: CHILD })],
      HERE,
      env
    );
    expect(items.map(i => i.id)).toEqual(["t1"]);
  });

  it("未完了は、ここで話す・別worktree・完了・消す", () => {
    expect(actions(todo())).toEqual(["here", "new", "done", "remove"]);
  });

  it("新しいworktreeを作れなければ、別worktreeを出さない", () => {
    expect(
      actions(todo(), { ...env, canStartInNewWorktree: () => false })
    ).toEqual(["here", "done", "remove"]);
  });

  it("行き先のリポジトリを持つTODOは、そのリポジトリで始めるだけを出す", () => {
    const item = buildBoardTodoItems(
      [todo({ repoPath: "/src/other-repo" })],
      HERE,
      env
    )[0];
    expect(item?.buttons.map(b => b.action)).toEqual(["new", "done", "remove"]);
    expect(item?.buttons[0]?.label).toContain("other-repo");
  });

  it("始めた先のセッションがあれば、へ移動と完了だけを出す", () => {
    expect(actions(todo({ startedWorktreePath: CHILD }))).toEqual([
      "open",
      "done",
    ]);
  });

  it("始めた先のセッションが無くなれば、始めるボタンに戻る", () => {
    expect(actions(todo({ startedWorktreePath: "/repo-wt/gone" }))).toEqual([
      "here",
      "new",
      "done",
      "remove",
    ]);
  });

  it("完了したTODOは打ち消しにして、戻す・消すを出す", () => {
    const item = buildBoardTodoItems([todo({ doneAt: 1 })], HERE, env)[0];
    expect(item?.done).toBe(true);
    expect(item?.buttons.map(b => b.action)).toEqual(["undone", "remove"]);
  });
});

describe("readBoardTodoActionMessage", () => {
  it("形の合う操作だけを読む", () => {
    expect(
      readBoardTodoActionMessage({
        type: "ark:diagram-todo-action",
        id: "t1",
        action: "done",
      })
    ).toEqual({ id: "t1", action: "done" });
    for (const bad of [
      null,
      { type: "ark:diagram-todo-action", id: "t1", action: "drop" },
      { type: "ark:diagram-todo-action", id: "", action: "done" },
      { type: "ark:diagram-todo-action", id: 1, action: "done" },
      { type: "ark:diagram-open-link", id: "t1", action: "done" },
    ]) {
      expect(readBoardTodoActionMessage(bad)).toBeNull();
    }
  });
});
