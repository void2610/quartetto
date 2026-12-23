import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { call, env, fakeMuse, input, withRunner } from "./runner-fixture.js";

it("検収ブランチだけ直すと保留中の Muse の報告を同じ lease のまま受理する", async () => {
  const branch = "feat/ready";
  const sha = "a".repeat(40);
  const main = "b".repeat(40);
  await env.DB.prepare(
    "UPDATE projects SET config=json_set(config,'$.branch_policy.mode','direct') WHERE id='quartetto'",
  ).run();
  await withRunner(input, async ({ home, launch, poll, faults }) => {
    faults.muse = true;
    faults.githubFixture = true;
    await writeFile(
      join(home, ".local/bin/qt-muse"),
      fakeMuse.replace(
        "artifacts=[],questions=[]",
        `artifacts=[dict(kind="commit",ref="${sha}")],questions=[]`,
      ),
      { mode: 0o700 },
    );
    await writeFile(
      join(home, ".local/bin/gh"),
      `#!/bin/sh
set -eu
[ "$1" = api ]
case "$2" in
  "repos/example/quartetto/commits?sha=main&per_page=1") printf '%s' '[{"sha":"${main}"}]' ;;
  "repos/example/quartetto/commits/${main}") printf '%s' '{"parents":[]}' ;;
  "repos/example/quartetto/commits?sha=feat%2Fready&per_page=1") printf '%s' '[{"sha":"${sha}"}]' ;;
  *) exit 9 ;;
esac
`,
      { mode: 0o700 },
    );

    const start = await launch({
      project_id: "quartetto",
      kind: "muse",
      host_id: "mac-a",
      goal: "報告済みの成果を確認",
      acceptance: ["成果が作業先にある"],
    });
    const lease_id = start.lease_id;
    const path = `starts/${start.key}`;
    await writeFile(join(home, "received"), "既存の報告");
    await poll();
    const held = (await call(path)).body;
    expect(held).toMatchObject({
      status: "held",
      lease_id,
      reason: expect.stringMatching(/main.*見つかりません/),
    });

    await start.control("set_branch", branch);
    const retargeted = { lease: (await call(`leases/${lease_id}`)).body };
    expect(retargeted.lease).toMatchObject({
      id: lease_id,
      external_ref: { brief_branch: branch, brief_pr: "none" },
    });
    await poll();

    expect((await call(path)).body).toMatchObject({
      status: "finished",
      lease_id,
      result: { status: "done", summary: "既存の報告" },
    });
    expect((await call(`leases/${lease_id}`)).body.status).toBe("released");
    const operations = (await readFile(join(home, "operations"), "utf8")).trim().split("\n");
    expect(operations.filter((name) => name === "submit")).toHaveLength(1);
    expect(operations).not.toContain("reply");
    expect(operations).not.toContain("cancel");
  });
}, 30_000);
