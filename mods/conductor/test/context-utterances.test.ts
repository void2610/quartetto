import { beforeEach, describe, expect, it } from "vitest";
import type { HubFetch, ModelComplete } from "../src/caps.js";
import { HUB_UNREACHABLE_TEXT, contextSectionText, refreshContextCache } from "../src/context.js";
import { state } from "../src/state.js";
import {
  classifyAndStore,
  findUnprocessedInstructions,
  parseClassification,
  recordUtterance,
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
      '{"classification":"decision","summary":"A に決めた"}') as unknown as ModelComplete;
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
    expect(body.content).toBe("A に決めた");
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
    const instructions = [{ id: "utt_a" }, { id: "utt_b" }, { id: "utt_c" }];
    const found = findUnprocessedInstructions(
      instructions,
      [{ kind: "followup", ref: "utt_a", status: "open" }],
      ["utt_b"],
    );
    expect(found.map((f) => f.id)).toEqual(["utt_c"]);
  });
});
