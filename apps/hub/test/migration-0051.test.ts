import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { applyMigrations } from "./read-cost.js";

const OLD_RULE =
  "pnpm verify は流さない。報告のコミットの CI は Conductor の側で流す。代わりに、変えた所に関わるテストだけを流す";
const NEW_RULE =
  "pnpm verify は流さない（報告のコミットの CI は Conductor の側で流す）。代わりに、報告と push の前に pnpm test:verify（mods を含む全 workspace）を流す";

it("リポジトリ名によらずプロジェクト ID が quartetto の場合だけテストの指示を適用する", async () => {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } }",
    d1Databases: { DB: "migration-0051-test" },
  });
  try {
    const db = await mf.getD1Database("DB");
    await applyMigrations(db, (f) => f < "0051");
    const insert = db.prepare(
      "INSERT INTO projects (id, name, repo, config, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', '', '')",
    );
    await db.batch([
      insert.bind(
        "quartetto",
        "Quartetto",
        "example-team/fork",
        JSON.stringify({
          branch_policy: { mode: "direct", base: "main" },
          default_requires: [],
          brief_rules: [OLD_RULE, "確かめ甲を行う", "確かめ乙を行う"],
        }),
      ),
      insert.bind(
        "demo",
        "Demo",
        "another-team/quartetto",
        JSON.stringify({ brief_rules: [OLD_RULE] }),
      ),
    ]);
    await applyMigrations(db, (f) => f.startsWith("0051"));
    const configOf = async (id: string) =>
      JSON.parse(
        (await db
          .prepare("SELECT config FROM projects WHERE id = ?")
          .bind(id)
          .first("config")) as string,
      );
    expect(await configOf("quartetto")).toEqual({
      branch_policy: { mode: "direct", base: "main" },
      default_requires: [],
      brief_rules: [NEW_RULE, "確かめ甲を行う", "確かめ乙を行う"],
    });
    expect(await configOf("demo")).toEqual({ brief_rules: [OLD_RULE] });
  } finally {
    await mf.dispose();
  }
});
