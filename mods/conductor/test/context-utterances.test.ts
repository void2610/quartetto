import { beforeEach, describe, expect, it } from "vitest";
import type { HubFetch, ModelComplete } from "../src/caps.js";
import { HUB_UNREACHABLE_TEXT, contextSectionText, refreshContextCache } from "../src/context.js";
import { state } from "../src/state.js";
import {
  classificationPrompt,
  classifyAndStore,
  findUnprocessedInstructions,
  followupIsDue,
  isInstructionExcluded,
  isRuleSummary,
  parseClassification,
  recordUtterance,
  unprocessedRequestLines,
} from "../src/utterances.js";

interface Call {
  url: string;
  method?: string;
  body?: string;
}

function resetState(): void {
  state.pendingUtterances = [];
  state.pendingHubWrites = [];
  state.contextCache = null;
}

function fakeFetch(opts: {
  fetchImpl: (url: string, init?: { method?: string; body?: string }) => Promise<unknown>;
}): { fetch: HubFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    calls.push({ url, method: init?.method, body: init?.body });
    return opts.fetchImpl(url, init);
  }) as unknown as HubFetch;
  return { fetch, calls };
}

const okJson = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: {},
  text: JSON.stringify(body),
});

beforeEach(resetState);

describe("文脈の差し込み (7.5)", () => {
  it("取得できればキャッシュし、節の本文になる (CX-01, CX-02)", async () => {
    const { fetch } = fakeFetch({ fetchImpl: async () => okJson({ text: "文脈テキスト" }) });
    await refreshContextCache(fetch, "https://hub.example");
    expect(contextSectionText()).toBe("文脈テキスト");
  });

  it("届かなければ未取得と書く (CX-04)", async () => {
    const { fetch } = fakeFetch({
      fetchImpl: async () => {
        throw new Error("down");
      },
    });
    await refreshContextCache(fetch, "https://hub.example");
    expect(contextSectionText()).toBe(HUB_UNREACHABLE_TEXT);
  });
});

describe("発言の記録と分類 (7.6)", () => {
  it("解析できなければ other (UT-03)", () => {
    expect(parseClassification("not json").classification).toBe("other");
    expect(parseClassification('{"classification":"nope","summary":"x"}').classification).toBe(
      "other",
    );
    expect(parseClassification('{"classification":"decision","summary":"決めた"}')).toEqual({
      classification: "decision",
      summary: "決めた",
    });
  });

  it("届かなければ状態に積む (UT-02)", async () => {
    const { fetch } = fakeFetch({
      fetchImpl: async () => {
        throw new Error("down");
      },
    });
    const id = await recordUtterance(fetch, "https://hub.example", {
      session_id: "s1",
      text: "原文",
    });
    expect(id).toBeNull();
    expect(state.pendingUtterances).toEqual([{ session_id: "s1", text: "原文" }]);
  });

  it("decision は memories に source=user で登録する (UT-04)", async () => {
    const { fetch, calls } = fakeFetch({ fetchImpl: async () => okJson({}) });
    const modelComplete = (async () =>
      '{"classification":"decision","summary":"画面の案は A の形で作る"}') as unknown as ModelComplete;
    await classifyAndStore(
      fetch,
      modelComplete,
      "test-model",
      "https://hub.example",
      "utt_0123456789abcdef",
      "A にしよう",
    );
    const memoryPost = calls.find((c) => c.url.includes("/v1/memories"));
    expect(memoryPost).toBeDefined();
    const body = JSON.parse(memoryPost?.body ?? "{}") as Record<string, unknown>;
    expect(body.kind).toBe("decision");
    expect(body.source).toBe("user");
    expect(body.quote).toBe("A にしよう");
    expect(body.content).toBe("画面の案は A の形で作る");
  });

  it("決まりの形でない decision・preference の要約は記憶にしない (人間が消した記録の形)", async () => {
    const meta = [
      "直前の提案や質問に対して肯定・承認の意思を示した。",
      "提示された案で確定することを決定した。",
      "ユーザーが再起動することを決めた(または再起動を指示した)発言。",
      "デザインにグラデーションなども使ってよいという許可・好みを伝えている意向。",
      "FPSについては、実写動画よりもゲーム実況動画を参考にしたほうがよいと考えている。",
      "",
      "あ".repeat(121),
    ];
    for (const summary of meta) {
      expect(isRuleSummary(summary)).toBe(false);
      const { fetch, calls } = fakeFetch({ fetchImpl: async () => okJson({}) });
      const modelComplete = (async () =>
        JSON.stringify({ classification: "preference", summary })) as unknown as ModelComplete;
      const result = await classifyAndStore(
        fetch,
        modelComplete,
        "test-model",
        "https://hub.example",
        "utt_0123456789abcdef",
        "それでOK",
      );
      // 分類は残し、記憶には書かない
      expect(result.classification).toBe("preference");
      expect(calls.some((c) => c.url.includes("/v1/utterances/"))).toBe(true);
      expect(calls.some((c) => c.url.includes("/v1/memories"))).toBe(false);
    }
    expect(isRuleSummary("FPS の手本は実写よりゲーム実況の動画にする")).toBe(true);
    expect(isRuleSummary("人間は Console だけを見る。見張りは mod で行う")).toBe(true);
  });

  it("分類の指示は、decision・preference の要約を決まりの形で書かせ、承認や一度きりの指示を外させる", () => {
    const prompt = classificationPrompt("それでOK");
    expect(prompt).toContain("何をする・しないの1行 (120字まで)");
    expect(prompt).toContain("発言の説明にしないでください");
    expect(prompt).toContain("一度きりの作業の指示");
  });

  it("correction は agenda の rule_candidate に登録し、記憶には書かない (UT-05)", async () => {
    const { fetch, calls } = fakeFetch({ fetchImpl: async () => okJson({}) });
    const modelComplete = (async () =>
      '{"classification":"correction","summary":"直してほしい"}') as unknown as ModelComplete;
    await classifyAndStore(
      fetch,
      modelComplete,
      "test-model",
      "https://hub.example",
      "utt_0123456789abcdef",
      "違う、直して",
    );
    expect(calls.some((c) => c.url.includes("/v1/agenda"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/v1/memories"))).toBe(false);
  });
});

describe("conductor-memory の依頼と失敗の控え", () => {
  it("instruction は agenda の followup を自動で作る", async () => {
    const { fetch, calls } = fakeFetch({ fetchImpl: async () => okJson({}) });
    const modelComplete = (async () =>
      '{"classification":"instruction","summary":"調べてほしい"}') as unknown as ModelComplete;
    await classifyAndStore(
      fetch,
      modelComplete,
      "test-model",
      "https://hub.example",
      "utt_0123456789abcdef",
      "調べて",
    );
    const agendaPost = calls.find((c) => c.url.includes("/v1/agenda"));
    expect(agendaPost).toBeDefined();
    const body = JSON.parse(agendaPost?.body ?? "{}") as Record<string, unknown>;
    expect(body.kind).toBe("followup");
    expect(body.ref).toBe("utt_0123456789abcdef");
    // followup の本文には発言の本文が入る
    expect(body.content).toContain("調べて");
  });

  it("叱責・URLだけ・artifact-view-context・承認の一言は instruction にならない", async () => {
    const excluded = [
      "答えろや。",
      "https://example.com/foo",
      '<artifact-view-context path="x"></artifact-view-context>',
      "やれ",
      "はい",
    ];
    for (const text of excluded) {
      resetState();
      expect(isInstructionExcluded(text)).toBe(true);
      const { fetch, calls } = fakeFetch({ fetchImpl: async () => okJson({}) });
      const modelComplete = (async () =>
        '{"classification":"instruction","summary":"やること"}') as unknown as ModelComplete;
      const result = await classifyAndStore(
        fetch,
        modelComplete,
        "test-model",
        "https://hub.example",
        "utt_0123456789abcdef",
        text,
      );
      expect(result.classification).toBe("other");
      expect(calls.some((c) => c.url.includes("/v1/agenda"))).toBe(false);
    }
    expect(isInstructionExcluded("これを調べてください")).toBe(false);
  });

  it("登録に失敗したら再送用の控えに積む", async () => {
    const { fetch } = fakeFetch({
      fetchImpl: async (url: string) => {
        if (url.includes("/v1/agenda")) throw new Error("down");
        return okJson({});
      },
    });
    const modelComplete = (async () =>
      '{"classification":"instruction","summary":"調べてほしい"}') as unknown as ModelComplete;
    await classifyAndStore(
      fetch,
      modelComplete,
      "test-model",
      "https://hub.example",
      "utt_0123456789abcdef",
      "調べて",
    );
    expect(state.pendingHubWrites).toHaveLength(1);
    expect(state.pendingHubWrites[0]?.path).toBe("/v1/agenda");
  });

  it("findUnprocessedInstructions は agenda かタスクがある発言を除く", () => {
    const now = new Date("2026-12-02T23:00:00+09:00");
    const recent = "2026-12-02T22:30:00+09:00";
    const instructions = [
      { id: "utt_a", text: "aを調べて", created_at: recent },
      { id: "utt_b", text: "bを調べて", created_at: recent },
      { id: "utt_c", text: "cを調べて", created_at: recent },
    ];
    const found = findUnprocessedInstructions(
      instructions,
      [{ kind: "followup", ref: "utt_a", status: "open" }],
      ["utt_b"],
      { now },
    );
    expect(found.map((f) => f.id)).toEqual(["utt_c"]);
  });

  it("findUnprocessedInstructions は照合を入れる前と24時間より前の発言を照合しない", () => {
    const now = new Date("2026-12-04T00:00:00+09:00");
    const instructions = [
      // 照合を入れる前 (05f595b は 2026-12-02 21:49 JST)
      { id: "utt_before", text: "昔の依頼", created_at: "2026-11-28T10:00:00+09:00" },
      { id: "utt_before2", text: "入れる直前の依頼", created_at: "2026-12-02T21:00:00+09:00" },
      // 照合より後だが、now から24時間より前
      { id: "utt_stale", text: "1日より前の依頼", created_at: "2026-12-02T23:00:00+09:00" },
      // 照合より後 かつ 直近24時間
      { id: "utt_fresh", text: "新しい依頼", created_at: "2026-12-03T12:00:00+09:00" },
      // instruction にしない種類は新しいものでも照合しない
      { id: "utt_excluded", text: "答えろや。", created_at: "2026-12-03T12:00:00+09:00" },
    ];
    const found = findUnprocessedInstructions(instructions, [], [], { now });
    expect(found.map((f) => f.id)).toEqual(["utt_fresh"]);
  });

  it("unprocessedRequestLines は1件1行で本文の先頭80字と agenda の ID を出し、二重に出さない", () => {
    const long = "あ".repeat(100);
    const lines = unprocessedRequestLines([
      { utteranceId: "utt_1", agendaId: "agd_1", text: long },
      // 同じ発言は agenda 側から来ても二重に出さない
      { utteranceId: "utt_1", agendaId: "agd_1", text: long },
      { utteranceId: "utt_2", agendaId: "agd_2", text: "次の依頼です" },
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`${"あ".repeat(80)}（agenda agd_1）`);
    expect(lines[1]).toBe("次の依頼です（agenda agd_2）");
    for (const line of lines) expect(line).not.toContain("\n");
  });
});

describe("期日のある followup", () => {
  const now = new Date("2026-12-03T03:30:00Z");
  it("期日が先なら起こさず、期日が来たか期日が無ければ起こす", () => {
    expect(followupIsDue({ due_at: "2026-12-03T10:00:00Z" }, now)).toBe(false);
    expect(followupIsDue({ due_at: "2026-12-03T03:00:00Z" }, now)).toBe(true);
    expect(followupIsDue({ due_at: null }, now)).toBe(true);
    expect(followupIsDue({}, now.getTime())).toBe(true);
  });
});
