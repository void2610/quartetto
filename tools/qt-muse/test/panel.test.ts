import { describe, expect, it } from "vitest";
import {
  attributeThreadPanelItemsBySentAt,
  backedSentAts,
  isPanelBusy,
  panelStatus,
  panelStatusForThread,
  parsePanelItem,
  selectThreadPanelItems,
  selectThreadPanelItemsBySentAt,
  textHasForeignTask,
  threadIdFromUrl,
} from "../src/panel.js";
import { toMuseStatus } from "../src/state.js";

const DONE_ICON = "M15.79 7.66C16.08 7.27 16.63 7.18 17.02 7.47";
const SPINNER_ICON = "M0,-35 C19.316499710083";

describe("MU-20 パネルの状態", () => {
  it("2 行目をスレッドの状態として読み、日の見出しは状態にしない", () => {
    expect(panelStatus(["Muse", "テストを編集中", "今日", "FIX-39 作業リストを更新"])).toBe(
      "テストを編集中",
    );
    expect(panelStatus(["Muse", "今日", "項目", "13:45"])).toBeNull();
    expect(panelStatus(["Muse"])).toBeNull();
  });

  it("1 行目がアバター名でも、活動項目に自分の作業名があれば自分のパネルとして返す", () => {
    const lines = ["Muse", "テストを編集中", "今日", "自分の作業", "ほかの作業"];
    const names = { own: ["スレッドA", "自分の作業"], other: ["スレッドB", "ほかの作業"] };
    expect(panelStatusForThread(lines, ["自分の作業", "ほかの作業"], names)).toBe("テストを編集中");
    expect(panelStatusForThread(lines, ["スレッドA"], names)).toBe("テストを編集中");
  });

  it("活動項目が他のスレッドの作業名だけなら panel_status は unknown になる", () => {
    const lines = ["Muse", "テストを編集中", "今日", "ほかの作業"];
    const names = { own: ["スレッドA", "自分の作業"], other: ["スレッドB", "ほかの作業"] };
    expect(panelStatusForThread(lines, ["ほかの作業"], names)).toBe("unknown");
    expect(panelStatusForThread(lines, ["ほかの作業", "スレッドB"], names)).toBe("unknown");
    expect(panelStatusForThread(["Muse", "今日"], ["ほかの作業"], names)).toBeNull();
  });

  it("他のスレッドの項目だと確かめられなければ、アバター名を理由に unknown にしない", () => {
    const lines = ["Muse", "テストを編集中", "今日"];
    const names = { own: ["スレッドA", "自分の作業"], other: ["スレッドB", "ほかの作業"] };
    expect(panelStatusForThread(lines, [], names)).toBe("テストを編集中");
    expect(panelStatusForThread(lines, ["ほかの作業", "帰属不明の作業"], names)).toBe(
      "テストを編集中",
    );
    expect(panelStatusForThread(lines, ["ほかの作業", null], names)).toBe("テストを編集中");
    expect(panelStatusForThread(["スレッドB", "テストを編集中"], [], names)).toBe("テストを編集中");
  });

  it("作業が無いときの表示 (リンク済み) と空は busy ではない", () => {
    expect(isPanelBusy("編集中")).toBe(true);
    expect(isPanelBusy("リンク済み")).toBe(false);
    expect(isPanelBusy("接続中…")).toBe(false);
    expect(isPanelBusy(null)).toBe(false);
  });
});

describe("MU-20 活動の項目", () => {
  it("題名・詳細・時刻と完了かどうかを読む", () => {
    expect(
      parsePanelItem({
        lines: ["FIX-39 作業リストを更新", "src/console-inbox.ts を編集中", "13:45"],
        iconPath: SPINNER_ICON,
        day: "今日",
      }),
    ).toEqual({
      day: "今日",
      time: "13:45",
      title: "FIX-39 作業リストを更新",
      detail: "src/console-inbox.ts を編集中",
      done: false,
    });
    expect(
      parsePanelItem({
        lines: ["Biome ignore app.js file", "", "13:26"],
        iconPath: DONE_ICON,
        day: null,
      })?.done,
    ).toBe(true);
  });

  it("時刻で終わらないものは項目にしない", () => {
    expect(parsePanelItem({ lines: ["今日"], iconPath: null, day: null })).toBeNull();
    expect(parsePanelItem({ lines: ["題名", "説明"], iconPath: null, day: null })).toBeNull();
  });
});

describe("スレッドと項目の照合 (2026-11-30)", () => {
  const urlA = "https://muse.ai/thread/aaaaaaaa-1111-4111-8111-111111111111";
  const urlB = "https://muse.ai/thread/bbbbbbbb-2222-4222-8222-222222222222";
  const itemA = {
    lines: ["自分の作業", "自分のコマンドを実行中", "05:01"],
    iconPath: null,
    day: "今日",
    link: urlA,
  };
  const itemB = {
    lines: ["他の作業", "cd ~/workspace/other && sed …", "05:02"],
    iconPath: null,
    day: "今日",
    link: urlB,
  };
  const itemNoLink = {
    lines: ["印のない作業", "誰のコマンドか分からない", "05:03"],
    iconPath: null,
    day: "今日",
    link: null,
  };

  it("スレッドの URL から ID を取る", () => {
    expect(threadIdFromUrl(urlA)).toBe("aaaaaaaa-1111-4111-8111-111111111111");
    expect(threadIdFromUrl("https://muse.ai")).toBeNull();
  });

  it("パネルに2つのスレッドの項目があるとき、他方の項目を拾わない", () => {
    const items = [itemA, itemB, itemNoLink];
    // A の status は A の項目だけ、B の status は B の項目だけ
    expect(selectThreadPanelItems(items, urlA)).toEqual([itemA]);
    expect(selectThreadPanelItems(items, urlB)).toEqual([itemB]);
    // 他方の項目の題名・詳細が自分の照合結果に混ざらない
    expect(
      selectThreadPanelItems(items, urlA)
        .map((i) => i.lines.join(" "))
        .join(" "),
    ).not.toContain("cd ~/workspace/other");
  });

  it("最後の指示と同じ時刻の今日の項目が1件だけなら、このスレッドのものとして拾う", () => {
    const fixing = {
      lines: ["FPS 銃と腕の動きを修正", "ポーリングプロセスを実行中", "12:36"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const earlier = {
      lines: ["比較レポート作成", "URL を取得しました", "12:29"],
      iconPath: DONE_ICON,
      day: "今日",
      link: null,
    };
    expect(selectThreadPanelItemsBySentAt([fixing, earlier], "12:36", ["12:36"])).toEqual([fixing]);
    expect(selectThreadPanelItemsBySentAt([fixing, earlier], "12:40", ["12:40"])).toEqual([]);
  });

  it("指示の次の分に始まった項目も拾い、数分より後か、その間に他の項目もあれば拾わない", () => {
    const started = {
      lines: ["腰だめでの銃の動きを再現", "シナリオと移動を調査しています", "11:52"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const earlier = { ...started, lines: ["前の作業", "済み", "8:37"], iconPath: DONE_ICON };
    expect(selectThreadPanelItemsBySentAt([started, earlier], "11:51", ["11:51"])).toEqual([
      started,
    ]);
    expect(selectThreadPanelItemsBySentAt([started, earlier], "11:48", ["11:48"])).toEqual([]);
    const other = { ...started, lines: ["別のスレッド", "実行中", "11:53"] };
    expect(selectThreadPanelItemsBySentAt([started, other], "11:51", ["11:51"])).toEqual([]);
  });

  it("同じ時刻の項目が他にもあるか、昨日の項目か、時刻が読めなければ拾わない", () => {
    const mine = { lines: ["作業", "実行中", "05:03"], iconPath: null, day: "今日", link: null };
    expect(selectThreadPanelItemsBySentAt([mine, itemNoLink], "05:03", ["05:03"])).toEqual([]);
    expect(selectThreadPanelItemsBySentAt([{ ...mine, day: "昨日" }], "05:03", ["05:03"])).toEqual(
      [],
    );
    expect(selectThreadPanelItemsBySentAt([mine], null, [])).toEqual([]);
    expect(selectThreadPanelItemsBySentAt([mine], "昨日 05:03", [])).toEqual([]);
  });

  it("追記を送って最後の時刻が進んでも、最初の指示で始まった項目を拾い続ける", () => {
    // 15:48 に指示を送って 15:48 の項目が始まり、作業中に 15:50 と 16:01 にも送った場合
    const mine = {
      lines: ["作業", "実行中", "15:48"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const earlier = { ...mine, lines: ["前の作業", "済み", "8:37"], iconPath: DONE_ICON };
    expect(
      selectThreadPanelItemsBySentAt([mine, earlier], ["16:01", "15:50", "15:48"], ["15:48"]),
    ).toEqual([mine]);
    // 最後の時刻 (16:01) だけでは拾えないことも確かめる
    expect(selectThreadPanelItemsBySentAt([mine, earlier], "16:01", ["16:01"])).toEqual([]);
    expect(
      selectThreadPanelItemsBySentAt([mine, earlier], ["16:01", "15:50"], ["16:01", "15:50"]),
    ).toEqual([]);
  });

  it("送った時刻の並びでも、同じ時刻の近くに他のスレッドの項目があれば選ばない", () => {
    const mine = {
      lines: ["作業", "実行中", "15:48"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const other = { ...mine, lines: ["別のスレッド", "実行中", "15:49"] };
    expect(
      selectThreadPanelItemsBySentAt([mine, other], ["16:01", "15:50", "15:48"], ["15:48"]),
    ).toEqual([]);
    expect(selectThreadPanelItemsBySentAt([mine, other], ["15:48"], ["15:48"])).toEqual([]);
  });

  it("同じ活動項目に2つのスレッドの sentAt が当たっても、会話側の裏付けがある方だけが受け取る", () => {
    const item = {
      lines: ["検証", "別のコマンドを実行しています", "19:08"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const backedEntries = [
      { role: "human" as const, sentAt: "19:08" },
      { role: "assistant" as const },
    ];
    const unbackedEntries = [{ role: "human" as const, sentAt: "19:08" }];
    expect(backedSentAts(backedEntries, ["19:08"])).toEqual(["19:08"]);
    expect(backedSentAts(unbackedEntries, ["19:08"])).toEqual([]);
    expect(
      attributeThreadPanelItemsBySentAt([item], ["19:08"], backedSentAts(backedEntries, ["19:08"])),
    ).toEqual({ state: "matched", items: [item], candidates: [item] });
    expect(
      attributeThreadPanelItemsBySentAt(
        [item],
        ["19:08"],
        backedSentAts(unbackedEntries, ["19:08"]),
      ),
    ).toEqual({ state: "unknown", items: [], candidates: [item] });
  });

  it("会話側の跡が無くても、項目や詳細の固有文字列が合えばその lease の項目として受け取る", () => {
    const item = {
      lines: ["検証", "コマンドを実行しています", "19:08"],
      detailLines: ["cd ~/workspace/demo-tsk0123 && pnpm test を実行していますは実行中です。"],
      iconPath: SPINNER_ICON,
      day: "今日",
      link: null,
    };
    const other = {
      ...item,
      lines: ["別の検証", "work/tsk_9999999999999999 を確認しています", "19:09"],
      detailLines: ["cd ~/workspace/demo-tsk9999 && pnpm test を実行していますは実行中です。"],
    };
    expect(
      attributeThreadPanelItemsBySentAt(
        [item, other],
        ["19:08"],
        [],
        ["tsk0123", "work/tsk_0123456789abcdef"],
      ),
    ).toEqual({ state: "matched", items: [item], candidates: [item, other] });
    expect(attributeThreadPanelItemsBySentAt([item, other], ["19:08"], [], ["tsk9999"])).toEqual({
      state: "matched",
      items: [other],
      candidates: [item, other],
    });
    expect(attributeThreadPanelItemsBySentAt([item], ["19:08"], [], ["main"])).toEqual({
      state: "unknown",
      items: [],
      candidates: [item],
    });
  });

  it("追記の後に返事が無くても、最初の指示の後に作業の跡があればその時刻は裏付けられる", () => {
    const entries = [
      { role: "human" as const, sentAt: "15:48" },
      { role: "assistant" as const },
      // 続けて送った発言の前には新しい区切りが出ず、前の区切りが見える
      { role: "human" as const, sentAt: "15:48" },
    ];
    expect(backedSentAts(entries, ["16:01", "15:50", "15:48"])).toEqual(["15:48"]);
    // 停止ボタンなどの作業の跡が会話の列にあれば、返事の発言がまだ無くても裏付けになる
    expect(backedSentAts([{ role: "human", sentAt: "19:08" }], ["19:08"], true)).toEqual(["19:08"]);
  });

  it("印のない項目 (実画面の通常の形) は、どのスレッドのものとも確定できないので拾わない", () => {
    expect(selectThreadPanelItems([itemNoLink], urlA)).toEqual([]);
    expect(selectThreadPanelItems([itemB, itemNoLink], urlA)).toEqual([]);
    expect(selectThreadPanelItems([itemA], "https://muse.ai")).toEqual([]);
  });
});

describe("別タスクの活動の項目の除外", () => {
  const ownTaskId = "tsk_aaaa1111bbbb2222";
  const foreign = {
    lines: ["別の作業", "cd ~/workspace/quartetto-tskbbbb && sed …", "05:03"],
    iconPath: null,
    day: "今日",
    link: null,
  };
  const mine = {
    lines: ["自分の作業", "cd ~/workspace/quartetto-tskaaaa && sed …", "05:03"],
    iconPath: null,
    day: "今日",
    link: null,
  };

  it("別タスクの作業場所が出た項目は、時刻が合っても経過に使わない", () => {
    expect(
      attributeThreadPanelItemsBySentAt([foreign], ["05:03"], ["05:03"], [], ownTaskId),
    ).toEqual({ state: "none", items: [], candidates: [] });
    expect(selectThreadPanelItemsBySentAt([foreign], ["05:03"], ["05:03"], [], ownTaskId)).toEqual(
      [],
    );
  });

  it("自分の作業場所（task id の頭）が出た項目は使う", () => {
    expect(selectThreadPanelItemsBySentAt([mine], ["05:03"], ["05:03"], [], ownTaskId)).toEqual([
      mine,
    ]);
    expect(textHasForeignTask("qt-work/tsk_aaaa1111bbbb2222 で作業中", ownTaskId)).toBe(false);
    expect(textHasForeignTask("tsk_bbbb2222cccc3333 の作業", ownTaskId)).toBe(true);
    expect(textHasForeignTask("作業場所の印が無い行", ownTaskId)).toBe(false);
  });

  it("詳細に別タスクの task id が出た項目も除外する", () => {
    const withDetail = {
      ...mine,
      lines: ["作業", "コマンドを実行中", "05:03"],
      detailLines: ["cd ~/workspace/qt-work/tsk_bbbb2222cccc3333 && pnpm test"],
    };
    expect(
      selectThreadPanelItemsBySentAt([withDetail], ["05:03"], ["05:03"], [], ownTaskId),
    ).toEqual([]);
  });
});

describe("MU-20 状態の変換", () => {
  const base = { stopVisible: false, approvalText: null, errorText: null };

  it("報告が無く、パネルにこのスレッドの作業が出ていれば running", () => {
    const status = toMuseStatus({
      ...base,
      messages: ["作業を開始いたしました"],
      panelStatus: "編集中",
    });
    expect(status.state).toBe("running");
    expect(status.panel_status).toBe("編集中");
  });

  it("stop_visible と busy を判定とは別に返す。busy は読めなければ null", () => {
    const stopped = toMuseStatus({
      stopVisible: true,
      approvalText: null,
      errorText: null,
      messages: ["作業を開始いたしました"],
      panelStatus: "リンク済み",
    });
    expect(stopped.state).toBe("running");
    expect(stopped.stop_visible).toBe(true);
    expect(stopped.busy).toBe(false);
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: "編集中" }).busy,
    ).toBe(true);
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: "接続中…" }).busy,
    ).toBeNull();
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: null }).busy,
    ).toBeNull();
    expect(toMuseStatus({ ...base, messages: ["作業を開始いたしました"] }).stop_visible).toBe(
      false,
    );
  });

  it("パネルが作業無し (リンク済み) なら done のまま", () => {
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: "リンク済み" })
        .state,
    ).toBe("done");
  });

  it("FIX-44: 「接続中…」や null では done に倒さず running", () => {
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: "接続中…" }).state,
    ).toBe("running");
    expect(
      toMuseStatus({ ...base, messages: ["作業を開始いたしました"], panelStatus: null }).state,
    ).toBe("running");
  });

  it("作業中は、確定できた項目の最近の手順を status で返す", () => {
    const status = toMuseStatus({
      ...base,
      messages: ["自分:\n\n銃の動きを直してください。"],
      panelStatus: "ポーリングを実行中",
      panelActiveLines: ["編集完了: src/BodycamArmsIKComponent.cpp", "ビルドを再実行中"],
      panelActiveLast: "ビルドを再実行中",
    });
    expect(status.state).toBe("running");
    expect(status.panel_active_lines).toEqual([
      "編集完了: src/BodycamArmsIKComponent.cpp",
      "ビルドを再実行中",
    ]);
    expect(
      toMuseStatus({ ...base, messages: ["自分:\n\n指示"], panelActiveLines: [] }),
    ).not.toHaveProperty("panel_active_lines");
  });

  it("項目の経過 (他のスレッドのものかもしれない) では busy にならない", () => {
    // FIX-44 で項目の経過を見ていた判定は、他のスレッドの「実行中」で終わったスレッドが
    // 作業中と読まれる事故 (2026-11-30) のため廃止。busy はアバターの下の表示だけから作る
    expect(isPanelBusy("リンク済み")).toBe(false);
    expect(
      toMuseStatus({
        ...base,
        messages: ["作業を開始いたしました"],
        panelStatus: "リンク済み",
        panelActiveLines: ["ビルドを実行中"],
        panelActiveLast: "ビルドを実行中",
      }).state,
    ).toBe("done");
    // 最後の発言が Conductor のときも、他のスレッドの項目で running に倒さない
    expect(
      toMuseStatus({
        ...base,
        messages: ["自分:\n\n次の作業をしてください。"],
        panelStatus: "リンク済み",
        panelActiveLines: ["cd ~/workspace/other && sed … を実行中"],
        panelActiveLast: "cd ~/workspace/other && sed … を実行中",
      }).state,
    ).toBe("needs_input");
  });

  it("裏付けが無く unknown のときは、活動項目の文を panel_status と経過に出さず作業中にもしない", () => {
    const status = toMuseStatus({
      ...base,
      messages: ["自分:\n\n指示書"],
      panelStatus: "別のコマンドを実行しています",
      panelState: "unknown",
      panelActiveLines: ["別のコマンドを実行していますは実行中です。"],
      panelActiveLast: "別のコマンドを実行していますは実行中です。",
      threadOpenItems: 1,
    });
    expect(status).toMatchObject({
      state: "needs_input",
      panel_status: "unknown",
      panel_state: "unknown",
      busy: null,
      panel_active_last: null,
      thread_open_items: null,
      thread_item_running: false,
    });
    expect(status).not.toHaveProperty("panel_active_lines");
    expect(JSON.stringify(status)).not.toContain("別のコマンド");
  });

  it("照合できた未完了項目があれば、停止ボタンも busy も無くても running (長いコマンドの実行中)", () => {
    // 2026-12-12 実測: sleep 実行中は stop_visible:false、panel は「リンク済み」、
    // 最後の発言は Conductor の指示で、照合できた項目だけが実行中を示した
    const status = toMuseStatus({
      ...base,
      messages: ["自分:\n\nsleep を実行してください。"],
      panelStatus: "リンク済み",
      panelActiveLines: ["進行中", "sleep 360 を実行していますは実行中です。"],
      panelActiveLast: "sleep 360 を実行していますは実行中です。",
      threadOpenItems: 1,
    });
    expect(status.state).toBe("running");
    expect(status.thread_item_running).toBe(true);
    expect(status.thread_open_items).toBe(1);
    // Muse の発言の後でも、報告が無ければ running
    expect(
      toMuseStatus({
        ...base,
        messages: ["コマンドを流します"],
        panelStatus: "リンク済み",
        panelActiveLast: "sleep 360 を実行していますは実行中です。",
        threadOpenItems: 1,
      }).state,
    ).toBe("running");
    // 照合できた項目が済んでいれば (0 件) running にしない
    expect(
      toMuseStatus({
        ...base,
        messages: ["自分:\n\nsleep を実行してください。"],
        panelStatus: "リンク済み",
        threadOpenItems: 0,
      }).state,
    ).toBe("needs_input");
  });

  it("報告が出ていれば、照合できた未完了項目が残っていても done", () => {
    const report =
      '```qt-report\n{"lease_id":"lse_0123456789abcdef","task_id":"tsk_0123456789abcdef","status":"done","summary":"s","branch":"main","questions":[],"artifacts":[]}\n```';
    const status = toMuseStatus({
      ...base,
      messages: [report],
      panelStatus: "リンク済み",
      threadOpenItems: 1,
    });
    expect(status.state).toBe("done");
    expect(status.report?.status).toBe("done");
  });

  it("FIX-51: 最後の発言が Conductor の指示書 (見本の qt-report を含む) なら done にならない", () => {
    const brief =
      '自分:\n\n次の作業をしてください。\n\n# 報告\n```qt-report\n{"lease_id":"lse_0123456789abcdef","task_id":"tsk_0123456789abcdef","status":"done","summary":"やったことの要約","questions":[],"artifacts":[]}\n```';
    // パネルが作業中なら running
    const busy = toMuseStatus({ ...base, messages: [brief], panelStatus: "実装中" });
    expect(busy.state).toBe("running");
    expect(busy.report ?? null).toBeNull();
    // パネルが作業中でなければ返事待ち (needs_input)
    const waiting = toMuseStatus({ ...base, messages: [brief], panelStatus: "リンク済み" });
    expect(waiting.state).toBe("needs_input");
    expect(waiting.report ?? null).toBeNull();
  });

  it("FIX-51 (取りこぼし): 最後の発言が Conductor でパネルの状態が分からなければ running", () => {
    const brief = "自分:\n\n次の作業をしてください。";
    // パネルが読めない (null) ときに needs_input にしない
    expect(toMuseStatus({ ...base, messages: [brief], panelStatus: null }).state).toBe("running");
    expect(toMuseStatus({ ...base, messages: [brief] }).state).toBe("running");
    // 「接続中…」のような分からない表示のときも running
    expect(toMuseStatus({ ...base, messages: [brief], panelStatus: "接続中…" }).state).toBe(
      "running",
    );
    // 読めていて作業中の表示なら running、idle (リンク済み) のときだけ needs_input
    expect(toMuseStatus({ ...base, messages: [brief], panelStatus: "環境設定中" }).state).toBe(
      "running",
    );
    expect(toMuseStatus({ ...base, messages: [brief], panelStatus: "リンク済み" }).state).toBe(
      "needs_input",
    );
  });

  it("FIX-51: Muse の発言の qt-report は今までどおり読める", () => {
    const report =
      '終わりました。\n```qt-report\n{"lease_id":"lse_0123456789abcdef","task_id":"tsk_0123456789abcdef","status":"done","summary":"s","branch":"main","questions":[],"artifacts":[]}\n```';
    const status = toMuseStatus({
      ...base,
      messages: ["自分:\n\n指示書", report],
      panelStatus: "リンク済み",
    });
    expect(status.state).toBe("done");
    expect(status.report?.status).toBe("done");
  });

  it("報告があれば、パネルの表示にかかわらず done", () => {
    const report =
      '```qt-report\n{"lease_id":"lse_0123456789abcdef","task_id":"tsk_0123456789abcdef","status":"done","summary":"s","branch":"main","questions":[],"artifacts":[]}\n```';
    const status = toMuseStatus({ ...base, messages: [report], panelStatus: "編集中" });
    expect(status.state).toBe("done");
    expect(status.report).not.toBeNull();
  });
});
