import { describe, expect, it } from "vitest";
import {
  HistoryAccumulator,
  type RawBubble,
  buildWindow,
  imageExtension,
  mergeItemOrder,
  messagesFromWindow,
} from "../src/driver.js";
import { toMuseStatus } from "../src/state.js";

const bubble = (over: Partial<RawBubble>): RawBubble => ({
  text: "",
  messageRole: null,
  userMarker: false,
  hasProse: false,
  imageId: null,
  itemId: null,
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

describe("mergeItemOrder (発言の ID の並び)", () => {
  it("読み込まれた古い発言を前へ足す", () => {
    expect(mergeItemOrder(["c", "d"], ["a", "b", "c", "d"])).toEqual(["a", "b", "c", "d"]);
  });

  it("新しい並びから外れた発言を、元の位置に残す", () => {
    expect(mergeItemOrder(["a", "b", "c", "d"], ["x", "a", "c"])).toEqual([
      "x",
      "a",
      "b",
      "c",
      "d",
    ]);
  });
});

describe("HistoryAccumulator (発言ごとの控えと並び)", () => {
  const muse = (itemId: string, text: string): RawBubble =>
    bubble({ itemId, text, messageRole: "assistant", hasProse: true });
  const human = (itemId: string, text: string): RawBubble =>
    bubble({ itemId, text, messageRole: "user", userMarker: true });

  it("描かれた時点の中身を控え、並びは最後の DOM の順にする", () => {
    const h = new HistoryAccumulator();
    // 末尾を開いた時点: c と d だけが描かれている
    expect(h.add(["c", "d"], [muse("c", "三"), human("d", "四")], false)).toBe(2);
    // 遡った時点: 古い a と b が読み込まれて描かれ、d は描画から外れた
    expect(
      h.add(["a", "b", "c", "d"], [human("a", "一"), muse("b", "二"), muse("c", "三")], false),
    ).toBe(2);
    expect(h.messages()).toEqual([
      { role: "human", text: "一" },
      { role: "muse", text: "二" },
      { role: "muse", text: "三" },
      { role: "human", text: "四" },
    ]);
  });

  it("同じ文が離れて出ても、別の発言として位置を取り違えない", () => {
    const h = new HistoryAccumulator();
    h.add(["x", "y", "z"], [muse("y", "ウォッチドッグ報告です。"), muse("z", "最新")], false);
    h.add(["w", "x", "y", "z"], [muse("w", "ウォッチドッグ報告です。"), muse("x", "途中")], false);
    expect(h.messages().map((m) => m.text)).toEqual([
      "ウォッチドッグ報告です。",
      "途中",
      "ウォッチドッグ報告です。",
      "最新",
    ]);
  });

  it("もう一度描かれても増えたと数えず、二重に入れない", () => {
    const h = new HistoryAccumulator();
    h.add(["a"], [muse("a", "一")], false);
    expect(h.add(["a"], [muse("a", "一")], false)).toBe(0);
    expect(h.messages()).toHaveLength(1);
  });

  it("画像と文を持つ人間の発言は、画像を文の前に並べる", () => {
    const h = new HistoryAccumulator();
    const raw = [
      bubble({ itemId: "u1", messageRole: "user", imageId: "u1-0" }),
      human("u1", "ポストプロセス詰めて。これ参考"),
    ];
    h.add(["u1"], raw, true);
    expect(h.messages()).toEqual([
      { role: "human", text: "", image: "u1-0" },
      { role: "human", text: "ポストプロセス詰めて。これ参考" },
    ]);
    const plain = new HistoryAccumulator();
    plain.add(["u1"], raw, false);
    expect(plain.messages()).toEqual([{ role: "human", text: "ポストプロセス詰めて。これ参考" }]);
  });

  it("画像が描かれた回を、読み込みに失敗した代わりのカードより優先する", () => {
    const image = bubble({ itemId: "m", messageRole: "assistant", imageId: "m-0" });
    const fallback = bubble({
      itemId: "m",
      messageRole: "assistant",
      text: "画像が見つかりません",
    });
    for (const order of [
      [fallback, image],
      [image, fallback],
    ]) {
      const h = new HistoryAccumulator();
      for (const b of order) h.add(["m"], [b], false);
      expect(h.messages()).toEqual([]);
    }
    const never = new HistoryAccumulator();
    never.add(["m"], [fallback], false);
    expect(never.messages()).toEqual([{ role: "tool", text: "画像が見つかりません" }]);
  });

  it("発言に包まれないバブルは直前の発言の続きにする", () => {
    const h = new HistoryAccumulator();
    h.add(["a", "b"], [muse("a", "一"), bubble({ text: "カード" }), muse("b", "二")], false);
    expect(h.messages().map((m) => m.text)).toEqual(["一", "カード", "二"]);
  });
});

describe("messagesFromWindow (status の last_messages の読み取り)", () => {
  it("本文の吹き出しと qt-report のコードの枠に分かれた発言から、status が report を返す", () => {
    const report = {
      lease_id: "lse_0123456789abcdef",
      task_id: "tsk_0123456789abcdef",
      status: "needs_input",
      summary: "候補の選択を待っています。",
      questions: ["候補 6a・6b・6c のうち、どれを当てますか。"],
      artifacts: [],
    };
    // 実画面の形: 指示書の吹き出しの後に、本文とコードの枠が同じ発言の吹き出しに分かれて出る
    const raw: RawBubble[] = [
      bubble({
        itemId: "u1",
        text: "自分:\n\nQT-LEASE: lse_0123456789abcdef",
        messageRole: "user",
        userMarker: true,
      }),
      bubble({
        itemId: "a1",
        text: "段 6 の表と一覧画像を出して needs_input で止まっています。候補の選択を待っています。",
        messageRole: "assistant",
        hasProse: true,
      }),
      bubble({
        itemId: "a1",
        text: `qt-report\n${JSON.stringify(report, null, 2)}`,
        messageRole: "assistant",
        hasProse: true,
      }),
    ];
    const messages = messagesFromWindow(["u1", "a1"], raw)
      .map((m) => m.text)
      .slice(-3);
    const status = toMuseStatus({
      stopVisible: false,
      approvalText: null,
      messages,
      errorText: null,
    });
    expect(status.state).toBe("done");
    expect(status.report).toMatchObject({
      lease_id: report.lease_id,
      task_id: report.task_id,
      status: "needs_input",
      questions: report.questions,
    });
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
