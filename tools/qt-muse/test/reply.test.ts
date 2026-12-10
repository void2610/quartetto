import { describe, expect, it } from "vitest";
import {
  pollUntilCardGone,
  pollUntilFound,
  replyBlockedByPermissionCard,
  replyLanded,
} from "../src/driver.js";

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

  it("読み直した後は、末尾の件数を広げて残ったかを見られる", () => {
    const older = ["自分:\n\nConductor（Claude）からです。次の2点だけをしてください。"];
    const after = [...older, "a", "b", "c", "d", "e"];
    expect(replyLanded(after, sent, 20)).toBe(true);
  });

  it("空の文は届いたとみなさない", () => {
    expect(replyLanded(["自分:\n\n"], "\n  \n")).toBe(false);
  });
});

describe("許可のカードへの対応 (approve / deny / reply)", () => {
  it("pollUntilCardGone はカードが消えたら true、残り続けたら false", async () => {
    const noSleep = async () => {};
    let calls = 0;
    await expect(pollUntilCardGone(async () => ++calls < 3, 10, noSleep)).resolves.toBe(true);
    await expect(pollUntilCardGone(async () => true, 3, noSleep)).resolves.toBe(false);
    await expect(pollUntilCardGone(async () => false, 3, noSleep)).resolves.toBe(true);
  });

  it("pollUntilFound は遅れて出たカードのボタンを見つけ、出なければ null を返す", async () => {
    const noSleep = async () => {};
    let calls = 0;
    await expect(
      pollUntilFound(async () => (++calls < 4 ? null : "許可する"), 10, noSleep),
    ).resolves.toBe("許可する");
    expect(calls).toBe(4);
    await expect(pollUntilFound(async () => null, 3, noSleep)).resolves.toBeNull();
  });

  it("replyBlockedByPermissionCard はカードがあるときだけ理由を返す", () => {
    expect(replyBlockedByPermissionCard(null)).toBeNull();
    expect(replyBlockedByPermissionCard("ファイルを公開を許可しますか？")).toContain(
      "許可のカードが出ているため返信できません",
    );
    expect(replyBlockedByPermissionCard("ファイルを公開を許可しますか？")).toContain(
      "許可しますか？",
    );
  });
});
