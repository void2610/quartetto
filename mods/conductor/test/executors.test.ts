import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { createClaudeCloudAdapter, lastResponseText } from "../src/executors/claude-cloud.js";
import { parsePrRef, verifyFinished } from "../src/executors/verify.js";

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    executor_id: "cloud",
    task_id: "tsk_0123456789abcdef",
    external_ref: { session_id: "sess-1" },
  },
  executor: {
    id: "cloud",
    kind: "claude-cloud",
    capabilities: [],
    config: { environment_id: "env-1" },
  },
  project: { id: "demo", repo: "https://github.com/sample-team/demo", config: {} },
  task: { id: "tsk_0123456789abcdef", title: "タスク" },
};

const reportText = [
  "終わりました。",
  "```qt-report",
  JSON.stringify({
    lease_id: "lse_0123456789abcdef",
    task_id: "tsk_0123456789abcdef",
    status: "done",
    summary: "実装しました",
    pr: "sample-team/demo#7",
    branch: "qt/tsk_0123456789abcdef-work",
    questions: [],
    artifacts: [],
  }),
  "```",
].join("\n");

/** toolImpl は (ツール名, tool を除いた引数) を受け、結果の値そのものを返す */
function fakeCaps(toolImpl: (tool: string, input: Record<string, unknown>) => unknown): Caps {
  return {
    toolCall: async (input: { tool: string } & Record<string, unknown>) => {
      const { tool, ...rest } = input;
      return { result: toolImpl(tool, rest) };
    },
  } as unknown as Caps;
}

describe("claude-cloud アダプター (9.2)", () => {
  it("start は create_session を呼び session_id を返す", async () => {
    const seen: { tool: string; input: Record<string, unknown> }[] = [];
    const caps = fakeCaps((tool, input) => {
      seen.push({ tool, input });
      return { session_id: "sess-9" };
    });
    const adapter = createClaudeCloudAdapter(caps);
    const out = await adapter.start(ctx, "QT-LEASE: lse_0123456789abcdef\n指示書");
    expect(out.external_ref).toEqual({ session_id: "sess-9" });
    expect(seen[0]?.tool).toBe("mcp__claude-code-remote__create_session");
    expect(seen[0]?.input.environment_id).toBe("env-1");
    expect(seen[0]?.input.title).toBe("[qt] タスク");
    expect(seen[0]?.input.tags).toEqual(["quartetto", "lease:lse_0123456789abcdef"]);
  });

  it("status: completed は qt-report を検証して finished (EX-05)", async () => {
    const caps = fakeCaps((tool) => {
      if (tool.endsWith("get_session")) return { status_bucket: "completed" };
      if (tool.endsWith("list_events")) return [{ text: "途中" }, { text: reportText }];
      if (tool.endsWith("get_pull_request"))
        return { head: { ref: "qt/tsk_0123456789abcdef-work" } };
      throw new Error(`unexpected ${tool}`);
    });
    const status = await createClaudeCloudAdapter(caps).status(ctx);
    expect(status.state).toBe("finished");
  });

  it("status: blocked で使用量の上限なら usage_limited", async () => {
    const caps = fakeCaps((tool) => {
      if (tool.endsWith("get_session")) return { status_bucket: "blocked" };
      if (tool.endsWith("list_events")) return [{ text: "usage limit reached" }];
      throw new Error(`unexpected ${tool}`);
    });
    const status = await createClaudeCloudAdapter(caps).status(ctx);
    expect(status.state).toBe("usage_limited");
  });

  it("lastResponseText は最後の応答だけを取る", () => {
    expect(lastResponseText([{ text: "a" }, { kind: "x" }, { text: "b" }])).toBe("b");
    expect(lastResponseText({ events: [{ message: "m" }] })).toBe("m");
    expect(lastResponseText([])).toBe("");
  });
});

describe("EX-05 検証", () => {
  it("parsePrRef", () => {
    expect(parsePrRef("sample-team/demo#7")).toEqual({ owner: "sample-team", repo: "demo", number: 7 });
    expect(parsePrRef("demo#7")).toBeNull();
  });

  it("PR が GitHub に無ければ needs_input", async () => {
    const caps = fakeCaps(() => null);
    const status = await verifyFinished(caps.toolCall, ctx, reportText);
    expect(status.state).toBe("needs_input");
  });

  it("lease_id が違えば needs_input", async () => {
    const caps = fakeCaps(() => ({ head: { ref: "qt/tsk_0123456789abcdef-work" } }));
    const bad = reportText.replace("lse_0123456789abcdef", "lse_ffffffffffffffff");
    const status = await verifyFinished(caps.toolCall, ctx, bad);
    expect(status.state).toBe("needs_input");
  });
});
