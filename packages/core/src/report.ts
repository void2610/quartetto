// qt-report の zod スキーマ (8.1)
import { z } from "zod";

export const qtReportSchema = z.object({
  run_id: z.string().regex(/^run_[0-9a-f]{16}$/),
  task_id: z.string().regex(/^tsk_[0-9a-f]{16}$/),
  status: z.enum(["done", "blocked", "needs_input"]),
  summary: z.string().min(1),
  pr: z.string().nullable(),
  branch: z.string().nullable(),
  questions: z.array(z.string()).default([]),
  artifacts: z.array(z.object({ kind: z.string().min(1), ref: z.string().min(1) })).default([]),
});

export type QtReport = z.infer<typeof qtReportSchema>;

/** 応答テキストから ```qt-report ブロックを取り出して検証する。無ければ null */
export function parseQtReport(text: string): QtReport | null {
  const match = text.match(/```qt-report\s*\n([\s\S]*?)\n```/);
  if (!match?.[1]) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    const result = qtReportSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** qt-report ブロックが存在するが検証に失敗しているかを区別するための生抽出 */
export function extractQtReportRaw(text: string): string | null {
  const match = text.match(/```qt-report\s*\n([\s\S]*?)\n```/);
  return match?.[1] ?? null;
}
