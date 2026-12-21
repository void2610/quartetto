import type {
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleOrganizerSettingsResult,
  ConsoleProjectItem,
} from "@quartetto/core/pure/console";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { organizerChangedText, organizerChoiceKey } from "../src/memory-review.js";
import {
  buildReviewAnswer,
  groupMemories,
  memoryScopeLabel,
  nextReviewBundle,
  nextReviewId,
  organizerRunSummary,
  reviewOptions,
  reviewProgress,
} from "../src/memory-view.js";
import { MemoryView } from "../src/memory.js";
import { CtxMenuHost } from "../src/ui.js";

const mem = (id: string, content: string, extra: Partial<ConsoleMemoryItem> = {}) =>
  ({
    id,
    scope: "global",
    kind: "lesson",
    content,
    source_kind: "human",
    quote: null,
    status: "active",
    supersedes: null,
    change_reason: null,
    created_at: "2026-12-03T07:54:00.000Z",
    ...extra,
  }) as ConsoleMemoryItem;

const projects = [
  {
    id: "color",
    name: "color",
    repo: "sample-team-org/color-journal",
    display_name: "色の日記",
    config: {},
    status: "active",
    created_at: "",
    updated_at: "",
  },
] as ConsoleProjectItem[];

const data: ConsoleMemoryData = {
  organizer: {
    last_run_at: new Date(Date.now() - 18 * 3_600_000).toISOString(),
    trigger: "daily",
    changed: 3,
    reviews: 1,
    added_since: 7,
    settings: { agent_id: null, provider_id: null, host_id: null, updated_at: null },
    choices: [
      { agent_id: "muse", provider_id: null, host_id: null, label: "muse", available: true },
      {
        agent_id: "claude-api",
        provider_id: "provider-a",
        host_id: "host-a",
        label: "provider-a × host-a",
        available: true,
      },
      {
        agent_id: "worker-a",
        provider_id: null,
        host_id: "host-b",
        label: "worker-a × host-b",
        available: true,
      },
    ],
    waiting_reason: null,
    run_agent: "既定（クラウド）",
    run_failed: false,
    run_error: null,
  },
  memories: [
    mem("mem_old", "判断待ちにしてよいのは好みや方針", {
      created_at: "2026-12-03T04:09:00.000Z",
      quote: "作業待ちに上げるのをもっと難しくしろ",
    }),
    mem("mem_new", "判断は判断のカードだけで出す", { quote: "「判断」と「作業」を区別しろ" }),
    mem("mem_o1", "重複1"),
    mem("mem_o2", "重複2"),
    mem("mem_e1", "肯定した", { quote: "はい" }),
    mem("mem_c", "色の日記の CI は決まったフォルダでしか走らない", {
      scope: "color",
      kind: "fact",
      source_kind: "system",
    }),
    mem("mem_rep", "古いプロセスの決まり", {
      status: "superseded",
      change_reason: "後のあなたの訂正（いま作業しているかで決める）に合わせた",
      created_at: "2026-12-03T00:25:00.000Z",
    }),
    mem("mem_now", "いま作業に使われているかで決める", {
      supersedes: "mem_rep",
      created_at: "2026-12-03T00:27:00.000Z",
      quote: "開いたかどうかは関係ない",
    }),
  ],
  reviews: [
    {
      id: "mrv_conflict",
      kind: "conflict",
      scope: "global",
      title: "判断を作業待ちに出してよいか",
      why: "何が逆か: 判断を作業待ちに出してよいか",
      memory_ids: ["mem_old", "mem_new"],
      proposal: "判断はカード、作業だけを作業待ちで出す",
      created_at: "2026-12-03T08:00:00.000Z",
    },
    {
      id: "mrv_overlap",
      kind: "overlap",
      scope: "global",
      title: "判断のカードについての教訓 2 件",
      why: "同じ話",
      memory_ids: ["mem_o1", "mem_o2"],
      proposal: "まとめた文",
      created_at: "2026-12-03T08:01:00.000Z",
    },
    {
      id: "mrv_empty",
      kind: "empty",
      scope: "global",
      title: "自動の記録 1 件",
      why: "元の話が無い",
      memory_ids: ["mem_e1"],
      proposal: null,
      created_at: "2026-12-03T08:02:00.000Z",
    },
  ],
};

async function renderMemory(
  load: () => Promise<ConsoleMemoryData> = async () => data,
  dreamingRun: () => Promise<void> = async () => undefined,
  saveSettings: (input: {
    agent_id: string | null;
    provider_id: string | null;
    host_id: string | null;
  }) => Promise<ConsoleOrganizerSettingsResult> = async (input) => ({
    ok: true,
    settings: { ...input, updated_at: "2026-12-03T16:40:00.000Z" },
  }),
) {
  const onLoad = vi.fn(load);
  const onAnswer = vi.fn(async () => undefined);
  const onInstruction = vi.fn(async () => undefined);
  const onApplied = vi.fn(async () => undefined);
  const onAdd = vi.fn(async () => undefined);
  const onDelete = vi.fn(async () => undefined);
  const onDreamingRun = vi.fn(dreamingRun);
  const onOrganizerSettingsSave = vi.fn(saveSettings);
  const view = (reviewCount: number) => (
    <CtxMenuHost>
      <MemoryView
        projects={projects}
        reviewCount={reviewCount}
        onLoad={onLoad}
        onAnswer={onAnswer}
        onInstruction={onInstruction}
        onApplied={onApplied}
        onAdd={onAdd}
        onDelete={onDelete}
        onDreamingRun={onDreamingRun}
        onOrganizerSettingsSave={onOrganizerSettingsSave}
      />
    </CtxMenuHost>
  );
  const { rerender } = render(view(3));
  await act(async () => {
    await Promise.resolve();
  });
  return {
    onLoad,
    onAnswer,
    onInstruction,
    onApplied,
    onAdd,
    onDelete,
    onDreamingRun,
    onOrganizerSettingsSave,
    rerender: async (reviewCount: number) => {
      rerender(view(reviewCount));
      await act(async () => {
        await Promise.resolve();
      });
    },
  };
}

const menuLabels = () =>
  [...document.querySelectorAll("[data-ctx-item]")].map((el) => el.textContent?.trim());
const pickMenu = async (label: string) => {
  const item = [...document.querySelectorAll("[data-ctx-item]")].find(
    (el) => el.textContent?.trim() === label,
  ) as HTMLElement;
  await act(async () => {
    fireEvent.click(item);
  });
};

describe("記憶の画面の判定 (memory-view.ts)", () => {
  it("scope は全体とプロジェクトの表示名にする", () => {
    expect(memoryScopeLabel("global", projects)).toBe("全体");
    expect(memoryScopeLabel("color", projects)).toBe("色の日記");
    expect(memoryScopeLabel("color-journal", projects)).toBe("色の日記");
    expect(memoryScopeLabel("tsk_x", projects)).toBe("tsk_x");
  });
  it("まとめる文が無い矛盾には「1つにまとめ直す」を出さない", () => {
    const review = { ...data.reviews[0], proposal: null } as ConsoleMemoryData["reviews"][number];
    expect(reviewOptions(review).map((o) => o.key)).toEqual(["newer", "older", "keep"]);
  });
  it("答えの形: 自由記述は空なら送らず、チェックは対象の記憶だけを送る", () => {
    const [conflict, overlap] = data.reviews as [
      ConsoleMemoryData["reviews"][number],
      ConsoleMemoryData["reviews"][number],
    ];
    expect(buildReviewAnswer(conflict, "free", "  ", [])).toBeNull();
    expect(buildReviewAnswer(conflict, "free", " 外して ", [])).toEqual({
      choice: "free",
      instruction: "外して",
    });
    expect(buildReviewAnswer(overlap, "merge", "", ["mem_o2", "mem_x"])).toEqual({
      choice: "merge",
      selected_ids: ["mem_o2"],
    });
    expect(buildReviewAnswer(overlap, "merge", "", [])).toBeNull();
    expect(buildReviewAnswer(overlap, "keep", "", [])).toEqual({ choice: "keep" });
  });
  it("次の項目は並びの次で、末尾なら先頭へ回る", () => {
    expect(nextReviewId(data.reviews, "mrv_conflict")).toBe("mrv_overlap");
    expect(nextReviewId(data.reviews, "mrv_empty")).toBe("mrv_conflict");
    expect(nextReviewId(data.reviews.slice(0, 1), "mrv_conflict")).toBeNull();
  });
  it("一覧は場所ごとに全体を先に並べ、置き換え済みには置き換えた先の日付が付く", () => {
    const groups = groupMemories(data.memories, data.memories, projects, {
      query: "",
      place: null,
      kind: null,
    });
    expect(groups.map((g) => g.name)).toEqual(["全体", "色の日記"]);
    const replaced = groupMemories(
      data.memories.filter((m) => m.status === "superseded"),
      data.memories,
      projects,
      { query: "", place: null, kind: null },
    );
    expect(replaced[0]?.rows[0]?.replacedByDate).toBe("12/3 09:27");
    const searched = groupMemories(data.memories, data.memories, projects, {
      query: "CI",
      place: null,
      kind: null,
    });
    expect(searched.flatMap((g) => g.rows.map((r) => r.memory.id))).toEqual(["mem_c"]);
  });
});

describe("見直しの進み (判断のカードと同じ数え方)", () => {
  it("束は開いた時点の見直しで作り、答えたものも束に残して位置を進め、すべて答えたら残りで作り直す", () => {
    const first = nextReviewBundle(null, ["a", "b", "c"], []);
    expect(first).toEqual(["a", "b", "c"]);
    // 答えた a が開いた一覧から消えても、束には残る。後から来た d は末尾に足す
    expect(nextReviewBundle(first, ["b", "c", "d"], ["a"])).toEqual(["a", "b", "c", "d"]);
    expect(reviewProgress(["a", "b", "c"], ["a"], "b")).toEqual({
      pos: 2,
      total: 3,
      segments: ["done", "current", "todo"],
    });
    expect(nextReviewBundle(["a", "b"], ["e"], ["a", "b"])).toEqual(["e"]);
  });

  it("答えると位置が 1 / 3 から 2 / 3 に進む", async () => {
    let calls = 0;
    const onLoad = vi.fn(async () =>
      calls++ === 0
        ? data
        : { ...data, reviews: data.reviews.filter((r) => r.id !== "mrv_conflict") },
    );
    render(
      <CtxMenuHost>
        <MemoryView
          projects={projects}
          reviewCount={3}
          onLoad={onLoad}
          onAnswer={vi.fn(async () => undefined)}
          onInstruction={vi.fn(async () => undefined)}
          onAdd={vi.fn(async () => undefined)}
          onDelete={vi.fn(async () => undefined)}
          onDreamingRun={vi.fn(async () => undefined)}
        />
      </CtxMenuHost>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByLabelText("見直し 1 / 3")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /古い方に合わせる/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(screen.getByLabelText("見直し 2 / 3")).toBeTruthy();
  });
});

describe("記憶の画面", () => {
  it("見直しのタブ: 矛盾を2件並べ、決めると選んだ鍵で答えて次の項目へ進む", async () => {
    const { onAnswer, onLoad } = await renderMemory();
    expect(screen.getByRole("tab", { name: "見直し 3" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "すべて 7" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "置き換え済み 1" })).toBeTruthy();
    expect(screen.getByText("この2つの記憶は食い違っています。どちらに合わせますか")).toBeTruthy();
    expect(screen.getByLabelText("古いの記憶").textContent).toContain("判断待ちにしてよいのは");
    expect(screen.getByLabelText("新しいの記憶").textContent).toContain("あなたの発言");
    expect(screen.getByText("残り 2 件")).toBeTruthy();
    // 「1つにまとめ直す」を選ぶと、整理役のまとめ直した文を読むだけで出す
    fireEvent.click(screen.getByRole("radio", { name: /1つにまとめ直す/ }));
    expect(screen.getByText("修正案")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /古い方に合わせる/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).toHaveBeenCalledWith("mrv_conflict", { choice: "older" });
    expect(onLoad).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/同じことを言っている記憶が2件あります/)).toBeTruthy();
  });

  it("自分で書くを選ぶと指示の欄が開き、書いた指示を free で送る", async () => {
    const { onAnswer } = await renderMemory();
    fireEvent.click(screen.getByRole("radio", { name: "自分で書く" }));
    const box = screen.getByPlaceholderText(/修正したい内容を入力してください/);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: "両方とももう古いので外して" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).toHaveBeenCalledWith("mrv_conflict", {
      choice: "free",
      instruction: "両方とももう古いので外して",
    });
  });

  it("重複: チェックを外した記憶は selected_ids に入らない。内容不明は delete で送る", async () => {
    const { onAnswer } = await renderMemory();
    fireEvent.click(screen.getByText("判断のカードについての教訓 2 件"));
    expect(screen.getByText("統合案")).toBeTruthy();
    const check = screen.getByRole("checkbox", { name: /重複1/ });
    expect(check.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(check);
    expect(check.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).toHaveBeenLastCalledWith("mrv_overlap", {
      choice: "merge",
      selected_ids: ["mem_o2"],
    });
    // 答えると次の項目 (内容不明) へ進む
    expect(screen.getByText(/元の話が分からない自動の記録が1件あります/)).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /あなたの発言「はい」/ })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).toHaveBeenLastCalledWith("mrv_empty", {
      choice: "delete",
      selected_ids: ["mem_e1"],
    });
  });

  it("すべてのタブ: 場所ごとに並び、絞り込める。開くと元の発言と置き換えた記憶と指示の欄が出る", async () => {
    const { onInstruction } = await renderMemory();
    fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
    expect(screen.getByLabelText("全体")).toBeTruthy();
    expect(screen.getByLabelText("色の日記").textContent).toContain("システム");
    fireEvent.click(screen.getByRole("button", { name: "事実" }));
    expect(screen.queryByLabelText("全体")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "すべての種類" }));
    fireEvent.click(screen.getByText("いま作業に使われているかで決める"));
    const dialog = screen.getByRole("dialog", { name: "記憶を開いたところ" });
    expect(dialog.textContent).toContain("「開いたかどうかは関係ない」");
    expect(dialog.textContent).toContain("古いプロセスの決まり");
    expect(dialog.textContent).toContain(
      "理由：後のあなたの訂正（いま作業しているかで決める）に合わせた",
    );
    expect(dialog.textContent).not.toContain("書き直す");
    fireEvent.change(screen.getByLabelText("修正内容"), {
      target: { value: "〇〇の記憶とまとめて" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "修正を依頼" }));
    });
    expect(onInstruction).toHaveBeenCalledWith("mem_now", "〇〇の記憶とまとめて");
    expect((screen.getByLabelText("修正内容") as HTMLTextAreaElement).value).toBe("");
  });

  it("置き換え済みのタブ: 置き換えた先の日付を出す", async () => {
    await renderMemory();
    fireEvent.click(screen.getByRole("tab", { name: "置き換え済み 1" }));
    expect(screen.getByText("· 12/3 09:27 の記憶に置き換え")).toBeTruthy();
    expect(
      screen.getByText("理由：後のあなたの訂正（いま作業しているかで決める）に合わせた"),
    ).toBeTruthy();
  });
});

describe("整理役のカード", () => {
  it("文言の判定: 処理結果は0を出さず両方0なら変更なし、変更の時刻は日本時間", () => {
    expect(organizerRunSummary(3, 1)).toBe("更新 3 件・見直し 1 件");
    expect(organizerRunSummary(2, 0)).toBe("更新 2 件");
    expect(organizerRunSummary(0, 1)).toBe("見直し 1 件");
    expect(organizerRunSummary(0, 0)).toBe("変更なし");
    // 日本時間 18:00 なら次の 0 時台まで 6 時間、10:00 なら 14 時間
    expect(organizerChangedText("2026-12-03T16:40:00.000Z")).toBe("変更 01:40");
  });

  it("見出しと担当の並びと前回の行を出し、札と変更の時刻は出さない", async () => {
    await renderMemory();
    const card = document.querySelector("[data-organizer-card]") as HTMLElement;
    expect(within(card).getByRole("heading", { name: "記憶の整理" })).toBeTruthy();
    expect(card.querySelector("[data-organizer-badge]")).toBeNull();
    const select = within(card).getByLabelText("担当") as unknown as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "未設定",
      "muse",
      "provider-a × host-a",
      "worker-a × host-b",
    ]);
    expect(select.value).toBe(
      organizerChoiceKey({ agent_id: null, provider_id: null, host_id: null }),
    );
    expect(card.querySelector("[data-organizer-changed]")).toBeNull();
    expect(within(card).getByText("前回")).toBeTruthy();
    expect(within(card).getByText("18時間前")).toBeTruthy();
    expect(within(card).getByText("日次")).toBeTruthy();
    expect(within(card).getByText("既定（クラウド）", { selector: "span" })).toBeTruthy();
    expect(within(card).getByText("更新 3 件・見直し 1 件")).toBeTruthy();
    expect(within(card).getByText("済み")).toBeTruthy();
    expect(card.textContent).toContain(
      "前回以降の追加 7 件 · 担当は MCP から整理を依頼するときの候補です",
    );
    expect(card.textContent).not.toContain("次回の自動整理");
    expect(within(card).getByRole("button", { name: "見直し候補を探す" })).toBeTruthy();
  });

  it("担当を選ぶとその場で保存し、変更の時刻を出す", async () => {
    const { onOrganizerSettingsSave } = await renderMemory();
    const select = screen.getByLabelText("担当") as unknown as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, {
        target: {
          value: organizerChoiceKey({
            agent_id: "claude-api",
            provider_id: "provider-a",
            host_id: "host-a",
          }),
        },
      });
    });
    expect(onOrganizerSettingsSave).toHaveBeenCalledWith({
      agent_id: "claude-api",
      provider_id: "provider-a",
      host_id: "host-a",
    });
    expect(select.value).toBe(
      organizerChoiceKey({ agent_id: "claude-api", provider_id: "provider-a", host_id: "host-a" }),
    );
    expect(screen.getByText("変更 01:40")).toBeTruthy();
    expect(screen.queryByText(/次回の自動整理/)).toBeNull();
    expect(screen.getByRole("button", { name: "見直し候補を探す" })).toBeTruthy();
    expect(document.querySelector("[data-organizer-save-error]")).toBeNull();
  });

  it("422 で断られたら理由を1行出し、選択を保存前に戻す", async () => {
    const { onOrganizerSettingsSave } = await renderMemory(
      async () => data,
      async () => undefined,
      async () => ({
        ok: false,
        status: 422,
        error: "整理役の設定の組が候補にありません: agent_id=muse, provider_id=null, host_id=null",
      }),
    );
    const select = screen.getByLabelText("担当") as unknown as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, {
        target: {
          value: organizerChoiceKey({ agent_id: "muse", provider_id: null, host_id: null }),
        },
      });
    });
    expect(onOrganizerSettingsSave).toHaveBeenCalledTimes(1);
    expect(select.value).toBe(
      organizerChoiceKey({ agent_id: null, provider_id: null, host_id: null }),
    );
    expect(document.querySelector("[data-organizer-save-error]")?.textContent).toContain(
      "候補にありません",
    );
    expect(document.querySelector("[data-organizer-changed]")).toBeNull();
  });

  it("選んでいる組が起こせないときだけ待機中の札と理由を出す", async () => {
    const waiting: ConsoleMemoryData = {
      ...data,
      organizer: {
        ...(data.organizer as NonNullable<ConsoleMemoryData["organizer"]>),
        settings: {
          agent_id: "claude-api",
          provider_id: "provider-a",
          host_id: "host-a",
          updated_at: "2026-12-03T16:40:00.000Z",
        },
        choices: [
          ...(data.organizer?.choices ?? []).filter((c) => c.agent_id !== "claude-api"),
          {
            agent_id: "claude-api",
            provider_id: "provider-a",
            host_id: "host-a",
            label: "provider-a × host-a",
            available: false,
          },
        ],
        waiting_reason: "provider-a が利用上限",
      },
    };
    await renderMemory(async () => waiting);
    const card = document.querySelector("[data-organizer-card]") as HTMLElement;
    expect(card.querySelector('[data-organizer-badge="waiting"]')?.textContent).toContain("待機中");
    expect(card.querySelector("[data-organizer-waiting]")?.textContent).toBe(
      "provider-a が利用上限",
    );
    expect(within(card).getByText("変更 01:40")).toBeTruthy();
    const select = within(card).getByLabelText("担当") as unknown as HTMLSelectElement;
    expect(select.selectedOptions[0]?.textContent).toBe("provider-a × host-a");
  });

  it("前回失敗は赤の札と失敗の理由を出し、回した担当が無ければその部分を出さない", async () => {
    const failedRun: ConsoleMemoryData = {
      ...data,
      organizer: {
        ...(data.organizer as NonNullable<ConsoleMemoryData["organizer"]>),
        trigger: "now",
        changed: 0,
        reviews: 0,
        run_agent: null,
        run_failed: true,
        run_error: "HTTP 502 で止まりました",
      },
    };
    await renderMemory(async () => failedRun);
    const card = document.querySelector("[data-organizer-card]") as HTMLElement;
    expect(card.querySelector('[data-organizer-badge="failed"]')?.textContent).toContain(
      "前回失敗",
    );
    expect(within(card).getByText("手動")).toBeTruthy();
    expect(within(card).getByText("失敗（HTTP 502 で止まりました）")).toBeTruthy();
    expect(within(card).queryByText("済み")).toBeNull();
    expect(within(card).queryByText("変更なし")).toBeNull();
    expect(within(card).queryByText("既定（クラウド）", { selector: "span" })).toBeNull();
  });

  it("見直し候補を探すを押すと読み直して前回の行が新しくなる", async () => {
    let calls = 0;
    const assigned = {
      ...data,
      organizer: {
        ...(data.organizer as NonNullable<ConsoleMemoryData["organizer"]>),
        settings: { agent_id: "muse", provider_id: null, host_id: null, updated_at: null },
      },
    };
    const after: ConsoleMemoryData = {
      ...data,
      organizer: {
        ...assigned.organizer,
        last_run_at: new Date().toISOString(),
        trigger: "now",
        changed: 2,
        reviews: 1,
        added_since: 0,
        run_agent: "muse",
      },
    };
    const { onDreamingRun } = await renderMemory(async () => (calls++ === 0 ? assigned : after));
    const card = document.querySelector("[data-organizer-card]") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: /見直し候補を探す/ }));
    });
    expect(onDreamingRun).toHaveBeenCalledTimes(1);
    const updated = document.querySelector("[data-organizer-card]") as HTMLElement;
    expect(within(updated).getByText("たった今")).toBeTruthy();
    expect(within(updated).getByText("手動")).toBeTruthy();
    expect(within(updated).getByText("muse", { selector: "span" })).toBeTruthy();
    expect(within(updated).getByText("更新 2 件・見直し 1 件")).toBeTruthy();
    expect(updated.textContent).not.toContain("前回以降の追加");
    expect(updated.textContent).not.toContain("次回の自動整理");
    expect(document.querySelector("[data-organizer-failed]")).toBeNull();
  });

  it("押している間は実行中の札と「洗い出しています」で押せなくなる", async () => {
    let release: (() => void) | null = null;
    await renderMemory(
      async () => data,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const button = screen.getByRole("button", { name: /見直し候補を探す/ });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(screen.getByRole("button", { name: /洗い出しています/ })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /洗い出しています/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.querySelector('[data-organizer-badge="running"]')?.textContent).toContain(
      "実行中",
    );
    await act(async () => {
      release?.();
    });
    expect(screen.getByRole("button", { name: /見直し候補を探す/ })).toBeTruthy();
    expect(document.querySelector("[data-organizer-badge]")).toBeNull();
  });

  it("失敗したら赤の1行を出して押せる形に戻る", async () => {
    const failed = await renderMemory(
      async () => data,
      async () => {
        throw new Error("502");
      },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /見直し候補を探す/ }));
    });
    expect(failed.onDreamingRun).toHaveBeenCalledTimes(1);
    expect(screen.getByText("洗い出せませんでした（HTTP 502）。")).toBeTruthy();
    expect(screen.getByText("もう一度押してください")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /見直し候補を探す/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

describe("古い記憶の見直し", () => {
  it("古い記憶の本文・種類・日付と見直しの理由を出し、「消す」は delete、「残す」は keep で答える", async () => {
    const stale: ConsoleMemoryData = {
      ...data,
      reviews: [
        {
          id: "mrv_stale",
          kind: "stale",
          scope: "global",
          title: "win-a にだけ当てはめていた日中の決まり",
          why: "日中触れないのは他のマシンも同じという決まりが別にできました",
          memory_ids: ["mem_c"],
          proposal: null,
          created_at: "2026-12-03T08:03:00.000Z",
        },
      ],
    };
    const { onAnswer } = await renderMemory(async () => stale);
    expect(screen.getByText("この記憶はもう当てはまらないかもしれません。消しますか")).toBeTruthy();
    expect(screen.getByLabelText("古い記憶").textContent).toBe(
      "事実 · 12/3 16:54色の日記の CI は決まったフォルダでしか走らない",
    );
    expect(screen.getByLabelText("見直しの理由").textContent).toContain(
      "他のマシンも同じという決まりが別にできました",
    );
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "消す「置き換え済み」にも残りません",
      "残すまだ当てはまる。そのまま残す",
      "自分で書く",
    ]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /決める/ }));
    });
    expect(onAnswer).toHaveBeenCalledWith("mrv_stale", { choice: "delete" });
  });

  it("答えの形: stale は選んだ記憶を付けずに送る", () => {
    const review = {
      id: "mrv_stale",
      kind: "stale" as const,
      scope: "global",
      title: "t",
      why: "w",
      memory_ids: ["mem_c"],
      proposal: null,
      created_at: "",
    };
    expect(buildReviewAnswer(review, "delete", "", ["mem_c"])).toEqual({ choice: "delete" });
    expect(buildReviewAnswer(review, "keep", "", [])).toEqual({ choice: "keep" });
  });
});

describe("記憶の削除・足す・整理役を待つ指示", () => {
  it("すべての行の右クリックと「…」に削除があり、選ぶと確かめずにその場で消え、6秒後に送る", async () => {
    vi.useFakeTimers();
    try {
      const { onDelete } = await renderMemory();
      fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
      const row = screen.getByText("色の日記の CI は決まったフォルダでしか走らない");
      fireEvent.contextMenu(row);
      expect(menuLabels()).toEqual(["開く", "本文をコピー", "削除"]);
      const del = [...document.querySelectorAll("[data-ctx-item]")].find(
        (el) => el.textContent?.trim() === "削除",
      );
      expect(del?.className).toContain("danger");
      await pickMenu("削除");
      // 知らせが出ている6秒のあいだは Hub へ送らない
      expect(onDelete).not.toHaveBeenCalled();
      expect(screen.queryByText("色の日記の CI は決まったフォルダでしか走らない")).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("tab", { name: "すべて 6" })).toBeTruthy();
      expect(screen.getByText("記憶を消しました")).toBeTruthy();
      expect(screen.getByRole("button", { name: "元に戻す" })).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onDelete).toHaveBeenCalledWith("mem_c");
      expect(screen.queryByText("記憶を消しました")).toBeNull();
      // 「…」からも同じメニューで消せる
      const other = screen
        .getByText("いま作業に使われているかで決める")
        .closest(".mem-row") as HTMLElement;
      fireEvent.click(other.querySelector('button[aria-label="記憶のメニュー"]') as HTMLElement);
      expect(menuLabels()).toContain("削除");
      await pickMenu("削除");
      expect(screen.queryByText("いま作業に使われているかで決める")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onDelete).toHaveBeenLastCalledWith("mem_now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("戻すアイコンを押すと一覧に戻り、Hub には何も送られない", async () => {
    vi.useFakeTimers();
    try {
      const { onDelete } = await renderMemory();
      fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
      fireEvent.contextMenu(screen.getByText("色の日記の CI は決まったフォルダでしか走らない"));
      await pickMenu("削除");
      expect(screen.queryByText("色の日記の CI は決まったフォルダでしか走らない")).toBeNull();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "元に戻す" }));
      });
      expect(screen.getByText("色の日記の CI は決まったフォルダでしか走らない")).toBeTruthy();
      expect(screen.getByRole("tab", { name: "すべて 7" })).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(10000);
      });
      expect(onDelete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("6秒後に送れなければ、消せませんでしたの知らせを出して読み直す", async () => {
    vi.useFakeTimers();
    try {
      const onLoad = vi.fn(async () => data);
      const onDelete = vi.fn(async () => {
        throw new Error("つながりません");
      });
      render(
        <CtxMenuHost>
          <MemoryView
            projects={projects}
            reviewCount={3}
            onLoad={onLoad}
            onAnswer={vi.fn(async () => undefined)}
            onInstruction={vi.fn(async () => undefined)}
            onAdd={vi.fn(async () => undefined)}
            onDelete={onDelete}
            onDreamingRun={vi.fn(async () => undefined)}
          />
        </CtxMenuHost>,
      );
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
      fireEvent.contextMenu(screen.getByText("色の日記の CI は決まったフォルダでしか走らない"));
      await pickMenu("削除");
      await act(async () => {
        vi.advanceTimersByTime(6000);
        await Promise.resolve();
      });
      expect(onDelete).toHaveBeenCalledWith("mem_c");
      expect(screen.getByText("消せませんでした（つながりません）")).toBeTruthy();
      expect(screen.getByText("色の日記の CI は決まったフォルダでしか走らない")).toBeTruthy();
      expect(onLoad.mock.calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("置き換え済みの行も削除できる", async () => {
    vi.useFakeTimers();
    try {
      const { onDelete } = await renderMemory();
      fireEvent.click(screen.getByRole("tab", { name: "置き換え済み 1" }));
      fireEvent.contextMenu(screen.getByText("古いプロセスの決まり"));
      await pickMenu("削除");
      expect(screen.getByRole("tab", { name: "置き換え済み 0" })).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onDelete).toHaveBeenCalledWith("mem_rep");
    } finally {
      vi.useRealTimers();
    }
  });

  it("記憶を追加は「すべて」のタブの検索欄の右にあり、右から出る1枚で種類・範囲・本文を選んで足す", async () => {
    let added = false;
    const { onAdd } = await renderMemory(async () =>
      added
        ? {
            ...data,
            memories: [
              ...data.memories,
              mem("mem_added", "PR のマージは人間が行う", { kind: "fact", scope: "color" }),
            ],
          }
        : data,
    );
    // 見直しと置き換え済みのタブには出さない
    expect(screen.queryByRole("button", { name: "記憶を追加" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "置き換え済み 1" }));
    expect(screen.queryByRole("button", { name: "記憶を追加" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
    fireEvent.click(screen.getByRole("button", { name: "記憶を追加" }));
    const panel = screen.getByRole("dialog", { name: "記憶を追加" });
    const within = (role: string, name: string) =>
      [...panel.querySelectorAll(`[role="${role}"]`)].find(
        (el) => el.textContent === name,
      ) as HTMLElement;
    expect(
      [...panel.querySelectorAll('[aria-label="種類"] [role="radio"]')].map((b) => b.textContent),
    ).toEqual(["決定", "事実", "教訓", "好み"]);
    expect(
      [...panel.querySelectorAll('[aria-label="範囲"] [role="radio"]')].map((b) => b.textContent),
    ).toEqual(["全体", "色の日記"]);
    // 本文が空なら送らない
    await act(async () => {
      fireEvent.click(panel.querySelector("[data-memory-add-send]") as HTMLElement);
    });
    expect(onAdd).not.toHaveBeenCalled();
    fireEvent.click(within("radio", "事実"));
    fireEvent.click(within("radio", "色の日記"));
    expect(within("radio", "事実").getAttribute("aria-checked")).toBe("true");
    fireEvent.change(screen.getByLabelText("本文"), {
      target: { value: "  PR のマージは人間が行う  " },
    });
    added = true;
    await act(async () => {
      fireEvent.click(panel.querySelector("[data-memory-add-send]") as HTMLElement);
    });
    expect(onAdd).toHaveBeenCalledWith({
      content: "PR のマージは人間が行う",
      kind: "fact",
      scope: "color",
    });
    expect(screen.queryByRole("dialog", { name: "記憶を追加" })).toBeNull();
    expect(screen.getByRole("tab", { name: "すべて 8" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByLabelText("色の日記").textContent).toContain("PR のマージは人間が行う");
  });

  it("記憶を追加の1枚は「やめる」で閉じ、足さない", async () => {
    const { onAdd } = await renderMemory();
    fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
    fireEvent.click(screen.getByRole("button", { name: "記憶を追加" }));
    fireEvent.click(screen.getByRole("button", { name: "やめる" }));
    expect(screen.queryByRole("dialog", { name: "記憶を追加" })).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("記憶を開いた1枚の右上の削除で、その記憶を消して閉じ、一覧と同じ知らせを出す", async () => {
    vi.useFakeTimers();
    try {
      const { onDelete } = await renderMemory();
      fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
      fireEvent.click(screen.getByText("いま作業に使われているかで決める"));
      const dialog = screen.getByRole("dialog", { name: "記憶を開いたところ" });
      const del = dialog.querySelector("[data-memory-detail-delete]") as HTMLElement;
      expect(del.textContent).toBe("削除");
      // 削除は閉じるの左
      expect(del.nextElementSibling?.getAttribute("aria-label")).toBe("閉じる");
      await act(async () => {
        fireEvent.click(del);
      });
      expect(onDelete).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog", { name: "記憶を開いたところ" })).toBeNull();
      expect(screen.queryByText("いま作業に使われているかで決める")).toBeNull();
      expect(screen.getByText("記憶を消しました")).toBeTruthy();
      expect(screen.getByRole("button", { name: "元に戻す" })).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(6000);
      });
      expect(onDelete).toHaveBeenCalledWith("mem_now");
    } finally {
      vi.useRealTimers();
    }
  });

  it("答え済みの指示は見直しのタブに送った文と対象の記憶つきで出て、applied になると消える", async () => {
    let applied = false;
    const withWaiting: ConsoleMemoryData = {
      ...data,
      waiting: [
        {
          id: "mrv_inst",
          kind: "instruction",
          title: "記憶への指示: いま作業に",
          instruction: "〇〇の記憶とまとめて",
          memory_ids: ["mem_now"],
          answered_at: "2026-12-03T08:10:00.000Z",
        },
        {
          id: "mrv_free",
          kind: "conflict",
          title: "判断を作業待ちに出してよいか",
          instruction: "両方とももう古いので外して",
          memory_ids: ["mem_old", "mem_new"],
          answered_at: "2026-12-03T08:05:00.000Z",
        },
      ],
    };
    const { onApplied } = await renderMemory(async () =>
      applied ? { ...data, waiting: [] } : withWaiting,
    );
    const section = screen.getByLabelText("修正待ち");
    // 答えるカードにはしない (選択肢も決めるボタンも無い)
    expect(section.querySelector('[role="radio"]')).toBeNull();
    const inst = section.querySelector('[data-memory-waiting-row="mrv_inst"]') as HTMLElement;
    expect(inst.textContent).toContain("〇〇の記憶とまとめて");
    expect(inst.textContent).toContain("記憶への指示");
    expect(inst.textContent).toContain("対象「いま作業に使われているかで決める」");
    const free = section.querySelector('[data-memory-waiting-row="mrv_free"]') as HTMLElement;
    expect(free.textContent).toContain("両方とももう古いので外して");
    expect(free.textContent).toContain("矛盾");
    expect(free.textContent).toContain("対象「判断待ちにしてよいのは好みや方針」 ほか 1 件");
    // 行を押すと対象の記憶を開く
    fireEvent.click(inst.querySelector("button") as HTMLElement);
    expect(screen.getByRole("dialog", { name: "記憶を開いたところ" }).textContent).toContain(
      "いま作業に使われているかで決める",
    );
    fireEvent.click(screen.getAllByRole("button", { name: "閉じる" })[0] as HTMLElement);
    fireEvent.click(within(inst).getByRole("button", { name: "対応済みにする" }));
    fireEvent.click(within(inst).getByRole("button", { name: "戻る" }));
    expect(onApplied).not.toHaveBeenCalled();
    fireEvent.click(within(inst).getByRole("button", { name: "対応済みにする" }));
    applied = true;
    await act(async () => {
      fireEvent.click(within(inst).getByRole("button", { name: "完了を記録" }));
    });
    expect(onApplied).toHaveBeenCalledWith("mrv_inst");
    expect(screen.queryByLabelText("修正待ち")).toBeNull();
  });

  it("開いたパネルにはその記憶へ送った返事待ちの指示だけが出て、無い記憶では節ごと出ない。送ったら読み直して出す", async () => {
    let sent = false;
    const other = {
      id: "mrv_other",
      kind: "conflict" as const,
      title: "判断を作業待ちに出してよいか",
      instruction: "両方とももう古いので外して",
      memory_ids: ["mem_old", "mem_new"],
      answered_at: "2026-12-03T08:05:00.000Z",
    };
    const mine = {
      id: "mrv_mine",
      kind: "instruction" as const,
      title: "記憶への指示: いま作業に",
      instruction: "〇〇の記憶とまとめて",
      memory_ids: ["mem_now"],
      answered_at: "2026-12-03T08:10:00.000Z",
    };
    const { onLoad } = await renderMemory(async () => ({
      ...data,
      waiting: sent ? [mine, other] : [other],
    }));
    fireEvent.click(screen.getByRole("tab", { name: "すべて 7" }));
    fireEvent.click(screen.getByText("いま作業に使われているかで決める"));
    const dialog = () => screen.getByRole("dialog", { name: "記憶を開いたところ" });
    expect(within(dialog()).queryByLabelText("修正依頼")).toBeNull();
    fireEvent.change(screen.getByLabelText("修正内容"), {
      target: { value: "〇〇の記憶とまとめて" },
    });
    sent = true;
    const loads = onLoad.mock.calls.length;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "修正を依頼" }));
    });
    expect(onLoad.mock.calls.length).toBe(loads + 1);
    const section = within(dialog()).getByLabelText("修正依頼");
    expect(section.querySelectorAll("[data-memory-detail-sent]").length).toBe(1);
    const row = section.querySelector('[data-memory-detail-sent="mrv_mine"]') as HTMLElement;
    expect(row.textContent).toContain("〇〇の記憶とまとめて");
    expect(row.textContent).toContain("処理待ち");
    expect(section.textContent).not.toContain("両方とももう古いので外して");
  });
});

describe("広い画面の並べる形", () => {
  const wide = () =>
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query === "(min-width: 1100px)",
          media: query,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );

  it("タブをやめ、左に記憶の一覧と記憶を追加、右に見直しと整理役を待つ指示を並べる", async () => {
    if (!window.matchMedia) {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: () => null });
    }
    const spy = wide();
    try {
      await renderMemory(async () => ({
        ...data,
        waiting: [
          {
            id: "mrv_inst",
            kind: "instruction",
            title: "記憶への指示",
            instruction: "〇〇の記憶とまとめて",
            memory_ids: ["mem_now"],
            answered_at: "2026-12-03T08:10:00.000Z",
          },
        ],
      }));
      expect(screen.queryByRole("tablist")).toBeNull();
      const list = document.querySelector("[data-memory-list-col]") as HTMLElement;
      const review = document.querySelector("[data-memory-review-col]") as HTMLElement;
      expect(review.querySelector(".mem-card")).toBeTruthy();
      expect(review.querySelector("[data-memory-waiting]")).toBeTruthy();
      expect(list.querySelector("[data-memory-add-open]")).toBeTruthy();
      expect(list.textContent).toContain("いま作業に使われているかで決める");
      // 置き換え済みは、絞り込みの最後のボタンで出す
      const chips = [...list.querySelectorAll(".mem-filter")];
      const toggle = chips[chips.length - 1] as HTMLElement;
      expect(toggle.textContent).toBe("置き換え済みも出す");
      expect(list.textContent).not.toContain("古いプロセスの決まり");
      // 残りから選ぶと、それだけで送られる右の列を頭に戻す
      const scrollTo = vi.fn();
      review.scrollTo = scrollTo as unknown as typeof review.scrollTo;
      fireEvent.click(review.querySelector("[data-review-rest]") as HTMLElement);
      expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
      expect(list.textContent).toContain("古いプロセスの決まり");
      expect(list.textContent).toContain("12/3 09:27 の記憶に置き換え");
    } finally {
      spy.mockRestore();
    }
  });
});
