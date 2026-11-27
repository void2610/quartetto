import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { EXEC_TOOLS, runExecTool } from "../src/exec-tools.js";

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {},
  text: JSON.stringify(body),
});

interface Post {
  url: string;
  body: Record<string, unknown>;
}

/** Hub の最小限の偽物。アダプターの無い kind を返すため、開始は lease 作成までで止まる */
function fakeCaps(): { caps: Caps; posts: Post[] } {
  const posts: Post[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
      posts.push({ url, body });
      if (url.endsWith("/v1/tasks"))
        return jsonResponse(201, { id: "tsk_aaaaaaaaaaaaaaaa", ...body });
      if (url.endsWith("/v1/leases"))
        return jsonResponse(201, {
          id: "lse_bbbbbbbbbbbbbbbb",
          executor_id: "ex1",
          project_id: "demo",
          task_id: body.task_id,
        });
    }
    if (url.includes("/v1/leases/"))
      return jsonResponse(200, {
        id: "lse_bbbbbbbbbbbbbbbb",
        executor_id: "ex1",
        project_id: "demo",
        task_id: "tsk_aaaaaaaaaaaaaaaa",
      });
    if (url.includes("/v1/executors/"))
      return jsonResponse(200, { id: "ex1", kind: "no-such-kind", capabilities: [], config: {} });
    if (url.includes("/v1/projects/"))
      return jsonResponse(200, { id: "demo", repo: "https://example.invalid/demo", config: {} });
    if (url.includes("/v1/tasks/"))
      return jsonResponse(200, { id: "tsk_aaaaaaaaaaaaaaaa", title: "タスク" });
    return jsonResponse(404, { error: { code: "not_found", message: url } });
  };
  const caps = { fetch } as unknown as Caps;
  return { caps, posts };
}

describe("qt_exec_start (FIX-08)", () => {
  it("task_id は必須ではない", () => {
    const def = EXEC_TOOLS.find((d) => d.name === "qt_exec_start");
    expect(def?.inputSchema.required).not.toContain("task_id");
  });

  it("task_id が無ければ goal からタスクを作って lease に結ぶ", async () => {
    const { caps, posts } = fakeCaps();
    const out = (await runExecTool(caps, "https://hub.example", "qt_exec_start", {
      project_id: "demo",
      goal: "一行目のタイトル\n詳細の説明",
      acceptance: ["条件1"],
    })) as { lease?: { id: string }; error?: unknown };
    const taskPost = posts.find((p) => p.url.endsWith("/v1/tasks"));
    expect(taskPost?.body.title).toBe("一行目のタイトル");
    const leasePost = posts.find((p) => p.url.endsWith("/v1/leases"));
    expect(leasePost?.body.task_id).toBe("tsk_aaaaaaaaaaaaaaaa");
    expect(out.lease?.id).toBe("lse_bbbbbbbbbbbbbbbb");
  });
});
