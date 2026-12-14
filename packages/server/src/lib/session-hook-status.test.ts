import { describe, expect, it } from "vitest";
import {
  applySessionHookEvent,
  cliStateForMerge,
  findSessionIdByCwd,
  type HookStatusEntry,
  type HookStatusInput,
  parseSessionHookPayload,
  resolveHookSessionId,
  resolveHookStatus,
  SCREEN_STALE_MS,
  type SessionHookEvent,
  SessionHookStatusStore,
} from "./session-hook-status.js";

const CLAUDE_ID = "063cd8ed-e8d0-4dc1-9c51-1533684444a9";

function ev(
  event: string,
  extra: Partial<SessionHookEvent> = {}
): SessionHookEvent {
  return {
    event,
    claudeSessionId: CLAUDE_ID,
    cwd: "/repo",
    toolName: null,
    agentId: null,
    source: null,
    backgroundTasks: [],
    backgroundTaskId: null,
    ...extra,
  };
}

/** 裏で動くサブエージェントを n 件並べた background_tasks */
function agents(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `a${i}`,
    type: "subagent",
  }));
}

/** イベントを順に当てて、最後の記録を返す */
function run(
  events: SessionHookEvent[],
  start = 1_000
): HookStatusEntry | null {
  let entry: HookStatusEntry | null = null;
  events.forEach((e, i) => {
    entry = applySessionHookEvent(entry, e, start + i * 100);
  });
  return entry;
}

describe("parseSessionHookPayload", () => {
  it("2.1.337 の Stop の JSON から判定に使う欄だけを取る", () => {
    const parsed = parseSessionHookPayload({
      session_id: CLAUDE_ID,
      transcript_path: "/x.jsonl",
      cwd: "/repo",
      hook_event_name: "Stop",
      stop_hook_active: false,
      last_assistant_message: "done",
      background_tasks: [{ id: "t1", type: "subagent", status: "running" }],
      session_crons: [],
    });
    expect(parsed).toEqual({
      event: "Stop",
      claudeSessionId: CLAUDE_ID,
      cwd: "/repo",
      toolName: null,
      agentId: null,
      source: null,
      backgroundTasks: [{ id: "t1", type: "subagent" }],
      backgroundTaskId: null,
    });
  });

  it("サブエージェントの PostToolUse から、裏に回した Bash の id を取る (2.1.337 の実測の形)", () => {
    const parsed = parseSessionHookPayload({
      hook_event_name: "PostToolUse",
      agent_id: "ad2f69f1225bb8324",
      tool_name: "Bash",
      tool_input: { command: "sleep 40", run_in_background: true },
      tool_response: {
        stdout: "",
        backgroundTaskId: "bkqr648zv",
      },
    });
    expect(parsed).toMatchObject({
      agentId: "ad2f69f1225bb8324",
      backgroundTaskId: "bkqr648zv",
    });
  });

  it("background_tasks の数え方 (2.1.337 の実測の形)", () => {
    const parsed = parseSessionHookPayload({
      hook_event_name: "Stop",
      background_tasks: [
        {
          id: "ae1c9acc1c83fd76d",
          type: "subagent",
          status: "running",
          description: "sleep 40を実行",
          agent_type: "general-purpose",
        },
        {
          id: "bjwg02xj4",
          type: "shell",
          status: "running",
          description: "40秒待機する (バックグラウンド)",
          command: "sleep 40",
        },
        null,
      ],
    });
    expect(parsed?.backgroundTasks).toEqual([
      { id: "ae1c9acc1c83fd76d", type: "subagent" },
      { id: "bjwg02xj4", type: "shell" },
    ]);
    if (!parsed) return;
    // サブエージェントは数え、本体の裏のシェルは数えない
    expect(applySessionHookEvent(null, parsed, 1)).toMatchObject({
      activity: "background",
      backgroundAgents: 1,
      subagentShellIds: [],
    });
  });

  it("イベント名が無い・オブジェクトでなければ null", () => {
    expect(parseSessionHookPayload(null)).toBeNull();
    expect(parseSessionHookPayload("Stop")).toBeNull();
    expect(parseSessionHookPayload({ session_id: CLAUDE_ID })).toBeNull();
  });
});

describe("applySessionHookEvent", () => {
  it("1 ターン: 送信 → 道具 → 結果 → 終了", () => {
    expect(run([ev("UserPromptSubmit")])?.activity).toBe("thinking");
    expect(
      run([ev("UserPromptSubmit"), ev("PreToolUse", { toolName: "Bash" })])
        ?.activity
    ).toBe("tool");
    expect(
      run([
        ev("UserPromptSubmit"),
        ev("PreToolUse", { toolName: "Bash" }),
        ev("PostToolUse", { toolName: "Bash" }),
      ])?.activity
    ).toBe("thinking");
    const done = run([
      ev("UserPromptSubmit"),
      ev("PreToolUse", { toolName: "Bash" }),
      ev("PostToolUse", { toolName: "Bash" }),
      ev("Stop"),
    ]);
    expect(done).toMatchObject({ activity: "idle", stoppedAt: 1_300 });
  });

  it("許可の画面と AskUserQuestion は awaiting", () => {
    expect(
      run([
        ev("UserPromptSubmit"),
        ev("PreToolUse", { toolName: "Bash" }),
        ev("PermissionRequest", { toolName: "Bash" }),
      ])?.activity
    ).toBe("awaiting");
    expect(
      run([
        ev("UserPromptSubmit"),
        ev("PreToolUse", { toolName: "AskUserQuestion" }),
      ])?.activity
    ).toBe("awaiting");
  });

  it("失敗した道具の後も作業中、API エラーでの終了 (StopFailure) は idle", () => {
    expect(run([ev("PreToolUse"), ev("PostToolUseFailure")])?.activity).toBe(
      "thinking"
    );
    expect(run([ev("UserPromptSubmit"), ev("StopFailure")])).toMatchObject({
      activity: "idle",
      stoppedAt: 1_100,
    });
  });

  it("次のターンが始まれば stoppedAt は消える", () => {
    const entry = run([
      ev("UserPromptSubmit"),
      ev("Stop"),
      ev("UserPromptSubmit"),
    ]);
    expect(entry).toMatchObject({ activity: "thinking", stoppedAt: null });
  });

  it("裏のサブエージェントが残る Stop は background にし、数を持つ", () => {
    expect(
      run([ev("UserPromptSubmit"), ev("Stop", { backgroundTasks: agents(2) })])
    ).toMatchObject({ activity: "background", backgroundAgents: 2 });
  });

  it("サブエージェントが自分の作業を裏に回すと、残ったシェルを数えて background を保つ (実測の順)", () => {
    const sub = { agentId: "ad2f" };
    const shell = { id: "bkqr648zv", type: "shell" };
    const subagent = { id: "ad2f", type: "subagent" };
    const entry = run([
      ev("UserPromptSubmit"),
      ev("PreToolUse", { toolName: "Agent" }),
      ev("PostToolUse", { toolName: "Agent" }),
      ev("Stop", { backgroundTasks: [subagent] }),
      ev("PreToolUse", { ...sub, toolName: "Bash" }),
      ev("PostToolUse", {
        ...sub,
        toolName: "Bash",
        backgroundTaskId: "bkqr648zv",
      }),
      ev("SubagentStop", { ...sub, backgroundTasks: [subagent, shell] }),
      // サブエージェントの途中の報告で本体が起こされる。サブエージェントは一覧から消える
      ev("UserPromptSubmit"),
      ev("Stop", { backgroundTasks: [shell] }),
    ]);
    expect(entry).toMatchObject({
      activity: "background",
      backgroundAgents: 1,
      subagentShellIds: ["bkqr648zv"],
    });
    // シェルが終わり、サブエージェントが再開して本体を起こす
    if (!entry) return;
    const after = applySessionHookEvent(
      applySessionHookEvent(entry, ev("UserPromptSubmit"), 50_000),
      ev("Stop"),
      51_000
    );
    expect(after).toMatchObject({
      activity: "idle",
      backgroundAgents: 0,
      subagentShellIds: [],
    });
  });

  it("本体が裏に回したシェルだけが残る Stop は idle (dev server で作業中に張り付かない)", () => {
    expect(
      run([
        ev("UserPromptSubmit"),
        ev("PostToolUse", { toolName: "Bash", backgroundTaskId: "dev1" }),
        ev("Stop", { backgroundTasks: [{ id: "dev1", type: "shell" }] }),
      ])
    ).toMatchObject({ activity: "idle", backgroundAgents: 0 });
  });

  it("workflow は数え、monitor は数えない", () => {
    expect(
      run([
        ev("Stop", {
          backgroundTasks: [
            { id: "w", type: "workflow" },
            { id: "m", type: "monitor" },
          ],
        }),
      ])
    ).toMatchObject({ activity: "background", backgroundAgents: 1 });
  });

  it("裏の作業が終わって本体が起こされ、裏の作業の無い Stop で idle に進む", () => {
    const entry = run([
      ev("UserPromptSubmit"),
      ev("Stop", { backgroundTasks: agents(1) }),
      // 裏の作業の終わり (または x で止めた) の通知で本体が起こされる
      ev("UserPromptSubmit"),
      ev("Stop"),
    ]);
    expect(entry).toMatchObject({ activity: "idle", backgroundAgents: 0 });
    expect(entry?.stoppedAt).not.toBeNull();
  });

  it("/clear: SessionEnd で捨て、SessionStart(clear) で idle から始め直す", () => {
    const working = run([ev("UserPromptSubmit")]);
    expect(applySessionHookEvent(working, ev("SessionEnd"), 2_000)).toBeNull();
    const restarted = run([
      ev("UserPromptSubmit"),
      ev("SessionEnd"),
      ev("SessionStart", { source: "clear", claudeSessionId: "new-id" }),
    ]);
    expect(restarted).toMatchObject({
      activity: "idle",
      stoppedAt: null,
      claudeSessionId: "new-id",
    });
  });

  it("自動 compact の SessionStart は作業中のターンを崩さない", () => {
    expect(
      run([ev("UserPromptSubmit"), ev("SessionStart", { source: "compact" })])
        ?.activity
    ).toBe("thinking");
    expect(run([ev("SessionStart", { source: "compact" })])).toBeNull();
  });

  it("サブエージェントの道具は採らず、許可と質問だけ採る", () => {
    const stopped = run([ev("UserPromptSubmit"), ev("Stop")]);
    // 本体が止まったあと裏のサブエージェントが道具を使っても idle のまま
    expect(
      applySessionHookEvent(
        stopped,
        ev("PreToolUse", { toolName: "Bash", agentId: "a1" }),
        5_000
      )
    ).toBe(stopped);
    // 本体の awaiting をサブエージェントの道具が消さない
    const awaiting = run([ev("PermissionRequest", { toolName: "Bash" })]);
    expect(
      applySessionHookEvent(
        awaiting,
        ev("PostToolUse", { agentId: "a1" }),
        5_000
      )?.activity
    ).toBe("awaiting");
    // サブエージェントの許可と質問はユーザーの操作が要る
    expect(
      applySessionHookEvent(
        stopped,
        ev("PermissionRequest", { agentId: "a1" }),
        5_000
      )?.activity
    ).toBe("awaiting");
    expect(
      applySessionHookEvent(
        stopped,
        ev("PreToolUse", { toolName: "AskUserQuestion", agentId: "a1" }),
        5_000
      )?.activity
    ).toBe("awaiting");
  });

  it("本体の Stop の後に来る SubagentStop や知らないイベントは無視する", () => {
    const stopped = run([ev("UserPromptSubmit"), ev("Stop")]);
    expect(
      applySessionHookEvent(stopped, ev("SubagentStop", { agentId: "a" }), 9)
    ).toBe(stopped);
    expect(applySessionHookEvent(stopped, ev("Notification"), 9)).toBe(stopped);
  });
});

function entry(
  activity: HookStatusEntry["activity"],
  at = 10_000,
  extra: Partial<HookStatusEntry> = {}
): HookStatusEntry {
  return {
    activity,
    at,
    claudeSessionId: CLAUDE_ID,
    stoppedAt: null,
    backgroundAgents: 0,
    subagentShellIds: [],
    ...extra,
  };
}

function cli(
  state: "busy" | "waiting" | "idle",
  updatedAt: number,
  sessionId: string | null = CLAUDE_ID
) {
  return { state, updatedAt, sessionId };
}

function resolve(input: Partial<HookStatusInput>) {
  return resolveHookStatus({
    entry: null,
    cliSupported: true,
    cliRecord: null,
    screen: "IDLE",
    now: 20_000,
    ...input,
  });
}

describe("resolveHookStatus (状態ファイルを読める環境)", () => {
  it("hook がまだ来ていなければ何も言わない (画面判定へ)", () => {
    expect(resolve({ cliRecord: cli("busy", 1) })).toBeNull();
  });

  it("hook の主張を状態に写す", () => {
    const record = cli("busy", 9_000);
    expect(resolve({ entry: entry("thinking"), cliRecord: record })).toBe(
      "THINK"
    );
    expect(resolve({ entry: entry("tool"), cliRecord: record })).toBe("TOOL");
    expect(
      resolve({ entry: entry("awaiting"), cliRecord: cli("waiting", 9_000) })
    ).toBe("AWAITING");
    expect(
      resolve({ entry: entry("idle"), cliRecord: cli("idle", 9_000) })
    ).toBe("IDLE");
  });

  describe("裏のサブエージェントが残る Stop (background)", () => {
    const bg = entry("background", 10_000, {
      stoppedAt: 10_000,
      backgroundAgents: 1,
      subagentShellIds: [],
    });

    it("状態ファイルが Stop のあと idle になっても、画面が入力待ちでも作業中", () => {
      expect(
        resolve({ entry: bg, cliRecord: cli("idle", 10_050), screen: "IDLE" })
      ).toBe("TOOL");
    });

    it("状態ファイルが busy のまま更新時刻が止まっていても作業中", () => {
      expect(resolve({ entry: bg, cliRecord: cli("busy", 5_000) })).toBe(
        "TOOL"
      );
    });

    it("Stop より後に状態ファイルが waiting なら待ち", () => {
      expect(resolve({ entry: bg, cliRecord: cli("waiting", 11_000) })).toBe(
        "AWAITING"
      );
    });

    it("claude が落ちた (状態ファイルが読めない)・会話 id が違うなら hook を捨てる", () => {
      expect(resolve({ entry: bg, cliRecord: null })).toBeNull();
      expect(
        resolve({ entry: bg, cliRecord: cli("idle", 11_000, "other") })
      ).toBeNull();
    });
  });

  it("画面判定が拾えない許可の画面も、hook なら待ちと出す", () => {
    expect(
      resolve({
        entry: entry("awaiting"),
        cliRecord: cli("waiting", 10_001),
        screen: "IDLE",
      })
    ).toBe("AWAITING");
  });

  it("Esc で中断 (Stop が来ない): 状態ファイルの idle が新しければ hook を捨てる", () => {
    for (const activity of ["thinking", "tool", "awaiting"] as const) {
      expect(
        resolve({ entry: entry(activity), cliRecord: cli("idle", 10_500) })
      ).toBeNull();
    }
  });

  it("hook より古い idle では捨てない (状態ファイルの更新が遅れているだけ)", () => {
    expect(
      resolve({ entry: entry("thinking"), cliRecord: cli("idle", 9_999) })
    ).toBe("THINK");
  });

  it("許可したあと (PostToolUse まで hook が無い): 新しい busy で作業中に戻す", () => {
    expect(
      resolve({ entry: entry("awaiting"), cliRecord: cli("busy", 10_200) })
    ).toBe("TOOL");
  });

  it("hook を取りこぼした許可の画面: 新しい waiting で待ちにする", () => {
    expect(
      resolve({ entry: entry("tool"), cliRecord: cli("waiting", 10_200) })
    ).toBe("AWAITING");
  });

  it("hook は idle でも、新しい waiting なら待ち (UserPromptSubmit を経ないターン)", () => {
    expect(
      resolve({ entry: entry("idle"), cliRecord: cli("waiting", 10_500) })
    ).toBe("AWAITING");
    // idle の hook を状態ファイルの idle で捨てはしない
    expect(
      resolve({ entry: entry("idle"), cliRecord: cli("idle", 10_500) })
    ).toBe("IDLE");
  });

  it("claude のクラッシュ・終了 (生きた状態ファイルが無い) では hook を捨てる", () => {
    expect(resolve({ entry: entry("tool"), cliRecord: null })).toBeNull();
    expect(resolve({ entry: entry("idle"), cliRecord: null })).toBeNull();
  });

  it("hook の無い claude を手で起動し直した (会話 id が違う) なら hook を捨てる", () => {
    expect(
      resolve({
        entry: entry("tool"),
        cliRecord: cli("busy", 1, "another-session"),
      })
    ).toBeNull();
  });

  it("画面に claude 自体の異常 (ERR) が出ていれば画面に譲る", () => {
    expect(
      resolve({
        entry: entry("thinking"),
        cliRecord: cli("busy", 1),
        screen: "ERR",
      })
    ).toBeNull();
  });
});

describe("resolveHookStatus (/proc の無い環境)", () => {
  const base = { cliSupported: false, cliRecord: null } as const;

  it("hook の主張をそのまま出す", () => {
    expect(
      resolve({ ...base, entry: entry("tool"), screen: "IDLE", now: 10_500 })
    ).toBe("TOOL");
  });

  it("作業中なのに画面が入力待ちのまま一定時間たてば、画面判定へ戻す", () => {
    const at = 10_000;
    expect(
      resolve({
        ...base,
        entry: entry("thinking", at),
        screen: "IDLE",
        now: at + SCREEN_STALE_MS,
      })
    ).toBe("THINK");
    expect(
      resolve({
        ...base,
        entry: entry("thinking", at),
        screen: "READY",
        now: at + SCREEN_STALE_MS + 1,
      })
    ).toBeNull();
  });

  it("idle なのに画面が作業中か待ちなら、画面判定へ戻す", () => {
    for (const screen of ["THINK", "TOOL", "AWAITING"] as const) {
      expect(
        resolve({ ...base, entry: entry("idle"), screen, now: 10_100 })
      ).toBeNull();
    }
    expect(
      resolve({ ...base, entry: entry("idle"), screen: "IDLE", now: 10_100 })
    ).toBe("IDLE");
  });

  it("background は画面が入力待ちでも、/proc のない環境では SCREEN_STALE_MS までは作業中", () => {
    expect(
      resolve({
        ...base,
        entry: entry("background", 10_000, { backgroundAgents: 1 }),
        screen: "IDLE",
        now: 10_000 + SCREEN_STALE_MS - 1,
      })
    ).toBe("TOOL");
    expect(
      resolve({
        ...base,
        entry: entry("background", 10_000, { backgroundAgents: 1 }),
        screen: "IDLE",
        now: 10_000 + SCREEN_STALE_MS + 1,
      })
    ).toBeNull();
  });

  it("awaiting なのに画面が作業中なら、許可されたとみて画面に合わせる", () => {
    expect(
      resolve({
        ...base,
        entry: entry("awaiting"),
        screen: "TOOL",
        now: 10_100,
      })
    ).toBe("TOOL");
  });
});

describe("cliStateForMerge", () => {
  it("Stop より前に書かれた busy では格上げしない", () => {
    expect(
      cliStateForMerge("IDLE", entry("idle", 10_000), cli("busy", 9_000))
    ).toBeNull();
  });

  it("Stop より後の busy (裏のサブエージェント) では格上げする", () => {
    expect(
      cliStateForMerge("IDLE", entry("idle", 10_000), cli("busy", 11_000))
    ).toBe("busy");
  });

  it("hook が何も言えないときは状態ファイルをそのまま使う", () => {
    expect(cliStateForMerge(null, null, cli("busy", 1))).toBe("busy");
    expect(cliStateForMerge(null, null, null)).toBeNull();
  });
});

describe("resolveHookSessionId", () => {
  const lookup = {
    hasSession: (id: string) => id === "abc123",
    sessionIdByWorktree: (cwd: string) => (cwd === "/repo" ? "byCwd" : null),
  };

  it("ARK_SESSION_ID を優先する", () => {
    expect(resolveHookSessionId("abc123", "/repo", lookup)).toBe("abc123");
  });

  it("環境変数が無い・知らない id なら cwd で引く", () => {
    expect(resolveHookSessionId("", "/repo", lookup)).toBe("byCwd");
    expect(resolveHookSessionId("zzz", "/repo", lookup)).toBe("byCwd");
    expect(resolveHookSessionId(["abc123"], "/repo", lookup)).toBe("byCwd");
  });

  it("形のおかしい id は使わない", () => {
    expect(resolveHookSessionId("abc/../x", null, lookup)).toBeNull();
  });

  it("どちらでも引けなければ null (Ark 管理外の claude)", () => {
    expect(resolveHookSessionId(undefined, "/elsewhere", lookup)).toBeNull();
    expect(resolveHookSessionId(undefined, null, lookup)).toBeNull();
  });
});

describe("SessionHookStatusStore", () => {
  it("セッションごとに記録し、SessionEnd で消す", () => {
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1);
    store.apply("s2", ev("UserPromptSubmit"), 1);
    store.apply("s1", ev("Stop"), 5);
    expect(store.get("s1")?.activity).toBe("idle");
    expect(store.getStoppedAt("s1")).toBe(5);
    expect(store.getStoppedAt("s2")).toBeNull();
    store.apply("s2", ev("SessionEnd"), 6);
    expect(store.get("s2")).toBeNull();
  });

  it("retainOnly で消えたセッションの記録を捨てる", () => {
    const store = new SessionHookStatusStore();
    store.apply("s1", ev("UserPromptSubmit"), 1);
    store.apply("s2", ev("UserPromptSubmit"), 1);
    store.retainOnly(["s2"]);
    expect(store.get("s1")).toBeNull();
    expect(store.get("s2")).not.toBeNull();
  });
});

describe("findSessionIdByCwd", () => {
  const sessions = [
    { id: "repo", worktreePath: "/w/app" },
    { id: "nested", worktreePath: "/w/app/.claude/worktrees/x" },
    { id: "sibling", worktreePath: "/w/app-old" },
  ];

  it("サブディレクトリの cwd でも、それを含む worktree を引く", () => {
    expect(findSessionIdByCwd("/w/app", sessions)).toBe("repo");
    expect(findSessionIdByCwd("/w/app/packages/web", sessions)).toBe("repo");
  });

  it("入れ子の worktree は最も深いものを採る", () => {
    expect(findSessionIdByCwd("/w/app/.claude/worktrees/x/src", sessions)).toBe(
      "nested"
    );
  });

  it("名前の前方だけが一致する別の worktree は採らない", () => {
    expect(findSessionIdByCwd("/w/app-old/src", sessions)).toBe("sibling");
    expect(findSessionIdByCwd("/w/application", sessions)).toBeNull();
  });

  it("空の worktree は採らず、ルートの worktree は全体を含む", () => {
    expect(
      findSessionIdByCwd("/outside", [{ id: "empty", worktreePath: "" }])
    ).toBeNull();
    expect(
      findSessionIdByCwd("/outside", [{ id: "root", worktreePath: "/" }])
    ).toBe("root");
  });
});
