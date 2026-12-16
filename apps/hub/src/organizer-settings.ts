import { organizerUnavailable } from "@quartetto/core/pure/worker-profile";
import { now } from "./db/helpers.js";
import { ApiError } from "./errors.js";
import { computeCandidates } from "./routes/leases.js";

export interface OrganizerSettings {
  agent_id: string | null;
  provider_id: string | null;
  host_id: string | null;
}

const FIELDS = ["agent_id", "provider_id", "host_id"] as const;

export async function getOrganizerSettings(db: D1Database): Promise<OrganizerSettings> {
  const row = await db
    .prepare("SELECT agent_id, provider_id, host_id FROM organizer_settings WHERE singleton = 1")
    .first<OrganizerSettings>();
  return row ?? { agent_id: null, provider_id: null, host_id: null };
}

function parseSettings(input: unknown): OrganizerSettings {
  const body =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const problems = FIELDS.filter((field) => {
    const value = body[field];
    return value !== null && !(typeof value === "string" && value.trim() !== "");
  });
  if (problems.length > 0) {
    throw new ApiError(
      "validation_failed",
      `整理役の設定には ${FIELDS.join("・")} が要ります (null か空でない文字列): ${problems.join(", ")}`,
      { missing: problems },
    );
  }
  return {
    agent_id: body.agent_id as string | null,
    provider_id: body.provider_id as string | null,
    host_id: body.host_id as string | null,
  };
}

export async function putOrganizerSettings(
  db: D1Database,
  input: unknown,
  runners: import("./runner-hosts.js").RunnerSelection,
): Promise<OrganizerSettings> {
  const settings = parseSettings(input);
  const isDefault = FIELDS.every((field) => settings[field] === null);
  if (!isDefault) {
    // 整理役はプロジェクトに属さないため、条件なしの候補で組だけを確かめる
    const candidates = await computeCandidates(db, [], "", runners);
    const found = candidates.find(
      (c) =>
        c.agent_id === settings.agent_id &&
        c.provider_id === settings.provider_id &&
        c.host_id === settings.host_id,
    );
    if (found) {
      const reason = organizerUnavailable(found.kind, found.host_id);
      if (reason) throw new ApiError("not_a_candidate", reason);
    } else {
      throw new ApiError(
        "not_a_candidate",
        `整理役の設定の組が候補にありません: agent_id=${settings.agent_id}, provider_id=${settings.provider_id}, host_id=${settings.host_id}`,
        { ...settings },
      );
    }
  }
  await db
    .prepare(
      `INSERT INTO organizer_settings (singleton, agent_id, provider_id, host_id, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET
         agent_id = excluded.agent_id,
         provider_id = excluded.provider_id,
         host_id = excluded.host_id,
         updated_at = excluded.updated_at`,
    )
    .bind(settings.agent_id, settings.provider_id, settings.host_id, now())
    .run();
  return settings;
}
