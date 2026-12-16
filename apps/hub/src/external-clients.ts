import { isRunnerKind } from "@quartetto/core/pure/worker-profile";
import { z } from "zod";
import { equalHex, sha256Hex } from "./auth.js";

const client = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
    token_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    projects: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)).min(1),
    kinds: z.array(z.string().refine(isRunnerKind)).min(1),
    expires_at: z.string().datetime(),
  })
  .strict();
const clients = z
  .array(client)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => entry.id)).size === entries.length &&
      new Set(entries.map((entry) => entry.token_sha256)).size === entries.length,
  );
export type ExternalClient = z.infer<typeof client>;

export function externalClients(raw: string | undefined): ExternalClient[] {
  try {
    const parsed = clients.safeParse(JSON.parse(raw ?? "[]"));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export async function authenticateExternalClient(
  raw: string | undefined,
  header: string | undefined,
) {
  const token = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) return undefined;
  const hash = await sha256Hex(token);
  return externalClients(raw).find((entry) => equalHex(hash, entry.token_sha256));
}

export function externalRefusal(
  entry: ExternalClient | undefined,
  project: string,
  kind: ExternalClient["kinds"][number],
) {
  if (!entry || Date.parse(entry.expires_at) <= Date.now())
    return "外部クライアントの許可が無いか期限切れです";
  if (!entry.projects.includes(project)) return "このプロジェクトは許可されていません";
  if (!entry.kinds.includes(kind)) return "この Worker の種類は許可されていません";
  return null;
}

export async function externalStartId(clientId: string, requestId: string) {
  return `external-${await sha256Hex(JSON.stringify([clientId, requestId]))}`;
}
