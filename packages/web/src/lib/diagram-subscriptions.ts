/**
 * 図ファイルの更新の購読 (diagram:subscribe) を、socket ごとに数えて張る。
 *
 * サーバーは購読を socket と図の組で1つだけ持つ。同じ図を2か所 (会話の上の地図と、右の図の
 * ペイン) で見ていると、片方を閉じたときの diagram:unsubscribe で、もう片方への
 * diagram:updated まで止まる。最初の1つで subscribe し、最後の1つが外れたときだけ
 * unsubscribe する。
 */

import type { ClientToServerEvents, ServerToClientEvents } from "@ark/shared";
import type { Socket } from "socket.io-client";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

const counts = new WeakMap<TypedSocket, Map<string, number>>();

/** 購読を1つ足す。返す関数で外す (2回呼んでも1回分しか外さない) */
export function subscribeDiagram(
  socket: TypedSocket,
  worktreePath: string,
  relPath: string
): () => void {
  let bySocket = counts.get(socket);
  if (!bySocket) {
    bySocket = new Map();
    counts.set(socket, bySocket);
  }
  const key = JSON.stringify([worktreePath, relPath]);
  const count = bySocket.get(key) ?? 0;
  bySocket.set(key, count + 1);
  if (count === 0) socket.emit("diagram:subscribe", { worktreePath, relPath });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const map = counts.get(socket);
    const rest = (map?.get(key) ?? 1) - 1;
    if (rest > 0) {
      map?.set(key, rest);
      return;
    }
    map?.delete(key);
    socket.emit("diagram:unsubscribe", { worktreePath, relPath });
  };
}
