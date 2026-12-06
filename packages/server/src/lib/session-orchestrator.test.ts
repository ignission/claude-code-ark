/**
 * SessionOrchestrator のテスト
 *
 * - startSession の新規作成と既存セッションの再利用
 * - restartSession の kill→再作成
 * - 復元時の CLAUDE_CONFIG_DIR の検出
 *
 * 外部依存（TmuxManager / TtydManager / SessionDatabase）はモック化する。
 * vi.mock のhoist仕様に依存するため、import文より前にmock宣言を行う。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// TmuxManager / TtydManager / SessionDatabase のシングルトンをモック化。
// SessionOrchestrator は constructor で `tmuxManager.getAllSessions()` を呼ぶため、
// 必ず import 前にスタブを用意する。
import { cleanupLegacyContextSettings } from "./legacy-context-settings-cleanup.js";

vi.mock("./tmux-manager.js", async () => {
  const { EventEmitter } = await import("node:events");
  // EventEmitter継承のスタブ（on/emit が必要）
  class TmuxManagerStub extends EventEmitter {
    getAllSessions = vi.fn(() => []);
    getSession = vi.fn();
    getSessionByWorktree = vi.fn();
    createSession = vi.fn();
    killSession = vi.fn();
    sendKeys = vi.fn();
    sendSpecialKey = vi.fn();
    capturePane = vi.fn();
    capturePaneVisible = vi.fn();
    setClaudeMcpConfigPath = vi.fn();
    // restoreExistingSessions → detectEnvConfigDir が参照する (env 無し = not-set)
    getEnv = vi.fn(() => ({ ok: false, failure: { kind: "not-set" } }));
    getPaneEnv = vi.fn(() => ({ ok: false, failure: { kind: "not-set" } }));
    getPaneCurrentCommand = vi.fn();
  }
  const tmuxManager = new TmuxManagerStub();
  // 複数の SessionOrchestrator インスタンス（各testで生成）が listener を追加するため
  // 上限警告を抑制する
  tmuxManager.setMaxListeners(0);
  return { tmuxManager };
});

// CLI の状態ファイル読み取りは実機の ~/.claude/sessions を見るため、
// テストでは常に「読めない」に固定する (格上げは bridge-collector 側で検証)
vi.mock("./cli-session-status.js", async importOriginal => {
  const actual =
    await importOriginal<typeof import("./cli-session-status.js")>();
  return {
    ...actual,
    cliSessionStatusReader: { recordFor: vi.fn(() => null) },
  };
});

vi.mock("./ttyd-manager.js", async () => {
  const { EventEmitter } = await import("node:events");
  class TtydManagerStub extends EventEmitter {
    startInstance = vi.fn(async (sessionId: string) => ({
      sessionId,
      port: 7681,
      tmuxSessionName: "ark-stub",
      basePath: `/ttyd/${sessionId}`,
    }));
    stopInstance = vi.fn();
    getInstance = vi.fn();
    cleanup = vi.fn();
  }
  const ttydManager = new TtydManagerStub();
  ttydManager.setMaxListeners(0);
  return { ttydManager };
});

vi.mock("./database.js", () => {
  const db = {
    getSessionByWorktreePath: vi.fn(),
    upsertSession: vi.fn(),
    replaceSession: vi.fn(),
    updateSessionRepoPath: vi.fn(),
    updateSessionStatus: vi.fn(),
    deleteSession: vi.fn(),
    getResumeAttemptId: vi.fn(() => null),
    getResumeAttempt: vi.fn(() => null),
    setResumeAttemptTmuxId: vi.fn(() => true),
    setResumeAttemptId: vi.fn(() => true),
    clearResumeAttemptIfMatches: vi.fn(() => true),
  };
  return { db };
});

// どの会話を戻すかの判定は実機の ~/.claude/projects を見るため差し替える
// (判定そのものは session-resume.test.ts で検証する)
vi.mock("./session-resume.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./session-resume.js")>();
  return { ...actual, chooseResumeTarget: vi.fn() };
});

// child_process は deriveRepoPath() の execFileSync 用にモック。
// worktreePath==="/path/to/work" → repoPath==="/repo" を返す。
vi.mock("./legacy-context-settings-cleanup.js", () => ({
  cleanupLegacyContextSettings: vi.fn(() => ({
    changed: false,
    removedHooks: 0,
    removedDeny: [],
  })),
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => "/repo/.git\n"),
}));

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BoardMcpServer } from "./board-mcp-server.js";
// BoardSessionRegistry は単純な token→worktreePath の in-memory map なので
// モック化せず実体を使い、register/resolve/unregister の実挙動を検証する。
import { BoardSessionRegistry } from "./board-mcp-server.js";
import { db } from "./database.js";
import { SessionOrchestrator } from "./session-orchestrator.js";
import {
  chooseResumeTarget,
  RESUME_CONFIRM_DELAY_MS,
} from "./session-resume.js";
import { tmuxManager } from "./tmux-manager.js";
import { ttydManager } from "./ttyd-manager.js";

const mockedDb = vi.mocked(db);
const mockedCleanup = vi.mocked(cleanupLegacyContextSettings);
const mockedTmux = vi.mocked(tmuxManager);
const mockedTtyd = vi.mocked(ttydManager);
const mockedChooseResumeTarget = vi.mocked(chooseResumeTarget);

/**
 * テスト用のtmuxセッション雛形
 */
function makeTmuxSession(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "sess-id-1",
    tmuxSessionName: "ark-sess1",
    worktreePath: "/path/to/work",
    createdAt: new Date(),
    lastActivity: new Date(),
    status: "running" as const,
    ...overrides,
  };
}

describe("SessionOrchestrator - セッションの起動と再起動", () => {
  let orchestrator: SessionOrchestrator;

  beforeEach(() => {
    vi.clearAllMocks();

    // tmux: 既存セッションなし、createSessionは新規セッションを返す
    mockedTmux.getAllSessions.mockReturnValue([]);
    mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
    mockedTmux.getSession.mockReturnValue(undefined);
    mockedTmux.createSession.mockResolvedValue(makeTmuxSession());

    // ttyd: 起動成功、未起動状態を返す
    mockedTtyd.getInstance.mockReturnValue(undefined);
    mockedTtyd.startInstance.mockResolvedValue({
      sessionId: "sess-id-1",
      port: 7681,
      tmuxSessionName: "ark-sess1",
      basePath: "/ttyd/sess-id-1",
    } as never);

    // db: sessionは未設定
    mockedDb.getSessionByWorktreePath.mockReturnValue(null);

    orchestrator = new SessionOrchestrator();
  });

  // ============================================================
  // startSession - 新規作成パス
  // ============================================================

  describe("startSession (新規作成)", () => {
    it("worktreePath だけで createSession が呼ばれる (CLAUDE_CONFIG_DIR を注入しない)", async () => {
      const managed = await orchestrator.startSession(
        "wt-1",
        "/path/to/work",
        "/repo"
      );

      expect(mockedTmux.createSession).toHaveBeenCalledTimes(1);
      expect(mockedTmux.createSession.mock.calls[0]).toEqual(["/path/to/work"]);
      expect(orchestrator.getSessionConfigDir(managed.id)).toBeNull();
    });
  });

  // ============================================================
  // startSession - tmux が消えたセッションを同じ会話で戻す
  // ============================================================

  describe("startSession (tmux が消えたセッションを戻す)", () => {
    const CLAUDE_ID = "0b5c3f2e-8d1a-4c7b-9e6f-123456789abc";
    const dormantRow = {
      id: "old-tmux-id",
      worktreeId: "wt-1",
      worktreePath: "/path/to/work",
      status: "active",
      createdAt: new Date(),
      lastDiagramPath: ".claude/diagrams/x.diagram.html",
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("resumeIfDormant が無ければ判定せず、新しく起動する (task_start / worktree 作成)", async () => {
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      await orchestrator.startSession("wt-1", "/path/to/work", "/repo");
      expect(mockedChooseResumeTarget).not.toHaveBeenCalled();
      expect(mockedDb.setResumeAttemptId).not.toHaveBeenCalled();
      expect(mockedTmux.createSession.mock.calls[0]).toEqual(["/path/to/work"]);
    });

    it("行が残っていれば、試す ID を起動より前に記録してから --resume で起こす", async () => {
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "resume",
        claudeSessionId: CLAUDE_ID,
      });
      const managed = await orchestrator.startSession(
        "wt-1",
        "/path/to/work",
        "/repo",
        { resumeIfDormant: true }
      );
      expect(mockedChooseResumeTarget).toHaveBeenCalledWith("/path/to/work", {
        resumeAttemptId: null,
      });
      expect(mockedDb.setResumeAttemptId).toHaveBeenCalledWith(
        "/path/to/work",
        CLAUDE_ID
      );
      expect(
        mockedDb.setResumeAttemptId.mock.invocationCallOrder[0]
      ).toBeLessThan(mockedTmux.createSession.mock.invocationCallOrder[0]);
      expect(mockedTmux.createSession.mock.calls[0]).toEqual([
        "/path/to/work",
        { resumeSessionId: CLAUDE_ID },
      ]);
      expect(managed.lastDiagramPath).toBe(dormantRow.lastDiagramPath);
    });

    it("行が無ければ戻す対象ではない (null を渡す)", async () => {
      mockedChooseResumeTarget.mockReturnValue({
        kind: "fresh",
        reason: "not-dormant",
      });
      await orchestrator.startSession("wt-1", "/path/to/work", "/repo", {
        resumeIfDormant: true,
      });
      expect(mockedChooseResumeTarget).toHaveBeenCalledWith(
        "/path/to/work",
        null
      );
      expect(mockedDb.setResumeAttemptId).not.toHaveBeenCalled();
      expect(mockedTmux.createSession.mock.calls[0]).toEqual(["/path/to/work"]);
    });

    it("前に試した ID は判定に渡り、2 回目は新しく起動する", async () => {
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedDb.getResumeAttemptId.mockReturnValueOnce(CLAUDE_ID as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "fresh",
        reason: "already-attempted",
      });
      await orchestrator.startSession("wt-1", "/path/to/work", "/repo", {
        resumeIfDormant: true,
      });
      expect(mockedChooseResumeTarget).toHaveBeenCalledWith("/path/to/work", {
        resumeAttemptId: CLAUDE_ID,
      });
      expect(mockedDb.setResumeAttemptId).not.toHaveBeenCalled();
      expect(mockedTmux.createSession.mock.calls[0]).toEqual(["/path/to/work"]);
    });

    it("tmux の作成に失敗したら (claude は起動していない) 試した記録を消す", async () => {
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "resume",
        claudeSessionId: CLAUDE_ID,
      });
      mockedTmux.createSession.mockRejectedValueOnce(new Error("tmux down"));
      await expect(
        orchestrator.startSession("wt-1", "/path/to/work", "/repo", {
          resumeIfDormant: true,
        })
      ).rejects.toThrow("tmux down");
      expect(mockedDb.clearResumeAttemptIfMatches).toHaveBeenCalledWith(
        "/path/to/work",
        CLAUDE_ID
      );
    });

    it("サーバーの起動時に、試行で起動した tmux が残っていれば確かめ直す", () => {
      vi.useFakeTimers();
      // 復元は worktree が実在しないセッションを掃除するので、実在するパスを使う
      const livePath = os.tmpdir();
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ id: "live-1", worktreePath: livePath }),
      ] as never);
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedDb.getResumeAttempt.mockReturnValueOnce({
        claudeSessionId: CLAUDE_ID,
        tmuxSessionId: "live-1",
      } as never);
      mockedTmux.getPaneCurrentCommand.mockReturnValue({
        ok: true,
        value: "claude",
      });
      new SessionOrchestrator();
      vi.advanceTimersByTime(RESUME_CONFIRM_DELAY_MS);
      expect(mockedTmux.getPaneCurrentCommand).toHaveBeenCalledWith("live-1");
      expect(mockedDb.clearResumeAttemptIfMatches).toHaveBeenCalledWith(
        livePath,
        CLAUDE_ID
      );
    });

    it("試行のあとに新しく起動した tmux では確かめない (新しい claude を再開の成功と取り違えない)", () => {
      vi.useFakeTimers();
      const livePath = os.tmpdir();
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ id: "fresh-1", worktreePath: livePath }),
      ] as never);
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedDb.getResumeAttempt.mockReturnValueOnce({
        claudeSessionId: CLAUDE_ID,
        tmuxSessionId: "attempt-1",
      } as never);
      mockedTmux.getPaneCurrentCommand.mockReturnValue({
        ok: true,
        value: "claude",
      });
      new SessionOrchestrator();
      vi.advanceTimersByTime(RESUME_CONFIRM_DELAY_MS);
      expect(mockedTmux.getPaneCurrentCommand).not.toHaveBeenCalled();
      expect(mockedDb.clearResumeAttemptIfMatches).not.toHaveBeenCalled();
    });

    it("試行で起動した tmux の ID を記録する", async () => {
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "resume",
        claudeSessionId: CLAUDE_ID,
      });
      const managed = await orchestrator.startSession(
        "wt-1",
        "/path/to/work",
        "/repo",
        { resumeIfDormant: true }
      );
      expect(mockedDb.setResumeAttemptTmuxId).toHaveBeenCalledWith(
        "/path/to/work",
        CLAUDE_ID,
        managed.id
      );
    });

    it("しばらく後に claude が前面で動いていれば、試した記録を消す", async () => {
      vi.useFakeTimers();
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "resume",
        claudeSessionId: CLAUDE_ID,
      });
      mockedTmux.getPaneCurrentCommand.mockReturnValue({
        ok: true,
        value: "claude",
      });
      const managed = await orchestrator.startSession(
        "wt-1",
        "/path/to/work",
        "/repo",
        { resumeIfDormant: true }
      );
      expect(mockedDb.clearResumeAttemptIfMatches).not.toHaveBeenCalled();
      vi.advanceTimersByTime(RESUME_CONFIRM_DELAY_MS);
      expect(mockedTmux.getPaneCurrentCommand).toHaveBeenCalledWith(managed.id);
      expect(mockedDb.clearResumeAttemptIfMatches).toHaveBeenCalledWith(
        "/path/to/work",
        CLAUDE_ID
      );
    });

    it("シェルに戻っていたら (claude が終了した) 記録を残し、警告する", async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mockedDb.getSessionByWorktreePath.mockReturnValue(dormantRow as never);
      mockedChooseResumeTarget.mockReturnValue({
        kind: "resume",
        claudeSessionId: CLAUDE_ID,
      });
      mockedTmux.getPaneCurrentCommand.mockReturnValue({
        ok: true,
        value: "zsh",
      });
      await orchestrator.startSession("wt-1", "/path/to/work", "/repo", {
        resumeIfDormant: true,
      });
      vi.advanceTimersByTime(RESUME_CONFIRM_DELAY_MS);
      expect(mockedDb.clearResumeAttemptIfMatches).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("It will not be resumed again")
      );
      warn.mockRestore();
    });
  });

  // ============================================================
  // startSession - 既存セッション再利用パス
  // ============================================================

  describe("startSession (既存セッション再利用)", () => {
    it("worktreePath が空で復元されたセッションでは掃除しない", () => {
      // 空のまま渡すとサーバーの cwd (= Ark 自身の repo) を掃除してしまう。
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath: "" }),
      ]);
      mockedCleanup.mockClear();

      new SessionOrchestrator();

      expect(mockedCleanup).not.toHaveBeenCalled();
    });

    it("サーバー再起動で復元されたセッションの worktree も掃除する", async () => {
      // 復元は startSession を通らない。ここで掃除しないと、
      // 再起動で戻ってきた worktree だけ旧設定が残り続ける。
      // worktree が実在しないと孤児として扱われ、掃除の前に continue される。
      const restored = os.tmpdir();
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath: restored }),
      ]);
      mockedCleanup.mockClear();

      new SessionOrchestrator();

      expect(mockedCleanup).toHaveBeenCalledWith(restored);
    });

    it("既存セッションを再利用する経路でも legacy settings を掃除する", async () => {
      // 早期 return より前で掃除しないと、旧 hook が repo に残り続ける（#401 の指摘）。
      const orchestrator = new SessionOrchestrator();
      mockedTmux.getSessionByWorktree.mockReturnValue(makeTmuxSession());
      mockedCleanup.mockClear();

      await orchestrator.startSession("wt-1", "/path/to/work", "/repo");

      expect(mockedCleanup).toHaveBeenCalledWith("/path/to/work");
      expect(mockedTmux.createSession).not.toHaveBeenCalled();
    });
  });

  // ============================================================
  // restartSession
  // ============================================================

  describe("restartSession", () => {
    it("既存セッションをkillし、既定の設定ディレクトリで再起動する", async () => {
      // restartSession 用に getSession が古いセッションを返す
      const oldSession = makeTmuxSession({ id: "sess-id-1" });
      mockedTmux.getSession.mockReturnValue(oldSession);
      mockedDb.getSessionByWorktreePath.mockReturnValue({
        id: "sess-id-1",
        worktreeId: "wt-1",
        worktreePath: "/path/to/work",
        repoPath: "/repo",
        status: "active",
        createdAt: "2026-04-25T00:00:00Z",
        updatedAt: "2026-04-25T00:00:00Z",
      } as never);

      // 再作成では新しいIDのtmuxセッションが返る
      mockedTmux.createSession.mockResolvedValue(
        makeTmuxSession({
          id: "sess-id-2",
          tmuxSessionName: "ark-sess2",
        })
      );
      // 再作成後は既存セッションなし扱い
      mockedTmux.getSessionByWorktree.mockReturnValue(undefined);

      // ttyd start も新しいIDで応答
      mockedTtyd.startInstance.mockResolvedValue({
        sessionId: "sess-id-2",
        port: 7682,
        tmuxSessionName: "ark-sess2",
        basePath: "/ttyd/sess-id-2",
      } as never);

      const restarted = await orchestrator.restartSession("sess-id-1");

      // 古いセッションのteardown
      expect(mockedTtyd.stopInstance).toHaveBeenCalledWith("sess-id-1");
      expect(mockedTmux.killSession).toHaveBeenCalledWith("sess-id-1");

      // 新しいセッションは env を注入せずに起動される
      expect(mockedTmux.createSession.mock.calls.at(-1)).toEqual([
        "/path/to/work",
      ]);

      expect(restarted.id).toBe("sess-id-2");
      expect(orchestrator.getSessionConfigDir("sess-id-2")).toBeNull();
    });

    it("セッションが見つからない場合は throw", async () => {
      mockedTmux.getSession.mockReturnValue(undefined);
      await expect(
        orchestrator.restartSession("does-not-exist")
      ).rejects.toThrow(/Session not found/);
    });

    it("created → restarted → stopped の順で emit する (受信側の選択追従がイベント順序に依存するため)", async () => {
      const oldSession = makeTmuxSession({ id: "sess-id-1" });
      mockedTmux.getSession.mockReturnValue(oldSession);
      mockedDb.getSessionByWorktreePath.mockReturnValue({
        id: "sess-id-1",
        worktreeId: "wt-1",
        worktreePath: "/path/to/work",
        repoPath: "/repo",
        status: "active",
        createdAt: "2026-04-25T00:00:00Z",
        updatedAt: "2026-04-25T00:00:00Z",
      } as never);
      mockedTmux.createSession.mockResolvedValue(
        makeTmuxSession({ id: "sess-id-2", tmuxSessionName: "ark-sess2" })
      );
      mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
      mockedTtyd.startInstance.mockResolvedValue({
        sessionId: "sess-id-2",
        port: 7682,
        tmuxSessionName: "ark-sess2",
        basePath: "/ttyd/sess-id-2",
      } as never);

      const order: string[] = [];
      orchestrator.on("session:created", () => order.push("created"));
      orchestrator.on("session:restarted", () => order.push("restarted"));
      orchestrator.on("session:stopped", () => order.push("stopped"));
      let restartedPayload: unknown;
      orchestrator.on("session:restarted", payload => {
        restartedPayload = payload;
      });

      await orchestrator.restartSession("sess-id-1");

      // stopped を先に流すと、受信側で「選択中セッション消失」フォールバックが
      // session:restarted より先に走り、選択追従 (prev === oldSessionId) が
      // 失敗するため、この順序を仕様として固定する
      expect(order).toEqual(["created", "restarted", "stopped"]);
      expect(restartedPayload).toMatchObject({
        oldSessionId: "sess-id-1",
        session: { id: "sess-id-2" },
      });
    });

    it("同一セッションの並行再起動は直列化され、同じ新セッションを返す", async () => {
      const oldSession = makeTmuxSession({ id: "sess-id-1" });
      mockedTmux.getSession.mockReturnValue(oldSession);
      mockedDb.getSessionByWorktreePath.mockReturnValue({
        id: "sess-id-1",
        worktreeId: "wt-1",
        worktreePath: "/path/to/work",
        repoPath: "/repo",
        status: "active",
        createdAt: "2026-04-25T00:00:00Z",
        updatedAt: "2026-04-25T00:00:00Z",
      } as never);
      // 並行実行が直列化されない場合は2つの新セッションが作られてしまう
      mockedTmux.createSession
        .mockResolvedValueOnce(
          makeTmuxSession({ id: "sess-id-2", tmuxSessionName: "ark-sess2" })
        )
        .mockResolvedValueOnce(
          makeTmuxSession({ id: "sess-id-3", tmuxSessionName: "ark-sess3" })
        );
      mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
      mockedTtyd.startInstance
        .mockResolvedValueOnce({
          sessionId: "sess-id-2",
          port: 7682,
          tmuxSessionName: "ark-sess2",
          basePath: "/ttyd/sess-id-2",
        } as never)
        .mockResolvedValueOnce({
          sessionId: "sess-id-3",
          port: 7683,
          tmuxSessionName: "ark-sess3",
          basePath: "/ttyd/sess-id-3",
        } as never);

      const [r1, r2] = await Promise.all([
        orchestrator.restartSession("sess-id-1"),
        orchestrator.restartSession("sess-id-1"),
      ]);

      // 2つ目の呼び出しは進行中の再起動に相乗りし、新セッションは1つだけ
      expect(mockedTmux.createSession).toHaveBeenCalledTimes(1);
      expect(r1.id).toBe("sess-id-2");
      expect(r2.id).toBe("sess-id-2");
    });
  });

  describe("sendMessage", () => {
    it("tmux への投入後に status 更新が失敗しても throw せずログへ残す (#306)", () => {
      mockedTmux.getSession.mockReturnValue(makeTmuxSession());
      mockedDb.updateSessionStatus.mockImplementationOnce(() => {
        throw new Error("db locked");
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      expect(() => orchestrator.sendMessage("sess-id-1", "本文")).not.toThrow();

      expect(mockedTmux.sendKeys).toHaveBeenCalledWith("sess-id-1", "本文");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("db locked")
      );
      errorSpy.mockRestore();
    });

    it("tmux への投入自体の失敗はそのまま throw する", () => {
      mockedTmux.sendKeys.mockImplementationOnce(() => {
        throw new Error("Session not found");
      });

      expect(() => orchestrator.sendMessage("sess-id-1", "本文")).toThrow(
        "Session not found"
      );
      expect(mockedDb.updateSessionStatus).not.toHaveBeenCalled();
    });
  });
});

/**
 * board_write MCP (Task 4) の per-session token/mcp-config 注入まわりのテスト。
 *
 * BoardSessionRegistry は token→worktreePath の単純な in-memory map なので、
 * モック化せず実体を使って register/resolve/unregister の実挙動を検証する。
 * per-session mcp-config ファイルは実際に OS tmpdir 配下へ書き込まれるため、
 * 各テストで生成したファイルは afterEach で確実に削除する。
 */
describe("SessionOrchestrator - board MCP 注入 (Task 4)", () => {
  let orchestrator: SessionOrchestrator;
  const fakeBoardMcp = { getPort: () => 39123 } as unknown as BoardMcpServer;
  let writtenConfigPaths: string[] = [];
  /** テスト内で実際に作った worktree ディレクトリ (afterEach で削除する) */
  let createdWorktrees: string[] = [];

  /** 直近の setClaudeMcpConfigPath 呼び出しに渡された path (null なら例外) */
  function lastMcpConfigPath(): string {
    const calls = mockedTmux.setClaudeMcpConfigPath.mock.calls;
    const path = calls[calls.length - 1]?.[0];
    if (!path) throw new Error("setClaudeMcpConfigPath(path) が呼ばれていない");
    writtenConfigPaths.push(path);
    return path;
  }

  /** cfgPath の中身から ark-board の bearer token を取り出す */
  function readToken(cfgPath: string): string {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const auth = parsed.mcpServers["ark-board"].headers.Authorization as string;
    return auth.replace("Bearer ", "");
  }

  beforeEach(() => {
    vi.clearAllMocks();
    writtenConfigPaths = [];
    createdWorktrees = [];

    mockedTmux.getAllSessions.mockReturnValue([]);
    mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
    mockedTmux.getSession.mockReturnValue(undefined);
    mockedTmux.createSession.mockResolvedValue(makeTmuxSession());

    mockedTtyd.getInstance.mockReturnValue(undefined);
    mockedTtyd.startInstance.mockResolvedValue({
      sessionId: "sess-id-1",
      port: 7681,
      tmuxSessionName: "ark-sess1",
      basePath: "/ttyd/sess-id-1",
    } as never);

    mockedDb.getSessionByWorktreePath.mockReturnValue(null);

    orchestrator = new SessionOrchestrator();
  });

  afterEach(() => {
    for (const p of writtenConfigPaths) {
      try {
        fs.unlinkSync(p);
      } catch {
        // 既にテスト内で削除済み等は無視 (ベストエフォート)
      }
    }
    writtenConfigPaths = [];
    for (const dir of createdWorktrees) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    createdWorktrees = [];
  });

  it("setBoardMcp 未呼び出しなら MCP config が null になる", async () => {
    await orchestrator.startSession("wt-1", "/path/to/work", "/repo");

    expect(mockedTmux.setClaudeMcpConfigPath).toHaveBeenCalledWith(null);
    expect(mockedTmux.setClaudeMcpConfigPath).toHaveBeenCalledTimes(1);
  });

  it("setBoardMcp 後の新規セッションで per-session token を生成し、mcp-config を書いて registry に登録する", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);

    await orchestrator.startSession("wt-1", "/path/to/work", "/repo");

    const cfgPath = lastMcpConfigPath();
    expect(cfgPath).toContain("ark-board-mcp");
    expect(cfgPath.endsWith(".json")).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const server = parsed.mcpServers["ark-board"];
    expect(server.type).toBe("http");
    expect(server.url).toBe("http://127.0.0.1:39123/mcp");

    const token = readToken(cfgPath);
    expect(token).toMatch(/^[0-9a-f]{48}$/);
    // registry に (token → worktreePath) が実際に登録されている
    expect(registry.resolve(token)).toBe("/path/to/work");

    // token 秘匿: cfgPath (--mcp-config で ps aux 露出する) に token 文字列を
    // 含めない。token は内容の headers.Authorization のみに置く。
    expect(cfgPath).not.toContain(token);
    // ファイル名 (basename) も token と無関係なランダム id であること
    const basename = cfgPath.split("/").pop() ?? "";
    expect(basename).toMatch(/^[0-9a-f]{32}\.json$/);

    // 格納 dir が存在し 0700 (他ユーザーから列挙不可) で作られている
    const dir = cfgPath.slice(0, cfgPath.lastIndexOf("/"));
    expect(fs.existsSync(dir)).toBe(true);
    const dirMode = fs.statSync(dir).mode & 0o777;
    expect(dirMode).toBe(0o700);

    // bearer token を含むため 0600 で書かれている
    const mode = fs.statSync(cfgPath).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("既存セッション再利用パスでは token を発行しない (setClaudeMcpConfigPath も呼ばれない)", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);

    const existing = makeTmuxSession();
    mockedTmux.getSessionByWorktree.mockReturnValue(existing);

    await orchestrator.startSession("wt-1", "/path/to/work", "/repo");

    expect(mockedTmux.setClaudeMcpConfigPath).not.toHaveBeenCalled();
    expect(mockedTmux.createSession).not.toHaveBeenCalled();
  });

  it("stopSession で token を unregister し、per-session mcp-config ファイルを削除する", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);

    const managed = await orchestrator.startSession(
      "wt-1",
      "/path/to/work",
      "/repo"
    );
    const cfgPath = lastMcpConfigPath();
    const token = readToken(cfgPath);
    expect(registry.resolve(token)).toBe("/path/to/work");

    // stopSession は tmuxManager.getSession() から worktreePath を得る
    mockedTmux.getSession.mockReturnValue(makeTmuxSession());

    orchestrator.stopSession(managed.id);

    expect(registry.resolve(token)).toBeNull();
    expect(fs.existsSync(cfgPath)).toBe(false);
  });

  it("getAllSessions の孤児クリーンアップ (worktree 削除済み) でも token を unregister し mcp-config を削除する", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);

    await orchestrator.startSession("wt-1", "/path/to/work", "/repo");
    const cfgPath = lastMcpConfigPath();
    const token = readToken(cfgPath);
    expect(registry.resolve(token)).toBe("/path/to/work");

    // worktree 削除済みの状態。"/path/to/work" は実在しないパスなので
    // getAllSessions() の fs.existsSync 判定が false となり孤児として掃除される。
    // 掃除後は tmux 側からも消えるため 2 回目以降は空配列を返す。
    mockedTmux.getAllSessions
      .mockReturnValueOnce([makeTmuxSession()] as never)
      .mockReturnValue([]);

    orchestrator.getAllSessions();

    // 削除済み worktree を指す token が registry に残ると、その token での
    // board_write が「board scene の保存先 worktree が見つかりません」で
    // 失敗し続ける (realpathSync が ENOENT を投げ検証が null になるため)。
    expect(registry.resolve(token)).toBeNull();
    expect(fs.existsSync(cfgPath)).toBe(false);
  });

  it("setBoardMcp 時に、復元済みセッションの board token を cfg ファイルから registry へ復帰させる", async () => {
    // 稼働中の claude は起動時に渡された古い token を保持し続けるため、
    // サーバー再起動後もその token が解決できないと board_write が 401 で
    // 全滅する (セッションを作り直すまで復旧しない)。
    // worktree は実在させる (存在しないと復元時に孤児として掃除されてしまう)。
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "ark-restore-wt-"));
    createdWorktrees.push(worktree);

    const registry1 = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry1);
    mockedTmux.createSession.mockResolvedValue(
      makeTmuxSession({ worktreePath: worktree })
    );
    await orchestrator.startSession("wt-1", worktree, "/repo");
    const cfgPath = lastMcpConfigPath();
    const token = readToken(cfgPath);
    expect(registry1.resolve(token)).toBe(worktree);

    // --- サーバー再起動相当 ---
    // tmux セッションは生き残り、DB に cfgPath が永続化されている状態
    mockedTmux.getAllSessions.mockReturnValue([
      makeTmuxSession({ worktreePath: worktree }),
    ] as never);
    mockedDb.getSessionByWorktreePath.mockReturnValue({
      id: "sess-id-1",
      worktreeId: "wt-1",
      worktreePath: worktree,
      repoPath: "/repo",
      status: "active",
      boardMcpConfigPath: cfgPath,
      createdAt: "2026-07-19T00:00:00Z",
      updatedAt: "2026-07-19T00:00:00Z",
    } as never);

    const restarted = new SessionOrchestrator();
    const registry2 = new BoardSessionRegistry();
    restarted.setBoardMcp(fakeBoardMcp, registry2);

    expect(registry2.resolve(token)).toBe(worktree);
  });

  it("restartSession で新token を登録し、旧token を unregister する", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);

    await orchestrator.startSession("wt-1", "/path/to/work", "/repo");
    const oldCfgPath = lastMcpConfigPath();
    const oldToken = readToken(oldCfgPath);
    expect(registry.resolve(oldToken)).toBe("/path/to/work");

    // restartSession 用のスタブ設定 (既存の restartSession テストと同じ形)
    const oldSession = makeTmuxSession({ id: "sess-id-1" });
    mockedTmux.getSession.mockReturnValue(oldSession);
    mockedDb.getSessionByWorktreePath.mockReturnValue({
      id: "sess-id-1",
      worktreeId: "wt-1",
      worktreePath: "/path/to/work",
      repoPath: "/repo",
      status: "active",
      createdAt: "2026-04-25T00:00:00Z",
      updatedAt: "2026-04-25T00:00:00Z",
    } as never);
    mockedTmux.createSession.mockResolvedValue(
      makeTmuxSession({ id: "sess-id-2", tmuxSessionName: "ark-sess2" })
    );
    mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
    mockedTtyd.startInstance.mockResolvedValue({
      sessionId: "sess-id-2",
      port: 7682,
      tmuxSessionName: "ark-sess2",
      basePath: "/ttyd/sess-id-2",
    } as never);

    await orchestrator.restartSession("sess-id-1");

    const newCfgPath = lastMcpConfigPath();
    const newToken = readToken(newCfgPath);

    // 旧token は解除され、ファイルも削除されている
    expect(registry.resolve(oldToken)).toBeNull();
    expect(fs.existsSync(oldCfgPath)).toBe(false);
    // 新token は新しい worktreePath (変わらないので同じ値) で登録されている
    expect(registry.resolve(newToken)).toBe("/path/to/work");
  });

  it("tmuxManager.createSession が失敗したら mcp-config ファイルは削除され、tmuxManager の設定も null に戻る", async () => {
    const registry = new BoardSessionRegistry();
    orchestrator.setBoardMcp(fakeBoardMcp, registry);
    mockedTmux.createSession.mockRejectedValueOnce(new Error("boom"));

    await expect(
      orchestrator.startSession("wt-1", "/path/to/work", "/repo")
    ).rejects.toThrow("boom");

    // 1回目 (prepareBoardMcpConfig) で実際に書かれた path、
    // 2回目 (discardBoardMcpConfig の後始末) で null にリセットされる
    const calls = mockedTmux.setClaudeMcpConfigPath.mock.calls;
    expect(calls).toHaveLength(2);
    const cfgPath = calls[0]?.[0];
    if (!cfgPath) throw new Error("cfgPath not set");
    expect(calls[1]?.[0]).toBeNull();

    // 失敗時は registerBoardToken に到達しないため、後始末でファイルが消える
    // (createSession 失敗時点では registry.register も未実行)
    expect(fs.existsSync(cfgPath)).toBe(false);
  });
});

/**
 * tmux 読み取り失敗の区別 (#393)
 *
 * 以前は tmux 失敗と「値なし」が同じ null だったため、復元・再起動・停止の分岐が
 * 黙って「値なし」側へ進んでいた。ここでは tmux-failed のとき理由 (stderr) が
 * ログに残り、not-set / unsupported-platform は正常な「値なし」として静かに
 * 扱われることを検証する。
 */
describe("SessionOrchestrator - tmux 読み取り失敗の区別 (#393)", () => {
  const tmuxFailed = (command: string, stderr: string) => ({
    ok: false as const,
    failure: {
      kind: "tmux-failed" as const,
      command,
      status: 1,
      signal: null,
      stderr,
    },
  });
  const notSet = { ok: false as const, failure: { kind: "not-set" as const } };
  const unsupported = {
    ok: false as const,
    failure: { kind: "unsupported-platform" as const, platform: "darwin" },
  };
  const okValue = (value: string) => ({ ok: true as const, value });

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockedTmux.getAllSessions.mockReturnValue([]);
    mockedTmux.getSessionByWorktree.mockReturnValue(undefined);
    mockedTmux.getSession.mockReturnValue(undefined);
    mockedTmux.getEnv.mockReturnValue(notSet);
    mockedTmux.getPaneEnv.mockReturnValue(notSet);
    mockedTtyd.getInstance.mockReturnValue(undefined);
    mockedDb.getSessionByWorktreePath.mockReturnValue(null);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe("復元時の CLAUDE_CONFIG_DIR 検出 (detectEnvConfigDir)", () => {
    // 復元対象の worktree は実在する必要がある (orphan 判定を通すため)
    const worktreePath = os.tmpdir();

    it("session env が tmux-failed でも pane environ へフォールバックし、理由を警告に残す", () => {
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath }) as never,
      ]);
      mockedTmux.getEnv.mockReturnValue(
        tmuxFailed("show-environment", "no such session: ark-sess1")
      );
      mockedTmux.getPaneEnv.mockReturnValue(okValue("/home/u/.claude-work"));

      const orchestrator = new SessionOrchestrator();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("no such session: ark-sess1")
      );
      expect(orchestrator.getSessionConfigDir("sess-id-1")).toBe(
        "/home/u/.claude-work"
      );
    });

    it("not-set / unsupported-platform は正常な「値なし」なので警告せず既定の設定ディレクトリで復元する", () => {
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath }) as never,
      ]);
      mockedTmux.getEnv.mockReturnValue(notSet);
      mockedTmux.getPaneEnv.mockReturnValue(unsupported);

      const orchestrator = new SessionOrchestrator();

      expect(warnSpy).not.toHaveBeenCalled();
      expect(orchestrator.getSessionConfigDir("sess-id-1")).toBeNull();
    });

    it("session env と pane environ の両方が失敗したら両方の理由を警告に残す", () => {
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath }) as never,
      ]);
      mockedTmux.getEnv.mockReturnValue(
        tmuxFailed("show-environment", "no server running")
      );
      mockedTmux.getPaneEnv.mockReturnValue({
        ok: false,
        failure: {
          kind: "proc-error",
          code: "EACCES",
          message: "permission denied",
        },
      });

      new SessionOrchestrator();

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("no server running")
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("EACCES"));
    });
  });

  describe("getAllPreviews", () => {
    it("capture-pane が失敗したセッションは理由を 1 度だけ警告し、プレビューから除外する", () => {
      const orchestrator = new SessionOrchestrator();
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath: os.tmpdir() }) as never,
      ]);
      mockedTmux.capturePaneVisible.mockReturnValue(
        tmuxFailed("capture-pane", "can't find pane: ark-sess1")
      );

      expect(orchestrator.getAllPreviews()).toEqual([]);
      expect(orchestrator.getAllPreviews()).toEqual([]);

      const matching = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("can't find pane: ark-sess1")
      );
      expect(matching).toHaveLength(1);
    });

    it("会話 (JSONL) が見つからないセッションは lastUpdatedAt を null で載せる", () => {
      // 一覧の並べ替えに使う値。読めなくても preview 自体は落とさず、
      // クライアント側では「不明」としてセクションの最後へ回る
      const orchestrator = new SessionOrchestrator();
      const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "ark-wt-"));
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath }) as never,
      ]);
      mockedTmux.capturePaneVisible.mockReturnValue(
        okValue("直前の出力です\n> ")
      );

      const previews = orchestrator.getAllPreviews();
      expect(previews).toHaveLength(1);
      expect(previews[0].lastUpdatedAt).toBeNull();

      fs.rmSync(worktreePath, { recursive: true, force: true });
    });

    it("作業中でも入力待ちでも、画面の末尾をそのまま liveTail に載せる", () => {
      const orchestrator = new SessionOrchestrator();
      const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), "ark-wt-"));
      mockedTmux.getAllSessions.mockReturnValue([
        makeTmuxSession({ worktreePath }) as never,
      ]);
      const lines = Array.from({ length: 20 }, (_, i) => `出力${i}`);
      lines.push("✻ Cogitating… (32s · ↓ 1.2k tokens)", "", "");
      mockedTmux.capturePaneVisible.mockReturnValue(okValue(lines.join("\n")));

      const [busy] = orchestrator.getAllPreviews();
      expect(["THINK", "TOOL"]).toContain(busy.bridgeStatus);
      // 末尾空行を落とした最後の 12 行。中身は判定しない
      expect(busy.liveTail).toBe(
        [...lines.slice(9, 20), "✻ Cogitating… (32s · ↓ 1.2k tokens)"].join(
          "\n"
        )
      );

      mockedTmux.capturePaneVisible.mockReturnValue(
        okValue("直前の出力です\n> ")
      );
      const [idle] = orchestrator.getAllPreviews();
      expect(["THINK", "TOOL"]).not.toContain(idle.bridgeStatus);
      expect(idle.liveTail).toBe("直前の出力です\n> ");

      // 画面が空白だけのときは載せない
      mockedTmux.capturePaneVisible.mockReturnValue(okValue("\n  \n"));
      const [blank] = orchestrator.getAllPreviews();
      expect(blank.liveTail).toBeUndefined();

      fs.rmSync(worktreePath, { recursive: true, force: true });
    });
  });
});
