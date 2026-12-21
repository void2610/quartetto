import type {
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleMemoryWaitingItem,
  ConsoleOrganizerChoice,
  ConsoleOrganizerInfo,
  ConsoleOrganizerSettings,
  ConsoleOrganizerSettingsResult,
} from "@quartetto/core/pure/console";
import { organizerUnavailable } from "@quartetto/core/pure/worker-profile";
import { parseJson } from "./db/helpers.js";
import { runDreamingOnDemand } from "./dreaming.js";
import type { Env } from "./env.js";
import { ApiError } from "./errors.js";
import { putOrganizerSettings } from "./organizer-settings.js";
import { computeCandidates } from "./routes/leases.js";
import {
  addMemoryInstruction,
  answerMemoryReview,
  markMemoryApplied as markApplied,
} from "./routes/memory-reviews.js";
import { createMemory, patchMemory } from "./routes/records.js";

type OrganizerTriple = Pick<ConsoleOrganizerSettings, "agent_id" | "provider_id" | "host_id">;

const sameTriple = (a: OrganizerTriple, b: OrganizerTriple): boolean =>
  a.agent_id === b.agent_id && a.provider_id === b.provider_id && a.host_id === b.host_id;

const isDefault = (s: OrganizerTriple): boolean =>
  s.agent_id === null && s.provider_id === null && s.host_id === null;

interface NameMaps {
  agents: Map<string, string>;
  providers: Map<string, string>;
  hosts: Map<string, string>;
}

/** 「agent × ホスト」の表示名。提供先がある組は提供先の名前で出す (手本の z.ai × mac-a) */
function tripleLabel(triple: OrganizerTriple, name: string | null, names: NameMaps): string {
  const who =
    name ??
    (triple.provider_id ? names.providers.get(triple.provider_id) : undefined) ??
    (triple.agent_id ? names.agents.get(triple.agent_id) : undefined) ??
    triple.agent_id ??
    "既定（クラウド）";
  if (!triple.host_id) return who;
  return `${who} × ${names.hosts.get(triple.host_id) ?? triple.host_id}`;
}

/** 候補の判定の理由を、カードの待機中の1行にする */
function waitingReason(
  reason: string | null,
  triple: OrganizerTriple,
  label: string,
  names: NameMaps,
): string {
  const who = label.split(" × ")[0] ?? label;
  const host = triple.host_id ? (names.hosts.get(triple.host_id) ?? triple.host_id) : null;
  switch (reason) {
    case "usage_exhausted":
      return `${who} が利用上限`;
    case "agent_disabled":
    case "provider_disabled":
      return `${who} は使わない設定です`;
    case "capacity_exceeded":
      return `${label} は同時実行数の上限に達しています`;
    case "project_busy":
      return "同じプロジェクトでほかの作業が進行中です";
    case "pool_paused":
      return `${who} は一時停止中です`;
    case "host_disabled":
    case "not_found":
      return host ? `${host} が使えません` : `${label} が使えません`;
    case "requirements_unmet":
      return `${who} を実行できるホストがありません`;
    default:
      return "現在、この担当では記憶を整理できません";
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const asText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

/** organizer_run の data の担当。文字列・表示名・組のどれで書かれていても表示名にする */
function runAgentLabel(data: Record<string, unknown>, names: NameMaps): string | null {
  const agent = data.agent;
  const direct = asText(agent) ?? asText(data.agent_label);
  if (direct) return direct;
  const nested = asRecord(agent);
  const source = nested ?? data;
  const label = nested ? (asText(nested.label) ?? asText(nested.name)) : null;
  if (label) return label;
  const triple: OrganizerTriple = {
    agent_id: asText(source.agent_id),
    provider_id: asText(source.provider_id),
    host_id: asText(source.host_id),
  };
  if (isDefault(triple)) return nested ? label : null;
  return tripleLabel(triple, label, names);
}

/** organizer_run の data の失敗。理由が書かれていれば失敗として理由を返す */
function runFailure(data: Record<string, unknown>): { failed: boolean; error: string | null } {
  const errorRecord = asRecord(data.error) ?? asRecord(data.failure);
  const error =
    asText(data.error) ??
    asText(data.failure) ??
    asText(data.failure_reason) ??
    asText(data.failed_reason) ??
    asText(data.reason) ??
    (errorRecord ? (asText(errorRecord.message) ?? asText(errorRecord.reason)) : null);
  const status = asText(data.status);
  const failed =
    error !== null || data.failed === true || status === "failed" || status === "error";
  return { failed, error };
}

export function memoryActions(
  db: D1Database,
  runners: string[] | (() => Promise<import("./runner-hosts.js").RunnerSelection>),
  notifyInbox?: () => Promise<void>,
) {
  // 左の一覧の件数は snapshot ごとに引くので、memory_reviews_status の索引だけで数える
  const memoryReviewCount = async (): Promise<number> => {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM memory_reviews WHERE status = 'open'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  const nameMaps = async (): Promise<NameMaps> => {
    const [agents, providers, hosts] = await Promise.all([
      db.prepare("SELECT id, name FROM agents").all<{ id: string; name: string }>(),
      db.prepare("SELECT id, name FROM providers").all<{ id: string; name: string }>(),
      db.prepare("SELECT id, name FROM hosts").all<{ id: string; name: string }>(),
    ]);
    const toMap = (rows: { id: string; name: string }[]) =>
      new Map(rows.map((r) => [r.id, r.name]));
    return {
      agents: toMap(agents.results),
      providers: toMap(providers.results),
      hosts: toMap(hosts.results),
    };
  };

  const organizerSettings = async (): Promise<ConsoleOrganizerSettings> => {
    const row = await db
      .prepare(
        "SELECT agent_id, provider_id, host_id, updated_at FROM organizer_settings WHERE singleton = 1",
      )
      .first<ConsoleOrganizerSettings>();
    return row ?? { agent_id: null, provider_id: null, host_id: null, updated_at: null };
  };

  // 記憶の画面を開いたときだけ引く (snapshot には入れない)
  const memoryData = async (): Promise<ConsoleMemoryData> => {
    const [
      { results: memories },
      { results: reviews },
      { results: waiting },
      organizerRun,
      settings,
      candidates,
      names,
    ] = await Promise.all([
      db
        .prepare(
          "SELECT id, scope, kind, content, source_kind, quote, status, supersedes, change_reason, created_at FROM memories WHERE status IN ('active', 'superseded') ORDER BY created_at DESC LIMIT 2000",
        )
        .all<ConsoleMemoryItem>(),
      db
        .prepare(
          "SELECT id, kind, scope, title, why, memory_ids, proposal, created_at FROM memory_reviews WHERE status = 'open' AND kind != 'instruction' ORDER BY created_at LIMIT 100",
        )
        .all<Omit<ConsoleMemoryReviewItem, "memory_ids"> & { memory_ids: string }>(),
      db
        .prepare(
          "SELECT id, kind, title, instruction, memory_ids, answered_at FROM memory_reviews WHERE status = 'answered' ORDER BY answered_at DESC LIMIT 100",
        )
        .all<Omit<ConsoleMemoryWaitingItem, "memory_ids"> & { memory_ids: string }>(),
      // 整理役のカード: 直近の整理の記録は artifacts_kind_created で1行だけ読む
      db
        .prepare(
          "SELECT created_at, data FROM artifacts WHERE kind = 'organizer_run' ORDER BY created_at DESC LIMIT 1",
        )
        .first<{ created_at: string; data: string }>(),
      organizerSettings(),
      // 担当の候補は GET /v1/candidates と同じ判定で、条件なしの組だけを見る
      computeCandidates(db, [], "", typeof runners === "function" ? await runners() : runners),
      nameMaps(),
    ]);
    const choices: ConsoleOrganizerChoice[] = candidates
      .filter((c) => c.available && !organizerUnavailable(c.kind, c.host_id))
      .map((c) => ({
        agent_id: c.agent_id,
        provider_id: c.provider_id,
        host_id: c.host_id,
        label: tripleLabel(c, c.name, names),
        available: true,
      }));
    let waiting_reason: string | null = null;
    if (!isDefault(settings) && !choices.some((c) => sameTriple(c, settings))) {
      // 選んでいる組が起こせない間も、選択と待機の理由が見えるよう末尾に残す
      const found = candidates.find((c) => sameTriple(c, settings));
      const label = tripleLabel(settings, found?.name ?? null, names);
      choices.push({
        agent_id: settings.agent_id as string,
        provider_id: settings.provider_id,
        host_id: settings.host_id,
        label,
        available: false,
      });
      waiting_reason = found
        ? (organizerUnavailable(found.kind, found.host_id) ??
          waitingReason(found.reason, settings, label, names))
        : "選択中の担当を利用できません";
    }
    const organizer: ConsoleOrganizerInfo = {
      last_run_at: null,
      trigger: null,
      changed: 0,
      reviews: 0,
      added_since: 0,
      settings,
      choices,
      waiting_reason,
      run_agent: null,
      run_failed: false,
      run_error: null,
    };
    if (organizerRun) {
      const runData = parseJson<Record<string, unknown>>(organizerRun.data, {});
      // その後に足した記憶: memories_status_created (status, created_at) の索引で数える
      const added = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM memories WHERE status IN ('active', 'superseded') AND created_at > ?",
        )
        .bind(organizerRun.created_at)
        .first<{ n: number }>();
      const failure = runFailure(runData);
      organizer.last_run_at = organizerRun.created_at;
      organizer.trigger = typeof runData.trigger === "string" ? runData.trigger : null;
      organizer.changed =
        typeof runData.merged === "number"
          ? runData.merged
          : Array.isArray(runData.changed)
            ? runData.changed.length
            : 0;
      organizer.reviews =
        typeof runData.review_count === "number"
          ? runData.review_count
          : Array.isArray(runData.reviews)
            ? runData.reviews.length
            : 0;
      organizer.added_since = added?.n ?? 0;
      organizer.run_agent = runAgentLabel(runData, names);
      organizer.run_failed = failure.failed;
      organizer.run_error = failure.error;
    }
    return {
      memories,
      reviews: reviews.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      waiting: waiting.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      organizer,
    };
  };

  const runDreaming = async () => {
    const result = await runDreamingOnDemand({ DB: db } as Env);
    if (!result.already && notifyInbox) await notifyInbox().catch(() => undefined);
    return result;
  };
  const markMemoryApplied = async (id: string) => {
    await markApplied({ DB: db }, id);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  // 検証と書き込みは organizer-settings.ts の判定をそのまま使い、断られた理由は結果で返す
  const updateOrganizerSettings = async (
    input: OrganizerTriple,
  ): Promise<ConsoleOrganizerSettingsResult> => {
    try {
      await putOrganizerSettings(
        db,
        input,
        typeof runners === "function" ? await runners() : runners,
      );
    } catch (err) {
      if (err instanceof ApiError) return { ok: false, status: err.status, error: err.message };
      throw err;
    }
    return { ok: true, settings: await organizerSettings() };
  };

  const answerReview = async (
    id: string,
    input: ConsoleMemoryReviewAnswer,
  ): Promise<{ ok: boolean }> => {
    await answerMemoryReview(db, id, input);
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const memoryInstruction = async (memoryId: string, text: string): Promise<{ ok: boolean }> => {
    await addMemoryInstruction(db, memoryId, { text });
    if (notifyInbox) await notifyInbox().catch(() => undefined);
    return { ok: true };
  };

  const addMemory = async (input: ConsoleMemoryCreate): Promise<{ id: string }> => {
    const created = await createMemory(db, {
      content: input.content,
      kind: input.kind,
      scope: input.scope,
      source: "console",
      source_kind: "human",
    });
    return { id: created.id };
  };

  const deleteMemory = async (id: string): Promise<{ ok: boolean }> => {
    await patchMemory(db, id, { status: "deleted" });
    return { ok: true };
  };

  return {
    memoryReviewCount,
    memoryData,
    runDreaming,
    updateOrganizerSettings,
    answerReview,
    markMemoryApplied,
    memoryInstruction,
    addMemory,
    deleteMemory,
  };
}
