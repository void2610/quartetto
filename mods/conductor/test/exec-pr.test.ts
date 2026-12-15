import { agendaCreateSchema } from "@quartetto/core";
import { validateHumanQuestion } from "@quartetto/core/pure/console-validation";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { linkReportedPr } from "../src/exec-artifacts.js";

const ref = "https://github.com/example/project/pull/42";
const ctx = { lease: { id: "lse_1", task_id: "tsk_1" } } as LeaseWithContext;
async function observe(mode: "missing" | "known" | "offline") {
  const requests: { url: string; body: string; key?: string }[] = [];
  const fetch: HubFetch = async (url, init) => {
    if (init.method === "GET") {
      expect(new URL(url).searchParams.get("ref")).toBe(ref);
      if (mode === "offline") throw new Error("接続できません");
      return {
        ok: true,
        status: 200,
        text: JSON.stringify({ items: mode === "known" ? [{ ref }] : [] }),
      };
    }
    requests.push({ url, body: init.body ?? "", key: init.headers["Idempotency-Key"] });
    return { ok: true, status: 200, text: "{}" };
  };
  await linkReportedPr({ fetch } as Caps, "https://hub.example.org", ctx, {
    state: "finished",
    report: { pr: ref },
  });
  return requests;
}
it("PR が未登録の場合だけ、Hub が受理できる選択肢付きの確認事項をタスクに結ぶ", async () => {
  const calls = await observe("missing");
  expect(calls.map((r) => new URL(r.url).pathname)).toEqual(["/v1/agenda", "/v1/artifacts"]);
  const card = agendaCreateSchema.parse(JSON.parse(calls[0]?.body ?? ""));
  expect(validateHumanQuestion(card)).toEqual([]);
  expect(card.ref).toBe(ctx.lease.task_id);
  expect(card.content).toContain(ref);
  expect(calls[0]?.key).toMatch(/^missing-pr:/);
  expect((await observe("missing"))[0]?.key).toBe(calls[0]?.key);
  for (const mode of ["offline", "known"] as const)
    expect((await observe(mode)).map((r) => new URL(r.url).pathname)).toEqual(["/v1/artifacts"]);
});
