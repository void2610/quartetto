import { now } from "./db/helpers.js";

/** アイコン (絵文字 1 つ) と表示名 (最大 40 字) を確かめる。空は「無し」にする */
export function projectLabel(input: { emoji: string | null; display_name: string | null }) {
  const emoji = input.emoji?.trim() || null;
  if (emoji !== null) {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    if ([...segmenter.segment(emoji)].length !== 1)
      throw new Error("アイコンは絵文字 1 つだけにしてください");
  }
  const displayName = input.display_name?.trim() || null;
  if (displayName !== null && [...displayName].length > 40)
    throw new Error("表示名は 40 字までにしてください");
  return { emoji, displayName };
}

export function settingsActions(db: D1Database, notifyInbox?: () => Promise<void>) {
  const updateProjectLabel = async (
    id: string,
    input: { emoji: string | null; display_name: string | null },
  ): Promise<{ ok: boolean }> => {
    const { emoji, displayName } = projectLabel(input);
    const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare("UPDATE projects SET emoji = ?, display_name = ?, updated_at = ? WHERE id = ?")
      .bind(emoji, displayName, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // FIX-66: プロジェクトの並びをまとめて保存する。渡された順に 10, 20, 30… と振り直す。
  // 渡されなかったプロジェクトは触らない
  const reorderProjects = async (ids: string[]): Promise<{ ok: boolean }> => {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string")) {
      throw new Error("並びの指定が不正です");
    }
    const unique = [...new Set(ids)];
    const statements = unique.map((id, i) =>
      db.prepare("UPDATE projects SET sort_order = ? WHERE id = ?").bind((i + 1) * 10, id),
    );
    await db.batch(statements);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // 左の一覧から隠す・戻す。sort_order は触らないので、戻すと元の位置に出る
  const setProjectHidden = async (id: string, hidden: boolean): Promise<{ ok: boolean }> => {
    if (typeof hidden !== "boolean") throw new Error("hidden の指定が不正です");
    const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare("UPDATE projects SET hidden_at = ?, updated_at = ? WHERE id = ?")
      .bind(hidden ? now() : null, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // エージェント・エージェント・台の使う／使わない・同時に動かせる数。どちらも必須で、欠けていれば項目の名前を付けて断る
  // (補わない。上限なしは max_concurrency: null で明示する)。
  // 使わないにしても動いている lease は止めない (新しい lease を取らないだけ)
  const updateSettings = async (
    table: "agents" | "hosts" | "providers",
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => {
    const missing = (["enabled", "max_concurrency"] as const).filter((k) => input[k] === undefined);
    if (missing.length > 0) throw new Error(`指定がありません: ${missing.join(", ")}`);
    if (typeof input.enabled !== "boolean") throw new Error("enabled の指定が不正です");
    const max = input.max_concurrency;
    if (
      max !== null &&
      !(typeof max === "number" && Number.isInteger(max) && max >= 1 && max <= 99)
    ) {
      throw new Error("同時に動かせる数の指定が不正です");
    }
    const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first();
    if (!row) return { ok: false };
    await db
      .prepare(`UPDATE ${table} SET enabled = ?, max_concurrency = ?, updated_at = ? WHERE id = ?`)
      .bind(input.enabled ? 1 : 0, max, now(), id)
      .run();
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // エージェントと台の使う／使わない・同時に動かせる数 (リソース画面の「…」)
  const updateAgentSettings = async (
    id: string,
    input: { is_primary?: unknown; enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => {
    if (input.is_primary === undefined) return updateSettings("agents", id, input);
    if (
      input.is_primary !== true ||
      input.enabled !== undefined ||
      input.max_concurrency !== undefined
    ) {
      throw new Error("プライマリの変更は単独で指定してください");
    }
    const result = await db
      .prepare(
        `INSERT INTO primary_agent (singleton,agent_id)
       SELECT 1,id FROM agents WHERE id = ? AND enabled = 1
       ON CONFLICT(singleton) DO UPDATE SET agent_id = excluded.agent_id`,
      )
      .bind(id)
      .run();
    if (!result.meta.changes) return { ok: false };
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const updateHostSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("hosts", id, input);

  const updateProviderSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("providers", id, input);

  // 優先の順をまとめて保存する (10, 20, 30… に振り直す)。
  // すべての行をちょうど1回ずつ並べさせる。抜けたエージェントの順を前のまま残さない
  const reorderRows = async (
    table: "agents" | "hosts" | "providers",
    label: string,
    ids: string[],
  ): Promise<{ ok: boolean }> => {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string")) {
      throw new Error("並びの指定が不正です");
    }
    const { results: all } = await db.prepare(`SELECT id FROM ${table}`).all<{ id: string }>();
    const known = new Set(all.map((r) => r.id));
    const unique = [...new Set(ids)];
    const missing = [...known].filter((id) => !unique.includes(id));
    const unknown = unique.filter((id) => !known.has(id));
    if (unique.length !== ids.length || missing.length > 0 || unknown.length > 0) {
      const issues = [
        missing.length ? `一覧に含まれていない ID（${missing.join("、")}）があります。` : "",
        unknown.length ? `未登録の ID（${unknown.join("、")}）があります。` : "",
        unique.length !== ids.length ? "同じ ID が複数回指定されています。" : "",
      ];
      throw new Error(`${label}の並び順を保存できません。${issues.join("")}`);
    }
    const statements = unique.map((id, i) =>
      db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`).bind((i + 1) * 10, id),
    );
    await db.batch(statements);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const reorderAgents = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("agents", "エージェント", ids);
  const reorderHosts = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("hosts", "ホスト", ids);
  const reorderProviders = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("providers", "提供先", ids);

  return {
    updateProjectLabel,
    reorderProjects,
    setProjectHidden,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    reorderAgents,
    reorderHosts,
    reorderProviders,
  };
}
