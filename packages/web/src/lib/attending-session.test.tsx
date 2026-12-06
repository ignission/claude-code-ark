// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AttendingInput,
  resolveAttendingSessionId,
  useMarkAttendedSessionSeen,
  withoutAttended,
} from "./attending-session";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const pc: AttendingInput = {
  isMobile: false,
  selectedSessionId: "s1",
  selectedExists: true,
  mobileActiveTab: "session",
  mobileSessionSubView: "list",
  pageAttended: true,
};

describe("resolveAttendingSessionId", () => {
  it("PCは選んでいるセッションを見ている", () => {
    expect(resolveAttendingSessionId(pc)).toBe("s1");
  });

  it("ページが見えていないかフォーカスが無ければ、選んでいても見ていない", () => {
    expect(resolveAttendingSessionId({ ...pc, pageAttended: false })).toBe(
      null
    );
  });

  it("選んでいない・選んだセッションが無いときは見ていない", () => {
    expect(resolveAttendingSessionId({ ...pc, selectedSessionId: null })).toBe(
      null
    );
    expect(resolveAttendingSessionId({ ...pc, selectedExists: false })).toBe(
      null
    );
  });

  it("モバイルはセッションのタブで会話の画面を開いているときだけ見ている", () => {
    const mobile = { ...pc, isMobile: true };
    expect(resolveAttendingSessionId(mobile)).toBe(null);
    expect(
      resolveAttendingSessionId({ ...mobile, mobileSessionSubView: "detail" })
    ).toBe("s1");
    expect(
      resolveAttendingSessionId({
        ...mobile,
        mobileSessionSubView: "detail",
        mobileActiveTab: "screen",
      })
    ).toBe(null);
  });
});

describe("withoutAttended", () => {
  it("見ているセッションを印から外す", () => {
    expect([...withoutAttended(new Set(["s1", "s2"]), "s1")]).toEqual(["s2"]);
  });

  it("外すものが無ければ同じ集合を返す", () => {
    const set = new Set(["s2"]);
    expect(withoutAttended(set, "s1")).toBe(set);
    expect(withoutAttended(set, null)).toBe(set);
  });
});

describe("useMarkAttendedSessionSeen", () => {
  let container: HTMLDivElement;
  let root: Root;

  function Probe(props: {
    attending: string | null;
    unseen: ReadonlySet<string>;
    mark: (id: string) => void;
  }) {
    useMarkAttendedSessionSeen(props.attending, props.unseen, props.mark);
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it("見ているセッションに印が付いたら、見たことを送る", () => {
    const mark = vi.fn();
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set()} mark={mark} />)
    );
    expect(mark).not.toHaveBeenCalled();
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    expect(mark).toHaveBeenCalledWith("s1");
  });

  it("見ていないセッションの印には送らない。見に来たら送る", () => {
    const mark = vi.fn();
    act(() =>
      root.render(
        <Probe attending={null} unseen={new Set(["s1"])} mark={mark} />
      )
    );
    act(() =>
      root.render(<Probe attending="s2" unseen={new Set(["s1"])} mark={mark} />)
    );
    expect(mark).not.toHaveBeenCalled();
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith("s1");
  });

  it("印が付き直すたびに送る", () => {
    const mark = vi.fn();
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set()} mark={mark} />)
    );
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    expect(mark).toHaveBeenCalledTimes(2);
  });

  it("届かず印が残っていれば送り直し、消えたら止める", () => {
    const mark = vi.fn();
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    // 次の周回でも印が残っている (別のSetで届く)。間隔より前には送り直さない
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set(["s1"])} mark={mark} />)
    );
    expect(mark).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(3_000));
    expect(mark).toHaveBeenCalledTimes(2);
    act(() =>
      root.render(<Probe attending="s1" unseen={new Set()} mark={mark} />)
    );
    act(() => vi.advanceTimersByTime(10_000));
    expect(mark).toHaveBeenCalledTimes(2);
  });
});
