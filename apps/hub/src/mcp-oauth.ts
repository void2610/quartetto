import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import type { Env } from "./env.js";
import { publicHttpsUrl } from "./mcp-event-transport.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
export const runPermission = z.enum(["read", "instruct", "control", "reuse"]);
const projectGrant = z.object({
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
    cfg.subjects.map(async ({ sub, ...owner }) => ({
      ...owner,
      id: await subjectKey(cfg, sub),
    })),
  );
}

export async function verifyAccessEmail(
  request: Request,
  cfg: { issuer: string; audience: string },
): Promise<string | null> {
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
    return typeof payload.email === "string" ? payload.email : null;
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

export async function mcpOAuthVerify(request: Request, env: Env): Promise<McpPrincipal | null> {
  const cfg = oauth(env);
  if (!cfg || request.url !== cfg.resource) return null;
  if ("mode" in cfg) {
    const email = await verifyAccessEmail(request, cfg);
    if (!email) return null;
    const owner = cfg.subjects.find((entry) => entry.sub === email);
    if (!owner) {
      console.info("mcp_access_denied", "subject_not_allowed");
      return null;
    }
    const { sub, ...rights } = owner;
    return {
      ...rights,
      run_client_id: owner.start_client_id,
      id: await subjectKey(cfg, sub),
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
