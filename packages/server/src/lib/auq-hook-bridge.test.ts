/**
 * auq-hook-bridge のテスト (hook の settings と、AskUserQuestion の回答待ち)
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./database.js", () => ({
  db: {
    getSetting: vi.fn(() => null),
    setSetting: vi.fn(),
  },
}));

vi.mock("./paths.js", () => ({
  getDataDir: vi.fn(() => "/tmp/ark-test-data"),
}));

import {
  AuqHookBridge,
  type AuqHookEvent,
  isAuqEndedByCli,
  isAuqEndedByScreen,
  nextPendingAuq,
  type PendingAuq,
  parseAuqHookEvent,
} from "./auq-hook-bridge.js";
import {
  BOARD_SESSION_CONTEXT,
  BOARD_SESSION_START_HOOK_FILENAME,
  BOARD_TURN_REMINDER,
  BOARD_TURN_REMINDER_HOOK_FILENAME,
} from "./board-session-start-hook.js";
import { getDataDir } from "./paths.js";
import { SCREEN_STALE_MS, SESSION_HOOK_EVENTS } from "./session-hook-status.js";

const mockedGetDataDir = vi.mocked(getDataDir);
const tempDirs: string[] = [];

function createDataDir(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ark-hook-settings-"))
  );
  tempDirs.push(dir);
  mockedGetDataDir.mockReturnValue(dir);
  return dir;
}

afterEach(() => {
  mockedGetDataDir.mockReturnValue("/tmp/ark-test-data");
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("AuqHookBridge - hooks settings", () => {
  it("状態の hook を各イベントに足す (claude を止めない・出力を捨てる・セッション id は環境変数)", () => {
    createDataDir();
    const settingsPath = new AuqHookBridge().writeSettingsFile(4012);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    for (const event of SESSION_HOOK_EVENTS) {
      const entries = settings.hooks[event] as Array<{
        matcher?: string;
        hooks: Array<{ command: string }>;
      }>;
      // UserPromptSubmit には会話の地図の念押しも並ぶので、状態の hook を中身で探す
      const status = entries.find(e =>
        e.hooks[0]?.command.includes("/api/internal/session-hook")
      ) as (typeof entries)[number];
      expect(status).toBeDefined();
      // matcher 無し = すべての道具・すべての source で発火する
      expect(status.matcher).toBeUndefined();
      const command = status.hooks[0].command;
      expect(command).toContain(
        '/api/internal/session-hook?ark_session=${ARK_SESSION_ID:-}"'
      );
      expect(command).toContain("-m 2");
      expect(command).toMatch(/>\/dev\/null 2>&1 \|\| true$/);
    }
    // AUQ は状態の hook で受ける。専用の hook は新しい settings に載せない
    expect(JSON.stringify(settings)).not.toContain("/api/internal/auq-event");
  });

  it("SessionStart と PreToolUse を同じ妥当な settings JSON に 0600 で書く", () => {
    const dataDir = createDataDir();
    const settingsPath = new AuqHookBridge().writeSettingsFile(4012);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));

    expect(Object.keys(settings.hooks)).toEqual([
      "SessionStart",
      ...SESSION_HOOK_EVENTS.filter(e => e !== "SessionStart"),
    ]);
    expect(settings.hooks.SessionStart[0]).toEqual({
      hooks: [
        {
          type: "command",
          command: `/bin/sh '${path.join(dataDir, BOARD_SESSION_START_HOOK_FILENAME)}'`,
        },
      ],
    });
    expect(settings.hooks.SessionStart[0].hooks[0].command).not.toContain(
      "このセッションにはボードペイン"
    );
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(
      fs.statSync(path.join(dataDir, BOARD_SESSION_START_HOOK_FILENAME)).mode &
        0o777
    ).toBe(0o600);
  });

  it("既存 settings と hook の mode を 0600 に矯正する", () => {
    const dataDir = createDataDir();
    const settingsPath = path.join(dataDir, "ark-claude-settings.json");
    const hookPath = path.join(dataDir, BOARD_SESSION_START_HOOK_FILENAME);
    fs.writeFileSync(settingsPath, "{}\n", { mode: 0o644 });
    fs.writeFileSync(hookPath, "old\n", { mode: 0o644 });
    fs.chmodSync(settingsPath, 0o644);
    fs.chmodSync(hookPath, 0o644);

    new AuqHookBridge().writeSettingsFile(4012);

    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(hookPath).mode & 0o777).toBe(0o600);
  });

  it("SessionStart hook はボードの説明を additionalContext として返す", () => {
    createDataDir();
    const settingsPath = new AuqHookBridge().writeSettingsFile(4012);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    const command = settings.hooks.SessionStart[0].hooks[0].command;

    // hook は stdin を読まず静的 JSON を返す契約なので、stdin を渡さない。
    // input を書き込むと子プロセスが先に終了して EPIPE になり、
    // 負荷のかかるフルスイートでだけ落ちる flaky になる。
    const stdout = execSync(command, {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    });
    const output = JSON.parse(stdout);

    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: BOARD_SESSION_CONTEXT,
      },
    });
    expect(output.hookSpecificOutput.additionalContext).toContain("board_open");
    expect(output.hookSpecificOutput.additionalContext).toContain("todo_add");
  });

  it("UserPromptSubmit では状態の報告に加えて、毎ターンの会話の地図の念押しを返す", () => {
    createDataDir();
    const settingsPath = new AuqHookBridge().writeSettingsFile(4012);
    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    const entries = settings.hooks.UserPromptSubmit as {
      hooks: { command: string }[];
    }[];
    expect(entries).toHaveLength(2);
    const command = entries[1]?.hooks[0]?.command as string;
    expect(command).toContain(BOARD_TURN_REMINDER_HOOK_FILENAME);
    const output = JSON.parse(
      execSync(command, {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      })
    );
    expect(output).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: BOARD_TURN_REMINDER,
      },
    });
    expect(BOARD_TURN_REMINDER).toContain("conversation-map.diagram.html");
  });
});

const QUESTIONS = [{ question: "どちらにしますか?", options: [] }];

function ev(partial: Partial<AuqHookEvent> & { event: string }): AuqHookEvent {
  return {
    toolName: null,
    toolUseId: null,
    agentId: null,
    source: null,
    questions: undefined,
    ...partial,
  };
}

const ask = (toolUseId: string | null, agentId: string | null = null) =>
  ev({
    event: "PreToolUse",
    toolName: "AskUserQuestion",
    toolUseId,
    agentId,
    questions: QUESTIONS,
  });

describe("parseAuqHookEvent", () => {
  it("PreToolUse の tool_use_id と質問を読む", () => {
    expect(
      parseAuqHookEvent({
        hook_event_name: "PreToolUse",
        tool_name: "AskUserQuestion",
        tool_use_id: "toolu_1",
        tool_input: { questions: QUESTIONS },
      })
    ).toEqual({
      event: "PreToolUse",
      toolName: "AskUserQuestion",
      toolUseId: "toolu_1",
      agentId: null,
      source: null,
      questions: QUESTIONS,
    });
  });

  it("イベント名が無ければ fallback を使う (旧い専用の受け口)", () => {
    expect(
      parseAuqHookEvent({ tool_name: "AskUserQuestion" }, "PreToolUse")?.event
    ).toBe("PreToolUse");
    expect(parseAuqHookEvent({ tool_name: "AskUserQuestion" })).toBeNull();
  });
});

describe("nextPendingAuq", () => {
  const pending = nextPendingAuq(null, ask("toolu_1"), 1000) as PendingAuq;

  it("PreToolUse(AskUserQuestion) で回答待ちが始まる", () => {
    expect(pending).toEqual({
      id: "toolu_1",
      at: 1000,
      agentId: null,
      questions: QUESTIONS,
    });
  });

  it("2 つの受け口から同じ質問が届いても、最初の受信のまま", () => {
    expect(nextPendingAuq(pending, ask("toolu_1"), 1050)).toBe(pending);
  });

  it("質問の後に来る PermissionRequest では終わらない", () => {
    expect(
      nextPendingAuq(
        pending,
        ev({ event: "PermissionRequest", toolName: "AskUserQuestion" }),
        1100
      )
    ).toBe(pending);
  });

  it("同じ tool_use_id の PostToolUse で終わる (選んで答えた)", () => {
    expect(
      nextPendingAuq(
        pending,
        ev({
          event: "PostToolUse",
          toolName: "AskUserQuestion",
          toolUseId: "toolu_1",
        }),
        2000
      )
    ).toBeNull();
  });

  it("本体が先へ進めば終わる (UserPromptSubmit / Stop / 別の道具)", () => {
    for (const next of [
      ev({ event: "UserPromptSubmit" }),
      ev({ event: "Stop" }),
      ev({ event: "PreToolUse", toolName: "Bash" }),
    ]) {
      expect(nextPendingAuq(pending, next, 2000)).toBeNull();
    }
  });

  it("裏のサブエージェントのイベントでは、本体の質問は終わらない", () => {
    expect(
      nextPendingAuq(
        pending,
        ev({ event: "PreToolUse", toolName: "Bash", agentId: "a1" }),
        2000
      )
    ).toBe(pending);
  });

  it("サブエージェントの質問は、そのサブエージェントが進めば終わる", () => {
    const sub = nextPendingAuq(null, ask("toolu_2", "a1"), 1000);
    expect(nextPendingAuq(sub, ev({ event: "UserPromptSubmit" }), 2000)).toBe(
      sub
    );
    expect(
      nextPendingAuq(sub, ev({ event: "PostToolUse", agentId: "a1" }), 2000)
    ).toBeNull();
  });

  it("compact 以外の SessionStart と SessionEnd で終わる", () => {
    expect(
      nextPendingAuq(
        pending,
        ev({ event: "SessionStart", source: "compact" }),
        2000
      )
    ).toBe(pending);
    expect(
      nextPendingAuq(
        pending,
        ev({ event: "SessionStart", source: "clear" }),
        2000
      )
    ).toBeNull();
    expect(
      nextPendingAuq(pending, ev({ event: "SessionEnd" }), 2000)
    ).toBeNull();
  });

  it("新しい質問は前の質問を置き換える", () => {
    expect(nextPendingAuq(pending, ask("toolu_3"), 3000)?.id).toBe("toolu_3");
  });

  it("質問の形が配列でなければ始めない", () => {
    expect(
      nextPendingAuq(
        null,
        ev({
          event: "PreToolUse",
          toolName: "AskUserQuestion",
          toolUseId: "x",
        }),
        1000
      )
    ).toBeNull();
  });
});

describe("isAuqEndedByCli", () => {
  const pending: PendingAuq = {
    id: "toolu_1",
    at: 1000,
    agentId: null,
    questions: QUESTIONS,
  };

  it("受信より後に waiting 以外へ変われば終わり (Esc で閉じた)", () => {
    expect(isAuqEndedByCli(pending, { state: "idle", updatedAt: 1500 })).toBe(
      true
    );
  });

  it("waiting のまま、受信より前の更新、状態ファイルが無いときは終わらない", () => {
    expect(
      isAuqEndedByCli(pending, { state: "waiting", updatedAt: 1500 })
    ).toBe(false);
    expect(isAuqEndedByCli(pending, { state: "busy", updatedAt: 999 })).toBe(
      false
    );
    expect(isAuqEndedByCli(pending, null)).toBe(false);
  });
});

describe("isAuqEndedByScreen", () => {
  const pending: PendingAuq = {
    id: "toolu_1",
    at: 1000,
    agentId: null,
    questions: QUESTIONS,
  };

  it("入力待ちのまま SCREEN_STALE_MS 過ぎたら終わり", () => {
    const later = 1000 + SCREEN_STALE_MS + 1;
    expect(isAuqEndedByScreen(pending, "IDLE", later)).toBe(true);
    expect(isAuqEndedByScreen(pending, "READY", later)).toBe(true);
    expect(isAuqEndedByScreen(pending, "AWAITING", later)).toBe(false);
    expect(isAuqEndedByScreen(pending, "IDLE", 1000 + SCREEN_STALE_MS)).toBe(
      false
    );
  });
});

describe("AuqHookBridge - 回答待ちの記録", () => {
  it("状態ファイルを読めない環境では、画面で終える", () => {
    const bridge = new AuqHookBridge();
    bridge.applyHookEvent("s1", ask("toolu_1"), 1000);
    const mac = { cliSupported: false, cli: null };
    bridge.reconcile("s1", { ...mac, status: "AWAITING", now: 20_000 });
    expect(bridge.getPending("s1")?.id).toBe("toolu_1");
    bridge.reconcile("s1", { ...mac, status: "IDLE", now: 20_000 });
    expect(bridge.getPending("s1")).toBeNull();
  });

  it("変わったときだけ listener を呼ぶ", () => {
    const bridge = new AuqHookBridge();
    const listener = vi.fn();
    bridge.onChange(listener);
    bridge.applyHookEvent("s1", ask("toolu_1"), 1000);
    bridge.applyHookEvent("s1", ask("toolu_1"), 1010);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bridge.getPending("s1")?.id).toBe("toolu_1");

    const linux = { cliSupported: true, status: "AWAITING" };
    bridge.reconcile("s1", {
      ...linux,
      cli: { state: "waiting", updatedAt: 1200 },
    });
    expect(listener).toHaveBeenCalledTimes(1);
    bridge.reconcile("s1", {
      ...linux,
      cli: { state: "idle", updatedAt: 1300 },
    });
    expect(listener).toHaveBeenLastCalledWith("s1", null);
    expect(bridge.getPending("s1")).toBeNull();
  });

  it("時間が経っても回答待ちを捨てない", () => {
    const bridge = new AuqHookBridge();
    bridge.applyHookEvent("s1", ask("toolu_1"), 0);
    expect(bridge.getPending("s1")?.id).toBe("toolu_1");
  });

  it("retainOnly で消えたセッションの記録を捨てる", () => {
    const bridge = new AuqHookBridge();
    bridge.applyHookEvent("s1", ask("toolu_1"), 1000);
    bridge.applyHookEvent("s2", ask("toolu_2"), 1000);
    bridge.retainOnly(["s2"]);
    expect(bridge.getPending("s1")).toBeNull();
    expect(bridge.getPending("s2")?.id).toBe("toolu_2");
  });
});
