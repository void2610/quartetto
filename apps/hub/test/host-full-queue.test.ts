import { expect, it } from "vitest";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, runner } from "./runner-fixture.js";

it("台に Unity の空きが無ければ断らずに並ばせ、空いたら同じ依頼を始める", async () => {
  const labels = await env.DB.prepare("SELECT labels FROM hosts WHERE id='mac-a'").first<string>(
    "labels",
  );
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE hosts SET labels=json_insert(labels,'$[#]','tool:unity') WHERE id='mac-a'",
    ),
    env.DB.prepare(
      "UPDATE projects SET config=json_set(config,'$.default_requires',json('[\"tool:unity\"]')) WHERE id='game'",
    ),
  ]);
  const work = (request_id: string, project_id: string) =>
    startOnMcp(env, {
      request_id,
      project_id,
      kind: "codex",
      goal: "空きを待つ",
      acceptance: ["結果を報告"],
    });
  try {
    const unity = await work("full-unity", "game");
    const other = await work("full-other", "quartetto");
    const claim = (key: string, full = "") =>
      call(`${runner}${key}/claim?kinds=codex${full}`, {}, "relay");
    expect((await claim(unity.key, "&full=unity,unreal")).body.start).toBeNull();
    expect((await call(`starts/${unity.key}`)).body).toMatchObject({
      status: "queued",
      reason: "unity_slots_full",
      lease_id: null,
    });
    expect(await unity.receipt()).toMatchObject({ wait_reason: "unity_slots_full" });
    // Unity を使わない作業は待たせない
    expect((await claim(other.key, "&full=unity")).body.start).toMatchObject({
      status: "starting",
    });
    expect((await claim(unity.key)).body.start).toMatchObject({ status: "starting" });
  } finally {
    await env.DB.batch([
      env.DB.prepare("UPDATE hosts SET labels=? WHERE id='mac-a'").bind(labels),
      env.DB.prepare(
        "UPDATE projects SET config=json_set(config,'$.default_requires',json('[]')) WHERE id='game'",
      ),
    ]);
  }
});
