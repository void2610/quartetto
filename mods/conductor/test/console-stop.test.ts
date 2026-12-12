import { INTERRUPTIBLE_EXECUTOR_KINDS } from "@quartetto/core/pure/executor";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { pickConsoleMessages } from "../src/console-wait.js";
import { createAdapter } from "../src/executors/registry.js";
import { awaitingReaction } from "../src/lease-motion.js";
import { state } from "../src/state.js";
import { emptyWakeQueue } from "../src/wake-queue.js";
import { EXECUTOR_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";

const TASK = "tsk_aaaaaaaaaaaaaaaa";
const LEASE = "lse_bbbbbbbbbbbbbbbb";
const MSG = "con_cccccccccccccccc";

const json = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: {},
  text: JSON.stringify(body),
});

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

/** Hub と道具の偽物。kind の実行先の lease が1つ、TASK に active で付いている */
function fakeCaps(
  kind: string,
  opts: { leases?: unknown[]; toolError?: string } = {},
): { caps: Caps; calls: Call[]; tools: string[] } {
  const calls: Call[] = [];
  const tools: string[] = [];
  const lease = {
    id: LEASE,
    agent_id: "ex1",
    host_id: "mac-a",
    project_id: "demo",
    task_id: TASK,
    status: "active",
    external_ref: { session_id: "session_x" },
  };
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ method, url, body });
    if (url.includes("/pick")) return json({ ok: true });
    if (url.includes("/v1/console/replies")) return json({ id: "con_reply" });
    if (method === "GET" && url.includes("/v1/leases?"))
      return json({ items: opts.leases ?? [lease] });
    if (url.includes(`/v1/leases/${LEASE}`)) return json(lease);
    if (/\/(agents|hosts|providers)\//.test(url))
      return json(
        resourceBody(url, {
          id: "ex1",
          kind,
          capabilities: [],
          config: (EXECUTOR_CONFIG as Record<string, Record<string, unknown>>)[kind] ?? {},
        }),
      );
    if (url.includes("/v1/projects/"))
      return json({ id: "demo", repo: null, config: PROJECT_CONFIG });
    if (url.includes(`/v1/tasks/${TASK}`)) return json({ id: TASK, title: "題" });
    return json({});
  };
  const caps = {
    fetch: askedByHuman(fetch),
    toolCall: async (input: { tool: string }) => {
      tools.push(input.tool);
      if (opts.toolError) throw new Error(opts.toolError);
      return {};
    },
    processRun: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  } as unknown as Caps;
  return { caps, calls, tools };
}

const stopMsg = { id: MSG, action: "stop", ref: TASK, text: null };
const replies = (calls: Call[]) => calls.filter((c) => c.url.includes("/v1/console/replies"));
const wakeText = () => state.wakeQueue.items.map((e) => e.text).join("\n");

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.restingPolledAt = {};
  state.leaseMotion = {};
});

describe("Console の「止める」を mod がその場で処理する", () => {
  it("稼働中の Worker を止め、lease は閉じずに残し、結果を Console に返事として出す", async () => {
    const { caps, calls, tools } = fakeCaps("claude-cloud");
    state.restingPolledAt = { [LEASE]: "2026-12-05T00:00:00.000Z" };
    await pickConsoleMessages(caps, "https://hub.example", [stopMsg]);
    // Conductor のターンを待たずに、拾った場で interrupt_session を呼ぶ
    expect(tools).toEqual(["mcp__claude-code-remote__interrupt_session"]);
    // lease は返却も取り消しもしない (active のまま)
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/release"))).toBe(false);
    expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/v1/leases"))).toBe(false);
    // 返事は押した発言への返事として出す (qt_console_reply と同じ口)
    const [reply] = replies(calls);
    expect(reply?.body.in_reply_to).toBe(MSG);
    expect(reply?.body.finalized).toBe(true);
    expect(String(reply?.body.text)).toContain(
      "Worker の今の動きを止めました（作業は閉じていません）",
    );
    expect(String(reply?.body.text)).toContain(`${LEASE}（ex1）：止めました`);
    // Conductor にも人間が止めたことと結果を起こしで知らせる
    expect(wakeText()).toContain(
      "人間が「止める」を押しました。mod が Worker を止めました（lease は active のまま）",
    );
    // 止めた後は、Worker が動いたのを見るまで見回りが status を引き直す
    expect(awaitingReaction(LEASE)).toBe(true);
  });

  it("止められなかったときも、その理由を Console に返事として出す", async () => {
    const { caps, calls } = fakeCaps("claude-cloud", { toolError: "session not found" });
    await pickConsoleMessages(caps, "https://hub.example", [stopMsg]);
    const text = String(replies(calls)[0]?.body.text);
    expect(text).toContain("Worker を止められませんでした");
    expect(text).toContain("止められませんでした（session not found）");
  });

  it("止め方の無い実行先の lease は止めず、その旨を返す", async () => {
    const { caps, calls, tools } = fakeCaps("codex");
    await pickConsoleMessages(caps, "https://hub.example", [stopMsg]);
    expect(tools).toEqual([]);
    expect(String(replies(calls)[0]?.body.text)).toContain("今の動きだけを止める口がありません");
  });

  it("稼働中の Worker が居なければ、止めるものが無いと返す", async () => {
    const { caps, calls } = fakeCaps("claude-cloud", { leases: [] });
    await pickConsoleMessages(caps, "https://hub.example", [stopMsg]);
    expect(String(replies(calls)[0]?.body.text)).toContain("止める作業がありません");
  });

  it("stop 以外の発言では何も止めず、返事も出さない", async () => {
    const { caps, calls, tools } = fakeCaps("claude-cloud");
    await pickConsoleMessages(caps, "https://hub.example", [
      { ...stopMsg, action: "note", text: "x" },
    ]);
    expect(tools).toEqual([]);
    expect(replies(calls)).toHaveLength(0);
  });

  it("interrupt を持つアダプターは INTERRUPTIBLE_EXECUTOR_KINDS とそろう (Console はこの一覧で出し分ける)", () => {
    const caps = {} as Caps;
    for (const [kind, profile] of Object.entries(WORKER_PROFILES)) {
      const adapter = createAdapter(caps, kind);
      expect(adapter?.kind).toBe(kind);
      expect(Boolean(adapter?.approve && adapter?.deny), kind).toBe(profile.approval);
      expect(Boolean(adapter?.interrupt), kind).toBe(INTERRUPTIBLE_EXECUTOR_KINDS.includes(kind));
    }
  });
});
