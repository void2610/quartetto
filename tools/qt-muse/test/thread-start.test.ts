import { describe, expect, it } from "vitest";
import {
  type ScrollProbe,
  THREAD_START_SETTLE_STEPS,
  isAtLoadedTop,
  reachedThreadStart,
} from "../src/driver.js";

const p = (scrollTop: number, scrollHeight: number, clientHeight = 678): ScrollProbe => ({
  scrollTop,
  scrollHeight,
  clientHeight,
});

describe("isAtLoadedTop (column-reverse の上端)", () => {
  it("-scrollTop + clientHeight が scrollHeight に届けば上端", () => {
    // UE5 スレッドの先頭での実測値
    expect(isAtLoadedTop(p(-135714, 136393))).toBe(true);
  });

  it("上端の手前 (次の読み込みが始まる位置) は上端ではない", () => {
    // 360 件の時点で旧方式が止まった位置の実測値
    expect(isAtLoadedTop(p(-58302, 59716))).toBe(false);
  });

  it("画面に収まる短いスレッドは開いた時点で上端", () => {
    expect(isAtLoadedTop(p(0, 600))).toBe(true);
  });
});

describe("reachedThreadStart (先頭に着いたかの判断)", () => {
  const top = p(-135714, 136393);

  it("上端で scrollHeight が伸びない回が続けば先頭", () => {
    expect(reachedThreadStart(Array(THREAD_START_SETTLE_STEPS).fill(top))).toBe(true);
  });

  it("続いた回が足りなければまだ待つ", () => {
    expect(reachedThreadStart(Array(THREAD_START_SETTLE_STEPS - 1).fill(top))).toBe(false);
  });

  it("上端でも scrollHeight が伸びた (古い分が読み込まれた) なら先頭ではない", () => {
    const grown = [p(-58302, 59036), p(-58358, 59036), p(-58358, 59036), p(-58358, 72248)];
    expect(reachedThreadStart(grown)).toBe(false);
  });

  it("増えない回が続いても上端の手前なら先頭ではない (旧方式が止まった場面)", () => {
    const nearTop = [p(-53695, 59909), p(-56095, 59909), p(-58302, 59716), p(-58302, 59716)];
    expect(reachedThreadStart(nearTop)).toBe(false);
  });

  it("読み込みの後に上端へ戻り、伸びなくなってから続いた回だけを数える", () => {
    const probes = [
      p(-58358, 59036),
      p(-58358, 59036),
      p(-58358, 72248),
      ...Array(THREAD_START_SETTLE_STEPS - 1).fill(p(-71570, 72248)),
    ];
    expect(reachedThreadStart(probes)).toBe(false);
    expect(reachedThreadStart([...probes, p(-71570, 72248)])).toBe(true);
  });
});
