import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { linkReportedPr } from "../src/exec-artifacts.js";

it("報告の PR をタスクと lease に結ぶ", async () => {
  const ref = "https://github.com/example/project/pull/42";
  const ctx = { lease: { id: "lse_1", task_id: "tsk_1" } } as LeaseWithContext;
  const requests: { method?: string; path: string; body: unknown }[] = [];
  const fetch: HubFetch = async (url, init) => {
    requests.push({
      method: init.method,
      path: new URL(url).pathname,
      body: JSON.parse(init.body ?? "null"),
    });
    return { ok: true, status: 200, text: "{}" };
  };
  await linkReportedPr({ fetch } as Caps, "https://hub.example.org", ctx, {
    state: "finished",
    report: { pr: ref },
  });
  expect(requests).toEqual([
    {
      method: "PUT",
      path: "/v1/artifacts",
      body: { kind: "pr", ref, task_id: "tsk_1", lease_id: "lse_1" },
    },
  ]);
});
