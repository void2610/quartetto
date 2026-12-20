import { describe, expect, it } from "vitest";
import type { HubFetch } from "../src/caps.js";
import { fetchLeaseContext } from "../src/exec-context.js";

describe("runner task projection", () => {
  function hub(inline: unknown) {
    const paths: string[] = [];
    const fetch: HubFetch = async (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      switch (path) {
        case "/v1/leases/lse_fixture":
          expect(new URL(url).searchParams.get("runner_task")).toBe("1");
          return response({
            id: "lse_fixture",
            project_id: "test",
            task_id: "tsk_fixture",
            agent_id: "agent",
            external_ref: { runner_request_id: "request" },
            runner_task: inline,
          });
        case "/v1/projects/test":
          return response({ id: "test", repo: null, config: {} });
        case "/v1/agents/agent":
          return response({ id: "agent", kind: "codex", config: {} });
        case "/v1/tasks/tsk_fixture":
          return response({ id: "tsk_fixture", title: "Fallback", status: "open" });
        default:
          throw new Error("unexpected Hub call");
      }
    };
    return { fetch, paths };
  }
  const response = (body: unknown) => ({ status: 200, ok: true, text: JSON.stringify(body) });

  it("uses the fresh exact task row without fetching task history", async () => {
    const task = { id: "tsk_fixture", title: "Compact", status: "cancelled", data: {} };
    const { fetch, paths } = hub(task);
    const ctx = await fetchLeaseContext(fetch, "https://compact.example", "lse_fixture", "request");
    expect(ctx.task).toEqual(task);
    expect(ctx.lease).not.toHaveProperty("runner_task");
    expect(paths).not.toContain("/v1/tasks/tsk_fixture");
  });

  it.each([undefined, { id: "other" }])(
    "falls back without a matching row (%j)",
    async (inline) => {
      const { fetch, paths } = hub(inline);
      const ctx = await fetchLeaseContext(
        fetch,
        "https://fallback.example",
        "lse_fixture",
        "request",
      );
      expect(ctx.task).toMatchObject({ id: "tsk_fixture", title: "Fallback" });
      expect(paths).toContain("/v1/tasks/tsk_fixture");
    },
  );
});
