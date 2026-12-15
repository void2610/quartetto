import type { ExecStatus } from "@quartetto/core/pure/worker";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Caps } from "../src/caps.js";
import { CHECK_TEXT_MAX, formatJstMinute, withoutQtReport } from "../src/console-check.js";
import { checkUnansweredConsole } from "../src/console-reply-guard.js";
import { pickConsoleMessages } from "../src/console-wait.js";
import { state } from "../src/state.js";
import { carryHumanForToolContext, emptyWakeQueue, nextFlushAt } from "../src/wake-queue.js";
import { askedByHuman, resourceBody } from "./fixtures.js";

let currentStatus: ExecStatus = { state: "working" };
vi.mock("../src/adapters/registry.js", async (original) => ({
  ...(await original<typeof import("../src/adapters/registry.js")>()),

  createAdapter: () => ({ status: async () => currentStatus }),
}));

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

function fakeCaps(leases: unknown[] | null = null): { caps: Caps; calls: Call[] } {
  const calls: Call[] = [];
  const lease = {
    id: LEASE,
    agent_id: "mac-a-muse",
    project_id: "demo",
    task_id: TASK,
    status: "active",
    external_ref: {},
    last_activity_at: "2026-12-05T05:03:00.000Z",
    activity_text: "Hub の行を確かめています",
  };
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
    if (url.includes("/pick") || url.includes("/delivered")) return json({ ok: true });
    if (url.includes("/v1/console/replies")) return json({ id: "con_reply" });
    if (method === "GET" && url.includes("/v1/leases?")) return json({ items: leases ?? [lease] });
    if (url.includes(`/v1/leases/${LEASE}`)) return json(lease);
    if (/\/(agents|hosts|providers)\//.test(url))
      return json(resourceBody(url, { id: "mac-a-muse", kind: "muse", config: {} }));
    if (url.includes("/v1/projects/")) return json({ id: "demo", repo: null, config: {} });
    if (url.includes(`/v1/tasks/${TASK}`)) return json({ id: TASK, title: "題" });
    return json({});
  };
  return { caps: { fetch: askedByHuman(fetch) } as unknown as Caps, calls };
}

const checkMsg = { id: MSG, action: "check", ref: TASK, text: null };
const replyText = (calls: Call[]) =>
  String(calls.find((c) => c.url.includes("/v1/console/replies"))?.body.text ?? "");

beforeEach(() => {
  state.wakeQueue = emptyWakeQueue();
  state.pendingConsoleReplyTo = null;
  state.unansweredConsole = { items: [], callsSince: 0 };
  currentStatus = { state: "working" };
});

describe("Console の「現状確認」を mod がその場で返す", () => {
  it("status を引き、lease・エージェント・状態・最後に動いた時刻 (日本時間)・最新の発言を、押した発言への返事として出す", async () => {
    currentStatus = {
      state: "working",
      note: 'テストを直しています\n```qt-report\n{"status":"done"}\n```',
      last_activity_at: "2026-12-05T05:10:00.000Z",
    };
    const { caps, calls } = fakeCaps();
    await pickConsoleMessages(caps, "https://hub.example", [checkMsg]);
    const reply = calls.find((c) => c.url.includes("/v1/console/replies"));
    expect(reply?.body.in_reply_to).toBe(MSG);
    expect(reply?.body.finalized).toBe(true);
    const text = replyText(calls);
    expect(text).toContain(`${LEASE}（mac-a-muse）`);
    expect(text).toContain("状態：作業中");
    expect(text).toContain("最後に動いた時刻：12/05 14:10（日本時間）");
    expect(text).toContain("最新の発言：\nテストを直しています");
    // qt-report の塊は外す
    expect(text).not.toContain("qt-report");
  });

  it("finished は報告の要約、needs_input は問いを書き、長い発言は切る", async () => {
    currentStatus = {
      state: "finished",
      report: {
        lease_id: LEASE,
        task_id: TASK,
        status: "done",
        summary: "直しを入れて push しました",
        pr: null,
        branch: null,
        questions: [],
        artifacts: [],
      },
    };
    let fake = fakeCaps();
    await pickConsoleMessages(fake.caps, "https://hub.example", [checkMsg]);
    expect(replyText(fake.calls)).toContain("状態：完了");
    expect(replyText(fake.calls)).toContain("直しを入れて push しました");
    // 時刻は status に無ければ lease の最後の動き
    expect(replyText(fake.calls)).toContain("最後に動いた時刻：12/05 14:03（日本時間）");

    currentStatus = { state: "needs_input", questions: ["どちらの枝に入れますか"] };
    fake = fakeCaps();
    await pickConsoleMessages(fake.caps, "https://hub.example", [checkMsg]);
    expect(replyText(fake.calls)).toContain("状態：判断待ち");
    expect(replyText(fake.calls)).toContain("どちらの枝に入れますか");

    currentStatus = { state: "working", note: "あ".repeat(CHECK_TEXT_MAX + 500) };
    fake = fakeCaps();
    await pickConsoleMessages(fake.caps, "https://hub.example", [checkMsg]);
    expect(replyText(fake.calls)).toContain(`${"あ".repeat(CHECK_TEXT_MAX)}…`);
    expect(replyText(fake.calls)).not.toContain("あ".repeat(CHECK_TEXT_MAX + 1));
  });

  it("稼働中の Worker が居なければ、居ないと返す", async () => {
    const { caps, calls } = fakeCaps([]);
    await pickConsoleMessages(caps, "https://hub.example", [checkMsg]);
    expect(replyText(calls)).toBe("このタスクに稼働中の Worker はいません");
  });

  it("Conductor を要対応で起こさず、お知らせに1行だけ載せ、返事のガードで Conductor を止めない", async () => {
    const { caps, calls } = fakeCaps();
    await pickConsoleMessages(caps, "https://hub.example", [checkMsg]);
    // 人間の節には入れず、お知らせ (info) の1行だけ
    const items = state.wakeQueue.items;
    expect(items.filter((e) => e.category === "human")).toHaveLength(0);
    expect(items).toHaveLength(1);
    expect(items[0]?.category).toBe("info");
    expect(items[0]?.text).toContain(
      `人間が ${TASK} の「現状確認」を押し、mod が返事をしました：${LEASE} 作業中`,
    );
    // お知らせだけでは起こさない
    expect(nextFlushAt(Date.now())).toBeNull();
    // mod が返事を済ませたので、届いたことにし、Conductor の返事の宛先にもしない
    expect(calls.some((c) => c.url.endsWith(`/v1/console/messages/${MSG}/delivered`))).toBe(true);
    expect(state.pendingConsoleReplyTo).toBeNull();
    // ターンの途中に載せる人間の発言が無いので、返事のガードは何回呼んでも止めない
    expect(await carryHumanForToolContext(caps, "https://hub.example")).toBeNull();
    for (let i = 0; i < 3; i++) expect(checkUnansweredConsole("Bash")).toBeNull();
  });

  it("qt-report の塊は、画面から読んで囲みが崩れた形も外す", () => {
    expect(withoutQtReport("前の文\n```qt-report\n{}\n```\n後の文")).toBe("前の文\n\n後の文");
    expect(withoutQtReport('前の文\nqt-report\n{\n"a": 1\n}')).toBe("前の文");
    expect(formatJstMinute("2026-12-31T15:30:00.000Z")).toBe("01/01 00:30");
  });
});
