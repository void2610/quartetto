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
export type ExternalGrant = Omit<ExternalClient, "token_sha256">;
export const mcpOperatorId = "mcp-access-operator";

function primaryClients(raw: string | undefined): ExternalClient[] | null {
  try {
    const parsed = clients.safeParse(JSON.parse(raw ?? "[]"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ephemeralClient = client
  .extend({
    issued_at: z.string().datetime(),
    projects: client.shape.projects.length(1),
    kinds: client.shape.kinds.length(1),
  })
  .refine(({ issued_at, expires_at }) => {
    const duration = Date.parse(expires_at) - Date.parse(issued_at);
    return duration > 0 && duration <= 30 * 60 * 1000;
  });

export function clientsWithEphemeral(
  primary: string | undefined,
  ephemeral: string | undefined,
  now = Date.now(),
): ExternalClient[] {
  const existing = primaryClients(primary);
  // If the long-lived configuration itself is invalid, fail closed as before.
  if (!existing) return [];
  if (!ephemeral) return existing;
  let parsed: z.infer<typeof ephemeralClient>;
  try {
    parsed = ephemeralClient.parse(JSON.parse(ephemeral));
  } catch {
    return existing;
  }
  if (
    Date.parse(parsed.issued_at) > now ||
    Date.parse(parsed.expires_at) <= now ||
    existing.some((p) => p.id === parsed.id || equalHex(p.token_sha256, parsed.token_sha256))
  )
    return existing;
  const { issued_at: _issuedAt, ...grant } = parsed;
  return [...existing, grant];
}

export async function authenticateExternalClient(
  entries: readonly ExternalClient[],
  header: string | undefined,
) {
  const token = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) return undefined;
  const hash = await sha256Hex(token);
  return entries.find((entry) => entry.id !== mcpOperatorId && equalHex(hash, entry.token_sha256));
}

export function externalRefusal(
  entry: ExternalGrant | undefined,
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
