import { checkToolCall, checkToolCallSync } from "@quartetto/core/pure/guards";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Caps } from "../src/caps.js";
import { clearUnanswered, markUnanswered } from "../src/console-reply-guard.js";
import { resetSearchCount } from "../src/search-guard.js";
import { state } from "../src/state.js";
import { toolRefusal } from "../src/tool-policy.js";

describe("Conductor の判定順", () => {
  afterEach(() => {
    clearUnanswered();
    resetSearchCount();
  });

  it("共有枠の節約と委任理由の両方に該当する場合は節約を優先する", () => {
    const ctx = { usageLevel: "save" as const, claudeAgentIds: ["shared"] };
    const start = (input: Record<string, unknown>) => ({
      tool: "mcp__quartetto-conductor__qt_exec_start",
      input,
    });
    expect(checkToolCallSync(start({}), ctx).action).toBe("allow");
    const input = { agent_id: "shared" };
    expect(checkToolCallSync(start(input), ctx)).toMatchObject({
      action: "deny",
      reason: expect.stringContaining("G-15"),
    });
    expect(
      checkToolCallSync(start(input), { ...ctx, nowMs: 1, usageGrantedUntil: 2 }),
    ).toMatchObject({ action: "deny", reason: expect.stringContaining("G-17") });
    expect(checkToolCallSync(start({ agent_id: "provider-a" }), ctx).action).toBe("allow");
  });

  it("同期判定で断る push では検証を起動しない", async () => {
    const runVerify = vi.fn(async () => ({ ok: true, stage: "", tail: "" }));
    const call = (command: string) =>
      checkToolCall({ tool: "Bash", input: { command } }, { runVerify });
    expect((await call("git push --force origin main")).action).toBe("deny");
    expect(runVerify).not.toHaveBeenCalled();
    expect((await call("git push origin main")).action).toBe("allow");
    expect(runVerify).toHaveBeenCalledTimes(1);
  });

  it("返事待ちの間の拒否とサブエージェントの作業は探索の回数に含めない", async () => {
    const caps = {} as Caps;
    const read = { tool: "Read", input: { file_path: "/repo/code.ts" } };
    markUnanswered([{ id: "msg", action: "note", text: "指示", ref: null }]);
    expect(await toolRefusal(caps, "", read, {}, false)).toBeNull();
    expect(state.searchCalls).toBe(0);
    expect(await toolRefusal(caps, "", read, {}, true)).toBeNull();
    expect(await toolRefusal(caps, "", read, {}, true)).toBeTruthy();
    expect(state.searchCalls).toBe(1);
    expect(
      await toolRefusal(caps, "", { tool: "qt_console_reply", input: {} }, {}, true),
    ).toBeNull();
    expect(await toolRefusal(caps, "", read, {}, true)).toBeNull();
    expect(state.searchCalls).toBe(2);
  });
});

it("拒否の記録はルール ID だけで、記録に失敗しても拒否を保つ", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    throw new Error("offline");
  });
  const caps = { fetch } as unknown as Caps;
  const reason = await toolRefusal(
    caps,
    "https://hub.example",
    {
      tool: "qt_exec_start",
      input: { agent_id: "shared", task_id: "private", description: "private" },
    },
    { claudeAgentIds: ["shared"] },
    true,
  );
  expect(reason).toContain("G-17");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body))).toEqual({
    type: "conductor.guard_denied",
    payload: { rule: "G-17" },
  });
});
