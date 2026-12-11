import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

type Mod = typeof import("../src/queued-reply.js");
let mod: Mod;
const url = "https://muse.example/thread/abc-123";
const sent = "追加の指示です。人間から「いやもっと眩しくしろ」と言われました。\n\nD. 候補の静止画";

beforeAll(async () => {
  process.env.QT_MUSE_QUEUED_DIR = mkdtempSync(join(tmpdir(), "qt-muse-queued-"));
  mod = await import("../src/queued-reply.js");
});

describe("queuedReplyVerdict (実行中に送った文が会話に入ったか)", () => {
  const at = "2026-12-11T05:50:00.000Z";
  const now = new Date("2026-12-11T05:55:00.000Z");

  it("会話に最初の行があれば入った", () => {
    expect(
      mod.queuedReplyVerdict(
        { text: sent, at },
        ["前の指示", `自分:\n\n${sent}`, "了解"],
        false,
        now,
      ),
    ).toEqual({ kind: "landed" });
  });

  it("まだ無くても実行中なら待つ", () => {
    expect(mod.queuedReplyVerdict({ text: sent, at }, ["前の指示"], true, now)).toEqual({
      kind: "waiting",
    });
  });

  it("実行が終わっても無ければ消えた", () => {
    expect(mod.queuedReplyVerdict({ text: sent, at }, ["前の指示"], false, now)).toEqual({
      kind: "lost",
      head: "追加の指示です。人間から「いやもっと眩しくしろ」と言われました。",
    });
  });

  it("実行中でも長く入らなければ消えた", () => {
    const later = new Date(new Date(at).getTime() + mod.QUEUED_REPLY_MAX_WAIT_MS + 1);
    expect(mod.queuedReplyVerdict({ text: sent, at }, ["前の指示"], true, later).kind).toBe("lost");
  });
});

describe("settleQueuedReplies (控えを会話と照らす)", () => {
  it("待つ間は控えを残し、入れば外す", () => {
    mod.recordQueuedReply(url, sent, new Date());
    expect(mod.settleQueuedReplies(url, ["前の指示"], true)).toEqual([]);
    expect(mod.readQueuedReplies(url)).toHaveLength(1);
    expect(mod.settleQueuedReplies(url, [`自分:\n\n${sent}`], true)).toEqual([]);
    expect(mod.readQueuedReplies(url)).toEqual([]);
  });

  it("消えた文の頭を一度だけ返して控えから外す", () => {
    mod.recordQueuedReply(url, sent, new Date());
    expect(mod.settleQueuedReplies(url, ["前の指示"], false)).toHaveLength(1);
    expect(mod.settleQueuedReplies(url, ["前の指示"], false)).toEqual([]);
  });
});
