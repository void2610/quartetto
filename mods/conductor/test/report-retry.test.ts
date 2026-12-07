// 報告が読めないとき、Worker が指示書を見失っていても出し直せるよう、理由と JSON の形を返す
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { ToolCall } from "../src/caps.js";
import { NO_REPORT_MESSAGE, verifyFinished } from "../src/executors/verify.js";
import { REPORT_RETRY_TEXT, reportRetryText } from "../src/wake.js";

const noMcp: ToolCall = async (input) => {
  throw new Error(`no tool named ${input.tool}`);
};

const ctx: LeaseWithContext = {
  lease: {
    id: "lse_0123456789abcdef",
    executor_id: "cloud",
    task_id: "tsk_0123456789abcdef",
    external_ref: { session_id: "s", brief_branch: "main", brief_pr: "none" },
  },
  executor: { id: "cloud", kind: "claude-cloud", capabilities: [], config: {} },
  project: { id: "demo", repo: null, config: {} },
  task: { id: "tsk_0123456789abcdef", title: "直す" },
};

async function question(text: string): Promise<string> {
  const status = await verifyFinished(noMcp, ctx, text);
  expect(status.state).toBe("needs_input");
  return status.state === "needs_input" ? (status.questions?.[0] ?? "") : "";
}

describe("報告が読めないときの問い", () => {
  it("囲みの中が YAML なら、JSON で読むことと、lease と task を埋めた形を返す", async () => {
    const q = await question(
      ["```qt-report", "lease_id: lse_0123456789abcdef", "status: done", "```"].join("\n"),
    );
    expect(q).toContain(NO_REPORT_MESSAGE);
    expect(q).toContain("JSON として読めません");
    expect(q).toContain('"lease_id":"lse_0123456789abcdef"');
    expect(q).toContain('"task_id":"tsk_0123456789abcdef"');
    expect(q).toContain('"branch":"main"');
  });

  it("囲みが無いときと、JSON の項目が足りないときを分けて言う", async () => {
    expect(await question("済みました")).toContain("囲みが見つかりません");
    const short = ["```qt-report", JSON.stringify({ status: "done" }), "```"].join("\n");
    expect(await question(short)).toContain("項目が足りないか形が違います");
  });

  it("Worker へのやり直しの文に理由と形を添える。理由の無い古い問いでは今までの文のまま", async () => {
    const q = await question("済みました");
    const text = reportRetryText(q);
    expect(text.startsWith(REPORT_RETRY_TEXT)).toBe(true);
    expect(text).toContain('"lease_id":"lse_0123456789abcdef"');
    expect(reportRetryText(NO_REPORT_MESSAGE)).toBe(REPORT_RETRY_TEXT);
    expect(reportRetryText(undefined)).toBe(REPORT_RETRY_TEXT);
  });
});
