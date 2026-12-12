import type {
  ConsoleMemoryCreate,
  ConsoleMemoryData,
  ConsoleMemoryItem,
  ConsoleMemoryReviewAnswer,
  ConsoleMemoryReviewItem,
  ConsoleMemoryWaitingItem,
} from "@quartetto/core/pure/console";
import { parseJson } from "./db/helpers.js";
import { runDreamingOnDemand } from "./dreaming.js";
import type { Env } from "./env.js";
import { addMemoryInstruction, answerMemoryReview } from "./routes/memory-reviews.js";
import { createMemory, patchMemory } from "./routes/records.js";

export function memoryActions(db: D1Database, notifyInbox?: () => Promise<void>) {
  // 左の一覧の件数は snapshot ごとに引くので、memory_reviews_status の索引だけで数える
  const memoryReviewCount = async (): Promise<number> => {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM memory_reviews WHERE status = 'open'")
      .first<{ n: number }>();
    return row?.n ?? 0;
  };

  // 記憶の画面を開いたときだけ引く (snapshot には入れない)
  const memoryData = async (): Promise<ConsoleMemoryData> => {
    const [{ results: memories }, { results: reviews }, { results: waiting }, organizerRun] =
      await Promise.all([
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
      ]);
    let organizer: ConsoleMemoryData["organizer"] = null;
    if (organizerRun) {
      const runData = parseJson<Record<string, unknown>>(organizerRun.data, {});
      // その後に足した記憶: memories_status_created (status, created_at) の索引で数える
      const added = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM memories WHERE status IN ('active', 'superseded') AND created_at > ?",
        )
        .bind(organizerRun.created_at)
        .first<{ n: number }>();
      organizer = {
        last_run_at: organizerRun.created_at,
        trigger: typeof runData.trigger === "string" ? runData.trigger : null,
        changed: Array.isArray(runData.changed) ? runData.changed.length : 0,
        reviews: Array.isArray(runData.reviews) ? runData.reviews.length : 0,
        added_since: added?.n ?? 0,
      };
    }
    return {
      memories,
      reviews: reviews.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      waiting: waiting.map((r) => ({ ...r, memory_ids: parseJson<string[]>(r.memory_ids, []) })),
      organizer,
    };
  };

  const runDreaming = async () => runDreamingOnDemand({ DB: db } as Env);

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
    answerReview,
    memoryInstruction,
    addMemory,
    deleteMemory,
  };
}
