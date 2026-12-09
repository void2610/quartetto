import { describe, expect, it } from "vitest";
import {
  mergeVisibleProjectOrder,
  moveVisibleProject,
  visibleProjectIds,
} from "../src/pure/project-order.js";

const all = ["a", "h1", "b", "c", "h2", "d"];
const hidden = new Set(["h1", "h2"]);

describe("visibleProjectIds", () => {
  it("隠したものを除く", () => {
    expect(visibleProjectIds(all, hidden)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("moveVisibleProject", () => {
  it("隠したものを挟んでも、見えている隣と入れ替え、隠したものの位置は保つ", () => {
    // a の下の見えている行は b (h1 を飛ばす)
    expect(moveVisibleProject(all, hidden, "a", 1)).toEqual(["b", "h1", "a", "c", "h2", "d"]);
    // d の上の見えている行は c (h2 を飛ばす)
    expect(moveVisibleProject(all, hidden, "d", -1)).toEqual(["a", "h1", "b", "d", "h2", "c"]);
  });

  it("見えている先頭の上・末尾の下と、隠したもの・無い id は動かさない", () => {
    expect(moveVisibleProject(all, hidden, "a", -1)).toBeNull();
    expect(moveVisibleProject(all, hidden, "d", 1)).toBeNull();
    expect(moveVisibleProject(all, hidden, "h1", 1)).toBeNull();
    expect(moveVisibleProject(all, hidden, "x", 1)).toBeNull();
  });

  it("並べ替えた後に戻すと、隠したものは隠す前と同じ位置に出る", () => {
    const moved = moveVisibleProject(all, hidden, "b", 1) as string[];
    expect(moved).toEqual(["a", "h1", "c", "b", "h2", "d"]);
    // h1 を戻しても、a の下の位置のまま
    expect(visibleProjectIds(moved, new Set(["h2"]))).toEqual(["a", "h1", "c", "b", "d"]);
  });
});

describe("mergeVisibleProjectOrder", () => {
  it("引きずって並べ替えた見えている並びを、隠したものの位置を保って全件へ戻す", () => {
    expect(mergeVisibleProjectOrder(all, hidden, ["d", "a", "b", "c"])).toEqual([
      "d",
      "h1",
      "a",
      "b",
      "h2",
      "c",
    ]);
  });

  it("見えている並びに抜けや知らない id があれば、抜けは元の順で後ろに足し、知らない id は捨てる", () => {
    expect(mergeVisibleProjectOrder(all, hidden, ["c", "x", "c"])).toEqual([
      "c",
      "h1",
      "a",
      "b",
      "h2",
      "d",
    ]);
  });

  it("隠したものが無ければ、渡した並びそのまま", () => {
    expect(mergeVisibleProjectOrder(["a", "b"], new Set(), ["b", "a"])).toEqual(["b", "a"]);
  });
});
