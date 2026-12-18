/**
 * 会話の地図 (Claude が毎ターン描き直す `conversation-map.diagram.html`) が、いまの会話のものとして
 * あるかを返す。あれば会話の履歴の代わりに地図を出し、その上にClaudeの最後の返答だけを出す
 * (PCは SplitViewPane.tsx、モバイルは MobileSessionView.tsx の会話モード。どの返答かは last-reply.ts)。
 *
 * 地図はworktreeに残るので、`/clear` のあとや同じworktreeの次の会話では前の会話の地図が残る。
 * 読み込んだ会話の最初の行より後に書かれた地図だけを、いまの会話のものとみなす。会話を途中から
 * 読み込んでいる (古い行をまだ読んでいない) と、いまの会話の地図でも古いとみなすことがあるが、
 * そのときはチャットだけになるので害は無い。
 *
 * 有無と更新時刻はサーバーの図の一覧から取り、地図の更新・削除の通知で取り直す
 * (リロードや再接続のあとも、つながったときに取り直す)。
 */

import type {
  ClientToServerEvents,
  DiagramListItem,
  ServerToClientEvents,
} from "@ark/shared";
import { DIAGRAM_DIR } from "@ark/shared";
import { useEffect, useState } from "react";
import type { Socket } from "socket.io-client";
import { subscribeDiagram } from "@/lib/diagram-subscriptions";
import type { JsonlParsedEvent } from "@/lib/jsonl-event-parser";

type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export const CONVERSATION_MAP_REL_PATH = `${DIAGRAM_DIR}/conversation-map.diagram.html`;

/** 読み込んだ会話の最初の行の時刻 (epoch ms)。時刻のある行が無ければ null */
export function conversationStartOf(
  events: readonly JsonlParsedEvent[]
): number | null {
  let start: number | null = null;
  for (const event of events) {
    if (event.timestamp === undefined) continue;
    if (start === null || event.timestamp < start) start = event.timestamp;
  }
  return start;
}

/** 地図がいまの会話のものか。会話の最初の行の時刻が分からなければ、出さない */
export function isConversationMapFresh(
  diagrams: readonly DiagramListItem[],
  conversationStartMs: number | null
): boolean {
  if (conversationStartMs === null) return false;
  const map = diagrams.find(item => item.relPath === CONVERSATION_MAP_REL_PATH);
  return map?.mtimeMs !== undefined && map.mtimeMs >= conversationStartMs;
}

export function useConversationMap(options: {
  socket: TypedSocket | null;
  isConnected: boolean;
  worktreePath: string;
  listDiagrams: (worktreePath: string) => Promise<DiagramListItem[]>;
  conversationStartMs: number | null;
}): boolean {
  const {
    socket,
    isConnected,
    worktreePath,
    listDiagrams,
    conversationStartMs,
  } = options;
  const [diagrams, setDiagrams] = useState<DiagramListItem[]>([]);

  useEffect(() => {
    if (!socket || !isConnected) return;
    let cancelled = false;
    let seq = 0;
    const reload = () => {
      const mine = ++seq;
      listDiagrams(worktreePath).then(
        items => {
          if (!cancelled && mine === seq) setDiagrams(items);
        },
        () => {
          // 一覧が取れないときは前の結果のまま (地図を出し入れしてちらつかせない)
        }
      );
    };
    reload();
    // ファイルがまだ無くても購読できる (サーバーの見張りが作られたのを拾う)
    const release = subscribeDiagram(
      socket,
      worktreePath,
      CONVERSATION_MAP_REL_PATH
    );
    const onUpdated = (data: { worktreePath: string; relPath: string }) => {
      if (
        data.worktreePath === worktreePath &&
        data.relPath === CONVERSATION_MAP_REL_PATH
      ) {
        reload();
      }
    };
    const onDeleted = (data: { relPath: string }) => {
      if (data.relPath === CONVERSATION_MAP_REL_PATH) reload();
    };
    socket.on("diagram:updated", onUpdated);
    socket.on("diagram:deleted", onDeleted);
    return () => {
      cancelled = true;
      socket.off("diagram:updated", onUpdated);
      socket.off("diagram:deleted", onDeleted);
      release();
    };
  }, [socket, isConnected, worktreePath, listDiagrams]);

  return isConversationMapFresh(diagrams, conversationStartMs);
}
