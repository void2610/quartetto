import { beforeEach, describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { pickConsoleMessages } from "../src/console-wait.js";
import { state } from "../src/state.js";
import { consoleUtterance } from "../src/utterances.js";
import { emptyWakeQueue, resetFlushTimer } from "../src/wake-queue.js";

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function harness(utteranceResponse: () => Record<string, unknown>) {
  const calls: Call[] = [];
  const prompts: string[] = [];
  const fetch = (async (url: string, init?: { method?: string; body?: string }) => {
    const call = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    };
    calls.push(call);
    const body = call.url.endsWith("/v1/utterances") ? utteranceResponse() : {};
    return { ok: true, status: 200, text: JSON.stringify(body) };
  }) as unknown as HubFetch;
  const caps = {
    fetch,
    modelComplete: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt);
      return JSON.stringify({ classification: "correction", summary: "勝手に閉じない" });
    },
    utteranceModel: () => "haiku",
    fsWrite: async () => undefined,
    processRun: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
  } as unknown as Caps;
  return { caps, calls, prompts };
}

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.pendingUtterances = [];
  state.pendingHubWrites = [];
  resetFlushTimer();
});

describe("Console の発言を utterances に入れる", () => {
  it("note は console_message_id 付きで1行入り、端末の発言と同じ分類にかかる", async () => {
    const { caps, calls, prompts } = harness(() => ({ id: "utt_0000000000000001" }));
    const msg = {
      id: "con_0000000000000001",
      action: "note",
      ref: null,
      text: "Worker を勝手に閉じるな",
    };
    await pickConsoleMessages(caps, "https://hub", [msg]);
    await settle();
    await settle();
    const posted = calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/utterances"));
    expect(posted.map((c) => c.body)).toEqual([
      { session_id: "console", text: "Worker を勝手に閉じるな", console_message_id: msg.id },
    ]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Worker を勝手に閉じるな");
    expect(
      calls.find(
        (c) => c.method === "PATCH" && c.url.endsWith("/v1/utterances/utt_0000000000000001"),
      )?.body,
    ).toEqual({ classification: "correction" });
    expect(calls.find((c) => c.url.endsWith("/v1/agenda"))?.body).toEqual({
      kind: "rule_candidate",
      content: "勝手に閉じない",
      ref: "utt_0000000000000001",
    });
  });

  it("Hub が既にある発言 (duplicate) と返したら分類しない", async () => {
    const { caps, prompts } = harness(() => ({ id: "utt_0000000000000001", duplicate: true }));
    const msg = { id: "con_0000000000000001", action: "note", ref: null, text: "同じ発言" };
    await pickConsoleMessages(caps, "https://hub", [msg]);
    await settle();
    await settle();
    expect(prompts).toHaveLength(0);
  });

  it("note と go だけを入れ、本文の無い go は action と ref を本文にする", () => {
    expect(consoleUtterance({ id: "con_1", action: "go", ref: "tsk_1", text: null })).toEqual({
      session_id: "console",
      text: "go tsk_1",
      console_message_id: "con_1",
    });
    for (const action of ["answer", "stop", "check", "retry"]) {
      expect(consoleUtterance({ id: "con_1", action, ref: "tsk_1", text: "x" })).toBeNull();
    }
  });
});
