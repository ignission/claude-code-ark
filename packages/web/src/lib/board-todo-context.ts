/**
 * ボードの図にTODOのボタンを付けるための、TODO の一覧と操作。Dashboard が渡し、
 * DiagramPane が受ける (デスクトップの分割表示とモバイルのどちらの経路でも同じものを使う)。
 * 渡されていなければ、図にボタンを付けない
 */

import type { Todo } from "@ark/shared";
import { createContext, useContext } from "react";

export interface BoardTodoContextValue {
  todos: readonly Todo[];
  /** 一覧を1度でも読めたか。読めるまでは図の層へ状態を送らない (空を0件と取り違えない) */
  loaded: boolean;
  setDone: (id: string, done: boolean) => void;
  remove: (id: string) => void;
  /** 始めた先のセッションとworktreeを消して完了にする (確認は DiagramPane が出す) */
  finishStarted: (todo: Todo, startedWorktreePath: string) => void;
  openStarted: (worktreePath: string) => void;
  startHere: (todo: Todo) => void;
  startInNewWorktree: (todo: Todo) => void;
  canStartInNewWorktree: (todo: Todo) => boolean;
  worktreeLabel: (worktreePath: string) => string | null;
  canOpenWorktree: (worktreePath: string) => boolean;
}

export const BoardTodoContext = createContext<BoardTodoContextValue | null>(
  null
);

export function useBoardTodos(): BoardTodoContextValue | null {
  return useContext(BoardTodoContext);
}
