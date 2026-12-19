import { INTERRUPTIBLE_AGENT_KINDS } from "@quartetto/core/pure/worker";
import { WORKER_PROFILES } from "@quartetto/core/pure/worker-profile";
import { beforeEach, describe, expect, it } from "vitest";
import { createAdapter } from "../src/adapters/registry.js";
import type { Caps } from "../src/caps.js";
import { awaitingReaction } from "../src/lease-motion.js";
import { state } from "../src/state.js";
import { emptyWakeQueue } from "../src/wake-queue.js";
import { AGENT_CONFIG, PROJECT_CONFIG, askedByHuman, resourceBody } from "./fixtures.js";
import { deliverFromMonitor } from "./inbox-fixture.js";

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

/** Hub と道具の偽物。kind のエージェントの lease が1つ、TASK に active で付いている */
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
    if (url.includes("/monitor/messages/")) return json({ accepted: true });
    if (method === "GET" && url.includes("/v1/leases?"))
      return json({ items: opts.leases ?? [lease] });
    if (url.includes(`/v1/leases/${LEASE}`)) return json(lease);
    if (/\/(agents|hosts|providers)\//.test(url))
      return json(
        resourceBody(url, {
          id: "ex1",
          kind,
          capabilities: [],
          config: (AGENT_CONFIG as Record<string, Record<string, unknown>>)[kind] ?? {},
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
const replies = (calls: Call[]) =>
  calls.filter((c) => c.url.includes("/monitor/messages/") && c.body.reply);
const wakeText = () => state.wakeQueue.items.map((e) => e.text).join("\n");

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.restingPolledAt = {};
  state.leaseMotion = {};
});

describe("Console の「止める」を監視プロセスがその場で処理する", () => {
  it("停止の受付だけでは停止済みと表示せず、同じ lease を保持する", async () => {
    const { caps, calls, tools } = fakeCaps("claude-local");
    state.restingPolledAt = { [LEASE]: "2026-12-05T00:00:00.000Z" };
    await deliverFromMonitor(caps, "https://hub.example", [stopMsg]);
    // Conductor のターンを待たずに、拾った場で interrupt_session を呼ぶ
    expect(tools).toEqual(["mcp__claude-code-remote__interrupt_session"]);
    // lease は返却も取り消しもしない (active のまま)
    expect(calls.some((c) => c.method === "POST" && c.url.includes("/release"))).toBe(false);
    expect(calls.some((c) => c.method === "PATCH" && c.url.includes("/v1/leases"))).toBe(false);
    // 押した発言の ID で返信と通知を確定する
    const [reply] = replies(calls);
    expect(reply?.url).toContain(`/monitor/messages/${MSG}`);
    expect(reply?.body.owner).toBe("test-monitor");
    expect(String(reply?.body.reply)).toContain(
      "Worker に一時停止を依頼しました（停止は未確認です。作業は閉じていません）",
    );
    expect(String(reply?.body.reply)).toContain(`${LEASE}（ex1）：一時停止を依頼しました`);
    expect(String(reply?.body.reply)).not.toContain("止めました");
    // Conductor にも停止は未確認と伝える
    expect(wakeText()).toContain("人間が「止める」を押しました。Worker の一時停止を確認中です");
    // 止めた後は、Worker が動いたのを見るまで見回りが status を引き直す
    expect(awaitingReaction(LEASE)).toBe(true);
  });

  it("止められなかったときも、その理由を Console に返事として出す", async () => {
    const { caps, calls } = fakeCaps("claude-local", { toolError: "session not found" });
    await deliverFromMonitor(caps, "https://hub.example", [stopMsg]);
    const text = String(replies(calls)[0]?.body.reply);
    expect(text).toContain("Worker を止められませんでした");
    expect(text).toContain("止められませんでした（session not found）");
  });

  it("止め方の無いエージェントの lease は止めず、その旨を返す", async () => {
    const { caps, calls, tools } = fakeCaps("codex");
    await deliverFromMonitor(caps, "https://hub.example", [stopMsg]);
    expect(tools).toEqual([]);
    expect(String(replies(calls)[0]?.body.reply)).toContain("今の動きだけを止める口がありません");
  });

  it("稼働中の Worker が居なければ、止めるものが無いと返す", async () => {
    const { caps, calls } = fakeCaps("claude-local", { leases: [] });
    await deliverFromMonitor(caps, "https://hub.example", [stopMsg]);
    expect(String(replies(calls)[0]?.body.reply)).toContain("止める作業がありません");
  });

  it("stop 以外の発言では何も止めず、返事も出さない", async () => {
    const { caps, calls, tools } = fakeCaps("claude-local");
    await deliverFromMonitor(caps, "https://hub.example", [
      { ...stopMsg, action: "note", text: "x" },
    ]);
    expect(tools).toEqual([]);
    expect(replies(calls)).toHaveLength(0);
  });

  it("interrupt を持つアダプターは INTERRUPTIBLE_AGENT_KINDS とそろう (Console はこの一覧で出し分ける)", () => {
    const caps = {} as Caps;
    for (const [kind, profile] of Object.entries(WORKER_PROFILES)) {
      const adapter = createAdapter(caps, kind);
      if (kind === "claude-cloud") {
        expect(adapter).toBeNull();
        expect(INTERRUPTIBLE_AGENT_KINDS).not.toContain(kind);
        continue;
      }
      expect(adapter?.kind).toBe(kind);
      expect(Boolean(adapter?.approve && adapter?.deny), kind).toBe(profile.approval);
      expect(Boolean(adapter?.interrupt), kind).toBe(INTERRUPTIBLE_AGENT_KINDS.includes(kind));
    }
  });
});
