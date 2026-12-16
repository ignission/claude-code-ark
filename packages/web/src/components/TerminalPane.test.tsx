// @vitest-environment jsdom

import type { ManagedSession } from "@ark/shared";
import { act, type ComponentProps, createRef, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalPane, type TerminalPaneHandle } from "./TerminalPane";

const toastDoubles = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: toastDoubles }));

vi.mock("../hooks/useMobile", () => ({
  useIsMobile: () => false,
}));

vi.mock("../hooks/useTerminalLinkInjection", () => ({
  useTerminalLinkInjection: () => undefined,
}));

const rendererDoubles = vi.hoisted(() => ({
  iframe: true,
  reconnect: vi.fn(),
}));

vi.mock("@/lib/terminal-renderer", () => ({
  prefersIframeTerminal: () => rendererDoubles.iframe,
}));

// ghostty-web は jsdom に canvas が無く描けないので、置き場所と取っ手だけの代役にする
vi.mock("./GhosttyTerminal", async () => {
  const { useImperativeHandle } = await import("react");
  return {
    GhosttyTerminal: ({
      ref,
      sessionId,
    }: {
      ref?: import("react").Ref<{ reconnect: () => void; focus: () => void }>;
      sessionId: string;
    }) => {
      useImperativeHandle(ref, () => ({
        reconnect: rendererDoubles.reconnect,
        focus: () => {},
      }));
      return <div data-testid="ghostty-terminal" data-session={sessionId} />;
    },
  };
});

const mountedRoots: Array<{ root: Root; container: HTMLDivElement }> = [];

function makeSession(): ManagedSession {
  return {
    id: "terminal-handle",
    worktreeId: "worktree-terminal-handle",
    worktreePath: "/worktrees/terminal-handle",
    status: "active",
    createdAt: new Date("2026-09-17T00:00:00Z"),
    tmuxSessionName: "tmux-terminal-handle",
    ttydPort: 4100,
    ttydUrl: "/ttyd/terminal-handle/",
  };
}

function mountTerminal(
  overrides: Partial<ComponentProps<typeof TerminalPane>> = {}
): {
  ref: RefObject<TerminalPaneHandle | null>;
  container: HTMLDivElement;
} {
  const ref = createRef<TerminalPaneHandle>();
  const session = makeSession();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <TerminalPane
        ref={ref}
        session={session}
        worktree={undefined}
        tabs={[{ type: "terminal", id: `terminal-${session.id}` }]}
        activeTabIndex={0}
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onSendMessage={vi.fn()}
        onSendKey={vi.fn()}
        onUploadFile={vi.fn(async () => ({
          path: "/uploads/a.txt",
          filename: "a.txt",
        }))}
        {...overrides}
      />
    )
  );
  mountedRoots.push({ root, container });
  return { ref, container };
}

function handleOf(
  ref: RefObject<TerminalPaneHandle | null>
): TerminalPaneHandle {
  expect(ref.current).not.toBeNull();
  return ref.current as TerminalPaneHandle;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  rendererDoubles.iframe = true;
  rendererDoubles.reconnect.mockClear();
  toastDoubles.success.mockClear();
  toastDoubles.info.mockClear();
  toastDoubles.error.mockClear();
});

afterEach(() => {
  for (const { root, container } of mountedRoots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});

describe("TerminalPane (PC上部バーから呼ぶ操作)", () => {
  it("自前のヘッダーを持たない", () => {
    const { container } = mountTerminal();

    expect(container.querySelector("header")).toBeNull();
    expect(container.querySelector('[title="セッションを削除"]')).toBeNull();
  });

  it("ttydのiframeを暗い額縁の中に置く", () => {
    const { container } = mountTerminal();

    const frame = container.querySelector<HTMLElement>(
      '[data-testid="terminal-frame"]'
    );
    expect(frame).not.toBeNull();
    // TERMINAL_BG (#1c1a17)。jsdomはrgbに正規化することがある
    expect(frame?.style.backgroundColor).toMatch(
      /^(#1c1a17|rgb\(28, 26, 23\))$/
    );
    expect(frame?.querySelector("iframe")).not.toBeNull();
  });

  it("取っ手に出すのは端末の窓の上端から呼ぶ操作だけで、ファイル選択のinputは持たない", () => {
    const { ref, container } = mountTerminal();

    expect(Object.keys(handleOf(ref)).sort()).toEqual([
      "copyBuffer",
      "reload",
      "toggleInputBar",
    ]);
    expect(container.querySelector('input[type="file"]')).toBeNull();
  });

  it("toggleInputBarで入力バーを出し入れし、表示の変化を知らせる", () => {
    const onInputBarVisibleChange = vi.fn();
    const { ref, container } = mountTerminal({ onInputBarVisibleChange });
    expect(container.querySelector("textarea")).toBeNull();
    expect(onInputBarVisibleChange).toHaveBeenLastCalledWith(false);

    act(() => handleOf(ref).toggleInputBar());

    expect(container.querySelector("textarea")).not.toBeNull();
    expect(onInputBarVisibleChange).toHaveBeenLastCalledWith(true);
  });

  it("reloadでttydのiframeを作り直す", () => {
    const { ref, container } = mountTerminal();
    const before = container.querySelector("iframe");
    expect(before).not.toBeNull();

    act(() => handleOf(ref).reload());

    const after = container.querySelector("iframe");
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it("copyBufferはバッファをクリップボードへ書き、トーストで知らせる", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const onCopyBuffer = vi.fn(async () => "tmux buffer");
    const { ref } = mountTerminal({ onCopyBuffer });

    act(() => handleOf(ref).copyBuffer());

    await vi.waitFor(() => {
      expect(toastDoubles.success).toHaveBeenCalledWith(
        "端末のバッファをコピーしました"
      );
    });
    expect(writeText).toHaveBeenCalledWith("tmux buffer");
  });
});

describe("TerminalPane (ghostty-web 版)", () => {
  it("iframe を置かず、ghostty-web の端末を額縁の中に置く", () => {
    rendererDoubles.iframe = false;
    const { container } = mountTerminal();

    const frame = container.querySelector('[data-testid="terminal-frame"]');
    expect(frame?.querySelector("iframe")).toBeNull();
    expect(
      frame
        ?.querySelector('[data-testid="ghostty-terminal"]')
        ?.getAttribute("data-session")
    ).toBe("terminal-handle");
  });

  it("reload は iframe を貼り直さず、端末に張り直させる", () => {
    rendererDoubles.iframe = false;
    const { ref } = mountTerminal();

    act(() => handleOf(ref).reload());

    expect(rendererDoubles.reconnect).toHaveBeenCalledTimes(1);
  });
});
