/**
 * 分岐TODOの一覧を持つ。Dashboard で 1 回だけ使い、ボードの図・一覧と「図」のタブの件数・
 * モバイルへ配る。正本はサーバーで、todo:changed と再接続のたびに読み直す
 * (リロード・再接続で状態を失わないよう、クライアントは一覧を保存しない)
 *
 * 完了・削除などの操作が失敗したら、error に置くのに加えて onError で知らせる。
 * TODOは図の上で押すので、error を見せる場所が画面に無いため (Dashboard はトーストで出す)
 */

import type {
  ClientToServerEvents,
  ServerToClientEvents,
  Todo,
} from "@ark/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { createTodoApi } from "@/lib/todo-api";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export function useTodos(
  socket: TypedSocket | null,
  onError?: (message: string) => void
) {
  const [todos, setTodos] = useState<Todo[]>([]);
  // 一覧を1度でも読めたか。読めるまでの空の一覧を「0件」と取り違えないため
  // (図の層は状態に無いTODOの行を隠すので、取り違えると図のTODOが全部消える)
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  // 一覧の読み直しの失敗は error に置くだけ。操作の失敗は onError でも知らせる
  const failOp = useCallback((message: string) => {
    setError(message);
    onErrorRef.current?.(message);
  }, []);
  const api = useMemo(() => (socket ? createTodoApi(socket) : null), [socket]);

  useEffect(() => {
    if (!socket || !api) return;
    let cancelled = false;
    // 読み直しは重なりうる。最後に出した要求の返答だけを反映する
    let latestSeq = 0;
    const reload = () => {
      const seq = ++latestSeq;
      api.list().then(res => {
        if (cancelled || seq !== latestSeq) return;
        if (res.ok) {
          setTodos(res.todos);
          setLoaded(true);
          setError(null);
        } else {
          setError(res.error);
        }
      });
    };
    reload();
    socket.on("todo:changed", reload);
    socket.on("connect", reload);
    return () => {
      cancelled = true;
      socket.off("todo:changed", reload);
      socket.off("connect", reload);
    };
  }, [socket, api]);

  // 結果を返す (完了できたときだけ続きの処理をしたい呼び出し側のため)
  const setDone = useCallback(
    async (id: string, done: boolean): Promise<boolean> => {
      if (!api) return false;
      const res = await api.setDone(id, done);
      if (!res.ok) failOp(res.error);
      return res.ok;
    },
    [api, failOp]
  );
  const remove = useCallback(
    (id: string) => {
      api?.remove(id).then(res => {
        if (!res.ok) failOp(res.error);
      });
    },
    [api, failOp]
  );

  const setStarted = useCallback(
    (id: string, worktreePath: string) => {
      api?.setStarted(id, worktreePath).then(res => {
        if (!res.ok) failOp(res.error);
      });
    },
    [api, failOp]
  );

  const openCountByWorktree = useMemo(() => {
    const counts = new Map<string, number>();
    for (const todo of todos) {
      if (todo.doneAt !== null) continue;
      counts.set(todo.worktreePath, (counts.get(todo.worktreePath) ?? 0) + 1);
    }
    return counts;
  }, [todos]);

  return {
    todos,
    loaded,
    error,
    setDone,
    remove,
    setStarted,
    openCountByWorktree,
  };
}
