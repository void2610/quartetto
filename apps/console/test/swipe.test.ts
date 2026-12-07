import { describe, expect, it } from "vitest";
import {
  SWIPE_MIN_DISTANCE,
  isHorizontallyScrollable,
  panelTabSwipeAction,
  sidebarSwipeAction,
  swipeAction,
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

describe("swipeAction", () => {
  const closed = { sidebarOpen: false, panelOpen: false, panelAvailable: true };
  it("何も開いていないときの右スワイプで左のサイドバーを開く", () => {
    expect(swipeAction(120, 5, closed)).toBe("openSidebar");
  });
  it("何も開いていないときの左スワイプで作業パネルを開く", () => {
    expect(swipeAction(-120, 5, closed)).toBe("openPanel");
  });
  it("作業パネルが無い画面では左スワイプで何も開かない", () => {
    expect(swipeAction(-120, 5, { ...closed, panelAvailable: false })).toBeNull();
    // パネルが無い画面でも右スワイプでサイドバーは開く
    expect(swipeAction(120, 5, { ...closed, panelAvailable: false })).toBe("openSidebar");
  });
  it("左のサイドバーが開いているときの左スワイプで閉じる", () => {
    expect(swipeAction(-120, 5, { ...closed, sidebarOpen: true })).toBe("closeSidebar");
  });
  it("左のサイドバーが開いているときの右スワイプは何もしない", () => {
    expect(swipeAction(120, 5, { ...closed, sidebarOpen: true })).toBeNull();
  });
  it("作業パネルが開いているときの右スワイプで閉じる", () => {
    expect(swipeAction(120, 5, { ...closed, panelOpen: true })).toBe("closePanel");
  });
  it("作業パネルが開いているときの左スワイプは何もしない", () => {
    expect(swipeAction(-120, 5, { ...closed, panelOpen: true })).toBeNull();
  });
  it("縦スワイプと短い横の動きでは開け閉めしない", () => {
    expect(swipeAction(20, 180, closed)).toBeNull();
    expect(swipeAction(-20, -180, { ...closed, panelOpen: true })).toBeNull();
    expect(swipeAction(30, 0, closed)).toBeNull();
    expect(swipeAction(-30, 0, closed)).toBeNull();
  });
});

describe("panelTabSwipeAction", () => {
  it("待ちでの右スワイプはパネルを閉じる", () => {
    expect(panelTabSwipeAction(120, 5, "waiting")).toBe("closePanel");
  });
  it("待ちでの左スワイプは次のタブ (動いている) へ移る", () => {
    expect(panelTabSwipeAction(-120, 5, "waiting")).toBe("nextTab");
  });
  it("動いているでの左スワイプは次のタブへ、右スワイプは前のタブへ移る", () => {
    expect(panelTabSwipeAction(-120, 5, "running")).toBe("nextTab");
    expect(panelTabSwipeAction(120, 5, "running")).toBe("prevTab");
  });
  it("最近での左スワイプは何もしない", () => {
    expect(panelTabSwipeAction(-120, 5, "recent")).toBeNull();
  });
  it("最近での右スワイプは前のタブ (動いている) へ移る", () => {
    expect(panelTabSwipeAction(120, 5, "recent")).toBe("prevTab");
  });
  it("短い動きや縦の動きでは何もしない", () => {
    expect(panelTabSwipeAction(30, 0, "waiting")).toBeNull();
    expect(panelTabSwipeAction(-30, 0, "running")).toBeNull();
    expect(panelTabSwipeAction(20, 180, "waiting")).toBeNull();
    expect(panelTabSwipeAction(-20, -180, "recent")).toBeNull();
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
