import type { BridgeSessionStatus } from "@ark/shared";
import { describe, expect, it } from "vitest";
import { SessionDatabase } from "./database.js";
import {
  type SessionHookEvent,
  SessionHookStatusStore,
} from "./session-hook-status.js";
import {
  type HookStopRecord,
  handleSessionSeen,
  hookStopRecordOf,
  isUnseenDone,
  resolveUnseenDone,
  type SessionUnseenDoneDeps,
} from "./session-unseen-done.js";

/**
 * 会話のレコードの時刻を並べたtranscriptを模す。
 * hasConversationSince(since) はsinceより後のレコードがあるか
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
  const unseen = (
    bridgeStatus: BridgeSessionStatus,
    lastUpdatedAt: number,
    hookStop: HookStopRecord | null = null
  ) =>
    resolveUnseenDone(
      [{ sessionId: "s1", bridgeStatus, lastUpdatedAt, hookStop }],
      deps
    ).get("s1");
  return { db, deps, conversationAt, setNow, unseen };
}

describe("isUnseenDone", () => {
  const base = {
    hookStop: null,
    seenAt: 1_000,
    lastUpdatedAt: 2_000,
    hasConversationSince: () => true,
  };

  it("見たあとに会話が動いてIDLEなら印を付ける", () => {
    expect(isUnseenDone({ ...base, bridgeStatus: "IDLE" })).toBe(true);
  });

  it("ERRも見るまで残す", () => {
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

  it("mtimeが見た時刻以前ならtranscriptを読まずに付けない", () => {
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

  it("mtimeが動いても会話のレコードが無ければ付けない (メタデータの追記だけ)", () => {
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
  it("作業中からIDLEに移ると印が付く", () => {
    const { conversationAt, unseen } = make();
    // 見た (1_000) あとに人が指示を出し、Claudeが作業している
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
    // 会話でないレコードの追記でmtimeだけ動いても付かない
    expect(unseen("IDLE", 3_500)).toBe(false);

    // また作業して終わった
    conversationAt.push(4_000);
    expect(unseen("IDLE", 4_000)).toBe(true);
  });

  it("セッションを起こし直すと、古いtranscriptで印は付かない", () => {
    const { db, unseen } = make([1_500, 2_000]);
    expect(unseen("IDLE", 2_000)).toBe(true);
    db.upsertSession({
      id: "s1",
      worktreeId: "w1",
      worktreePath: "/repo/w1",
      status: "active",
    });
    // upsertはseen_atをいまの時計にする (テストの会話の時刻2_000より後)
    expect(unseen("IDLE", 2_000)).toBe(false);
  });
});

describe("handleSessionSeen", () => {
  it("形の違うpayloadは無視する", () => {
    const { db, deps, setNow } = make();
    setNow(9_000);
    handleSessionSeen(null, deps);
    handleSessionSeen({ sessionId: 1 }, deps);
    handleSessionSeen("s1", deps);
    expect(db.getSessionSeenAts().get("s1")).toBe(1_000);
  });
});

/** 裏で動くサブエージェントを n 件並べた background_tasks */
function agents(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `a${i}`,
    type: "subagent",
  }));
}

/** hookのイベントを作る (session-hook-status.tsのparseSessionHookPayloadの結果の形) */
function ev(
  event: string,
  extra: Partial<SessionHookEvent> = {}
): SessionHookEvent {
  return {
    event,
    claudeSessionId: "c1",
    cwd: "/repo/w1",
    toolName: null,
    agentId: null,
    source: null,
    backgroundTasks: [],
    backgroundTaskId: null,
    ...extra,
  };
}

describe("Stop hookの記録による判定", () => {
  const base = {
    bridgeStatus: "IDLE" as const,
    seenAt: 1_000,
    lastUpdatedAt: 2_000,
  };

  it("見たあとにStopを受けていれば、transcriptを読まずに印を付ける", () => {
    let read = false;
    expect(
      isUnseenDone({
        ...base,
        hookStop: { stoppedAt: 2_000, backgroundAgents: 0 },
        lastUpdatedAt: null,
        hasConversationSince: () => {
          read = true;
          return false;
        },
      })
    ).toBe(true);
    expect(read).toBe(false);
  });

  it("Stopが見た時刻以前なら、会話の記録で決める", () => {
    const stale = { stoppedAt: 900, backgroundAgents: 0 };
    expect(
      isUnseenDone({
        ...base,
        hookStop: stale,
        hasConversationSince: () => true,
      })
    ).toBe(true);
    expect(
      isUnseenDone({
        ...base,
        hookStop: stale,
        hasConversationSince: () => false,
      })
    ).toBe(false);
  });

  it("Stopの記録があっても、状態がIDLEかERRでなければ付けない", () => {
    for (const bridgeStatus of [
      "TOOL",
      "THINK",
      "AWAITING",
      "READY",
    ] as const) {
      expect(
        isUnseenDone({
          ...base,
          bridgeStatus,
          hookStop: { stoppedAt: 2_000, backgroundAgents: 0 },
          hasConversationSince: () => true,
        })
      ).toBe(false);
    }
  });

  it("見た記録の無い行には、Stopがあっても付けない", () => {
    expect(
      isUnseenDone({
        ...base,
        seenAt: null,
        hookStop: { stoppedAt: 2_000, backgroundAgents: 0 },
        hasConversationSince: () => true,
      })
    ).toBe(false);
  });
});

describe("hookの記録とStopの記録", () => {
  it("Stopを受けた記録だけがStopの記録になり、次のターンでnullに戻る", () => {
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1_500);
    expect(hookStopRecordOf(store.get("s1"))).toBeNull();
    store.apply("s1", ev("Stop", { backgroundTasks: agents(1) }), 2_000);
    expect(hookStopRecordOf(store.get("s1"))).toEqual({
      stoppedAt: 2_000,
      backgroundAgents: 1,
    });
    store.apply("s1", ev("UserPromptSubmit"), 3_000);
    expect(hookStopRecordOf(store.get("s1"))).toBeNull();
    expect(hookStopRecordOf(null)).toBeNull();
  });
});

describe("hookあり / hookなし / 再起動 / 裏の作業", () => {
  /** 状態の判定がhookの記録を採った周回を模す (bridge-collector.tsのhookAdopted) */
  const stopOf = (store: SessionHookStatusStore) =>
    hookStopRecordOf(store.get("s1"));

  it("hookあり: Stopで印が付き、見たら消え、次のStopでまた付く", () => {
    const { deps, setNow, unseen } = make();
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1_500);
    store.apply("s1", ev("Stop"), 2_000);
    // Stopのあと一度もresolveを呼ばず、最初の1回で付く (席を外している間に終わった)
    expect(unseen("IDLE", 2_000, stopOf(store))).toBe(true);

    setNow(3_000);
    handleSessionSeen({ sessionId: "s1" }, deps);
    expect(unseen("IDLE", 3_500, stopOf(store))).toBe(false);

    store.apply("s1", ev("UserPromptSubmit"), 4_000);
    expect(unseen("THINK", 4_000, stopOf(store))).toBe(false);
    store.apply("s1", ev("Stop"), 5_000);
    expect(unseen("IDLE", 5_000, stopOf(store))).toBe(true);
  });

  it("hookなし: 記録が無ければ会話の記録で決める", () => {
    const { conversationAt, unseen } = make();
    conversationAt.push(1_500);
    expect(unseen("IDLE", 1_500, null)).toBe(true);
  });

  it("hookなし: Stopの無い記録 (Escの中断で作業中のまま) は会話の記録で決める", () => {
    const { unseen } = make([1_500]);
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1_500);
    // 状態ファイルがidleでhookの作業中を否定し、画面判定でIDLEになった
    expect(stopOf(store)).toBeNull();
    expect(unseen("IDLE", 1_500, stopOf(store))).toBe(true);
  });

  it("再起動で記録が消えても、会話の記録から印が付く", () => {
    const { conversationAt, unseen } = make();
    let store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1_500);
    conversationAt.push(1_500, 2_000);
    store.apply("s1", ev("Stop"), 2_000);
    expect(unseen("IDLE", 2_000, stopOf(store))).toBe(true);

    // サーバーの再起動: hookの記録はメモリだけなので消える
    store = new SessionHookStatusStore();
    expect(stopOf(store)).toBeNull();
    expect(unseen("IDLE", 2_000, stopOf(store))).toBe(true);
  });

  it("再起動の前に見ていれば、記録が消えても印は付かない", () => {
    const { deps, conversationAt, setNow, unseen } = make();
    const store = new SessionHookStatusStore();
    conversationAt.push(1_500, 2_000);
    store.apply("s1", ev("Stop"), 2_000);
    setNow(3_000);
    handleSessionSeen({ sessionId: "s1" }, deps);

    const restarted = new SessionHookStatusStore();
    expect(unseen("IDLE", 2_000, hookStopRecordOf(restarted.get("s1")))).toBe(
      false
    );
  });

  it("hookの記録を採らなかった周回は、古いStopがあっても会話の記録で決める", () => {
    // 古いStop (見る前) の記録が残ったまま、--settingsを読まないclaudeを起動し直して作業した
    const { deps, conversationAt, setNow, unseen } = make();
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("Stop"), 1_200);
    setNow(1_300);
    handleSessionSeen({ sessionId: "s1" }, deps);
    conversationAt.push(2_000);
    // hookAdoptedがfalseなので呼び出し側はnullを渡す
    expect(stopOf(store)?.stoppedAt).toBe(1_200);
    expect(unseen("IDLE", 2_000, null)).toBe(true);
  });

  it("UserPromptSubmitを落として始まったターンをEscで止めても、古いStopで見落とさない", () => {
    const { deps, conversationAt, setNow, unseen } = make();
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("Stop"), 1_200);
    setNow(1_300);
    handleSessionSeen({ sessionId: "s1" }, deps);
    // 次のターンはUserPromptSubmitのPOSTを落として始まり、道具の前にEscで止まった。
    // hookは1件も来ず、記録は古いStopのidleのまま採られる
    conversationAt.push(2_000);
    expect(stopOf(store)?.stoppedAt).toBe(1_200);
    expect(unseen("IDLE", 2_000, stopOf(store))).toBe(true);
  });

  it("裏のサブエージェントが残るStop: 作業中の間は付かず、本体が起こされて裏の作業の無いStopが来たら付く", () => {
    const { conversationAt, unseen } = make([1_500, 2_000]);
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1_500);
    store.apply("s1", ev("Stop", { backgroundTasks: agents(1) }), 2_000);
    // hookが作業中 (TOOL) を出している間 (session-hook-status.tsのbackground)
    expect(unseen("TOOL", 2_000, stopOf(store))).toBe(false);
    // 裏の作業が終わり、本体が起こされて次のターンを終えた
    store.apply("s1", ev("UserPromptSubmit"), 40_000);
    expect(unseen("THINK", 40_000, stopOf(store))).toBe(false);
    conversationAt.push(41_000);
    store.apply("s1", ev("Stop"), 41_000);
    expect(unseen("IDLE", 41_000, stopOf(store))).toBe(true);
  });

  it("裏のサブエージェントが残るStopで画面がhookを否定したとき (/procの無い環境) は、会話の記録で決める", () => {
    const { unseen } = make([1_500, 2_000]);
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("Stop", { backgroundTasks: agents(1) }), 2_000);
    // hookの記録を採らない周回なので呼び出し側はnullを渡す。渡されても2には入らない
    expect(unseen("IDLE", 2_500, null)).toBe(true);
    expect(unseen("IDLE", 2_500, stopOf(store))).toBe(true);
  });

  it("裏のサブエージェントが残るStopでも、会話の記録が無ければ付かない", () => {
    const { unseen } = make();
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("Stop", { backgroundTasks: agents(1) }), 2_000);
    expect(unseen("IDLE", 2_000, stopOf(store))).toBe(false);
  });
});
