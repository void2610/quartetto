import { describe, expect, it } from "vitest";
import {
  type ChatMessage,
  type RawBubble,
  buildWindow,
  imageExtension,
  mergeWindows,
} from "../src/driver.js";

const m = (text: string, role: ChatMessage["role"] = "muse"): ChatMessage => ({ role, text });
const texts = (list: ChatMessage[]): string[] => list.map((x) => x.text);

describe("mergeWindows (history の蓄積)", () => {
  it("窓の末尾と蓄積の先頭が重なれば、重ならない分だけ前へ足す", () => {
    const acc = [m("c"), m("d"), m("e")];
    const win = [m("a"), m("b"), m("c"), m("d")];
    const merged = mergeWindows(acc, win);
    expect(texts(merged.messages)).toEqual(["a", "b", "c", "d", "e"]);
    expect(merged.added).toBe(2);
  });

  it("窓が蓄積の内側だけなら何も足さない", () => {
    const acc = [m("a"), m("b"), m("c"), m("d")];
    const win = [m("a"), m("b")];
    expect(mergeWindows(acc, win).added).toBe(0);
    expect(mergeWindows(acc, win).messages).toEqual(acc);
  });

  it("重なりが無ければ丸ごと前へ足す", () => {
    const merged = mergeWindows([m("x")], [m("a"), m("b")]);
    expect(texts(merged.messages)).toEqual(["a", "b", "x"]);
    expect(merged.added).toBe(2);
  });

  it("空の窓は蓄積を変えない", () => {
    expect(mergeWindows([m("a")], [])).toEqual({ messages: [m("a")], added: 0 });
  });

  it("FIX-24: 同じ並びが丸ごと再び現れた窓は足さない (重複の除去)", () => {
    const acc = [m("a"), m("b"), m("c"), m("d"), m("e"), m("f")];
    const win = [m("b"), m("c"), m("d")];
    const merged = mergeWindows(acc, win);
    expect(merged.added).toBe(0);
    expect(merged.messages).toEqual(acc);
  });

  it("FIX-24: 窓全体が蓄積の繰り返しでも足さない", () => {
    const acc = [m("a"), m("b"), m("c"), m("d")];
    const merged = mergeWindows(acc, [m("a"), m("b"), m("c"), m("d")]);
    expect(merged.added).toBe(0);
    expect(merged.messages).toEqual(acc);
  });

  it("FIX-24: 先頭の要素の空白が揺れても重なりを見つける", () => {
    const acc = [m("c です"), m("d"), m("e")];
    const win = [m("a"), m("b"), m("c  です")];
    const merged = mergeWindows(acc, win);
    expect(texts(merged.messages)).toEqual(["a", "b", "c です", "d", "e"]);
    expect(merged.added).toBe(2);
  });

  it("FIX-24: 役割が違えば別の発言として扱う", () => {
    const acc = [m("はい", "human")];
    const merged = mergeWindows(acc, [m("はい", "muse")]);
    expect(merged.added).toBe(1);
    expect(merged.messages).toHaveLength(2);
  });

  it("FIX-24: 役割は重ね合わせ後も保たれる", () => {
    const acc = [m("質問", "human"), m("答え")];
    const win = [m("前の質問", "human"), m("前の答え"), m("質問", "human")];
    const merged = mergeWindows(acc, win);
    expect(merged.messages).toEqual([
      m("前の質問", "human"),
      m("前の答え"),
      m("質問", "human"),
      m("答え"),
    ]);
    expect(merged.added).toBe(2);
  });

  it("FIX-24 差し戻し: 窓の途中が欠けていても (部分列でも) 新しい分だけ足す", () => {
    // 仮想化で b と d が描画から外れた窓。新しく描かれた x だけが増える
    const acc = [m("a"), m("b"), m("c"), m("d"), m("e")];
    const win = [m("x"), m("a"), m("c"), m("e")];
    const merged = mergeWindows(acc, win);
    expect(texts(merged.messages)).toEqual(["x", "a", "b", "c", "d", "e"]);
    expect(merged.added).toBe(1);
  });

  it("FIX-24 差し戻し: 蓄積の先頭の並びを含む窓でも、並びを繰り返さない", () => {
    // 旧方式では重なりが短い誤った位置合わせで先頭の並びが二重に出た
    const acc = [m("a"), m("b"), m("c"), m("d"), m("e"), m("f")];
    const win = [m("y"), m("a"), m("b")];
    const merged = mergeWindows(acc, win);
    expect(texts(merged.messages)).toEqual(["y", "a", "b", "c", "d", "e", "f"]);
    expect(merged.added).toBe(1);
    // 先頭の並びだけの窓 (他が描画から外れた) は何も足さない
    expect(mergeWindows(acc, [m("a"), m("b")]).added).toBe(0);
  });

  it("FIX-24 差し戻し: 窓の中の二重描画 (離れた同一の長文) は落とす", () => {
    const long =
      "これは二重描画の確認のための十分に長い文章です。五十文字を確実に超える長さになるよう、さらに言葉を足しておきます。";
    const acc = [m(long), m("b")];
    const win = [m(long), m("x"), m(long), m("b")];
    const merged = mergeWindows(acc, win);
    expect(texts(merged.messages)).toEqual([long, "x", "b"]);
    expect(merged.added).toBe(1);
    // 隣接した同一文と短い文の繰り返しは本物の可能性があるため残す
    const adjacent = mergeWindows([m("z")], [m(long), m(long), m("z")]);
    expect(adjacent.messages.filter((msg) => msg.text === long)).toHaveLength(2);
    const short = mergeWindows([m("z")], [m("はい", "human"), m("q"), m("はい", "human"), m("z")]);
    expect(short.messages.filter((msg) => msg.text === "はい")).toHaveLength(2);
  });
});

const bubble = (over: Partial<RawBubble>): RawBubble => ({
  text: "",
  messageRole: null,
  userMarker: false,
  hasProse: false,
  imageId: null,
  ...over,
});

describe("buildWindow (画像の発言を含む窓の組み立て)", () => {
  // 実画面の並び: 貼られた画像は人間の文のバブルの真上に、文の無い別のバブルとして出る
  const raw: RawBubble[] = [
    bubble({ text: "了解です", messageRole: "assistant", hasProse: true }),
    bubble({ messageRole: "assistant", imageId: "a1-0" }),
    bubble({ messageRole: "user", imageId: "u1-0" }),
    bubble({
      text: "自分:\n\nポストプロセス詰めて。これ参考",
      messageRole: "user",
      userMarker: true,
    }),
    bubble({ text: "Edit 完了", messageRole: "assistant" }),
  ];

  it("dir 付きでは画像を包む発言の役割で、元の並びのまま入れる", () => {
    expect(buildWindow(raw, true)).toEqual([
      { role: "muse", text: "了解です" },
      { role: "muse", text: "", image: "a1-0" },
      { role: "human", text: "", image: "u1-0" },
      { role: "human", text: "自分:\n\nポストプロセス詰めて。これ参考" },
      { role: "tool", text: "Edit 完了" },
    ]);
  });

  it("dir 無しでは画像を落とし、従来と同じ形にする", () => {
    const win = buildWindow(raw, false);
    expect(win).toEqual([
      { role: "muse", text: "了解です" },
      { role: "human", text: "自分:\n\nポストプロセス詰めて。これ参考" },
      { role: "tool", text: "Edit 完了" },
    ]);
    expect(win.every((m) => !("image" in m))).toBe(true);
  });

  it("包む発言が無い画像はツールとして扱う", () => {
    expect(buildWindow([bubble({ imageId: "x-0" })], true)).toEqual([
      { role: "tool", text: "", image: "x-0" },
    ]);
  });
});

describe("mergeWindows (画像の発言の重ね合わせ)", () => {
  const img = (id: string, role: ChatMessage["role"] = "human"): ChatMessage => ({
    role,
    text: "",
    image: id,
  });

  it("重なった窓の画像は ID で照合し、二重に入れない", () => {
    const acc = [img("u1-0"), m("これ参考", "human"), m("答え")];
    const win = [m("前の答え"), img("u1-0"), m("これ参考", "human")];
    const merged = mergeWindows(acc, win);
    expect(merged.messages).toEqual([
      m("前の答え"),
      img("u1-0"),
      m("これ参考", "human"),
      m("答え"),
    ]);
    expect(merged.added).toBe(1);
  });

  it("ID の違う画像は別の発言として、並びの位置に足す", () => {
    const acc = [img("u2-0"), m("二枚目", "human")];
    const win = [img("u1-0"), m("一枚目", "human"), img("u2-0")];
    const merged = mergeWindows(acc, win);
    expect(merged.messages).toEqual([
      img("u1-0"),
      m("一枚目", "human"),
      img("u2-0"),
      m("二枚目", "human"),
    ]);
    expect(merged.added).toBe(2);
  });

  it("同じ ID でも役割が違えば別の発言とする", () => {
    expect(mergeWindows([img("a-0", "muse")], [img("a-0", "human")]).added).toBe(1);
  });
});

describe("imageExtension", () => {
  it("content-type から拡張子を決める", () => {
    expect(imageExtension("image/jpeg")).toBe("jpg");
    expect(imageExtension("image/png; charset=binary")).toBe("png");
    expect(imageExtension("image/webp")).toBe("webp");
    expect(imageExtension("")).toBe("bin");
  });
});
