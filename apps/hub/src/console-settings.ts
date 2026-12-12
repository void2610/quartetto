import { now } from "./db/helpers.js";

export function settingsActions(db: D1Database, notifyInbox?: () => Promise<void>) {
  // FIX-58: プロジェクトの目印 (絵文字1つ) と表示名 (最大40字) だけを変える。
  // id と repo は変えない。空 (null / 空文字) は「無し」として保存する
  const updateProjectLabel = async (
    id: string,
    input: { emoji: string | null; display_name: string | null },
  ): Promise<{ ok: boolean }> => {
    const emoji = input.emoji?.trim() ? input.emoji.trim() : null;
    if (emoji !== null) {
      const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      if ([...segmenter.segment(emoji)].length !== 1) {
        throw new Error("目印は絵文字1つだけにしてください");
      }
    }
    const displayName = input.display_name?.trim() ? input.display_name.trim() : null;
    if (displayName !== null && [...displayName].length > 40) {
      throw new Error("表示名は40字までにしてください");
    }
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

  // 実行先・エージェント・ホストの使う／使わない・同時に動かせる数。どちらも必須で、欠けていれば項目の名前を付けて断る
  // (補わない。上限なしは max_concurrency: null で明示する)。
  // 使わないにしても動いている lease は止めない (新しい lease を取らないだけ)
  const updateSettings = async (
    table: "executors" | "agents" | "hosts" | "providers",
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

  const updateExecutorSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("executors", id, input);

  // エージェントとホストの使う／使わない・同時に動かせる数 (リソース画面の「…」)
  const updateAgentSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("agents", id, input);

  const updateHostSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("hosts", id, input);

  const updateProviderSettings = (
    id: string,
    input: { enabled?: unknown; max_concurrency?: unknown },
  ): Promise<{ ok: boolean }> => updateSettings("providers", id, input);

  // 優先の順をまとめて保存する (10, 20, 30… に振り直す)。
  // すべての行をちょうど1回ずつ並べさせる。抜けた実行先の順を前のまま残さない
  const reorderRows = async (
    table: "executors" | "agents" | "hosts" | "providers",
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
      throw new Error(
        `並びの指定が不正です (すべての${label}を1回ずつ並べる。抜け: ${missing.join(", ") || "なし"}、知らない: ${unknown.join(", ") || "なし"})`,
      );
    }
    const statements = unique.map((id, i) =>
      db.prepare(`UPDATE ${table} SET sort_order = ? WHERE id = ?`).bind((i + 1) * 10, id),
    );
    await db.batch(statements);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const reorderExecutors = (ids: string[]): Promise<{ ok: boolean }> =>
    reorderRows("executors", "実行先", ids);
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
    updateExecutorSettings,
    updateAgentSettings,
    updateHostSettings,
    updateProviderSettings,
    reorderExecutors,
    reorderAgents,
    reorderHosts,
    reorderProviders,
  };
}
