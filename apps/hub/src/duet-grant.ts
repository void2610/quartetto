import { isRunnerKind } from "@quartetto/core/pure/worker-profile";
import { z } from "zod";

// Duet の受付箱から起動してよい範囲。人間が Hub のシークレットに置き、期限と取り下げも人間が決める。
// Hub の API からは書けないので、Conductor や Duet が自分で範囲を広げることはできない。
const grantSchema = z
  .object({
    projects: z.array(z.string().regex(/^(?:\*|[a-zA-Z0-9_-]{1,96})$/)).min(1),
    kinds: z.array(z.string().refine(isRunnerKind, "Runner が扱えない種類です")).min(1),
    expires_at: z.string().datetime(),
  })
  .strict();

export type DuetGrant = z.infer<typeof grantSchema>;

export function parseDuetGrant(
  raw: string | undefined,
  at: number,
): { ok: true; grant: DuetGrant } | { ok: false; reason: string } {
  if (!raw) return { ok: false, reason: "Duet からの起動は許可されていません" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "Duet の起動許可を読めません" };
  }
  const parsed = grantSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "Duet の起動許可の形式が不正です" };
  if (Date.parse(parsed.data.expires_at) <= at)
    return { ok: false, reason: "Duet の起動許可の期限が切れています" };
  return { ok: true, grant: parsed.data };
}

export function grantRefusal(grant: DuetGrant, project: string, kind: string): string | null {
  if (!grant.projects.includes("*") && !grant.projects.includes(project))
    return `${project} は Duet からの起動を許可されていません`;
  if (!(grant.kinds as readonly string[]).includes(kind))
    return `${kind} は Duet からの起動を許可されていません`;
  return null;
}
