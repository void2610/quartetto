import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ThreadRowRef,
  recheckThreadByTitle,
  scanOtherThreads,
} from "../src/permission-scan.js";
import {
  SIDE_CHAT_SCAN_TIMEOUT_MS,
  clearSideChatScanFound,
  clearSideChatScanFoundByText,
  decideSideChatScan,
  readSideChatScanRecord,
  resolveCachedPermissionRecheck,
  shouldScanSideChats,
  sideChatScanFingerprint,
  toMuseStatus,
  writeSideChatScanRecord,
} from "../src/state.js";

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

  it("作業中でも最後の発言が5分以内に変わっていれば走査せず、5分以上止まれば1回走り10分は走らない", () => {
    const t0 = new Date("2026-12-12T10:00:00+09:00");
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    const fp = (message: string) =>
      sideChatScanFingerprint({ messages: [message], panelStatus: "作業中", stopVisible: true });
    // 初めて見たときは、変わっていない時間を数え始めるだけで走査しない
    const first = decideSideChatScan({
      candidate: true,
      fingerprint: fp("作業中です"),
      previous: null,
      now: t0,
    });
    expect(first.scan).toBe(false);
    // 4分後に発言が変われば数え直し、その後4分止まってもまだ走査しない
    const changed = decideSideChatScan({
      candidate: true,
      fingerprint: fp("続きをしています"),
      previous: first.record,
      now: at(4),
    });
    expect(changed.scan).toBe(false);
    const stillFresh = decideSideChatScan({
      candidate: true,
      fingerprint: fp("続きをしています"),
      previous: changed.record,
      now: at(8),
    });
    expect(stillFresh.scan).toBe(false);
    // 変わってから5分止まれば走査する
    const stale = decideSideChatScan({
      candidate: true,
      fingerprint: fp("続きをしています"),
      previous: stillFresh.record,
      now: at(9),
    });
    expect(stale.scan).toBe(true);
    // 走査して見つけた結果を控えると、10分は走査せず控えから返す
    const scanned = {
      ...stale.record,
      last_scan_at: at(9).toISOString(),
      found: { title: "許可待ちのサイドチャット", text: CARD_TEXT },
    };
    const cached = decideSideChatScan({
      candidate: true,
      fingerprint: fp("続きをしています"),
      previous: scanned,
      now: at(18),
    });
    expect(cached.scan).toBe(false);
    expect(cached.cached).toEqual({ title: "許可待ちのサイドチャット", text: CARD_TEXT });
    // 10分たてば走査し直す
    const again = decideSideChatScan({
      candidate: true,
      fingerprint: fp("続きをしています"),
      previous: scanned,
      now: at(19),
    });
    expect(again.scan).toBe(true);
    // 作業中の信号が無ければ、止まっていても走査しない
    expect(
      decideSideChatScan({
        candidate: false,
        fingerprint: fp("続きをしています"),
        previous: stillFresh.record,
        now: at(30),
      }).scan,
    ).toBe(false);
    // 表示が変わったら、控えた承認待ちは返さない
    const moved = decideSideChatScan({
      candidate: true,
      fingerprint: fp("別の発言"),
      previous: scanned,
      now: at(12),
    });
    expect(moved.scan).toBe(false);
    expect(moved.cached).toBeNull();
  });

  it("走査の控えは lease ごとに書き読みできる", () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-scan-"));
    const record = {
      fingerprint: "abc",
      unchanged_since: "2026-12-12T10:00:00.000Z",
      last_scan_at: "2026-12-12T10:09:00.000Z",
      found: { title: "許可待ちのサイドチャット", text: CARD_TEXT },
    };
    writeSideChatScanRecord("lse_example", record, dir);
    expect(readSideChatScanRecord("lse_example", dir)).toEqual(record);
    expect(readSideChatScanRecord("lse_other", dir)).toBeNull();
  });

  it("走査は上限の時間で打ち切り、そこまでの結果で返して元の表示に戻す", async () => {
    expect(SIDE_CHAT_SCAN_TIMEOUT_MS).toBe(30_000);
    const fx = fixture("許可待ちのサイドチャット");
    let restored = 0;
    const slow = {
      ...fx.probe,
      // 1行開くのに上限より長くかかる
      open: () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
      restore: async () => {
        restored++;
      },
    };
    const started = Date.now();
    const found = await scanOtherThreads(slow, undefined, 30);
    expect(found).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
    expect(restored).toBe(1);
  });
});

const CARD_A = "Muse にコマンド A の実行を許可しますか？\n許可する\n許可しない";
const CARD_B = "Muse にコマンド B の実行を許可しますか？\n許可する\n許可しない";
const CACHED = { title: "許可待ちのサイドチャット", text: CARD_A };

function recheckFixture(cardText: string | null) {
  const rows: ThreadRowRef[] = [
    { title: "作業中のサイドチャット", current: true },
    { title: "別のサイドチャット", current: false },
    { title: CACHED.title, current: false },
  ];
  const opened: string[] = [];
  let restored = 0;
  let openTitle = "作業中のサイドチャット";
  return {
    opened,
    get restored() {
      return restored;
    },
    probe: {
      rows: async () => rows,
      open: async (row: ThreadRowRef) => {
        opened.push(row.title);
        openTitle = row.title;
      },
      check: async () => (openTitle === CACHED.title ? cardText : null),
      restore: async () => {
        restored++;
        openTitle = "作業中のサイドチャット";
      },
    },
  };
}

describe("押し終えた許可カードの控え", () => {
  it("approve で A を押したら控えの A は消え、次の判定は cached が null で走査できる", () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-scan-"));
    const t0 = new Date("2026-12-12T10:00:00+09:00");
    const fingerprint = sideChatScanFingerprint({
      messages: ["作業中です"],
      panelStatus: "作業中",
      stopVisible: true,
    });
    writeSideChatScanRecord(
      "lse_example",
      {
        fingerprint,
        unchanged_since: t0.toISOString(),
        last_scan_at: new Date(t0.getTime() + 9 * 60_000).toISOString(),
        found: CACHED,
      },
      dir,
    );
    writeSideChatScanRecord(
      "lse_other",
      {
        fingerprint,
        unchanged_since: t0.toISOString(),
        last_scan_at: new Date(t0.getTime() + 9 * 60_000).toISOString(),
        found: { title: "別のサイドチャット", text: CARD_B },
      },
      dir,
    );
    expect(clearSideChatScanFoundByText(CARD_A, dir)).toBe(1);
    const cleared = readSideChatScanRecord("lse_example", dir);
    expect(cleared).toEqual({
      fingerprint,
      unchanged_since: t0.toISOString(),
      found: null,
    });
    const decision = decideSideChatScan({
      candidate: true,
      fingerprint,
      previous: cleared,
      now: new Date(t0.getTime() + 10 * 60_000),
    });
    expect(decision.cached).toBeNull();
    expect(decision.scan).toBe(true);
    // 押した本文と違う控えは消さない
    expect(readSideChatScanRecord("lse_other", dir)?.found?.text).toBe(CARD_B);
  });

  it("lease が分かれば、本文が替わっていてもその lease の控えを消す", () => {
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-scan-"));
    writeSideChatScanRecord(
      "lse_example",
      {
        fingerprint: "abc",
        unchanged_since: "2026-12-12T10:00:00.000Z",
        last_scan_at: "2026-12-12T10:09:00.000Z",
        found: CACHED,
      },
      dir,
    );
    expect(clearSideChatScanFound("lse_example", dir)).toBe(true);
    expect(readSideChatScanRecord("lse_example", dir)).toEqual({
      fingerprint: "abc",
      unchanged_since: "2026-12-12T10:00:00.000Z",
      found: null,
    });
    expect(clearSideChatScanFound("lse_missing", dir)).toBe(false);
  });

  it("控えの A を確かめ直して B だったら、返す本文は B で開くのはそのチャットだけ", async () => {
    const fx = recheckFixture(CARD_B);
    const rechecked = await recheckThreadByTitle(fx.probe, CACHED.title, SIDE_CHAT_SCAN_TIMEOUT_MS);
    expect(fx.opened).toEqual([CACHED.title]);
    expect(fx.restored).toBe(1);
    expect(rechecked).toEqual({ kind: "found", title: CACHED.title, value: CARD_B });
    const resolution = resolveCachedPermissionRecheck(
      CACHED,
      rechecked.kind === "found"
        ? { kind: "found", title: rechecked.title, text: rechecked.value }
        : rechecked,
    );
    expect(resolution).toEqual({
      kind: "replace",
      found: { title: CACHED.title, text: CARD_B },
    });
  });

  it("控えの A を確かめ直しても A のままなら、A を返して走査し直さない", async () => {
    const fx = recheckFixture(CARD_A);
    const rechecked = await recheckThreadByTitle(fx.probe, CACHED.title, SIDE_CHAT_SCAN_TIMEOUT_MS);
    expect(fx.opened).toEqual([CACHED.title]);
    expect(fx.restored).toBe(1);
    const resolution = resolveCachedPermissionRecheck(
      CACHED,
      rechecked.kind === "found"
        ? { kind: "found", title: rechecked.title, text: rechecked.value }
        : rechecked,
    );
    expect(resolution).toEqual({ kind: "keep", found: CACHED });
  });

  it("控えのチャットにカードが無ければ走査し直し、確かめ切れなければ控えを返さない", async () => {
    const gone = recheckFixture(null);
    const missing = await recheckThreadByTitle(gone.probe, CACHED.title, SIDE_CHAT_SCAN_TIMEOUT_MS);
    expect(missing).toEqual({ kind: "missing" });
    expect(resolveCachedPermissionRecheck(CACHED, { kind: "missing" })).toEqual({
      kind: "rescan",
    });

    const slow = {
      ...recheckFixture(CARD_A).probe,
      open: () => new Promise<void>((resolve) => setTimeout(resolve, 200)),
    };
    const timedOut = await recheckThreadByTitle(slow, CACHED.title, 30);
    expect(timedOut).toEqual({ kind: "timeout" });
    expect(resolveCachedPermissionRecheck(CACHED, { kind: "timeout" })).toEqual({
      kind: "drop",
    });
  });
});
