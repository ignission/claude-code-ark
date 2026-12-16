import { describe, expect, it, vi } from "vitest";
import { subscribeDiagram } from "./diagram-subscriptions";

function fakeSocket() {
  const emit = vi.fn();
  // biome-ignore lint/suspicious/noExplicitAny: emit だけを使う
  return { socket: { emit } as any, emit };
}

describe("subscribeDiagram", () => {
  it("同じ図の2つ目では subscribe せず、最後の1つが外れたときだけ unsubscribe する", () => {
    const { socket, emit } = fakeSocket();
    const a = subscribeDiagram(socket, "/w", "map.html");
    const b = subscribeDiagram(socket, "/w", "map.html");
    expect(emit.mock.calls).toEqual([
      ["diagram:subscribe", { worktreePath: "/w", relPath: "map.html" }],
    ]);
    a();
    expect(emit).toHaveBeenCalledTimes(1);
    b();
    expect(emit.mock.calls[1]).toEqual([
      "diagram:unsubscribe",
      { worktreePath: "/w", relPath: "map.html" },
    ]);
  });

  it("外す関数を2回呼んでも、ほかの購読を外さない", () => {
    const { socket, emit } = fakeSocket();
    const a = subscribeDiagram(socket, "/w", "map.html");
    subscribeDiagram(socket, "/w", "map.html");
    a();
    a();
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("別の図と別の socket は別に数える", () => {
    const first = fakeSocket();
    const second = fakeSocket();
    subscribeDiagram(first.socket, "/w", "a.html");
    subscribeDiagram(first.socket, "/w", "b.html");
    subscribeDiagram(second.socket, "/w", "a.html");
    expect(first.emit).toHaveBeenCalledTimes(2);
    expect(second.emit).toHaveBeenCalledTimes(1);
  });
});
