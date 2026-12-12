import { describe, expect, it } from "vitest";
import { type ThreadRowRef, scanOtherThreads } from "../src/permission-scan.js";
import { shouldScanSideChats, toMuseStatus } from "../src/state.js";

// 2026-12-12 の診断 DOM の形を写したフィクスチャ (実在の見出し・パスは含まない)。
// 一覧はメインチャット + サイドチャットの行 (span[title]、開いている行だけ aria-current) で、
// 行に許可の印は無く、開いている会話にも許可のカードが無い。カードは別のサイドチャットにある。
const CARD_TEXT = "Muse にコマンドの実行を許可しますか？\n許可する\n許可しない";

function fixture(cardTitle: string | null) {
  const rows: ThreadRowRef[] = [
    { title: "メインチャット", current: false },
    { title: "作業中のサイドチャット", current: true },
    { title: "別のサイドチャット", current: false },
    { title: "許可待ちのサイドチャット", current: false },
  ];
  const opened: string[] = [];
  const pressed: string[] = [];
  let restored = 0;
  let openTitle = "作業中のサイドチャット";
  return {
    opened,
    pressed,
    get restored() {
      return restored;
    },
    probe: {
      rows: async () => rows,
      open: async (row: ThreadRowRef) => {
        opened.push(row.title);
        openTitle = row.title;
      },
      // 開いているスレッドにカードがあれば、その本文と承認ボタンの有無を返す
      check: async () =>
        openTitle === cardTitle ? { text: CARD_TEXT, approvalButtonPresent: true } : null,
      restore: async () => {
        restored++;
        openTitle = "作業中のサイドチャット";
      },
    },
    // approve の代わり: 開いたサイドチャットで承認ボタンを押す
    approveProbe: {
      rows: async () => rows,
      open: async (row: ThreadRowRef) => {
        opened.push(row.title);
        openTitle = row.title;
      },
      check: async () => {
        if (openTitle !== cardTitle) return null;
        pressed.push(openTitle);
        return true;
      },
      restore: async () => {
        restored++;
        openTitle = "作業中のサイドチャット";
      },
    },
  };
}

describe("サイドチャットの許可の求めの走査", () => {
  it("開いている会話に無くても、別のサイドチャットのカードを見つけて needs_approval になる", async () => {
    const fx = fixture("許可待ちのサイドチャット");
    const found = await scanOtherThreads(fx.probe);
    expect(found?.title).toBe("許可待ちのサイドチャット");
    // 開いている行は開き直さず、見つけたら元の表示に戻す
    expect(fx.opened).toEqual(["メインチャット", "別のサイドチャット", "許可待ちのサイドチャット"]);
    expect(fx.restored).toBe(1);
    const status = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      permissionText: null,
      sideChatPermission: found
        ? { title: found.title, text: found.value.text, approvalButtonPresent: true }
        : null,
      messages: ["作業中です"],
      errorText: null,
    });
    expect(status.state).toBe("needs_approval");
    expect(status.permission_request).toBe(CARD_TEXT);
    expect(status.permission_chat_title).toBe("許可待ちのサイドチャット");
  });

  it("approve は許可の求めが出ているサイドチャットを開いてボタンを押し、元の表示に戻す", async () => {
    const fx = fixture("別のサイドチャット");
    const found = await scanOtherThreads(fx.approveProbe);
    expect(found?.title).toBe("別のサイドチャット");
    expect(fx.pressed).toEqual(["別のサイドチャット"]);
    expect(fx.restored).toBe(1);
  });

  it("どこにもカードが無ければ null で、元の表示に戻す", async () => {
    const fx = fixture(null);
    expect(await scanOtherThreads(fx.probe)).toBeNull();
    expect(fx.restored).toBe(1);
  });

  it("サイドチャットの承認ボタンが無ければ needs_approval にしない", () => {
    const status = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      permissionText: null,
      sideChatPermission: {
        title: "許可待ちのサイドチャット",
        text: CARD_TEXT,
        approvalButtonPresent: false,
      },
      messages: ["作業中です"],
      errorText: null,
    });
    expect(status.state).toBe("running");
    expect(status.permission_chat_title).toBeUndefined();
  });

  it("shouldScanSideChats は、ボタン付きカードが会話にあれば走査せず、作業中やボタン無しカードでは走査する", () => {
    const base = {
      permissionText: null,
      approvalText: null,
      stopVisible: false,
      threadOpenItems: 0,
      panelStatus: "リンク済み",
    };
    expect(shouldScanSideChats(base)).toBe(false);
    expect(shouldScanSideChats({ ...base, stopVisible: true })).toBe(true);
    expect(shouldScanSideChats({ ...base, threadOpenItems: 1 })).toBe(true);
    expect(
      shouldScanSideChats({
        ...base,
        permissionText: CARD_TEXT,
        approvalButtonPresent: true,
        stopVisible: true,
      }),
    ).toBe(false);
    expect(
      shouldScanSideChats({ ...base, permissionText: CARD_TEXT, approvalButtonPresent: false }),
    ).toBe(true);
  });
});
