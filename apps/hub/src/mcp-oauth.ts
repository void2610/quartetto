import { isRunnerKind } from "@quartetto/core/pure/worker-profile";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { equalHex, sha256Hex } from "./auth.js";
import type { Env } from "./env.js";
import { type ExternalGrant, configuredGrants, mcpOperatorId } from "./external-clients.js";
import { publicHttpsUrl } from "./mcp-event-transport.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const runPermission = z.enum(["read", "instruct", "control", "reuse"]);
const projectGrant = z.object({
  console_tools: z
    .array(z.string().regex(/^console_[a-z_]+$/))
    .max(64)
    .optional(),
  wake_webhook: z
    .object({ url: z.string().max(2048), secret: z.string().max(128) })
    .strict()
    .optional(),
  projects: z.array(id).min(1).max(50),
  start_client_id: id.optional(),
  run_permissions: z.array(runPermission).max(4).optional(),
  existing_task_start_projects: z.array(id).min(1).max(50).optional(),
  task_write_projects: z.array(id).min(1).max(50).optional(),
  review_read_projects: z.array(id).min(1).max(50).optional(),
});
const subjects = z
  .array(projectGrant.extend({ sub: z.string().min(1).max(255) }).strict())
  .min(1)
  .max(50);
const httpsUrl = z
  .string()
  .max(1024)
  .refine((value) => {
    const url = publicHttpsUrl(value);
    return url !== null && !url.search && url.href === value;
  });
const issuerUrl = z
  .string()
  .max(1024)
  .refine((value) => {
    const url = publicHttpsUrl(value);
    return url !== null && !url.search && (url.origin === value || url.href === value);
  });
const config = z.union([
  z.object({ issuer: issuerUrl, resource: httpsUrl, jwks_uri: httpsUrl, subjects }).strict(),
  z
    .object({
      mode: z.literal("access"),
      issuer: z.string().regex(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
      resource: httpsUrl,
      audience: z.string().regex(/^[a-f0-9]{64}$/),
      subjects: z
        .array(projectGrant.extend({ sub: z.string().email() }).strict())
        .min(1)
        .max(50),
    })
    .strict(),
]);
type Config = z.infer<typeof config>;

export type McpPrincipal = z.infer<typeof projectGrant> & {
  id: string;
  tokenExpiresAt?: number;
  operationExpiresAt?: number;
  run_client_id?: string;
};

const readScope = "quartetto:read";
const startScope = "quartetto:start";
const existingTaskScope = "quartetto:start:existing-task";
const taskWriteScope = "quartetto:task-write";
const reviewReadScope = "quartetto:review:read";
const projectScope = (project: string) => `quartetto:project:${project}`;

function oauth(env: Env): Config | undefined {
  if (env.MCP_ENABLED !== "1" || !env.MCP_EVENTS_OAUTH || env.MCP_EVENTS_CLIENTS) return;
  try {
    const value = config.parse(JSON.parse(env.MCP_EVENTS_OAUTH));
    if (
      new URL(value.resource).pathname !== "/mcp" ||
      new Set(value.subjects.map((entry) => entry.sub)).size !== value.subjects.length
    )
      return;
    return value;
  } catch {
    return;
  }
}

const accessOperator = z
  .object({
    sub: z.string().email(),
    projects: projectGrant.shape.projects,
    kinds: z.array(z.string().refine(isRunnerKind)).min(1),
    expires_at: z.string().datetime(),
  })
  .strict();

function configuredOperator(env: Env, cfg = oauth(env)) {
  if (!cfg || !("mode" in cfg) || !env.MCP_ACCESS_OPERATOR) return null;
  try {
    const operator = accessOperator.parse(JSON.parse(env.MCP_ACCESS_OPERATOR));
    if (Date.parse(operator.expires_at) <= Date.now()) return null;
    const subject = cfg.subjects.find(({ sub }) => sub === operator.sub);
    const projects = operator.projects.filter((project) => subject?.projects.includes(project));
    return projects.length ? { ...operator, projects } : null;
  } catch {
    return null;
  }
}

const accessConsole = z
  .object({
    sub: z.string().email(),
    console_tools: projectGrant.shape.console_tools.unwrap().min(1),
  })
  .strict();

function accessConsoleTools(env: Env, sub: string): string[] {
  if (!env.MCP_ACCESS_CONSOLE) return [];
  try {
    const grant = accessConsole.parse(JSON.parse(env.MCP_ACCESS_CONSOLE));
    return grant.sub === sub ? grant.console_tools : [];
  } catch {
    return [];
  }
}

// Only an authenticated MCP principal may use a configured start grant.
export function mcpStartGrants(env: Env): ExternalGrant[] {
  const existing = configuredGrants(env.EXTERNAL_START_CLIENTS);
  const operator = configuredOperator(env);
  // Reserve this identity for the Access operator.
  const isolated = existing.filter(({ id }) => id !== mcpOperatorId);
  if (!operator || existing.some(({ id }) => id === mcpOperatorId)) return isolated;
  const { sub: _, ...grant } = operator;
  return [...isolated, { ...grant, id: mcpOperatorId }];
}

function accessRights(env: Env, cfg: Config, owner: (typeof cfg.subjects)[number]) {
  const { sub, ...base } = owner;
  const granted = "mode" in cfg ? accessConsoleTools(env, sub) : [];
  const rights = granted.length
    ? { ...base, console_tools: [...new Set([...(base.console_tools ?? []), ...granted])] }
    : base;
  const operator = configuredOperator(env, cfg);
  const hasCollision = configuredGrants(env.EXTERNAL_START_CLIENTS).some(
    ({ id }) => id === mcpOperatorId,
  );
  if (!operator || operator.sub !== sub || hasCollision) return rights;
  return {
    ...rights,
    start_client_id: mcpOperatorId,
    run_permissions: runPermission.options,
    existing_task_start_projects: operator.projects,
    task_write_projects: operator.projects,
    review_read_projects: operator.projects,
  };
}

const metadataPath = "/.well-known/oauth-protected-resource/mcp";
export { metadataPath as mcpResourceMetadataPath };

export function mcpOAuthMetadata(request: Request, env: Env): Response {
  const cfg = oauth(env);
  if (!cfg || "mode" in cfg || new URL(request.url).origin !== new URL(cfg.resource).origin)
    return new Response(null, { status: 404 });
  return Response.json(
    {
      resource: cfg.resource,
      authorization_servers: [cfg.issuer],
      bearer_methods_supported: ["header"],
      // Project scopes are provisioned privately; public discovery must not list project IDs.
      scopes_supported: [
        readScope,
        "quartetto:console",
        startScope,
        taskWriteScope,
        existingTaskScope,
        reviewReadScope,
        ...runPermission.options.map((op) => `quartetto:run:${op}`),
      ],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export function mcpOAuthChallenge(request: Request, env: Env): Response {
  const cfg = oauth(env);
  if (!cfg || request.url !== cfg.resource) return new Response(null, { status: 404 });
  if ("mode" in cfg) return new Response(null, { status: 401 });
  const meta = new URL(metadataPath, cfg.resource);
  return new Response(null, {
    status: 401,
    headers: {
      "WWW-Authenticate": `Bearer resource_metadata="${meta.href}", scope="${readScope}"`,
      "Cache-Control": "no-store",
    },
  });
}

let keys: { url: string; resolve: ReturnType<typeof createRemoteJWKSet> } | undefined;
function remoteKeys(url: string) {
  if (keys?.url !== url)
    keys = {
      url,
      resolve: createRemoteJWKSet(new URL(url), {
        timeoutDuration: 3000,
        cacheMaxAge: 300_000,
        cooldownDuration: 30_000,
      }),
    };
  return keys.resolve;
}

async function principalId(issuer: string, sub: string) {
  return `oauth:${await sha256Hex(JSON.stringify([issuer, sub]))}`;
}

function subjectKey(cfg: Config, sub: string) {
  return principalId(cfg.issuer, "mode" in cfg ? JSON.stringify([cfg.audience, sub]) : sub);
}

export async function mcpOAuthOwners(env: Env): Promise<McpPrincipal[]> {
  const cfg = oauth(env);
  if (!cfg) return [];
  return Promise.all(
    cfg.subjects.map(async (owner) => ({
      ...accessRights(env, cfg, owner),
      id: await subjectKey(cfg, owner.sub),
    })),
  );
}

async function verifyAccessIdentity(
  request: Request,
  cfg: { issuer: string; audience: string },
): Promise<{ email: string; expiresAt: number } | null> {
  // Access exchanges an opaque OAuth token for a signed user assertion at the edge.
  // Never accept an unsigned identity header, a service token, or a different app's assertion.
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!assertion || assertion.length > 8192) {
    console.info("mcp_access_denied", assertion ? "assertion_size" : "no_assertion");
    return null;
  }
  try {
    const { payload } = await jwtVerify(
      assertion,
      remoteKeys(new URL("/cdn-cgi/access/certs", cfg.issuer).href),
      {
        issuer: cfg.issuer,
        audience: cfg.audience,
        algorithms: ["RS256"],
        requiredClaims: ["iss", "aud", "sub", "exp", "iat"],
        // Access can preserve the assertion's issuance time across a Managed OAuth grant.
        // Its signed expiration, not the separate issuer mode's age cap, governs validity.
        clockTolerance: 5,
      },
    );
    if (
      payload.type !== "app" ||
      typeof payload.sub !== "string" ||
      !payload.sub ||
      typeof payload.iat !== "number" ||
      payload.iat * 1000 > Date.now() + 5000 ||
      !payload.exp ||
      payload.exp * 1000 <= Date.now()
    ) {
      console.info("mcp_access_denied", "identity_claim");
      return null;
    }
    return typeof payload.email === "string"
      ? { email: payload.email, expiresAt: payload.exp * 1000 }
      : null;
  } catch (error) {
    const code = error instanceof errors.JOSEError ? error.code : "unknown";
    const claim =
      error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired
        ? error.claim
        : null;
    console.info(
      "mcp_access_denied",
      code,
      claim === "iat" || claim === "exp" ? claim : "verification",
    );
    return null;
  }
}

export async function verifyAccessEmail(
  request: Request,
  cfg: { issuer: string; audience: string },
) {
  return (await verifyAccessIdentity(request, cfg))?.email ?? null;
}

export async function mcpOAuthVerify(request: Request, env: Env): Promise<McpPrincipal | null> {
  const cfg = oauth(env);
  if (!cfg || request.url !== cfg.resource) return null;
  if ("mode" in cfg) {
    const identity = await verifyAccessIdentity(request, cfg);
    if (!identity) return null;
    const owner = cfg.subjects.find((entry) => entry.sub === identity.email);
    if (!owner) {
      console.info("mcp_access_denied", "subject_not_allowed");
      return null;
    }
    const rights = accessRights(env, cfg, owner);
    return {
      ...rights,
      run_client_id: rights.start_client_id,
      operationExpiresAt: identity.expiresAt,
      id: await subjectKey(cfg, owner.sub),
    };
  }
  const token = request.headers
    .get("Authorization")
    ?.match(/^Bearer ([a-zA-Z0-9_.-]{1,8192})$/i)?.[1];
  if (!token) return null;
  try {
    const { payload: claims } = await jwtVerify(token, remoteKeys(cfg.jwks_uri), {
      issuer: cfg.issuer,
      audience: cfg.resource,
      algorithms: ["RS256", "ES256"],
      requiredClaims: ["iss", "aud", "sub", "exp", "iat"],
      clockTolerance: 5,
      maxTokenAge: "1h",
    });
    const owner = cfg.subjects.find((entry) => entry.sub === claims.sub);
    if (
      !owner ||
      typeof claims.scope !== "string" ||
      !claims.exp ||
      !claims.iat ||
      claims.exp * 1000 <= Date.now()
    )
      return null;
    const scopes = new Set(claims.scope.split(" "));
    const projects = owner.projects.filter((project) => scopes.has(projectScope(project)));
    if (!scopes.has(readScope) || !projects.length) return null;
    const run_permissions = owner.run_permissions?.filter((op) =>
      scopes.has(`quartetto:run:${op}`),
    );
    return {
      id: await principalId(cfg.issuer, owner.sub),
      wake_webhook: owner.wake_webhook,
      console_tools: scopes.has("quartetto:console") ? owner.console_tools : undefined,
      ...(owner.start_client_id && run_permissions?.length
        ? { run_client_id: owner.start_client_id, run_permissions }
        : {}),
      projects,
      ...(scopes.has(startScope) && owner.start_client_id
        ? { start_client_id: owner.start_client_id }
        : {}),
      ...(scopes.has(existingTaskScope) && owner.existing_task_start_projects
        ? {
            existing_task_start_projects: owner.existing_task_start_projects.filter((project) =>
              projects.includes(project),
            ),
          }
        : {}),
      ...(scopes.has(taskWriteScope) && owner.task_write_projects
        ? {
            task_write_projects: owner.task_write_projects.filter((project) =>
              projects.includes(project),
            ),
          }
        : {}),
      ...(scopes.has(reviewReadScope) && owner.review_read_projects
        ? {
            review_read_projects: owner.review_read_projects.filter((project) =>
              projects.includes(project),
            ),
          }
        : {}),
      tokenExpiresAt: Math.min(claims.exp, claims.iat + 3600) * 1000,
    };
  } catch {
    return null;
  }
}

const client = z
  .object({
    id,
    token_sha256: z.string().regex(/^[a-f0-9]{64}$/),

    expires_at: z.string().datetime(),
  })
  .merge(projectGrant)
  .strict();
type StaticClient = z.infer<typeof client>;

function clients(raw: string | undefined): StaticClient[] {
  try {
    const parsed = z
      .array(client)
      .max(50)
      .safeParse(JSON.parse(raw ?? "[]"));
    if (!parsed.success) return [];
    const entries = parsed.data;
    if (
      new Set(entries.map((e) => e.id)).size !== entries.length ||
      new Set(entries.map((e) => e.token_sha256)).size !== entries.length
    )
      return [];
    return entries.filter((entry) => Date.parse(entry.expires_at) > Date.now());
  } catch {
    return [];
  }
}

function servicePrincipal(entry: StaticClient): McpPrincipal {
  return {
    // Reissuing the same label with a new credential must not revive the old subscriptions.
    id: `bearer:${entry.id}:${entry.token_sha256}`,
    projects: entry.projects,
    wake_webhook: entry.wake_webhook,
    console_tools: entry.console_tools,
    existing_task_start_projects: entry.existing_task_start_projects?.filter((project) =>
      entry.projects.includes(project),
    ),
    start_client_id: entry.start_client_id,
    run_client_id: entry.start_client_id,
    run_permissions: entry.run_permissions,
    task_write_projects: entry.task_write_projects?.filter((project) =>
      entry.projects.includes(project),
    ),
    review_read_projects: entry.review_read_projects?.filter((project) =>
      entry.projects.includes(project),
    ),
    tokenExpiresAt: Date.parse(entry.expires_at),
  };
}

export async function authenticateMcpBearer(
  env: Env,
  header: string | null,
): Promise<McpPrincipal | null> {
  const token = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) return null;
  const digest = await sha256Hex(token);
  let result: StaticClient | null = null;
  for (const entry of clients(env.MCP_EVENTS_CLIENTS)) {
    if (equalHex(digest, entry.token_sha256)) result = entry;
  }
  return result ? servicePrincipal(result) : null;
}

export async function mcpOwners(env: Env): Promise<McpPrincipal[]> {
  if (env.MCP_ENABLED !== "1") return [];
  return env.MCP_EVENTS_OAUTH
    ? mcpOAuthOwners(env)
    : clients(env.MCP_EVENTS_CLIENTS).map(servicePrincipal);
}
