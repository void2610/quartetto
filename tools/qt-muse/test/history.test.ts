import { describe, expect, it } from "vitest";
import { mergeWindows } from "../src/driver.js";

describe("mergeWindows (history の蓄積)", () => {
  it("窓の末尾と蓄積の先頭が重なれば、重ならない分だけ前へ足す", () => {
    const acc = ["c", "d", "e"];
    const win = ["a", "b", "c", "d"];
    expect(mergeWindows(acc, win)).toEqual({ messages: ["a", "b", "c", "d", "e"], added: 2 });
  });

  it("窓が蓄積の内側だけなら何も足さない", () => {
    const acc = ["a", "b", "c", "d"];
    const win = ["a", "b"];
    expect(mergeWindows(acc, win).added).toBe(0);
    expect(mergeWindows(acc, win).messages).toEqual(acc);
  });

  it("重なりが無ければ丸ごと前へ足す", () => {
    expect(mergeWindows(["x"], ["a", "b"])).toEqual({ messages: ["a", "b", "x"], added: 2 });
  });

  it("空の窓は蓄積を変えない", () => {
    expect(mergeWindows(["a"], [])).toEqual({ messages: ["a"], added: 0 });
  });
});
