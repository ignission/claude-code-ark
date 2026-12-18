// @vitest-environment jsdom

import type { ManagedSession, SlashCommandInfo } from "@ark/shared";
import { act, type ComponentProps, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getBoardNextActions } from "@/lib/board-next-actions-store";
import { requestChatDraft, takeChatDraft } from "@/lib/chat-draft-store";
import {
  LastReplyCard,
  SplitChatPane,
  type SplitChatPaneHandle,
} from "./SplitChatPane";

type ChatSocket = NonNullable<ComponentProps<typeof SplitChatPane>["socket"]>;

/**
 * on / off / emitだけを持つsocketの偽物。サーバーからのpushはemitServerで起こす。
 * `slash:list` だけはコールバック型なので、渡された候補をその場で返す
 */
/** `repo:mention-list` が返すリポジトリ。メンションのテストだけが入れる */
let mentionRepos: string[] = [];

function createFakeSocket(slashCommands: SlashCommandInfo[] = []) {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const fake = {
    on(event: string, handler: (data: unknown) => void) {
      const set = handlers.get(event) ?? new Set<(data: unknown) => void>();
      set.add(handler);
      handlers.set(event, set);
      return fake;
    },
    off(event: string, handler: (data: unknown) => void) {
      handlers.get(event)?.delete(handler);
      return fake;
    },
    emit: vi.fn((event: string, ...args: unknown[]) => {
      if (event === "repo:mention-list") {
        const reply = args[0] as
          | ((response: { repos?: string[] }) => void)
          | undefined;
        reply?.({ repos: mentionRepos });
        return fake;
      }
      if (event !== "slash:list") return fake;
      const callback = args[1] as
        | ((response: { commands?: SlashCommandInfo[] }) => void)
        | undefined;
      // 呼び出し元 (useSlashCommands の effect) は既に act の中なので、
      // ここで act を重ねるとレイアウト計測の effect と順序が入れ替わる
      callback?.({ commands: slashCommands });
      return fake;
    }),
  };
  const emitServer = (event: string, data: unknown) => {
    act(() => {
      for (const handler of handlers.get(event) ?? []) handler(data);
    });
  };
  return { socket: fake as unknown as ChatSocket, emitServer };
}

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = [];

function mount(element: ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(element));
  mountedRoots.push({ root, container });
  return container;
}

function makeSession(id: string): ManagedSession {
  return {
    id,
    worktreeId: `worktree-${id}`,
    worktreePath: `/worktrees/${id}`,
    status: "active",
    createdAt: new Date("2026-09-17T00:00:00Z"),
    tmuxSessionName: `tmux-${id}`,
    ttydPort: 4100,
    ttydUrl: `/ttyd/${id}/`,
  };
}

function renderChat(
  overrides: Partial<ComponentProps<typeof SplitChatPane>> = {},
  slashCommands: SlashCommandInfo[] = []
) {
  const { socket, emitServer } = createFakeSocket(slashCommands);
  const onSendMessage = vi.fn();
  const onSendKey = vi.fn();
  const element = (
    more: Partial<ComponentProps<typeof SplitChatPane>> = {}
  ) => (
    <SplitChatPane
      socket={socket}
      session={makeSession("s1")}
      isActive
      onSendMessage={onSendMessage}
      onSendKey={onSendKey}
      {...overrides}
      {...more}
    />
  );
  const container = mount(element());
  const { root } = mountedRoots[mountedRoots.length - 1];
  const rerender = (more: Partial<ComponentProps<typeof SplitChatPane>>) =>
    act(() => root.render(element(more)));
  return { container, emitServer, onSendMessage, onSendKey, rerender };
}

const line = (record: unknown) => JSON.stringify(record);

/** 依頼 → Read (完了) とBash (実行中) の2件のツール呼び出し */
const TOOL_SNAPSHOT = [
  line({
    type: "user",
    uuid: "u1",
    message: { role: "user", content: "テストを直して" },
  }),
  line({
    type: "assistant",
    uuid: "a1",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "Read",
          input: { file_path: "src/app.ts" },
        },
        {
          type: "tool_use",
          id: "t2",
          name: "Bash",
          input: { command: "pnpm test" },
        },
      ],
    },
  }),
  line({
    type: "user",
    uuid: "r1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }],
    },
  }),
];

function findButtonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(scope.querySelectorAll("button")).find(b =>
    b.textContent?.includes(text)
  );
  expect(button).toBeDefined();
  return button as HTMLButtonElement;
}

/** 制御されたtextareaに値を入れてReactのonChangeを起こす */
function typeInto(el: HTMLTextAreaElement, value: string): void {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value"
  )?.set;
  act(() => {
    setValue?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  for (const { root, container } of mountedRoots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  // navigator.clipboard を Object.defineProperty で差し替えるテストがあるので、
  // 他のテストへ漏れないよう毎回外す
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("SplitChatPane: 次の一手", () => {
  const snapshot = () => ({
    sessionId: "s1",
    lines: [
      line({
        type: "user",
        uuid: "u1",
        message: { role: "user", content: "直して" },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "n1",
              name: "mcp__ark-board__next_actions",
              input: { actions: [{ label: "CIを見る", prompt: "CIを見て" }] },
            },
          ],
        },
      }),
      line({
        type: "user",
        uuid: "r1",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "n1", content: "ok" }],
        },
      }),
    ],
  });

  it("地図を出している間 (hideLog) は入力欄の上に出さず、地図へ渡すのは続ける", () => {
    const { container, emitServer, rerender } = renderChat({
      bridgeStatus: "IDLE",
    });
    act(() => emitServer("session:jsonl-snapshot", snapshot()));
    const bar = () => container.querySelector('[data-testid="next-actions"]');
    expect(bar()).not.toBeNull();
    rerender({ bridgeStatus: "IDLE", hideLog: true });
    expect(bar()).toBeNull();
    expect(getBoardNextActions("s1")?.actions[0]?.label).toBe("CIを見る");
  });
});

describe("SplitChatPane: システムからの通知", () => {
  it("バックグラウンド作業の完了通知は発言の吹き出しではなく、要約1行の折りたたみで出す", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: [
        line({
          type: "user",
          uuid: "n1",
          origin: { kind: "task-notification" },
          message: {
            role: "user",
            content:
              "<task-notification>\n<task-id>btz</task-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>VMでビルドする completed</summary>\n</task-notification>",
          },
        }),
      ],
    });

    const row = findButtonByText(container, "VMでビルドする completed");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.textContent).toContain("完了");
    // 閉じている間は原文 (出力ファイルのパスなど) を出さない
    expect(container.textContent).not.toContain("/tmp/x.output");

    act(() => {
      row.click();
    });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("/tmp/x.output");
  });
});

describe("SplitChatPane: ツール行の折りたたみ", () => {
  it("連続するツール呼び出しを「作業N件」の1行に畳み、実行中の最新の1件だけを下に出す", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: TOOL_SNAPSHOT,
    });

    const summary = findButtonByText(container, "作業2件");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("pnpm test");
    expect(container.textContent).not.toContain("src/app.ts");
  });

  it("押すと既存のツール行が開き、実行中の行を二重に出さない", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: TOOL_SNAPSHOT,
    });

    const summary = findButtonByText(container, "作業2件");
    act(() => summary.click());

    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("src/app.ts");
    expect(container.textContent?.split("pnpm test")).toHaveLength(2);
  });

  it("末尾にいるとき、最後の「作業N件」を開くと末尾まで追従する", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: TOOL_SNAPSHOT,
    });

    // スクロール領域は本文 (chat-scroll-content) の親
    const scrollEl = container.querySelector<HTMLElement>(
      '[data-testid="chat-scroll-content"]'
    )?.parentElement;
    if (!scrollEl) throw new Error("スクロール領域が見つからない");

    // jsdomはレイアウトを計算しないため、scrollHeight/clientHeightを
    // 差し替えて「末尾付近にいる」状態を作る
    Object.defineProperty(scrollEl, "clientHeight", {
      value: 100,
      configurable: true,
    });
    Object.defineProperty(scrollEl, "scrollHeight", {
      value: 200,
      configurable: true,
    });
    scrollEl.scrollTop = 100; // 200 - 100 - 100 = 0 (< 100) → 末尾付近
    act(() => scrollEl.dispatchEvent(new Event("scroll")));

    const summary = findButtonByText(container, "作業2件");

    // 展開でまとまりの行が増え、コンテンツの高さが伸びたことを再現する
    Object.defineProperty(scrollEl, "scrollHeight", {
      value: 500,
      configurable: true,
    });
    act(() => summary.click());

    expect(scrollEl.scrollTop).toBe(500);
  });

  it("開いたまとまりでも実行中の行に「実行中」を示す", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: TOOL_SNAPSHOT,
    });

    const summary = findButtonByText(container, "作業2件");
    act(() => summary.click());

    const runningLabels = Array.from(
      container.querySelectorAll<HTMLElement>(".sr-only")
    ).filter(el => el.textContent === "実行中:");
    expect(runningLabels).toHaveLength(1);
  });
});

describe("SplitChatPane: ヘッダー行と回答待ちの質問の通知", () => {
  it("自前のヘッダー行 (busy表示・購読ドット) を出さない", () => {
    const { container } = renderChat({ bridgeStatus: "TOOL" });

    expect(container.querySelector("header")).toBeNull();
    expect(container.textContent).not.toContain("ツール実行中");
    expect(container.querySelector('[title="JSONL 購読中"]')).toBeNull();
  });

  it("サーバーが送る回答待ち (無ければ null) をそのまま onActiveAuqChange へ渡す", () => {
    const questions = [
      {
        question: "どちらにしますか？",
        options: [{ label: "A" }, { label: "B" }],
      },
    ];
    const onActiveAuqChange = vi.fn();
    const { emitServer } = renderChat({ onActiveAuqChange });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(null);

    emitServer("session:auq", {
      sessionId: "s1",
      auq: { id: "toolu_1", questions },
    });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith({
      toolUseId: "toolu_1",
      questions: [expect.objectContaining({ question: "どちらにしますか？" })],
    });

    // 別のセッションの値では変えない
    emitServer("session:auq", { sessionId: "s2", auq: null });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolUseId: "toolu_1" })
    );

    // 終わりもサーバーが送る
    emitServer("session:auq", { sessionId: "s1", auq: null });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(null);
  });

  it("回答待ちの間は入力欄の文を送らず、残したまま端末を開く", () => {
    const onOpenTerminal = vi.fn();
    const { container, emitServer, onSendMessage } = renderChat({
      onOpenTerminal,
    });
    emitServer("session:auq", {
      sessionId: "s1",
      auq: {
        id: "toolu_1",
        questions: [{ question: "どちら?", options: [{ label: "A" }] }],
      },
    });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    ) as HTMLTextAreaElement;
    typeInto(textarea, "続けて");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="送信"]')
        ?.click()
    );
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("続けて");

    // 回答待ちが終われば送れる
    emitServer("session:auq", { sessionId: "s1", auq: null });
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="送信"]')
        ?.click()
    );
    expect(onSendMessage).toHaveBeenCalledWith("続けて");
  });

  it("回答待ちの質問があっても、選択肢のカードは出さない", () => {
    const { container, emitServer } = renderChat({ bridgeStatus: "AWAITING" });
    emitServer("session:auq", {
      sessionId: "s1",
      auq: {
        id: "toolu_1",
        questions: [
          { question: "どちらにしますか？", options: [{ label: "A" }] },
        ],
      },
    });
    expect(container.textContent).not.toContain("どちらにしますか？");
    expect(container.textContent).not.toContain("確認待ち");
  });

  it("JSONLのイベント列が変わるたびに、最初の履歴が届いたかと一緒にonEventsChangeで渡す", () => {
    const onEventsChange = vi.fn();
    const { emitServer } = renderChat({ onEventsChange });
    expect(onEventsChange).toHaveBeenLastCalledWith([], false);
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: [
        line({
          type: "assistant",
          uuid: "a1",
          message: {
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "直しました。" }],
          },
        }),
      ],
    });
    expect(onEventsChange).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({
          kind: "assistant-text",
          text: "直しました。",
          endTurn: true,
        }),
      ],
      true
    );
  });
});

/** 要約・外部画像・サブエージェント・回答済みの質問を含む履歴 */
const DECORATED_SNAPSHOT = [
  line({
    type: "user",
    uuid: "c1",
    isCompactSummary: true,
    message: { role: "user", content: "これまでの要約" },
  }),
  line({
    type: "assistant",
    uuid: "a1",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "図です ![構成図](https://example.com/a.png)" },
      ],
    },
  }),
  line({
    type: "assistant",
    uuid: "sc1",
    isSidechain: true,
    message: {
      role: "assistant",
      content: [{ type: "text", text: "調べた結果" }],
    },
  }),
  line({
    type: "assistant",
    uuid: "q1",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "auq1",
          name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "どちらにしますか？",
                options: [{ label: "A" }, { label: "B" }],
              },
            ],
          },
        },
      ],
    },
  }),
  line({
    type: "user",
    uuid: "q1r",
    toolUseResult: { answers: { "どちらにしますか？": "A" } },
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "auq1",
          content: '"どちらにしますか？"="A"',
        },
      ],
    },
  }),
];

describe("SplitChatPane: アイコン", () => {
  it("絵文字をアイコンに使わない", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: DECORATED_SNAPSHOT,
    });

    const text = container.textContent ?? "";
    expect(text).toContain("会話を要約しました");
    expect(text).toContain("構成図");
    expect(text).toContain("サブエージェント");
    expect(text).toContain("質問への回答");
    expect(text).not.toMatch(/⚙|❓|⏳|🧵|🖼|✂|🎨|🖥|▸|▾/u);
  });
});

describe("SplitChatPane: 入力欄", () => {
  it("送信ボタンは空のあいだ押せず、入力して押すと送信し、送信中の吹き出しを出す", () => {
    const { container, onSendMessage } = renderChat();
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    );
    const send = container.querySelector<HTMLButtonElement>(
      'button[aria-label="送信"]'
    );
    expect(textarea).not.toBeNull();
    expect(send?.disabled).toBe(true);

    typeInto(textarea as HTMLTextAreaElement, "ログイン画面を作って");
    expect(send?.disabled).toBe(false);

    act(() => send?.click());
    expect(onSendMessage).toHaveBeenCalledWith("ログイン画面を作って");
    expect(container.querySelector('svg[aria-label="送信中"]')).not.toBeNull();
    expect(container.textContent).toContain("ログイン画面を作って");
  });
});

describe("SplitChatPane: 端末の帯", () => {
  const strip = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      'button[data-testid="chat-terminal-strip"]'
    );
  const tail = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-testid="chat-live-tail"]');
  const clip = (container: HTMLElement) => tail(container)?.parentElement;
  const text = "⏺ Bash(pnpm test)\n✻ Cogitating… (32s · ↓ 1.2k tokens)";

  it("画面の末尾を、状態に関係なく加工せずに出す", () => {
    for (const bridgeStatus of [
      "THINK",
      "TOOL",
      "IDLE",
      "READY",
      "AWAITING",
      "STOP",
      undefined,
    ] as const) {
      const { container } = renderChat({
        bridgeStatus,
        liveTail: text,
        onOpenTerminal: vi.fn(),
      });
      expect(tail(container)?.textContent).toBe(text);
    }
  });

  it("帯は会話の流れの外、入力欄のすぐ上に置く", () => {
    const { container } = renderChat({
      bridgeStatus: "THINK",
      liveTail: text,
      onOpenTerminal: vi.fn(),
    });
    const scroller = container.querySelector(
      '[data-testid="chat-scroll-content"]'
    )?.parentElement;
    const textarea = container.querySelector(
      'textarea[aria-label="メッセージ"]'
    );

    expect(scroller?.contains(strip(container))).toBe(false);
    const following = (a: Node | null | undefined, b: Node | null) =>
      Boolean(
        a &&
          b &&
          a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
      );
    expect(following(scroller, strip(container))).toBe(true);
    expect(following(strip(container), textarea)).toBe(true);
  });

  it("高さは行数に関係なく8行ぶんで、下端に寄せて切り、折り返さない", () => {
    const short = renderChat({ liveTail: "1行だけ", onOpenTerminal: vi.fn() });
    const long = renderChat({
      liveTail: Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n"),
      onOpenTerminal: vi.fn(),
    });

    for (const { container } of [short, long]) {
      // 行の高さ16px x 8行
      expect(clip(container)?.style.height).toBe("128px");
      expect(clip(container)?.className).toContain("overflow-hidden");
      expect(clip(container)?.className).toContain("justify-end");
      expect(tail(container)?.className).toContain("whitespace-pre");
      expect(tail(container)?.className).not.toContain("overflow-x-auto");
    }
    // 中身は切り詰めず、そのまま持つ (見せる範囲は枠で切る)
    expect(tail(long.container)?.textContent).toContain("line 0");
    expect(tail(long.container)?.textContent).toContain("line 19");
  });

  it("帯の全体が1つのボタンで、押すと onOpenTerminal を呼ぶ。中身は読み上げない", () => {
    const onOpenTerminal = vi.fn();
    const { container } = renderChat({ liveTail: text, onOpenTerminal });
    const button = strip(container);

    expect(button?.getAttribute("aria-label")).toBe("端末を開く");
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.contains(tail(container) ?? null)).toBe(true);
    expect(tail(container)?.closest('[aria-hidden="true"]')).not.toBeNull();
    // 開くことが分かるアイコンを持つ
    expect(button?.querySelector("svg")).not.toBeNull();

    act(() => button?.click());
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it("画面の末尾が無いときは、1行の高さで「端末を開く」とだけ出す", () => {
    for (const liveTail of [undefined, ""]) {
      const onOpenTerminal = vi.fn();
      const { container } = renderChat({ liveTail, onOpenTerminal });
      const button = strip(container);

      expect(button).not.toBeNull();
      expect(tail(container)).toBeNull();
      expect(button?.textContent).toBe("端末を開く");
      expect(
        button?.querySelector<HTMLElement>(
          '[data-testid="chat-terminal-strip-body"]'
        )?.style.height
      ).toBe("16px");

      act(() => button?.click());
      expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    }
  });

  it("onOpenTerminal が無ければ、画面の末尾があっても帯を出さない", () => {
    const { container } = renderChat({ bridgeStatus: "THINK", liveTail: text });

    expect(strip(container)).toBeNull();
    expect(tail(container)).toBeNull();
  });

  it("モバイルの配置でも、入力欄の上に帯を出す", () => {
    const onOpenTerminal = vi.fn();
    const { container } = renderChat({
      liveTail: text,
      layout: "mobile",
      onOpenTerminal,
    });
    const stack = container.querySelector('[data-testid="floating-composer"]');

    expect(stack?.contains(strip(container))).toBe(true);
    expect(tail(container)?.textContent).toBe(text);
  });
});

describe("SplitChatPane: スラッシュコマンドの補完", () => {
  const COMMANDS: SlashCommandInfo[] = [
    { name: "/clear", source: "built-in" },
    { name: "/compact", source: "built-in" },
  ];
  const menu = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-testid="chat-slash-menu"]');

  it.each(["pane", "mobile"] as const)(
    "候補は入力欄を基準に出す (帯の上へ離さない): layout=%s",
    layout => {
      const { container } = renderChat(
        {
          layout,
          liveTail: "$ pnpm test\nPASS",
          onOpenTerminal: vi.fn(),
        },
        COMMANDS
      );
      const textarea = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="メッセージ"]'
      );
      const strip = container.querySelector(
        '[data-testid="chat-terminal-strip"]'
      );
      expect(strip).not.toBeNull();
      expect(menu(container)).toBeNull();

      typeInto(textarea as HTMLTextAreaElement, "/c");

      const list = menu(container);
      expect(list?.textContent).toContain("/clear");
      // 位置の基準 (いちばん近い relative の祖先) は入力欄だけを持ち、帯は持たない
      expect(list?.className).toContain("absolute");
      expect(list?.className).toContain("bottom-full");
      const anchor = list?.parentElement?.closest(".relative");
      expect(anchor).toBe(list?.parentElement);
      expect(anchor?.contains(textarea)).toBe(true);
      expect(anchor?.contains(strip)).toBe(false);
    }
  );
});

describe("SplitChatPane: 回答待ちの間の送信", () => {
  const QUESTION = {
    id: "toolu_1",
    questions: [{ question: "どちら?", options: [{ label: "A" }] }],
  };

  it("組み込みコマンドを補完から選んでも送らず、入力欄を残して端末を開く", () => {
    const onOpenTerminal = vi.fn();
    const { container, emitServer, onSendMessage } = renderChat(
      { onOpenTerminal },
      [{ name: "/clear", source: "built-in" }]
    );
    emitServer("session:auq", { sessionId: "s1", auq: QUESTION });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    ) as HTMLTextAreaElement;
    typeInto(textarea, "/cl");
    const item = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="chat-slash-menu"] button'
      )
    ).find(b => b.textContent?.includes("/clear"));
    act(() => {
      item?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("/cl");
  });

  it("表示中でなくなったら (購読をやめたら) 回答待ちを捨てる", () => {
    const onActiveAuqChange = vi.fn();
    const { emitServer, rerender } = renderChat({ onActiveAuqChange });
    emitServer("session:auq", { sessionId: "s1", auq: QUESTION });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolUseId: "toolu_1" })
    );
    rerender({ isActive: false });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(null);
  });

  it("表示中でない間に届いた質問は持たず、表示し直したらサーバーの今の値だけを映す", () => {
    const onActiveAuqChange = vi.fn();
    const { emitServer, rerender } = renderChat({ onActiveAuqChange });
    rerender({ isActive: false });
    // 購読をやめる前に届いた質問 (その後、別の画面で答えられた)
    emitServer("session:auq", { sessionId: "s1", auq: QUESTION });
    expect(onActiveAuqChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ toolUseId: "toolu_1" })
    );
    rerender({ isActive: true });
    expect(onActiveAuqChange).toHaveBeenLastCalledWith(null);
    // 購読し直してサーバーが送る今の値
    emitServer("session:auq", { sessionId: "s1", auq: null });
    expect(onActiveAuqChange).not.toHaveBeenCalledWith(
      expect.objectContaining({ toolUseId: "toolu_1" })
    );
  });
});

describe("SplitChatPane: 作業中の表示", () => {
  const indicator = (container: HTMLElement) =>
    container.querySelector('[data-testid="chat-working-indicator"]');

  it("画面の末尾を帯に出していても、「考えています」は隠さずに出す", () => {
    const text = "✻ Cogitating… (32s · ↓ 1.2k tokens)";

    const pc = renderChat({
      bridgeStatus: "THINK",
      liveTail: text,
      onOpenTerminal: vi.fn(),
    });
    const status = indicator(pc.container);
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.className).not.toContain("sr-only");
    expect(status?.querySelectorAll(".status-dots > span")).toHaveLength(3);
    expect(status?.textContent).toContain("考えています");

    // 読み上げ領域にしないモバイルでも、目に見える表示は出す
    const mobile = renderChat({
      bridgeStatus: "THINK",
      liveTail: text,
      layout: "mobile",
      onOpenTerminal: vi.fn(),
    });
    expect(indicator(mobile.container)?.textContent).toContain("考えています");
    expect(indicator(mobile.container)?.getAttribute("aria-hidden")).toBe(
      "true"
    );
  });

  it("考えている間と作業している間は、会話の最後に呼吸する3点と文言を出す", () => {
    const thinking = renderChat({ bridgeStatus: "THINK" });
    expect(indicator(thinking.container)?.textContent).toContain(
      "考えています"
    );
    expect(
      indicator(thinking.container)?.querySelectorAll(".status-dots > span")
    ).toHaveLength(3);
    expect(indicator(thinking.container)?.getAttribute("role")).toBe("status");

    const working = renderChat({ bridgeStatus: "TOOL" });
    expect(indicator(working.container)?.textContent).toContain(
      "作業しています"
    );
  });

  it("履歴を隠している間 (地図を出している間) も、入力欄の上に1つだけ出す", () => {
    const { container } = renderChat({ bridgeStatus: "TOOL", hideLog: true });
    expect(
      container.querySelector('[data-testid="chat-log"]')?.className
    ).toContain("hidden");
    const all = container.querySelectorAll(
      '[data-testid="chat-working-indicator"]'
    );
    expect(all).toHaveLength(1);
    expect(all[0]?.textContent).toContain("作業しています");
    expect(
      container.querySelector('textarea[aria-label="メッセージ"]')
    ).not.toBeNull();
  });

  it("モバイルで履歴を隠すと、履歴の場所に代わりの要素 (地図) を出す", () => {
    const { container } = renderChat({
      layout: "mobile",
      hideLog: true,
      logReplacement: <div data-testid="map-stub" />,
    });
    expect(
      container.querySelector('[data-testid="chat-log"]')?.className
    ).toContain("hidden");
    expect(
      container.querySelector(
        '[data-testid="chat-log-replacement"] [data-testid="map-stub"]'
      )
    ).not.toBeNull();
    expect(
      container.querySelector('textarea[aria-label="メッセージ"]')
    ).not.toBeNull();
  });

  it("入力待ち・待機・停止・問題・状態未着では出さない", () => {
    for (const bridgeStatus of [
      "IDLE",
      "READY",
      "STOP",
      "ERR",
      undefined,
    ] as const) {
      const { container } = renderChat({ bridgeStatus });
      expect(indicator(container)).toBeNull();
    }
  });

  it("送信中の吹き出しがあっても、確認待ち・停止・問題のときは出さない", () => {
    for (const bridgeStatus of ["AWAITING", "STOP", "ERR"] as const) {
      const { container } = renderChat({ bridgeStatus });
      const textarea = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="メッセージ"]'
      );
      typeInto(textarea as HTMLTextAreaElement, "テスト");
      act(() =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="送信"]')
          ?.click()
      );
      expect(
        container.querySelector('svg[aria-label="送信中"]')
      ).not.toBeNull();
      expect(indicator(container)).toBeNull();
    }
  });

  it("PCでは切り替わる文言ではなく固定の文を1つの読み上げ領域で伝える", () => {
    const { container } = renderChat({ bridgeStatus: "TOOL" });
    const el = indicator(container);
    expect(el?.getAttribute("role")).toBe("status");
    expect(el?.querySelector(".sr-only")?.textContent).toBe(
      "Claudeが作業しています"
    );
    const visible = Array.from(el?.querySelectorAll("span") ?? []).find(
      span => span.textContent === "作業しています"
    );
    expect(visible?.getAttribute("aria-hidden")).toBe("true");
  });

  it("モバイルでは状態の帯が読み上げるので、3点と文言は出しても読み上げ領域にしない", () => {
    const { container } = renderChat({
      bridgeStatus: "THINK",
      layout: "mobile",
    });
    const el = indicator(container);
    expect(el).not.toBeNull();
    expect(el?.getAttribute("role")).toBeNull();
    expect(el?.getAttribute("aria-hidden")).toBe("true");
  });

  it("送った直後、状態が切り替わる前でも送信中の吹き出しがある間は「考えています」を出す", () => {
    const { container } = renderChat({ bridgeStatus: "IDLE" });
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    );
    typeInto(textarea as HTMLTextAreaElement, "テスト");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="送信"]')
        ?.click()
    );
    expect(indicator(container)?.textContent).toContain("考えています");
  });

  it("回答待ちの質問がある間は出さない", () => {
    const { container, emitServer } = renderChat({ bridgeStatus: "THINK" });
    emitServer("session:auq", {
      sessionId: "s1",
      auq: {
        id: "toolu_1",
        questions: [
          {
            question: "どちらにしますか？",
            options: [{ label: "A" }, { label: "B" }],
          },
        ],
      },
    });
    expect(indicator(container)).toBeNull();
  });
});

describe("SplitChatPane: 確認待ちのカード", () => {
  it("質問の無い確認待ちは「確認待ち」のチップ付きのカードで出し、キーを送れる", () => {
    const { container, onSendKey } = renderChat({
      bridgeStatus: "AWAITING",
      awaitingText: "Do you want to proceed?\n  1. Yes\n  2. No",
    });

    expect(container.textContent).toContain("確認待ち");
    expect(container.querySelector("pre")?.textContent).toContain(
      "Do you want to proceed?"
    );
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[title^="1を送信"]')
        ?.click()
    );
    expect(onSendKey).toHaveBeenCalledWith("1");
  });
});

describe('SplitChatPane: layout="mobile"', () => {
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("入力欄を浮かぶガラスバーに入れ、composerAccessoryを入力欄の上段に置く", () => {
    const { container } = renderChat({
      layout: "mobile",
      composerAccessory: <div data-testid="accessory">会話 / 端末 / 図</div>,
    });

    const bar = container.querySelector("[data-mobile-bottom-bar]");
    expect(bar?.classList.contains("glass-bar")).toBe(true);
    const accessory = bar?.querySelector('[data-testid="accessory"]');
    const textarea = bar?.querySelector('textarea[aria-label="メッセージ"]');
    expect(accessory).not.toBeNull();
    expect(textarea).not.toBeNull();
    expect(accessory?.compareDocumentPosition(textarea as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
  });

  it("バーを下端から浮かせ、本文の下端にバーの高さと下端からの距離を足した余白を取る", () => {
    const { container } = renderChat({ layout: "mobile" });

    const stack = container.querySelector<HTMLElement>(
      '[data-testid="floating-composer"]'
    );
    const content = container.querySelector<HTMLElement>(
      '[data-testid="chat-scroll-content"]'
    );
    expect(stack?.style.bottom).toBe("max(12px, env(safe-area-inset-bottom))");
    expect(content?.style.paddingBottom).toContain(
      "env(safe-area-inset-bottom)"
    );
  });

  it("バーが高くなると、本文の下端に確保する余白もその高さに追従する", () => {
    // 1タップの操作の行をaccessoryに積むとバーは高くなる。余白はバーの実測
    // (offsetHeight) から作るので、jsdomでは測れる高さを差し込んで追従を見る。
    // jsdomのCSSOMはcalcのpx項をまとめるので、180 + 余白12 が 192px になる
    const offsetHeight = vi
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockReturnValue(180);
    const { container } = renderChat({
      layout: "mobile",
      composerAccessory: <div data-testid="accessory" />,
    });

    const content = container.querySelector<HTMLElement>(
      '[data-testid="chat-scroll-content"]'
    );
    expect(content?.style.paddingBottom).toContain("192px");

    offsetHeight.mockRestore();
  });

  it("質問カードはガラスバーの外 (上) に積む", () => {
    const { container } = renderChat({
      layout: "mobile",
      bridgeStatus: "AWAITING",
    });

    const stack = container.querySelector('[data-testid="floating-composer"]');
    const bar = stack?.querySelector("[data-mobile-bottom-bar]");
    expect(bar).not.toBeNull();
    expect(stack?.textContent).toContain("確認待ち");
    expect(bar?.textContent).not.toContain("確認待ち");
  });

  it("layoutを渡さない (PC) ときはガラスバーもaccessoryも出さず、本文の余白も足さない", () => {
    const { container } = renderChat({
      composerAccessory: <div data-testid="accessory" />,
    });

    expect(container.querySelector(".glass-bar")).toBeNull();
    expect(container.querySelector("[data-mobile-bottom-bar]")).toBeNull();
    expect(container.querySelector('[data-testid="accessory"]')).toBeNull();
    expect(
      container.querySelector<HTMLElement>(
        '[data-testid="chat-scroll-content"]'
      )?.style.paddingBottom
    ).toBe("");
  });
});

describe("SplitChatPane: 外のバーから呼ぶ添付の操作 (ref)", () => {
  const uploaded = {
    path: "/uploads/pasted-image.png",
    filename: "pasted-image.png",
  };

  function renderWithHandle() {
    const ref = createRef<SplitChatPaneHandle>();
    const onUploadFile = vi.fn(async () => uploaded);
    const { socket } = createFakeSocket();
    const container = mount(
      <SplitChatPane
        ref={ref}
        socket={socket}
        session={makeSession("s1")}
        isActive
        onSendMessage={vi.fn()}
        onSendKey={vi.fn()}
        onUploadFile={onUploadFile}
      />
    );
    return { ref, container, onUploadFile };
  }

  /** FileReader と fetch のマイクロタスクが片付くまで待つ */
  async function settle(): Promise<void> {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  it("openFilePicker は入力欄の隠しファイル選択を開く", () => {
    const { ref, container } = renderWithHandle();
    const input =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    const click = vi.spyOn(input as HTMLInputElement, "click");

    act(() => ref.current?.openFilePicker());

    expect(click).toHaveBeenCalledTimes(1);
  });

  it("pasteImage はクリップボードの画像を上げて、入力欄に @path を足す", async () => {
    const blob = new Blob(["dummy"], { type: "image/png" });
    const read = vi.fn(async () => [
      { types: ["image/png"], getType: async () => blob },
    ]);
    Object.defineProperty(navigator, "clipboard", {
      value: { read },
      configurable: true,
    });
    const { ref, container, onUploadFile } = renderWithHandle();

    act(() => {
      ref.current?.pasteImage();
    });
    await settle();
    await settle();

    expect(read).toHaveBeenCalledTimes(1);
    expect(onUploadFile).toHaveBeenCalledTimes(1);
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    expect(textarea?.value).toContain("@/uploads/pasted-image.png");
  });
});

/** ファイルパスを含む fenced code block。表示側はパスをリンクに変える */
const CODE_BLOCK_SNAPSHOT = [
  line({
    type: "assistant",
    uuid: "a1",
    message: {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "直しました\n\n```bash\ncat /home/admin/dev/app/src/deep/main.ts\necho done\n```\n",
        },
      ],
    },
  }),
];

const RAW_CODE = "cat /home/admin/dev/app/src/deep/main.ts\necho done";

function copyButton(scope: ParentNode): HTMLButtonElement | null {
  return scope.querySelector<HTMLButtonElement>(
    'button[aria-label="コードをコピー"]'
  );
}

describe("SplitChatPane: コードブロックのコピー", () => {
  it("リンク化された表示ではなく、生のコード文字列をコピーする", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: CODE_BLOCK_SNAPSHOT,
    });

    const button = copyButton(container);
    if (!button)
      throw new Error('コピーボタン (aria-label="コードをコピー") が無い');
    // 表示側はパスを <a download> に置き換えている (= 生テキストそのままではない)
    expect(
      button.closest(".ark-code-block")?.querySelector("a[download]")
    ).not.toBeNull();

    await act(async () => {
      button.click();
    });

    expect(writeText).toHaveBeenCalledWith(RAW_CODE);
  });

  it("mermaid ブロックにはコピーボタンを付けない", () => {
    const { container, emitServer } = renderChat();
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: [
        line({
          type: "assistant",
          uuid: "a1",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "図です\n\n```mermaid\nflowchart LR\nA-->B\n```\n",
              },
            ],
          },
        }),
      ],
    });

    expect(container.textContent).toContain("flowchart LR");
    expect(copyButton(container)).toBeNull();
  });
});

describe("SplitChatPane: 組み込みスラッシュコマンドのカード", () => {
  const BUILT_IN_CLEAR: SlashCommandInfo[] = [
    { name: "/clear", source: "built-in" },
  ];

  /** Claude Code が新しい transcript の先頭に書く /clear の記録 */
  const clearRecord = (at: number, uuid = "c1") =>
    line({
      type: "user",
      uuid,
      timestamp: new Date(at).toISOString(),
      message: {
        role: "user",
        content:
          "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>",
      },
    });

  const countClearCards = (container: HTMLElement) =>
    (container.textContent?.split("/clear").length ?? 1) - 1;

  function sendClear(container: HTMLElement) {
    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    );
    typeInto(textarea as HTMLTextAreaElement, "/clear");
    act(() =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="送信"]')
        ?.click()
    );
  }

  it("送信直後はローカルのカードを1枚出す (記録が来るまでの間)", () => {
    const { container, onSendMessage } = renderChat({}, BUILT_IN_CLEAR);
    sendClear(container);

    expect(onSendMessage).toHaveBeenCalledWith("/clear");
    expect(countClearCards(container)).toBe(1);
    // 記録されないコマンドと同じ扱いで spinner は出さない
    expect(container.querySelector('svg[aria-label="送信中"]')).toBeNull();
  });

  it("記録の slash-command が届いてもカードは1枚のまま (二重表示しない)", () => {
    const { container, emitServer } = renderChat({}, BUILT_IN_CLEAR);
    sendClear(container);

    // /clear は transcript を切り替えるので、新しい snapshot が記録だけを運ぶ
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: [clearRecord(Date.now() + 1_000)],
    });

    expect(countClearCards(container)).toBe(1);
  });
});

describe("SplitChatPane: 下書きの受け取り", () => {
  const textareaOf = (container: HTMLElement) =>
    container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="メッセージ"]'
    ) as HTMLTextAreaElement;

  it("マウント時に自分のworktreeの下書きを入力欄へ入れ、フォーカスして、送信はしない", () => {
    requestChatDraft("/worktrees/s1", "TODOの本文");
    const { container, onSendMessage } = renderChat();
    const textarea = textareaOf(container);
    expect(textarea.value).toBe("TODOの本文");
    expect(document.activeElement).toBe(textarea);
    expect(onSendMessage).not.toHaveBeenCalled();
    expect(takeChatDraft("/worktrees/s1")).toBeNull();
  });

  it("マウント後に届いた下書きも入れる (空なら置き換え)", () => {
    const { container } = renderChat();
    act(() => requestChatDraft("/worktrees/s1", "あとから"));
    expect(textareaOf(container).value).toBe("あとから");
  });

  it("書きかけがあれば、空行を挟んで後ろに足す", () => {
    const { container } = renderChat();
    typeInto(textareaOf(container), "書きかけ");
    act(() => requestChatDraft("/worktrees/s1", "TODOの本文"));
    expect(textareaOf(container).value).toBe("書きかけ\n\nTODOの本文");
  });

  it("別のworktreeの下書きは受け取らず、置き場に残す", () => {
    const { container } = renderChat();
    act(() => requestChatDraft("/worktrees/other", "よそ向け"));
    expect(textareaOf(container).value).toBe("");
    expect(takeChatDraft("/worktrees/other")).toBe("よそ向け");
  });
});

describe("SplitChatPane: リポジトリメンション", () => {
  const SHOP = "/home/u/dev/github.com/acme/shop";
  const SHOP_IOS = "/home/u/dev/github.com/acme/shop-app-ios";
  const menu = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(
      '[data-testid="chat-repo-mention-menu"]'
    );
  const textareaOf = (container: HTMLElement) =>
    container.querySelector(
      'textarea[aria-label="メッセージ"]'
    ) as HTMLTextAreaElement;
  const press = (el: HTMLElement, key: string) =>
    act(() => {
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })
      );
    });
  /** 候補はコールバックのあと Promise 経由で届くので、解決を待つ */
  const renderWithRepos = async () => {
    const rendered = renderChat();
    await act(async () => {});
    return rendered;
  };

  beforeEach(() => {
    mentionRepos = [SHOP, SHOP_IOS];
  });
  afterEach(() => {
    mentionRepos = [];
  });

  it("@ を打つと候補が出て、Enter で短い名前が入る (送信はしない)", async () => {
    const { container, onSendMessage } = await renderWithRepos();
    const textarea = textareaOf(container);
    expect(menu(container)).toBeNull();

    typeInto(textarea, "ログを直して @sho");

    const options = menu(container)?.querySelectorAll("button");
    expect(Array.from(options ?? []).map(o => o.textContent)).toEqual([
      "@shop/home/u/dev/github.com/acme",
      "@shop-app-ios/home/u/dev/github.com/acme",
    ]);

    press(textarea, "ArrowDown");
    press(textarea, "Enter");

    expect(textarea.value).toBe("ログを直して @shop-app-ios ");
    expect(menu(container)).toBeNull();
    expect(onSendMessage).not.toHaveBeenCalled();
  });

  it("Esc は候補を閉じるだけで、入力も Claude への Esc も動かさない", async () => {
    const { container, onSendKey } = await renderWithRepos();
    const textarea = textareaOf(container);
    typeInto(textarea, "@sho");
    expect(menu(container)).not.toBeNull();

    press(textarea, "Escape");

    expect(menu(container)).toBeNull();
    expect(textarea.value).toBe("@sho");
    expect(onSendKey).not.toHaveBeenCalled();
  });

  it("送るときに絶対パスへ置き換え、吹き出しには短い名前を見せる", async () => {
    const { container, onSendMessage, emitServer } = await renderWithRepos();
    const textarea = textareaOf(container);
    typeInto(textarea, "@shop でログを直して");
    // 名前のあとに空白があるので候補は出ていない。Enter はそのまま送信になる
    expect(menu(container)).toBeNull();

    press(textarea, "Enter");

    expect(onSendMessage).toHaveBeenCalledWith(`${SHOP} でログを直して`);
    expect(container.textContent).toContain("@shop でログを直して");
    expect(container.textContent).not.toContain(SHOP);

    // 記録 (絶対パスの本文) が届いたあとも、同じ見た目のまま
    emitServer("session:jsonl-snapshot", {
      sessionId: "s1",
      lines: [
        line({
          type: "user",
          uuid: "u1",
          message: { role: "user", content: `${SHOP} でログを直して` },
        }),
      ],
    });
    expect(container.textContent).toContain("@shop でログを直して");
    expect(container.textContent).not.toContain(SHOP);
  });

  it("送った直後の Esc は、書いたままの文を入力欄へ戻し、送信中の吹き出しを消す", async () => {
    const { container, onSendKey } = await renderWithRepos();
    const textarea = textareaOf(container);
    typeInto(textarea, "@shop でログを直して");
    press(textarea, "Enter");
    expect(container.querySelector('[aria-label="送信中"]')).not.toBeNull();

    press(textarea, "Escape");

    expect(onSendKey).toHaveBeenCalledWith("Escape");
    expect(textarea.value).toBe("@shop でログを直して");
    expect(container.querySelector('[aria-label="送信中"]')).toBeNull();
  });

  it("候補に無い名前は、書いたまま送る", async () => {
    const { container, onSendMessage } = await renderWithRepos();
    const textarea = textareaOf(container);
    typeInto(textarea, "@unknown を見て");

    press(textarea, "Enter");

    expect(onSendMessage).toHaveBeenCalledWith("@unknown を見て");
  });
});

describe("LastReplyCard", () => {
  it("最後の返答の本文をチャットと同じ Markdown で描き、見出しで最後の返答と示す", () => {
    const container = mount(
      <LastReplyCard
        reply={{ id: "a1", text: "**結論**です\n\n- 1つ目", endTurn: true }}
        sessionId="s1"
        className="max-h-[30%]"
      />
    );
    const card = container.querySelector('[data-testid="last-reply"]');
    expect(card?.querySelector("strong")?.textContent).toBe("結論");
    expect(card?.querySelector("li")?.textContent).toBe("1つ目");
    expect(card?.textContent).toContain("Claudeの最後の返答");
    // 高さの上限は呼び出し側が決め、中でスクロールさせる
    expect(card?.className).toContain("max-h-[30%]");
    expect(card?.className).toContain("overflow-y-auto");
  });

  it("作業の途中の文なら、見出しで途中と示す", () => {
    const container = mount(
      <LastReplyCard
        reply={{ id: "a2", text: "ファイルを読みます", endTurn: false }}
        sessionId="s1"
      />
    );
    const card = container.querySelector('[data-testid="last-reply"]');
    expect(card?.textContent).toContain("Claudeの返答 (作業の途中)");
    expect(card?.getAttribute("aria-label")).toBe("Claudeの返答 (作業の途中)");
    expect(card?.textContent).not.toContain("Claudeの最後の返答");
  });
});
