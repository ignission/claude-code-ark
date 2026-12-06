import type { BridgeSessionStatus } from "@ark/shared";
import { describe, expect, it } from "vitest";
import { SessionDatabase } from "./database.js";
import {
  handleSessionSeen,
  isUnseenDone,
  resolveUnseenDone,
  type SessionUnseenDoneDeps,
} from "./session-unseen-done.js";

/**
 * 会話のレコードの時刻を並べた transcript を模す。
 * hasConversationSince(since) は since より後のレコードがあるか
 */
function make(conversationAt: number[] = []) {
  const db = new SessionDatabase(":memory:");
  db.upsertSession({
    id: "s1",
    worktreeId: "w1",
    worktreePath: "/repo/w1",
    status: "active",
  });
  let now = 1_000;
  db.updateSessionSeenAt("s1", now);
  const deps: SessionUnseenDoneDeps = {
    getSeenAts: () => db.getSessionSeenAts(),
    updateSeenAt: (id, at) => db.updateSessionSeenAt(id, at),
    hasConversationSince: (_id, since) => conversationAt.some(at => at > since),
    now: () => now,
  };
  const setNow = (value: number) => {
    now = value;
  };
  const unseen = (bridgeStatus: BridgeSessionStatus, lastUpdatedAt: number) =>
    resolveUnseenDone(
      [{ sessionId: "s1", bridgeStatus, lastUpdatedAt }],
      deps
    ).get("s1");
  return { db, deps, conversationAt, setNow, unseen };
}

describe("isUnseenDone", () => {
  const base = {
    seenAt: 1_000,
    lastUpdatedAt: 2_000,
    hasConversationSince: () => true,
  };

  it("見たあとに会話が動いて IDLE なら印を付ける", () => {
    expect(isUnseenDone({ ...base, bridgeStatus: "IDLE" })).toBe(true);
  });

  it("ERR も見るまで残す", () => {
    expect(isUnseenDone({ ...base, bridgeStatus: "ERR" })).toBe(true);
  });

  it("作業中・確認待ち・待機・停止には付けない", () => {
    for (const bridgeStatus of [
      "TOOL",
      "THINK",
      "AWAITING",
      "READY",
      "STOP",
    ] as const) {
      expect(isUnseenDone({ ...base, bridgeStatus })).toBe(false);
    }
  });

  it("mtime が見た時刻以前なら transcript を読まずに付けない", () => {
    let read = false;
    expect(
      isUnseenDone({
        ...base,
        bridgeStatus: "IDLE",
        lastUpdatedAt: 1_000,
        hasConversationSince: () => {
          read = true;
          return true;
        },
      })
    ).toBe(false);
    expect(read).toBe(false);
  });

  it("mtime が動いても会話のレコードが無ければ付けない (メタデータの追記だけ)", () => {
    expect(
      isUnseenDone({
        ...base,
        bridgeStatus: "IDLE",
        hasConversationSince: () => false,
      })
    ).toBe(false);
  });

  it("見た記録の無い行には付けない", () => {
    expect(isUnseenDone({ ...base, bridgeStatus: "IDLE", seenAt: null })).toBe(
      false
    );
  });
});

describe("状態の遷移と印", () => {
  it("作業中から IDLE に移ると印が付く", () => {
    const { conversationAt, unseen } = make();
    // 見た (1_000) あとに人が指示を出し、Claude が作業している
    conversationAt.push(1_500);
    expect(unseen("TOOL", 1_500)).toBe(false);
    expect(unseen("THINK", 1_800)).toBe(false);
    // 返答を書き終えて入力待ちに戻った
    conversationAt.push(2_000);
    expect(unseen("IDLE", 2_000)).toBe(true);
  });

  it("見ていない間に状態を読まなくても、戻って最初に読んだときに印が付く", () => {
    // 誰も接続していない間に作業が進んで終わった
    const { unseen } = make([1_500, 2_000]);
    expect(unseen("IDLE", 2_000)).toBe(true);
  });

  it("見たら印が消え、次に終わるまで付かない", () => {
    const { deps, conversationAt, setNow, unseen } = make([1_500, 2_000]);
    expect(unseen("IDLE", 2_000)).toBe(true);

    setNow(3_000);
    handleSessionSeen({ sessionId: "s1" }, deps);
    expect(unseen("IDLE", 2_000)).toBe(false);
    // 会話でないレコードの追記で mtime だけ動いても付かない
    expect(unseen("IDLE", 3_500)).toBe(false);

    // また作業して終わった
    conversationAt.push(4_000);
    expect(unseen("IDLE", 4_000)).toBe(true);
  });

  it("セッションを起こし直すと、古い transcript で印は付かない", () => {
    const { db, unseen } = make([1_500, 2_000]);
    expect(unseen("IDLE", 2_000)).toBe(true);
    db.upsertSession({
      id: "s1",
      worktreeId: "w1",
      worktreePath: "/repo/w1",
      status: "active",
    });
    // upsert は seen_at をいまの時計にする (テストの会話の時刻 2_000 より後)
    expect(unseen("IDLE", 2_000)).toBe(false);
  });
});

describe("handleSessionSeen", () => {
  it("形の違う payload は無視する", () => {
    const { db, deps, setNow } = make();
    setNow(9_000);
    handleSessionSeen(null, deps);
    handleSessionSeen({ sessionId: 1 }, deps);
    handleSessionSeen("s1", deps);
    expect(db.getSessionSeenAts().get("s1")).toBe(1_000);
  });
});
