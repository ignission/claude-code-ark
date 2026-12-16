/**
 * 分岐TODOの状態とボタンを決める、純粋な部分。TODOはタブで一覧にせず、図の上で見せる。
 *
 * 会話で保留にした話題を Claude が todo_add で足し、人が図の上で完了・削除する (Claude は消せない)。
 * 図に `data-ark-todo` で描かれたTODOには図の中の層 (server の diagram-todo-layer.ts) がボタンを付け、
 * 描かれていない未完了のTODOは層が左下の一覧に出す。図を見せていない間は、親が同じボタンで並べる
 * (BoardTodoList.tsx)。層はボタンを並べるだけで、何を押せるかはここで決めて port で送る。
 *
 * - 完了したTODOは「戻す」と「消す」
 * - 始めた先のセッションがいまあるTODOは、始めるボタンを出さず「<名前> へ移動」と「完了」だけを出す
 *   (判定は todo-start.ts の todoStartedSessionPath)。同じTODOからセッションを二重に作らないため。
 *   このTODOを完了にすると、確認のあとで始めた先のセッションとworktreeを消して完了にする。
 *   worktreeの削除は未コミットの変更も消すので、確認を挟む (確認は親の画面で出す。図の iframe は
 *   sandbox なのでダイアログを出せない)
 * - 行き先のリポジトリを持つTODO (todo_add の repo) は「<リポジトリ名> で始める」だけを出し、
 *   「ここで話す」は出さない。別のリポジトリの仕事を、置いたセッションが自分で始めてしまうため
 * - それ以外の未完了のTODOは「ここで話す」「別worktreeで」と「完了」「消す」。元のworktreeが
 *   消えていれば始めるボタンは出さない。「ここで話す」は下書きを入れるだけで送らない
 *
 * 層から返る操作は図の中から来るので信用しない。形を確かめ、id がこの worktree の
 * TODO であるかは呼び出し側 (DiagramPane) が確かめる。
 */

import type { Todo } from "@ark/shared";
import { m } from "@/lib/i18n";
import { todoStartedSessionPath } from "@/lib/todo-start";
import { getBaseName } from "@/utils/pathUtils";

export const BOARD_TODO_ACTIONS = [
  "done",
  "undone",
  "here",
  "new",
  "open",
  "remove",
] as const;

export type BoardTodoAction = (typeof BOARD_TODO_ACTIONS)[number];

export interface BoardTodoButton {
  action: BoardTodoAction;
  label: string;
  /** 層の色。done は緑、open は黄色 (「完了」は緑、「へ移動」は黄色) */
  tone: "plain" | "done" | "open";
}

export interface BoardTodoItem {
  id: string;
  text: string;
  done: boolean;
  buttons: BoardTodoButton[];
}

export interface BoardTodoEnv {
  /** worktree の表示名。セッションが無い (worktree を消した) ときは null */
  worktreeLabel: (worktreePath: string) => string | null;
  /** その worktree のセッションを開けるか */
  canOpenWorktree: (worktreePath: string) => boolean;
  /** 「元のセッションで話す」を出せるか */
  canStartHere: boolean;
  /** 「新しいworktreeで話す」を出せるか (元のリポジトリが分かるか) */
  canStartInNewWorktree: (todo: Todo) => boolean;
}

/** 始めた先のセッションへ移動できるなら、そのパス  */
export function boardTodoStartedPath(
  todo: Todo,
  env: Pick<BoardTodoEnv, "worktreeLabel" | "canOpenWorktree">
): string | null {
  return todoStartedSessionPath(
    todo,
    path => env.worktreeLabel(path) !== null && env.canOpenWorktree(path)
  );
}

function buttonsFor(todo: Todo, env: BoardTodoEnv): BoardTodoButton[] {
  const remove: BoardTodoButton = {
    action: "remove",
    label: m.todo.boardRemove,
    tone: "plain",
  };
  if (todo.doneAt !== null) {
    return [
      { action: "undone", label: m.todo.boardUndone, tone: "plain" },
      remove,
    ];
  }
  const done: BoardTodoButton = {
    action: "done",
    label: m.todo.finishStarted,
    tone: "done",
  };
  const startedPath = boardTodoStartedPath(todo, env);
  const startedLabel =
    startedPath === null ? null : env.worktreeLabel(startedPath);
  if (startedLabel !== null) {
    return [
      { action: "open", label: m.todo.openStarted(startedLabel), tone: "open" },
      done,
    ];
  }
  const buttons: BoardTodoButton[] = [];
  const canStart = env.worktreeLabel(todo.worktreePath) !== null;
  if (canStart && todo.repoPath !== null) {
    buttons.push({
      action: "new",
      label: m.todo.startInRepo(getBaseName(todo.repoPath)),
      tone: "plain",
    });
  } else if (canStart) {
    if (env.canStartHere) {
      buttons.push({
        action: "here",
        label: m.todo.boardTalkHere,
        tone: "plain",
      });
    }
    if (env.canStartInNewWorktree(todo)) {
      buttons.push({
        action: "new",
        label: m.todo.boardNewWorktree,
        tone: "plain",
      });
    }
  }
  buttons.push(done, remove);
  return buttons;
}

/** この worktree のTODOを、層へ送る形にする (完了したものも送る。図の中で打ち消し線にする) */
export function buildBoardTodoItems(
  todos: readonly Todo[],
  worktreePath: string,
  env: BoardTodoEnv
): BoardTodoItem[] {
  return todos
    .filter(todo => todo.worktreePath === worktreePath)
    .map(todo => ({
      id: todo.id,
      text: todo.text,
      done: todo.doneAt !== null,
      buttons: buttonsFor(todo, env),
    }));
}

/** 層が送ってきた操作。形が合わなければ null */
export function readBoardTodoActionMessage(
  data: unknown
): { id: string; action: BoardTodoAction } | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== "ark:diagram-todo-action") return null;
  const { id, action } = record;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) {
    return null;
  }
  if (!(BOARD_TODO_ACTIONS as readonly unknown[]).includes(action)) {
    return null;
  }
  return { id, action: action as BoardTodoAction };
}
