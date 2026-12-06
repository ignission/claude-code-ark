/**
 * 人がいま前に出して見ているセッション。
 *
 * 「終わったが、まだ見ていない」の印 (serverのsession-unseen-done.ts) を消す条件に使う。
 * 見ているセッションに印が付いたらsession:seenを送り、一覧からもその場で外す。
 * 開いているセッションが終わっても印が残らないのは、このため。
 *
 * - PC: 選んでいるセッション (selectedSessionId) があり、セッションが存在する
 * - モバイル: セッションのタブで、会話の画面 (detail) を開いている
 * - どちらも、ページが見えていて (visibilityState) フォーカスがある (hasFocus) ときだけ。
 *   PCで別の窓に切り替えている間や、モバイルで画面を消している間に終わったものは、
 *   選んだままでも見たことにしない。戻ってフォーカスが入った時点で見たことにする
 */

import { useEffect, useState } from "react";
import type { MobileTab, SessionSubView } from "@/components/MobileLayout";

export interface AttendingInput {
  isMobile: boolean;
  selectedSessionId: string | null;
  /** selectedSessionIdのセッションが存在するか */
  selectedExists: boolean;
  mobileActiveTab: MobileTab;
  mobileSessionSubView: SessionSubView;
  /** ページが見えていてフォーカスがあるか (usePageAttended) */
  pageAttended: boolean;
}

/** いま見ているセッションのid。見ていなければnull */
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

/**
 * ページが見えていてフォーカスがあるか。
 * フォーカスが端末 (ttydのiframe) と他のアプリの間を行き来するとき、上の窓のfocus / blurは
 * 当てにならないので、イベントに加えて毎秒hasFocus() を見直す (hasFocusは子のiframeを含む)
 */
export function usePageAttended(): boolean {
  const [attended, setAttended] = useState(isPageAttended);
  useEffect(() => {
    const update = () => setAttended(isPageAttended());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    const timer = window.setInterval(update, PAGE_ATTENDED_POLL_MS);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
      window.clearInterval(timer);
    };
  }, []);
  return attended;
}

const PAGE_ATTENDED_POLL_MS = 1000;

/**
 * 印が残っている間に送り直す間隔。サーバーは次の周回 (1秒) で印を消すので、ふつうは1回で済む。
 * 送り直すのは、切断中で送れなかったときと、送った直後に印が付き直したとき
 */
const RESEND_INTERVAL_MS = 3000;

/** 見ているセッションに印が付いたら、見たことをサーバーへ送る。印が消えるまで送り直す */
export function useMarkAttendedSessionSeen(
  attendingSessionId: string | null,
  unseenDone: ReadonlySet<string>,
  markSessionSeen: (sessionId: string) => void
): void {
  const needsMark =
    attendingSessionId !== null && unseenDone.has(attendingSessionId);
  useEffect(() => {
    if (!needsMark || attendingSessionId === null) return;
    markSessionSeen(attendingSessionId);
    const timer = window.setInterval(
      () => markSessionSeen(attendingSessionId),
      RESEND_INTERVAL_MS
    );
    return () => window.clearInterval(timer);
  }, [needsMark, attendingSessionId, markSessionSeen]);
}
