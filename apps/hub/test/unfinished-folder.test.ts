import { expect, it } from "vitest";
import { sha256Hex } from "../src/auth.js";
import { startOnMcp } from "./mcp-fixture.js";
import { call, env, input } from "./runner-fixture.js";

const tokens = { "mac-a": `qtd_${"a".repeat(64)}`, other: `qtd_${"b".repeat(64)}` };
type Host = keyof typeof tokens;

async function report(host: Host, work: Record<string, unknown>) {
  await env.DB.prepare("UPDATE runner_nodes SET checked_at=?,health=? WHERE host_id=?")
    .bind(
      new Date().toISOString(),
      JSON.stringify({ root: "ok", muse: false, projects: { quartetto: "ok" }, work }),
      host,
    )
    .run();
}

it("途中の作業が残るマシンは、ほかに始められるマシンがあれば譲り、名指しなら引き受ける", async () => {
  const added = await call(
    "hosts/other",
    {
      name: "Other",
      start: "relay",
      max_concurrency: 1,
      one_lease_per_project: false,
      access_policy: null,
      config: { ssh_host: "other", platform: "darwin", repo_root: "~/src" },
      enabled: true,
      sort_order: 20,
    },
    "hub",
    "PUT",
  );
  expect(added.status).toBe(200);
  const ts = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE hosts SET one_lease_per_project=0,labels=(SELECT labels FROM hosts WHERE id='mac-a')",
    ),
    ...(await Promise.all(
      (Object.keys(tokens) as Host[]).flatMap(async (host) => [
        env.DB.prepare(
          "INSERT INTO connection_keys(id,role,device,key_hash,created_at,redeemed_at,invitation_expires_at) VALUES(?1,'runner',?1,?2,?3,?3,?3)",
        ).bind(host, await sha256Hex(tokens[host]), ts),
        env.DB.prepare("INSERT INTO runner_nodes(host_id,key_id,enabled) VALUES(?1,?1,1)").bind(
          host,
        ),
      ]),
    ).then((rows) => rows.flat())),
  ]);
  const unfinished = { quartetto: { branch: "feat/x", changes: 1, unpushed: 0 } };
  await report("mac-a", unfinished);
  await report("other", {});
  const start = (request_id: string, host_id?: Host) =>
    startOnMcp(env, { ...input, request_id, kind: "codex", ...(host_id ? { host_id } : {}) });
  const claim = async (host: Host, key: string) =>
    (await call(`runner/${host}/${key}/claim?kinds=codex`, {}, tokens[host])).body.start?.status;

  const free = await start("folder-free");
  expect(await claim("mac-a", free.key)).toBeUndefined();
  expect((await call(`starts/${free.key}`)).body).toMatchObject({ status: "queued", reason: null });
  expect(await claim("other", free.key)).toBe("starting");

  // 名指しの依頼は、理由を付けて返せるよう、そのマシンが引き受ける
  expect(await claim("mac-a", (await start("folder-named", "mac-a")).key)).toBe("starting");

  // どのマシンにも途中の作業が残っていれば、譲らずに引き受けて理由を返す
  await env.DB.prepare("UPDATE leases SET status='released'").run();
  await report("other", unfinished);
  expect(await claim("mac-a", (await start("folder-none")).key)).toBe("starting");
}, 20000);
