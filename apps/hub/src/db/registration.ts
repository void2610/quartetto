import { ApiError } from "../errors.js";

// 読み取りから書き込みまでに別の端末が登録しても、初期値で既存の設定を消さない。
export async function registerRow(
  db: D1Database,
  ifNoneMatch: string | undefined,
  upsert: string,
  values: unknown[],
) {
  const createOnly = ifNoneMatch?.trim() === "*";
  const result = await db
    .prepare(`${upsert} WHERE ?`)
    .bind(...values, Number(!createOnly))
    .run();
  if (createOnly && !result.meta.changes)
    throw new ApiError("precondition_failed", "この ID は既に登録されています");
}
