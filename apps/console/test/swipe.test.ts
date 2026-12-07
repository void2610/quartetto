import { describe, expect, it } from "vitest";
import {
  SWIPE_MIN_DISTANCE,
  isHorizontallyScrollable,
  sidebarSwipeAction,
  swipeDirection,
} from "../src/swipe.js";

describe("swipeDirection", () => {
  it("右への十分な横移動は right", () => {
    expect(swipeDirection(120, 10)).toBe("right");
  });
  it("左への十分な横移動は left", () => {
    expect(swipeDirection(-120, 10)).toBe("left");
  });
  it("最小距離に届かない動きはスワイプではない", () => {
    expect(swipeDirection(SWIPE_MIN_DISTANCE - 1, 0)).toBeNull();
    expect(swipeDirection(-(SWIPE_MIN_DISTANCE - 1), 0)).toBeNull();
  });
  it("最小距離ちょうどはスワイプ", () => {
    expect(swipeDirection(SWIPE_MIN_DISTANCE, 0)).toBe("right");
  });
  it("縦の動きが大きいとスワイプではない (縦スクロールを邪魔しない)", () => {
    expect(swipeDirection(60, 100)).toBeNull();
    expect(swipeDirection(10, 200)).toBeNull();
    expect(swipeDirection(0, 200)).toBeNull();
  });
  it("横が縦の2倍ちょうどはスワイプ、2倍未満は違う", () => {
    expect(swipeDirection(100, 50)).toBe("right");
    expect(swipeDirection(99, 50)).toBeNull();
    expect(swipeDirection(-100, -50)).toBe("left");
  });
});

describe("sidebarSwipeAction", () => {
  it("閉じているときの右スワイプで開く", () => {
    expect(sidebarSwipeAction(120, 5, false)).toBe("open");
  });
  it("開いているときの左スワイプで閉じる", () => {
    expect(sidebarSwipeAction(-120, 5, true)).toBe("close");
  });
  it("開いているときの右スワイプは何もしない", () => {
    expect(sidebarSwipeAction(120, 5, true)).toBeNull();
  });
  it("閉じているときの左スワイプは何もしない", () => {
    expect(sidebarSwipeAction(-120, 5, false)).toBeNull();
  });
  it("縦スワイプでは開け閉めしない", () => {
    expect(sidebarSwipeAction(20, 180, false)).toBeNull();
    expect(sidebarSwipeAction(-20, -180, true)).toBeNull();
  });
  it("短い横の動きでは開け閉めしない", () => {
    expect(sidebarSwipeAction(30, 0, false)).toBeNull();
    expect(sidebarSwipeAction(-30, 0, true)).toBeNull();
  });
});

describe("isHorizontallyScrollable", () => {
  it("overflow-x auto で中身が幅を超えるときだけ true", () => {
    expect(
      isHorizontallyScrollable({ scrollWidth: 800, clientWidth: 300, overflowX: "auto" }),
    ).toBe(true);
    expect(
      isHorizontallyScrollable({ scrollWidth: 800, clientWidth: 300, overflowX: "scroll" }),
    ).toBe(true);
    expect(
      isHorizontallyScrollable({ scrollWidth: 300, clientWidth: 300, overflowX: "auto" }),
    ).toBe(false);
    expect(
      isHorizontallyScrollable({ scrollWidth: 800, clientWidth: 300, overflowX: "visible" }),
    ).toBe(false);
    expect(
      isHorizontallyScrollable({ scrollWidth: 800, clientWidth: 300, overflowX: "hidden" }),
    ).toBe(false);
  });
});
