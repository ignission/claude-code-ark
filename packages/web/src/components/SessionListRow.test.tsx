// @vitest-environment jsdom

import type { ManagedSession, Worktree } from "@ark/shared";
import {
  act,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionListEntry } from "@/lib/session-sections";
import { presentStatus } from "@/lib/status-tone";
import { SessionListRow, withoutRepoPrefix } from "./SessionListRow";

const testDoubles = vi.hoisted(() => ({
  rowMenuVariants: vi.fn(),
}));

vi.mock("./SessionRowMenu", () => ({
  SessionRowMenu: ({ variant }: { variant: string }) => {
    testDoubles.rowMenuVariants(variant);
    return null;
  },
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children?: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
  ContextMenuContent: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
}));

const worktree: Worktree = {
  id: "wt-1",
  path: "/work/app/.worktrees/login",
  branch: "feature/login",
  commit: "abc1234",
  isMain: false,
  isBare: false,
};
const session: ManagedSession = {
  id: "session-1",
  worktreeId: worktree.id,
  worktreePath: worktree.path,
  repoPath: "/work/app",
  status: "active",
  createdAt: new Date("2026-09-17T00:00:00Z"),
  tmuxSessionName: "ark-session-1",
  ttydPort: 7680,
  ttydUrl: "/ttyd/session-1/",
};
function entryOf(overrides: Partial<SessionListEntry> = {}): SessionListEntry {
  return {
    key: "wt:wt-1",
    worktree,
    session,
    repoPath: "/work/app",
    repoName: "app",
    disambiguator: "work",
    statusKey: "IDLE",
    manuallyRested: false,
    yourTurn: true,
    unseenDone: false,
    ...overrides,
  };
}

function rowProps(
  overrides: Partial<ComponentProps<typeof SessionListRow>> = {}
): ComponentProps<typeof SessionListRow> {
  return {
    variant: "sidebar",
    entry: entryOf(),
    displayName: null,
    prStatus: null,
    selected: false,
    editing: false,
    onEditingChange: vi.fn(),
    onSaveDisplayName: vi.fn(),
    menu: { onOpen: vi.fn() },
    ...overrides,
  };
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

/** 行を押せる要素 (data-session-key)。主ラベル・2行目・チップはこの中にある */
function openAreaOf(container: ParentNode): HTMLElement {
  const openArea = container.querySelector<HTMLElement>(
    '[data-session-key="wt:wt-1"]'
  );
  expect(openArea).not.toBeNull();
  return openArea as HTMLElement;
}

function typeInto(input: HTMLInputElement, value: string): void {
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  act(() => {
    setValue?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function pressKey(
  target: HTMLElement,
  key: string,
  init: KeyboardEventInit = {}
): void {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, ...init })
    );
  });
}

function editingInput(container: ParentNode): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(
    'input[aria-label="表示名を編集"]'
  );
  expect(input).not.toBeNull();
  return input as HTMLInputElement;
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  testDoubles.rowMenuVariants.mockClear();
});

afterEach(() => {
  for (const { root, container } of mountedRoots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

describe("SessionListRowの中身", () => {
  it("表示名が無ければブランチを主ラベルにし、2行目は出さない (リポジトリ名は見出しにある)", () => {
    const openArea = openAreaOf(mount(<SessionListRow {...rowProps()} />));

    expect(openArea.getAttribute("role")).toBe("button");
    expect(openArea.getAttribute("title")).toBe("/work/app");
    expect(
      openArea.querySelector('[data-testid="session-row-label"]')?.textContent
    ).toBe("feature/login");
    expect(
      openArea.querySelector('[data-testid="session-row-detail"]')
    ).toBeNull();
    expect(openArea.textContent).toContain(presentStatus("IDLE").label);
  });

  it("ブランチがリポジトリ名で始まれば、主ラベルから先頭の<リポジトリ名>-を落とす (見出しと重なる)", () => {
    const entry = entryOf({
      worktree: { ...worktree, branch: "app-2376-flags" },
    });
    const openArea = openAreaOf(
      mount(<SessionListRow {...rowProps({ entry })} />)
    );
    expect(
      openArea.querySelector('[data-testid="session-row-label"]')?.textContent
    ).toBe("2376-flags");

    // 表示名があるときの2行目のブランチは落とさない
    const named = openAreaOf(
      mount(<SessionListRow {...rowProps({ entry, displayName: "旗" })} />)
    );
    expect(
      named.querySelector('[data-testid="session-row-detail"]')?.textContent
    ).toBe("app-2376-flags");
  });

  it("状態の文言は見た目から外し、読み上げには残す (名前に幅を回す)", () => {
    const openArea = openAreaOf(mount(<SessionListRow {...rowProps()} />));

    const chip = openArea.querySelector('[data-status="IDLE"]') as HTMLElement;
    const label = chip.querySelector("span:not([aria-hidden])") as HTMLElement;
    expect(label.textContent).toBe(presentStatus("IDLE").label);
    expect(label.className).toContain("sr-only");
    // 読み上げから消える hidden / display:none は使わない
    expect(label.hasAttribute("hidden")).toBe(false);
    expect(chip.querySelector("svg")).not.toBeNull();
  });

  it("表示名があれば主ラベルにし、2行目の先頭にブランチを足す", () => {
    const openArea = openAreaOf(
      mount(<SessionListRow {...rowProps({ displayName: "ログイン画面" })} />)
    );

    expect(
      openArea.querySelector('[data-testid="session-row-label"]')?.textContent
    ).toBe("ログイン画面");
    expect(
      openArea.querySelector('[data-testid="session-row-detail"]')?.textContent
    ).toBe("feature/login");
  });

  it("行を押すかEnterで開く操作を呼ぶ", () => {
    const menu = { onOpen: vi.fn() };
    const openArea = openAreaOf(
      mount(<SessionListRow {...rowProps({ menu })} />)
    );

    act(() => openArea.click());
    pressKey(openArea, "Enter");

    expect(menu.onOpen).toHaveBeenCalledTimes(2);
  });

  it("行を押してもフォーカスを受け取らず、一覧の中に残っていたフォーカスは外す", () => {
    const container = mount(
      <div data-session-list="">
        <SessionListRow {...rowProps()} />
      </div>
    );
    const menuButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="app (feature/login) のメニュー"]'
    );
    const openArea = openAreaOf(container);
    act(() => menuButton?.focus());
    expect(document.activeElement).toBe(menuButton);

    const mouseDown = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      openArea.dispatchEvent(mouseDown);
    });

    expect(mouseDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it("sidebarは右クリックと…の2か所、cardは⋮の1か所に行メニューを置く", () => {
    const sidebar = mount(<SessionListRow {...rowProps()} />);
    expect(
      sidebar.querySelector(
        'button[aria-label="app (feature/login) のメニュー"]'
      )
    ).not.toBeNull();
    expect(
      new Set(
        testDoubles.rowMenuVariants.mock.calls.map(([variant]) => variant)
      )
    ).toEqual(new Set(["context", "dropdown"]));

    testDoubles.rowMenuVariants.mockClear();
    mount(<SessionListRow {...rowProps({ variant: "card" })} />);
    expect(
      new Set(
        testDoubles.rowMenuVariants.mock.calls.map(([variant]) => variant)
      )
    ).toEqual(new Set(["dropdown"]));
  });
});

describe("SessionListRowのPRの札", () => {
  it("PRがあれば札を出し、押してもメニューを開かずにPRを開く", () => {
    const onOpen = vi.fn();
    const container = mount(
      <SessionListRow
        {...rowProps({
          menu: { onOpen },
          prStatus: {
            number: 550,
            url: "https://github.com/o/r/pull/550",
            state: "OPEN",
            isDraft: false,
            checks: "failed",
          },
        })}
      />
    );
    const badge = container.querySelector<HTMLAnchorElement>(
      '[data-testid="session-row-pr"]'
    );
    expect(badge?.textContent).toBe("#550 ✕");
    expect(badge?.getAttribute("href")).toBe("https://github.com/o/r/pull/550");
    expect(badge?.getAttribute("target")).toBe("_blank");
    act(() => {
      badge?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true })
      );
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("PRが無ければ札を出さない", () => {
    const container = mount(<SessionListRow {...rowProps()} />);
    expect(
      container.querySelector('[data-testid="session-row-pr"]')
    ).toBeNull();
  });

  it("終わったがまだ見ていない行には、読み上げ付きの点を出す", () => {
    const container = mount(
      <SessionListRow {...rowProps({ entry: entryOf({ unseenDone: true }) })} />
    );
    const dot = container.querySelector(
      '[data-testid="session-row-unseen-done"]'
    );
    expect(dot?.getAttribute("aria-label")).toBe("終わった。まだ開いていない");
  });

  it("印が無ければ点を出さない", () => {
    const container = mount(<SessionListRow {...rowProps()} />);
    expect(
      container.querySelector('[data-testid="session-row-unseen-done"]')
    ).toBeNull();
  });
});

describe("withoutRepoPrefix", () => {
  it("先頭の<リポジトリ名>-か<リポジトリ名>/だけを落とし、空になるなら落とさない", () => {
    expect(withoutRepoPrefix("orista-2376-flags", "orista")).toBe("2376-flags");
    expect(withoutRepoPrefix("orista/2376", "orista")).toBe("2376");
    expect(withoutRepoPrefix("orista", "orista")).toBe("orista");
    expect(withoutRepoPrefix("orista-", "orista")).toBe("orista-");
    expect(withoutRepoPrefix("oristax-1", "orista")).toBe("oristax-1");
    expect(withoutRepoPrefix("feature/orista-1", "orista")).toBe(
      "feature/orista-1"
    );
    expect(withoutRepoPrefix("orista-1", "")).toBe("orista-1");
  });
});

describe("SessionListRowの表示名の編集", () => {
  it("編集を始めると今の主ラベルを入れた入力欄にフォーカスし、Enterで前後の空白を除いて保存する", () => {
    const props = rowProps({ editing: true, displayName: "旧名" });
    const container = mount(<SessionListRow {...props} />);
    const input = editingInput(container);

    expect(input.value).toBe("旧名");
    expect(document.activeElement).toBe(input);

    typeInto(input, "  新しい名前 ");
    pressKey(input, "Enter");

    expect(props.onSaveDisplayName).toHaveBeenCalledWith("新しい名前");
    expect(props.onEditingChange).toHaveBeenCalledWith(false);
  });

  it("空、または表示名が無いときの主ラベル (ブランチ) と同じ値を保存すると表示名を解除する", () => {
    const emptied = rowProps({ editing: true, displayName: "旧名" });
    const emptyInput = editingInput(mount(<SessionListRow {...emptied} />));
    typeInto(emptyInput, "   ");
    pressKey(emptyInput, "Enter");
    expect(emptied.onSaveDisplayName).toHaveBeenCalledWith(null);

    mountedRoots.splice(0).forEach(({ root, container }) => {
      act(() => root.unmount());
      container.remove();
    });
    const sameAsRepo = rowProps({ editing: true, displayName: "旧名" });
    const repoInput = editingInput(mount(<SessionListRow {...sameAsRepo} />));
    typeInto(repoInput, "feature/login");
    pressKey(repoInput, "Enter");
    expect(sameAsRepo.onSaveDisplayName).toHaveBeenCalledWith(null);
  });

  it("Escapeでは保存せずに編集を終え、値が変わっていなければ保存を呼ばない", () => {
    const canceled = rowProps({ editing: true, displayName: "旧名" });
    const input = editingInput(mount(<SessionListRow {...canceled} />));
    typeInto(input, "取り消す名前");
    pressKey(input, "Escape");
    expect(canceled.onSaveDisplayName).not.toHaveBeenCalled();
    expect(canceled.onEditingChange).toHaveBeenCalledWith(false);

    mountedRoots.splice(0).forEach(({ root, container }) => {
      act(() => root.unmount());
      container.remove();
    });
    const unchanged = rowProps({ editing: true, displayName: "旧名" });
    const sameInput = editingInput(mount(<SessionListRow {...unchanged} />));
    pressKey(sameInput, "Enter");
    expect(unchanged.onSaveDisplayName).not.toHaveBeenCalled();
    expect(unchanged.onEditingChange).toHaveBeenCalledWith(false);
  });

  it("日本語入力の変換中のEnterでは保存せず、入力欄の外に出たら保存する", () => {
    const props = rowProps({ editing: true, displayName: null });
    const input = editingInput(mount(<SessionListRow {...props} />));
    typeInto(input, "ろぐいん");
    pressKey(input, "Enter", { isComposing: true });
    expect(props.onSaveDisplayName).not.toHaveBeenCalled();

    act(() => input.blur());
    expect(props.onSaveDisplayName).toHaveBeenCalledWith("ろぐいん");
  });
});
