import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ManagedSession, Worktree } from "@ark/shared";
import { describe, expect, it, vi } from "vitest";
import { SessionDatabase } from "./database.js";
import {
  DEFAULT_WAIT,
  deliverFirstPrompt,
  deriveTaskName,
  deriveTaskTitle,
  describeDelivery,
  describeFirstPrompt,
  type FirstPromptRecord,
  type FirstPromptStore,
  type LaunchState,
  looksReadyForPrompt,
  type PromptDelivery,
  parseFirstPrompt,
  replyWithin,
  startTask,
  TASK_START_REPLY_BUDGET_MS,
  type TaskStartDeps,
  validateTaskInput,
  waitForPeerName,
  waitForPromptReady,
} from "./task-start.js";
import type { TranscriptConversationState } from "./transcript-conversation.js";

const WAIT = { timeoutMs: 5_000, intervalMs: 500 };

const state = (over: Partial<LaunchState> = {}): LaunchState => ({
  bridgeStatus: "READY",
  cliState: "idle",
  cliRecordSupported: true,
  ...over,
});

/** セッションの行の first_prompt 列と同じく、比較つきで変える記録 */
function fakeFirstPromptStore() {
  const records = new Map<string, FirstPromptRecord>();
  const store: FirstPromptStore & {
    get(sessionId: string): FirstPromptRecord | undefined;
  } = {
    begin: vi.fn((sessionId: string) => {
      records.set(sessionId, { state: "pending" });
    }),
    transition: vi.fn(
      (sessionId: string, from: "pending" | "sent", to: FirstPromptRecord) => {
        if (records.get(sessionId)?.state !== from) return false;
        records.set(sessionId, to);
        return true;
      }
    ),
    get: sessionId => records.get(sessionId),
  };
  return store;
}

/** readLaunchState が順に返す値を決めた、時計つきの deps */
function fakeDeps(states: Array<LaunchState | null>) {
  let now = 0;
  let i = 0;
  const worktree: Worktree = {
    id: "wt1",
    path: "/r/app-fix",
    branch: "fix",
    commit: "abc",
    isMain: false,
    isBare: false,
  };
  const deps: TaskStartDeps = {
    createWorktree: vi.fn(async () => worktree),
    startSession: vi.fn(
      async () => ({ id: "s1", worktreePath: worktree.path }) as ManagedSession
    ),
    readLaunchState: vi.fn(() => {
      const value = states[Math.min(i, states.length - 1)] ?? null;
      i++;
      return value;
    }),
    sendMessage: vi.fn(),
    firstPrompt: fakeFirstPromptStore(),
    conversationState: vi.fn(
      (): TranscriptConversationState => "no-conversation"
    ),
    recordTodoStarted: vi.fn(),
    isNameAvailable: vi.fn(async () => true),
    setDisplayName: vi.fn(),
    sleep: vi.fn(async (ms: number) => {
      now += ms;
    }),
    now: () => now,
  };
  return deps as TaskStartDeps & {
    firstPrompt: ReturnType<typeof fakeFirstPromptStore>;
  };
}

describe("looksReadyForPrompt", () => {
  it("CLI が idle で、画面が READY か IDLE なら送ってよい", () => {
    expect(looksReadyForPrompt(state())).toBe(true);
    expect(looksReadyForPrompt(state({ bridgeStatus: "IDLE" }))).toBe(true);
  });

  it("CLI の記録が無い (claude がまだ起動していない) なら、画面が READY でも送らない", () => {
    // 起動コマンドを打った直後はシェルのプロンプトだけが画面にあり READY に倒れる
    expect(looksReadyForPrompt(state({ cliState: null }))).toBe(false);
  });

  it("確認の応答待ちや作業中なら送らない", () => {
    expect(looksReadyForPrompt(state({ bridgeStatus: "AWAITING" }))).toBe(
      false
    );
    expect(looksReadyForPrompt(state({ cliState: "busy" }))).toBe(false);
    expect(looksReadyForPrompt(state({ cliState: "waiting" }))).toBe(false);
  });
});

describe("waitForPromptReady", () => {
  it("送ってよい状態を 2 回続けて見たら ready", async () => {
    const deps = fakeDeps([
      state({ cliState: null }),
      state(),
      state({ cliState: null }),
      state(),
      state(),
    ]);
    expect((await waitForPromptReady(deps, "s1", WAIT)).outcome).toBe("ready");
    expect(deps.readLaunchState).toHaveBeenCalledTimes(5);
  });

  it("CLI が起動しないままならタイムアウト", async () => {
    const deps = fakeDeps([state({ cliState: null })]);
    expect(await waitForPromptReady(deps, "s1", WAIT)).toEqual({
      outcome: "timeout",
      last: state({ cliState: null }),
    });
  });

  it("最後に確認の応答待ちが出ていたら awaiting", async () => {
    const deps = fakeDeps([
      state({ cliState: null }),
      state({ bridgeStatus: "AWAITING", cliState: "waiting" }),
    ]);
    expect((await waitForPromptReady(deps, "s1", WAIT)).outcome).toBe(
      "awaiting"
    );
  });

  it("状態ファイルを読めない環境では待たずに unsupported", async () => {
    const deps = fakeDeps([state({ cliRecordSupported: false })]);
    expect((await waitForPromptReady(deps, "s1", WAIT)).outcome).toBe(
      "unsupported"
    );
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("一度見えたセッションが消えたら gone", async () => {
    const deps = fakeDeps([state({ cliState: null }), null]);
    expect((await waitForPromptReady(deps, "s1", WAIT)).outcome).toBe("gone");
  });
});

describe("validateTaskInput", () => {
  it("空白はハイフンに寄せ、前後の空白を落とす", () => {
    expect(
      validateTaskInput({ name: "  fix log format ", prompt: " 直して \n" })
    ).toEqual({ name: "fix-log-format", prompt: "直して" });
  });

  it("名前は空でもよい (startTask がプロンプトから作る)", () => {
    expect(validateTaskInput({ name: " ", prompt: "x" })).toEqual({
      name: "",
      prompt: "x",
    });
    expect(validateTaskInput({ prompt: "x" })).toEqual({
      name: "",
      prompt: "x",
    });
  });

  it("空のプロンプトと、ブランチ名に使えない文字は拒否する", () => {
    expect(() => validateTaskInput({ name: "", prompt: " " })).toThrow(
      "プロンプトが空です"
    );
    expect(() => validateTaskInput({ name: "a", prompt: " " })).toThrow(
      "プロンプトが空です"
    );
    expect(() => validateTaskInput({ name: "ログ修正", prompt: "x" })).toThrow(
      "英数字"
    );
    expect(() => validateTaskInput({ name: "-x", prompt: "x" })).toThrow(
      "英数字"
    );
  });
});

describe("deriveTaskName", () => {
  const now = new Date(2026, 10, 27, 9, 5);

  it("先頭の行の英数字の語を小文字にしてハイフンでつなぐ", () => {
    expect(deriveTaskName("Fix the log format\n詳しくは下に", now)).toBe(
      "fix-the-log-format"
    );
    expect(deriveTaskName("\n  PR #12 の CI を直す", now)).toBe("pr-12-ci");
    // 全角の英数字も拾う
    expect(deriveTaskName("ＡＢＣ－１２３の見積もり", now)).toBe("abc-123");
  });

  it("語は5つまで、長さは40文字までに切る", () => {
    expect(deriveTaskName("one two three four five six seven", now)).toBe(
      "one-two-three-four-five"
    );
    const long = deriveTaskName(`${"a".repeat(30)} ${"b".repeat(30)}`, now);
    expect(long).toBe("a".repeat(30));
  });

  it("英数字が無ければ (日本語だけのプロンプト) task-<月日>-<時分> にする", () => {
    expect(deriveTaskName("ログの形式を直して", now)).toBe("task-1127-0905");
  });

  it("作った名前はブランチ名の検証を通る", () => {
    for (const prompt of ["ログを直す", "Fix: a/b..c", "--rm -rf"]) {
      const { name } = validateTaskInput({
        name: deriveTaskName(prompt, now),
        prompt,
      });
      expect(name).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    }
  });
});

describe("deriveTaskTitle", () => {
  it("先頭の空でない行を、40文字で切って表示名にする", () => {
    expect(deriveTaskTitle("\n  ログの   形式を直す \n二行目")).toBe(
      "ログの 形式を直す"
    );
    expect(deriveTaskTitle("あ".repeat(50))).toBe(`${"あ".repeat(40)}…`);
  });
});

describe("startTask", () => {
  it("名前を省くと、プロンプトから空いている名前を作り、プロンプトの先頭を表示名にする", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.isNameAvailable).mockImplementation(
      async (_repo, name) => name !== "fix-log" && name !== "fix-log-2"
    );
    await startTask(
      deps,
      { repoPath: "/r/app", name: "", prompt: "fix log\n詳細" },
      WAIT
    );
    expect(deps.createWorktree).toHaveBeenCalledWith(
      "/r/app",
      "fix-log-3",
      undefined
    );
    expect(deps.setDisplayName).toHaveBeenCalledWith("/r/app-fix", "fix log");
  });

  it("同じリポジトリで名前を省いた起動が重なっても、別々の空いている名前を選ぶ", async () => {
    const deps = fakeDeps([state(), state()]);
    const created = new Set<string>();
    vi.mocked(deps.isNameAvailable).mockImplementation(
      async (_repo, name) => !created.has(name)
    );
    vi.mocked(deps.createWorktree).mockImplementation(async (_repo, name) => {
      // 作るのに時間がかかる間に、もう一方の起動が空きを確かめに来る
      await new Promise(resolve => setTimeout(resolve, 5));
      created.add(name);
      return {
        id: name,
        path: `/r/app-${name}`,
        branch: name,
        commit: "abc",
        isMain: false,
        isBare: false,
      };
    });
    await Promise.all([
      startTask(deps, { repoPath: "/r/app", prompt: "fix" }, WAIT),
      startTask(deps, { repoPath: "/r/app", prompt: "fix" }, WAIT),
    ]);
    expect(
      vi.mocked(deps.createWorktree).mock.calls.map(call => call[1])
    ).toEqual(["fix", "fix-2"]);
  });

  it("名前を選ぶ途中で失敗しても、次の起動は止まらない", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.createWorktree)
      .mockRejectedValueOnce(new Error("壊れた"))
      .mockImplementation(fakeDeps([]).createWorktree);
    const results = await Promise.allSettled([
      startTask(deps, { repoPath: "/r/app", prompt: "fix" }, WAIT),
      startTask(deps, { repoPath: "/r/app", prompt: "fix" }, WAIT),
    ]);
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled"]);
  });

  it("名前を渡したときは、空きを調べず表示名も付けない", async () => {
    const deps = fakeDeps([state(), state()]);
    await startTask(
      deps,
      { repoPath: "/r/app", name: "fix", prompt: "直して" },
      WAIT
    );
    expect(deps.isNameAvailable).not.toHaveBeenCalled();
    expect(deps.setDisplayName).not.toHaveBeenCalled();
  });

  it("空いている名前が見つからなければ worktree を作らない", async () => {
    const deps = fakeDeps([state()]);
    vi.mocked(deps.isNameAvailable).mockResolvedValue(false);
    await expect(
      startTask(deps, { repoPath: "/r/app", prompt: "fix" }, WAIT)
    ).rejects.toThrow("空きが見つかりません");
    expect(deps.createWorktree).not.toHaveBeenCalled();
  });

  it("worktree を作り、親つきで起動し、起動を待ってから prompt を送る", async () => {
    const deps = fakeDeps([state({ cliState: null }), state(), state()]);
    const started = await startTask(
      deps,
      {
        repoPath: "/r/app",
        name: "fix",
        prompt: "直して",
        baseBranch: "main",
        parentWorktreePath: "/r/app",
        todoId: "t1",
      },
      WAIT
    );
    expect(started).toMatchObject({
      sessionId: "s1",
      worktreePath: "/r/app-fix",
      branch: "fix",
    });
    expect(deps.createWorktree).toHaveBeenCalledWith("/r/app", "fix", "main");
    expect(deps.startSession).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/r/app-fix" }),
      "/r/app",
      "/r/app"
    );
    expect(deps.recordTodoStarted).toHaveBeenCalledWith("t1", "/r/app-fix");
    expect(await started.delivery).toEqual({ sent: true });
    expect(deps.sendMessage).toHaveBeenCalledWith("s1", "直して");
  });

  it("起動を確かめられなければ送らず、worktree とセッションは残す", async () => {
    const deps = fakeDeps([state({ cliState: null })]);
    const started = await startTask(
      deps,
      { repoPath: "/r/app", name: "fix", prompt: "直して" },
      WAIT
    );
    expect(await started.delivery).toMatchObject({
      sent: false,
      reason: "timeout",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it("送信の失敗は delivery の error にする (reject しない)", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.sendMessage).mockImplementation(() => {
      throw new Error("Session not found");
    });
    const started = await startTask(
      deps,
      { repoPath: "/r/app", name: "fix", prompt: "直して" },
      WAIT
    );
    expect(await started.delivery).toEqual({
      sent: false,
      reason: "error",
      detail: "Session not found",
    });
  });

  it("worktree を作れなければ起動しない", async () => {
    const deps = fakeDeps([state()]);
    vi.mocked(deps.createWorktree).mockRejectedValue(new Error("使用中"));
    await expect(
      startTask(deps, { repoPath: "/r/app", name: "fix", prompt: "x" }, WAIT)
    ).rejects.toThrow("使用中");
    expect(deps.startSession).not.toHaveBeenCalled();
  });

  it("TODO の記録に失敗しても起動を続ける", async () => {
    const deps = {
      ...fakeDeps([state(), state()]),
      recordTodoStarted: vi.fn(() => {
        throw new Error("db");
      }),
    };
    const started = await startTask(
      deps,
      { repoPath: "/r/app", name: "fix", prompt: "x", todoId: "t1" },
      WAIT
    );
    expect(deps.startSession).toHaveBeenCalled();
    expect(await started.delivery).toEqual({ sent: true });
  });
});

describe("describeDelivery", () => {
  it("送れなかった理由ごとに文を返す", () => {
    expect(describeDelivery({ sent: true })).toBe("最初の文を送りました");
    expect(describeDelivery({ sent: false, reason: "awaiting" })).toContain(
      "確認の応答"
    );
    expect(
      describeDelivery({ sent: false, reason: "error", detail: "boom" })
    ).toContain("boom");
  });
});

describe("describeFirstPrompt", () => {
  it("送信待ちは、自分で送らず task_list で確かめるよう頼む", () => {
    const text = describeFirstPrompt({ state: "pending" });
    expect(text).toContain("task_start を呼び直したりせず");
    expect(text).toContain("firstPrompt");
  });

  it("先に会話が始まっていた、Ark が再起動した、をそれぞれ言う", () => {
    expect(
      describeFirstPrompt({ state: "not_sent", reason: "already_started" })
    ).toContain("二重に送らない");
    expect(
      describeFirstPrompt({ state: "not_sent", reason: "interrupted" })
    ).toContain("再起動");
  });
});

describe("parseFirstPrompt", () => {
  it("行の値を記録に戻す", () => {
    expect(parseFirstPrompt("pending", null, null)).toEqual({
      state: "pending",
    });
    expect(parseFirstPrompt("not_sent", "timeout", "d")).toEqual({
      state: "not_sent",
      reason: "timeout",
      detail: "d",
    });
  });

  it("記録が無いか、知らない値なら null (送れたことにしない)", () => {
    expect(parseFirstPrompt(null, null, null)).toBeNull();
    expect(parseFirstPrompt("not_sent", "mystery", null)).toBeNull();
    expect(parseFirstPrompt("done", null, null)).toBeNull();
  });
});

describe("deliverFirstPrompt", () => {
  const notReady = state({ cliState: null });

  it("起動を待って 1 回だけ送り、記録を pending から sent にする", async () => {
    const deps = fakeDeps([notReady, state(), state()]);
    expect(await deliverFirstPrompt(deps, "s1", "直して", WAIT)).toEqual({
      sent: true,
    });
    expect(deps.firstPrompt.begin).toHaveBeenCalledWith("s1");
    expect(deps.firstPrompt.get("s1")).toEqual({ state: "sent" });
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    expect(deps.sendMessage).toHaveBeenCalledWith("s1", "直して");
  });

  it("遅い起動 (60 秒より後に送れる状態になる) でも、既定の待ちの間なら送る", async () => {
    // 500ms 間隔で 200 回 (100 秒) 起動していないまま、そのあと送れる状態になる
    const deps = fakeDeps([...Array(200).fill(notReady), state(), state()]);
    expect(await deliverFirstPrompt(deps, "s1", "x", DEFAULT_WAIT)).toEqual({
      sent: true,
    });
    expect(deps.now()).toBeGreaterThan(60_000);
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("待ちの上限まで送れる状態にならなければ、最後に見た状態を detail に残して not_sent", async () => {
    const deps = fakeDeps([state({ bridgeStatus: "READY", cliState: null })]);
    const result = await deliverFirstPrompt(deps, "s1", "x", WAIT);
    expect(result).toEqual({
      sent: false,
      reason: "timeout",
      detail: "last observed: bridgeStatus=READY, cliState=none",
    });
    expect(deps.firstPrompt.get("s1")).toEqual({
      state: "not_sent",
      reason: "timeout",
      detail: "last observed: bridgeStatus=READY, cliState=none",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it("送信に失敗したら not_sent (error) を残し、再試行しない", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.sendMessage).mockImplementation(() => {
      throw new Error("tmux gone");
    });
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "error",
      detail: "tmux gone",
    });
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    expect(deps.firstPrompt.get("s1")).toEqual({
      state: "not_sent",
      reason: "error",
      detail: "tmux gone",
    });
  });

  it("端末から先に送られて会話が始まっていたら (作業のあと IDLE に戻っても) 送らない", async () => {
    // 親が tmux へ直接送った → 作業中 → 応答が終わって IDLE (送ってよい状態に見える)
    const deps = fakeDeps([
      notReady,
      state({ bridgeStatus: "THINK", cliState: "busy" }),
      state({ bridgeStatus: "IDLE" }),
      state({ bridgeStatus: "IDLE" }),
    ]);
    vi.mocked(deps.conversationState).mockReturnValue("has-conversation");
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "already_started",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.firstPrompt.get("s1")).toEqual({
      state: "not_sent",
      reason: "already_started",
    });
  });

  it("待っている間に Ark のチャットから送られたら (記録が先に not_sent になる) 送らない", async () => {
    const deps = fakeDeps([notReady, notReady, state(), state()]);
    vi.mocked(deps.readLaunchState).mockImplementation(
      (() => {
        const seq = [notReady, notReady, state(), state()];
        let i = 0;
        return () => {
          // 2 回目の観測の前に、人が session:send で送った
          if (i === 1) {
            deps.firstPrompt.transition("s1", "pending", {
              state: "not_sent",
              reason: "already_started",
            });
          }
          return seq[Math.min(i++, seq.length - 1)] ?? null;
        };
      })()
    );
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "already_started",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });

  it("人が送ったあとに待ちが切れても、already_started の記録を timeout で上書きしない", async () => {
    const deps = fakeDeps([notReady]);
    vi.mocked(deps.readLaunchState).mockImplementation(() => {
      deps.firstPrompt.transition("s1", "pending", {
        state: "not_sent",
        reason: "already_started",
      });
      return notReady;
    });
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "already_started",
    });
    expect(deps.firstPrompt.get("s1")).toEqual({
      state: "not_sent",
      reason: "already_started",
    });
  });

  it("送ったあとに同じセッションで呼ばれても (再試行)、送り直さない", async () => {
    const deps = fakeDeps([state()]);
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: true,
    });
    // 行は sent のまま。送る権利 (pending → sent) はもう取れない
    vi.mocked(deps.firstPrompt.begin).mockImplementation(() => {});
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "already_started",
    });
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    expect(deps.firstPrompt.get("s1")).toEqual({ state: "sent" });
  });

  it("会話が無いと確かめられなければ (transcript を読めない) 送らない", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.conversationState).mockReturnValue("unknown");
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toMatchObject({
      sent: false,
      reason: "error",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(deps.firstPrompt.get("s1")).toMatchObject({
      state: "not_sent",
      reason: "error",
    });
  });

  it("本物の DB の行で、1 回だけ送って sent を残す", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ark-first-prompt-"));
    const db = new SessionDatabase(path.join(dir, "test.db"));
    try {
      db.upsertSession({
        id: "s1",
        worktreeId: "wt1",
        worktreePath: "/r/app-fix",
        status: "active",
      });
      const deps = {
        ...fakeDeps([state(), state()]),
        firstPrompt: {
          begin: (id: string) => db.beginFirstPrompt(id),
          transition: (
            id: string,
            from: "pending" | "sent",
            to: FirstPromptRecord
          ) => db.transitionFirstPrompt(id, from, to),
        },
      };
      expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
        sent: true,
      });
      expect(db.getFirstPrompt("s1")).toEqual({ state: "sent" });
      // 行が無いセッションでは pending にできないので、送らずに error を返す
      expect(
        await deliverFirstPrompt(deps, "nowhere", "x", WAIT)
      ).toMatchObject({ sent: false, reason: "error" });
      expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("記録を読み書きできなくても reject しない", async () => {
    const deps = fakeDeps([state(), state()]);
    vi.mocked(deps.firstPrompt.begin).mockImplementation(() => {
      throw new Error("db locked");
    });
    vi.mocked(deps.firstPrompt.transition).mockImplementation(() => {
      throw new Error("db locked");
    });
    expect(await deliverFirstPrompt(deps, "s1", "x", WAIT)).toEqual({
      sent: false,
      reason: "error",
      detail: "db locked",
    });
    expect(deps.sendMessage).not.toHaveBeenCalled();
  });
});

describe("replyWithin", () => {
  /** 予算の待ちだけをすぐ終わらせる (delivery の時計とは別) */
  const instant = { sleep: vi.fn(async () => {}) };

  it("送り終えていれば sent で返す", async () => {
    expect(
      await replyWithin(instant, Promise.resolve({ sent: true }), 1_000)
    ).toEqual({
      firstPrompt: "sent",
      promptSent: true,
      message: "最初の文を送りました",
    });
  });

  it("送れなかったと分かっていれば not_sent と理由を返す", async () => {
    const reply = await replyWithin(
      instant,
      Promise.resolve<PromptDelivery>({ sent: false, reason: "gone" }),
      1_000
    );
    expect(reply).toMatchObject({ firstPrompt: "not_sent", promptSent: false });
    expect(reply.message).toContain("止められた");
  });

  it("予算の内に終わらなければ pending で返し、送信は続く", async () => {
    let resolve: (value: PromptDelivery) => void = () => {};
    const delivery = new Promise<PromptDelivery>(r => {
      resolve = r;
    });
    const reply = await replyWithin(instant, delivery, 1_000);
    expect(reply.firstPrompt).toBe("pending");
    expect(reply.promptSent).toBe(false);
    expect(reply.message).toContain("task_list");
    resolve({ sent: true });
    expect(await delivery).toEqual({ sent: true });
  });

  it("予算を使い切っていても (負の値) 待たずに返す", async () => {
    const sleep = vi.fn(async () => {});
    await replyWithin({ sleep }, new Promise<PromptDelivery>(() => {}), -5);
    expect(sleep).toHaveBeenCalledWith(0);
  });

  it("返すまでの上限は、Claude Code の打ち切り (60 秒) より短い", () => {
    expect(TASK_START_REPLY_BUDGET_MS).toBeLessThan(60_000);
  });

  it("起動が送れる状態にならなくても (2026-12-06 の事例)、task_start は予算の内に返し、Ark は待ち続けて送る", async () => {
    // 予算の 40 秒を過ぎても起動を確かめられず、100 秒後に送れる状態になる
    const notReady = state({ cliState: null });
    const deps = fakeDeps([...Array(200).fill(notReady), state(), state()]);
    const started = await startTask(
      deps,
      { repoPath: "/r/app", name: "fix", prompt: "直して" },
      DEFAULT_WAIT
    );
    // 予算の待ちは、delivery の時計で 40 秒たったところで切れる
    let budgetEnds: () => void = () => {};
    const budget = {
      sleep: () =>
        new Promise<void>(r => {
          budgetEnds = r;
        }),
    };
    const replying = replyWithin(
      budget,
      started.delivery,
      TASK_START_REPLY_BUDGET_MS
    );
    budgetEnds();
    const reply = await replying;
    expect(reply.firstPrompt).toBe("pending");
    expect(deps.sendMessage).not.toHaveBeenCalled();
    expect(await started.delivery).toEqual({ sent: true });
    expect(deps.sendMessage).toHaveBeenCalledTimes(1);
    expect(deps.firstPrompt.get("s1")).toEqual({ state: "sent" });
  });
});

describe("waitForPeerName", () => {
  /** sleep で時計が進む偽の時計 */
  function clock(start = 0) {
    let t = start;
    return {
      now: () => t,
      sleep: vi.fn(async (ms: number) => {
        t += ms;
      }),
    };
  }
  const found = { name: "app-fix-e5", missing: null } as const;
  const notFound = { name: null, missing: "not_found" } as const;

  it("名前がすぐ取れれば待たずに返す", async () => {
    const c = clock();
    expect(await waitForPeerName(c, () => found, 5_000)).toEqual(found);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it("状態ファイルが書かれるまで読み直す", async () => {
    const c = clock();
    const results = [notFound, notFound, found];
    const read = vi.fn(() => results.shift() ?? found);
    expect(await waitForPeerName(c, read, 5_000, 500)).toEqual(found);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("期限を超えて待たない (最後に読んだ理由を返す)", async () => {
    const c = clock(1_000);
    expect(await waitForPeerName(c, () => notFound, 2_200, 500)).toEqual(
      notFound
    );
    expect(c.now()).toBe(2_200);
    for (const [ms] of c.sleep.mock.calls) expect(ms).toBeLessThanOrEqual(500);
  });

  it("期限を過ぎていれば 1 回だけ読んで返す (task_start の返すまでの上限を使い切ったとき)", async () => {
    const c = clock(10_000);
    const read = vi.fn(() => notFound);
    expect(await waitForPeerName(c, read, 9_000)).toEqual(notFound);
    expect(read).toHaveBeenCalledTimes(1);
    expect(c.sleep).not.toHaveBeenCalled();
  });

  it("unsupported は待っても変わらないので、すぐ返す", async () => {
    const c = clock();
    const unsupported = { name: null, missing: "unsupported" } as const;
    expect(await waitForPeerName(c, () => unsupported, 5_000)).toEqual(
      unsupported
    );
    expect(c.sleep).not.toHaveBeenCalled();
  });
});
