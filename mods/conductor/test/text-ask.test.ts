import { describe, expect, it } from "vitest";
import { findTextAsk } from "../src/text-ask.js";

describe("ターンの文で判断を求めたか", () => {
  it("許しや選択を文で求める言い回しを拾う", () => {
    expect(findTextAsk("「進めて」と言っていただければ、2つとも直します。")).toEqual({
      kind: "judgment",
      hit: "言っていただければ",
    });
    expect(findTextAsk("**あなたの返事を待っているもの**\n- #440 のマージ")?.hit).toBe(
      "あなたの返事を待っている",
    );
    expect(findTextAsk("お返事をお待ちしています。")).toEqual({
      kind: "judgment",
      hit: "お返事をお待ちしています",
    });
    expect(findTextAsk("この形で入れてよいですか？")?.hit).toBe("てよいですか");
    expect(findTextAsk("A と B のどちらにしますか。")?.hit).toBe("どちらにしますか");
  });

  it("引用の中は拾わない", () => {
    expect(findTextAsk("人間は「どうしますか」と聞くなと言った。")).toBeNull();
    expect(findTextAsk("Worker を起こし、1つ目の条件を報告させました。")).toBeNull();
  });

  it("待っている言い回しが後の名詞を修飾し、その名詞が無いと打ち消す文は拾わない", () => {
    // 12/9 の実測: Muse の許可のカードが無いことを書いた文を、判断の求めとして拾った
    expect(findTextAsk("止めて答えを待っている許可のカードもありません。")).toBeNull();
    expect(findTextAsk("あなたの答えを待っているものはありません。")).toBeNull();
    expect(findTextAsk("あなたの返事を待っていますが、カードはありません。")?.hit).toBe(
      "あなたの返事を待っています",
    );
  });

  it("Muse の返事を待つ文は判断の求めと数えない", () => {
    // 起こし #1223 の実測: 待っているのは Muse の返事で、人間に判断は求めていない
    expect(
      findTextAsk("キーの用意と、Claude Code から答えが返るかの確かめ（返事を待っています）"),
    ).toBeNull();
    expect(findTextAsk("返事を待っています。")).toBeNull();
    expect(findTextAsk("判断を待っています。")).toBeNull();
  });

  it("ほかの者が待っている様子を伝える文は拾わない", () => {
    // 12/11 の実測: Muse が返事を待っていたことを伝えた文を、判断の求めとして拾った
    expect(findTextAsk("Muse は、返事を待っているという報告を出していました。")).toBeNull();
    expect(findTextAsk("Muse は判断を待っていると書いていました。")).toBeNull();
    expect(findTextAsk("あなたの判断を待っています。")?.hit).toBe("あなたの判断を待っています");
  });
});

describe("ターンの文で人の手の作業を求めたか", () => {
  it("実機で見てほしい・済んだと伝えてほしい・それを待っている言い回しを拾う", () => {
    // 12/8 の TestFlight の実測: カードを出さずに文で頼み、待っていると書いた
    expect(
      findTextAsk("iPhone の TestFlight アプリで、0.1.0 (2026120801) が出ているかを見てください。"),
    ).toEqual({ kind: "work", hit: "かを見てください" });
    expect(findTextAsk("iPhone で確かめていただくのを待っています。")?.kind).toBe("work");
    expect(findTextAsk("TestFlight で見ていただくようお願いします。")?.kind).toBe("work");
    expect(findTextAsk("窓が閉じたら、Console で一言ください。")?.kind).toBe("work");
    expect(findTextAsk("ご確認をお待ちしています。")?.kind).toBe("work");
  });

  it("Worker や CI を待つ文は拾わない", () => {
    expect(findTextAsk("Worker の報告を待っています。")).toBeNull();
    expect(findTextAsk("CI の結果を待ってから push します。")).toBeNull();
    expect(findTextAsk("Muse に、出ているかを確かめさせます。")).toBeNull();
  });
});
