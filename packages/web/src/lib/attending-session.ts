/**
 * 人がいま前に出して見ているセッション。
 *
 * 「終わったが、まだ見ていない」の印 (server の session-unseen-done.ts) を消す条件に使う。
 * 見ているセッションに印が付いたら session:seen を送り、一覧からもその場で外す。
 * 開いているセッションが終わっても印が残らないのは、このため。
 *
 * - PC: 選んでいるセッション (selectedSessionId) があり、セッションが存在する
 * - モバイル: セッションのタブで、会話の画面 (detail) を開いている
 * - どちらも、ページが見えていて (visibilityState) フォーカスがある (hasFocus) ときだけ。
 *   PCで別の窓に切り替えている間や、モバイルで画面を消している間に終わったものは、
 *   選んだままでも見たことにしない。戻ってフォーカスが入った時点で見たことにする
 */

import { useEffect, useRef, useState } from "react";
import type { MobileTab, SessionSubView } from "@/components/MobileLayout";

export interface AttendingInput {
  isMobile: boolean;
  selectedSessionId: string | null;
  /** selectedSessionId のセッションが存在するか */
  selectedExists: boolean;
  mobileActiveTab: MobileTab;
  mobileSessionSubView: SessionSubView;
  /** ページが見えていてフォーカスがあるか (usePageAttended) */
  pageAttended: boolean;
}

/** いま見ているセッションの id。見ていなければ null */
export function resolveAttendingSessionId(
  input: AttendingInput
): string | null {
  if (!input.pageAttended) return null;
  if (!input.selectedSessionId || !input.selectedExists) return null;
  if (
    input.isMobile &&
    (input.mobileActiveTab !== "session" ||
      input.mobileSessionSubView !== "detail")
  ) {
    return null;
  }
  return input.selectedSessionId;
}

/** 一覧に出す印から、いま見ているセッションを外す */
export function withoutAttended(
  unseenDone: ReadonlySet<string>,
  attendingSessionId: string | null
): ReadonlySet<string> {
  if (attendingSessionId === null || !unseenDone.has(attendingSessionId)) {
    return unseenDone;
  }
  const next = new Set(unseenDone);
  next.delete(attendingSessionId);
  return next;
}

function isPageAttended(): boolean {
  if (typeof document === "undefined") return false;
  return document.visibilityState === "visible" && document.hasFocus();
}

/** ページが見えていてフォーカスがあるか。focus / blur / visibilitychange で追う */
export function usePageAttended(): boolean {
  const [attended, setAttended] = useState(isPageAttended);
  useEffect(() => {
    const update = () => setAttended(isPageAttended());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return attended;
}

/** 同じセッションへ送り直すまでの間。サーバーが次の周回で印を消すまでの重複を抑える */
const RESEND_INTERVAL_MS = 3000;

/** 見ているセッションに印が付いたら、見たことをサーバーへ送る */
export function useMarkAttendedSessionSeen(
  attendingSessionId: string | null,
  unseenDone: ReadonlySet<string>,
  markSessionSeen: (sessionId: string) => void
): void {
  const lastSentRef = useRef<{ sessionId: string; at: number } | null>(null);
  const needsMark =
    attendingSessionId !== null && unseenDone.has(attendingSessionId);
  useEffect(() => {
    if (!needsMark || attendingSessionId === null) return;
    const now = Date.now();
    const last = lastSentRef.current;
    if (
      last &&
      last.sessionId === attendingSessionId &&
      now - last.at < RESEND_INTERVAL_MS
    ) {
      return;
    }
    lastSentRef.current = { sessionId: attendingSessionId, at: now };
    markSessionSeen(attendingSessionId);
  }, [needsMark, attendingSessionId, markSessionSeen]);
}
