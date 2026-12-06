import { describe, expect, it } from "vitest";
import { findTextAsk } from "../src/text-ask.js";

describe("ターンの文で判断を求めたか", () => {
  it("許しや選択を文で求める言い回しを拾う", () => {
    expect(findTextAsk("「進めて」と言っていただければ、2つとも直します。")).toBe(
      "言っていただければ",
    );
    expect(findTextAsk("**あなたの返事を待っているもの**\n- #440 のマージ")).toBe(
      "返事を待っている",
    );
    expect(findTextAsk("この形で入れてよいですか？")).toBe("てよいですか");
    expect(findTextAsk("A と B のどちらにしますか。")).toBe("どちらにしますか");
  });

  it("おすすめで進めたときの添え書きと、引用の中は拾わない", () => {
    expect(findTextAsk("案 A で進めます。別の案がよければ言ってください。")).toBeNull();
    expect(findTextAsk("人間は「どうしますか」と聞くなと言った。")).toBeNull();
    expect(findTextAsk("Worker を起こし、1つ目の条件を報告させました。")).toBeNull();
  });
});
