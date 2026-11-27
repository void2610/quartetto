import type { Dollar } from "claude-code";
import { describe, expect, it } from "vitest";
import { HUB_UNREACHABLE_TEXT, contextSectionText, refreshContextCache } from "../src/context.js";
import { classifyAndStore, parseClassification, recordUtterance } from "../src/utterances.js";

interface Call {
  url: string;
  method?: string;
  body?: string;
}

function fakeDollar(opts: {
  fetchImpl: (url: string, init?: { method?: string; body?: string }) => Promise<unknown>;
  modelText?: string;
}): { $: Dollar; calls: Call[] } {
  const calls: Call[] = [];
  const $ = {
    state: { pendingUtterances: [] },
    http: {
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        calls.push({ url, method: init?.method, body: init?.body });
        return opts.fetchImpl(url, init);
      },
    },
    model: { complete: async () => opts.modelText ?? "{}" },
    tool: { register: () => undefined, call: async () => null },
    ui: { toast: () => undefined, notify: () => undefined, status: () => undefined },
    fs: { stat: async () => ({ realPath: "" }) },
    process: { run: async () => ({ code: 0, stdout: "", stderr: "" }) },
    session: { append: () => undefined },
  } as unknown as Dollar;
  return { $, calls };
}

const okJson = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

describe("文脈の差し込み (7.5)", () => {
  it("取得できればキャッシュし、節の本文になる (CX-01, CX-02)", async () => {
    const { $ } = fakeDollar({ fetchImpl: async () => okJson({ text: "文脈テキスト" }) });
    await refreshContextCache($, "https://hub.example");
    expect(contextSectionText($)).toBe("文脈テキスト");
  });

  it("届かなければ未取得と書く (CX-04)", async () => {
    const { $ } = fakeDollar({
      fetchImpl: async () => {
        throw new Error("down");
      },
    });
    await refreshContextCache($, "https://hub.example");
    expect(contextSectionText($)).toBe(HUB_UNREACHABLE_TEXT);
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

  it("届かなければ $.state に積む (UT-02)", async () => {
    const { $ } = fakeDollar({
      fetchImpl: async () => {
        throw new Error("down");
      },
    });
    const id = await recordUtterance($, "https://hub.example", { session_id: "s1", text: "原文" });
    expect(id).toBeNull();
    expect($.state.pendingUtterances).toEqual([{ session_id: "s1", text: "原文" }]);
  });

  it("decision は memories に source=user で登録する (UT-04)", async () => {
    const { $, calls } = fakeDollar({
      fetchImpl: async () => okJson({}),
      modelText: '{"classification":"decision","summary":"A に決めた"}',
    });
    await classifyAndStore($, "https://hub.example", "utt_0123456789abcdef", "A にしよう");
    const memoryPost = calls.find((c) => c.url.includes("/v1/memories"));
    expect(memoryPost).toBeDefined();
    const body = JSON.parse(memoryPost?.body ?? "{}") as Record<string, unknown>;
    expect(body.kind).toBe("decision");
    expect(body.source).toBe("user");
    expect(body.quote).toBe("A にしよう");
    expect(body.content).toBe("A に決めた");
  });

  it("correction は agenda の rule_candidate に登録し、記憶には書かない (UT-05)", async () => {
    const { $, calls } = fakeDollar({
      fetchImpl: async () => okJson({}),
      modelText: '{"classification":"correction","summary":"直してほしい"}',
    });
    await classifyAndStore($, "https://hub.example", "utt_0123456789abcdef", "違う、直して");
    expect(calls.some((c) => c.url.includes("/v1/agenda"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/v1/memories"))).toBe(false);
  });
});
