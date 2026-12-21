import { isRunnerKind } from "@quartetto/core/pure/worker-profile";
import { z } from "zod";
import { sha256Hex } from "./auth.js";

const client = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/),
    // Accept existing deployments' grant records. Only MCP authenticates requests.
    token_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    projects: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)).min(1),
    kinds: z.array(z.string().refine(isRunnerKind)).min(1),
    expires_at: z.string().datetime(),
  })
  .strict();
const clients = z.array(client).refine((entries) => {
  const tokens = entries.flatMap((entry) => (entry.token_sha256 ? [entry.token_sha256] : []));
  return (
    new Set(entries.map(({ id }) => id)).size === entries.length &&
    new Set(tokens).size === tokens.length
  );
});
export type ExternalGrant = Omit<z.infer<typeof client>, "token_sha256">;
export const mcpOperatorId = "mcp-access-operator";

export function configuredGrants(raw: string | undefined): ExternalGrant[] {
  try {
    return clients.parse(JSON.parse(raw ?? "[]")).map(({ token_sha256: _, ...grant }) => grant);
  } catch {
    return [];
  }
}

export function externalRefusal(
  entry: ExternalGrant | undefined,
  project: string,
  kind: ExternalGrant["kinds"][number],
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
