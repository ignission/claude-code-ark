import { describe, expect, it } from "vitest";
import {
  createWheelAccumulator,
  encodeSgrWheel,
  wheelDeltaPixels,
} from "./terminal-wheel";

describe("encodeSgrWheel", () => {
  it("上は64、下は65で、列と行は1始まり", () => {
    expect(encodeSgrWheel("up", 3, 7)).toBe("\x1b[<64;3;7M");
    expect(encodeSgrWheel("down", 0, 0)).toBe("\x1b[<65;1;1M");
  });
});

describe("createWheelAccumulator", () => {
  it("端数を溜めて、閾値ごとに1回の報告にする", () => {
    const acc = createWheelAccumulator(50);
    expect(acc.add(30)).toBeNull();
    expect(acc.add(30)).toEqual({ direction: "down", count: 1 });
    expect(acc.add(90)).toEqual({ direction: "down", count: 2 });
  });

  it("向きが変わったら前の端数を捨てる", () => {
    const acc = createWheelAccumulator(50);
    acc.add(40);
    expect(acc.add(-40)).toBeNull();
    expect(acc.add(-10)).toEqual({ direction: "up", count: 1 });
  });

  it("縦の移動が0のイベントでは端数を捨てない", () => {
    const acc = createWheelAccumulator(50);
    acc.add(30);
    expect(acc.add(0)).toBeNull();
    expect(acc.add(20)).toEqual({ direction: "down", count: 1 });
  });
});

describe("wheelDeltaPixels", () => {
  it("行と頁の単位をpxに直す", () => {
    expect(wheelDeltaPixels({ deltaY: 3, deltaMode: 1 }, 17, 40)).toBe(51);
    expect(wheelDeltaPixels({ deltaY: 1, deltaMode: 2 }, 10, 40)).toBe(400);
    expect(wheelDeltaPixels({ deltaY: 12, deltaMode: 0 }, 10, 40)).toBe(12);
  });
});
