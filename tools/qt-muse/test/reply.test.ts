import { describe, expect, it } from "vitest";
import { replyLanded } from "../src/driver.js";

describe("replyLanded (reply が会話に届いたかの確認)", () => {
  const sent =
    "Conductor（Claude）からです。次の2点だけをしてください。\n\n1. ウォッチドッグを止める";

  it("末尾のバブルに最初の行があれば届いた", () => {
    expect(
      replyLanded(
        ["古い発言", "自分:\n\nConductor（Claude）からです。次の2点だけをしてください。\n\n1. ..."],
        sent,
      ),
    ).toBe(true);
  });

  it("どのバブルにも無ければ届いていない", () => {
    expect(replyLanded(["古い発言", "ウォッチドッグ報告でございます。"], sent)).toBe(false);
  });

  it("末尾の5件より前にあるだけでは届いたとみなさない", () => {
    const older = ["自分:\n\nConductor（Claude）からです。次の2点だけをしてください。"];
    expect(replyLanded([...older, "a", "b", "c", "d", "e"], sent)).toBe(false);
  });

  it("空の文は届いたとみなさない", () => {
    expect(replyLanded(["自分:\n\n"], "\n  \n")).toBe(false);
  });
});
