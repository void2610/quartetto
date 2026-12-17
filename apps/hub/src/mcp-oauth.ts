import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { sha256Hex } from "./auth.js";
import type { Env } from "./env.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/);
const projectGrant = z.object({
  projects: z.array(id).min(1).max(50),
  start_client_id: id.optional(),
});
const subjects = z
  .array(projectGrant.extend({ sub: z.string().min(1).max(255) }).strict())
  .min(1)
  .max(50);
const httpsUrl = z
  .string()
  .max(1024)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !url.search &&
        url.href === value
      );
    } catch {
      return false;
    }
  });
const bareHttpsOrigin = z
  .string()
  .max(1024)
  .refine((value) => {
    try {
      const issuer = new URL(value);
      return issuer.protocol === "https:" && issuer.origin === value;
    } catch {
      return false;
    }
  });
const base = z.object({ resource: httpsUrl, subjects });
const config = z.union([
  base.extend({ issuer: httpsUrl, jwks_uri: httpsUrl }).strict(),
  base.extend({ mode: z.literal("bound_staging"), issuer: bareHttpsOrigin }).strict(),
]);
const verifiedGrant = z
  .object({
    audience: z.string(),
    userId: z.string().regex(/^[1-9][0-9]{0,15}$/),
    scope: z.array(z.string()).max(10),
    expiresAt: z.number().int().positive(),
  })
  .strict();
type Config = z.infer<typeof config>;

export type McpPrincipal = z.infer<typeof projectGrant> & { id: string; tokenExpiresAt?: number };

const readScope = "quartetto:read";
const startScope = "quartetto:start";
const projectScope = (project: string) => `quartetto:project:${project}`;

function oauth(env: Env): Config | undefined {
  if (!env.MCP_EVENTS_OAUTH || env.MCP_EVENTS_CLIENTS) return;
  try {
    const value = config.parse(JSON.parse(env.MCP_EVENTS_OAUTH));
    if (
      new URL(value.resource).pathname !== "/mcp" ||
      ("jwks_uri" in value && new URL(value.issuer).origin !== new URL(value.jwks_uri).origin) ||
      ("mode" in value &&
        (!env.MCP_OAUTH_AUTHORITY ||
          value.subjects.length > 5 ||
          value.subjects.some(
            (owner) =>
              !/^[1-9][0-9]{0,15}$/.test(owner.sub) ||
              owner.start_client_id ||
              owner.projects.length !== 1 ||
              owner.projects[0] !== "oauth-sandbox",
          ))) ||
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
  if (
    !cfg ||
    !env.MCP_EVENTS_ENCRYPTION_KEY ||
    new URL(request.url).origin !== new URL(cfg.resource).origin
  )
    return new Response(null, { status: 404 });
  return Response.json(
    {
      resource: cfg.resource,
      authorization_servers: [cfg.issuer],
      bearer_methods_supported: ["header"],
      // Project scopes are provisioned privately; public discovery must not list project IDs.
      scopes_supported: "mode" in cfg ? [readScope] : [readScope, startScope],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export function mcpOAuthChallenge(request: Request, env: Env): Response {
  const cfg = oauth(env);
  if (!cfg || request.url !== cfg.resource) return new Response(null, { status: 404 });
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

export async function mcpOAuthOwners(env: Env): Promise<McpPrincipal[]> {
  const cfg = oauth(env);
  if (!cfg) return [];
  if ("mode" in cfg) {
    const caller = env.MCP_OAUTH_AUTHORITY;
    if (!caller) return [];
    const checked = await Promise.all(
      cfg.subjects.map(async ({ sub, ...owner }) =>
        (await caller.allowsUser(cfg.resource, sub))
          ? { ...owner, id: await principalId(cfg.issuer, sub) }
          : null,
      ),
    );
    return checked.filter((owner) => owner !== null);
  }
  return Promise.all(
    cfg.subjects.map(async ({ sub, ...owner }) => ({
      ...owner,
      id: await principalId(cfg.issuer, sub),
    })),
  );
}

export async function mcpOAuthVerify(request: Request, env: Env): Promise<McpPrincipal | null> {
  const cfg = oauth(env);
  const token = request.headers
    .get("Authorization")
    ?.match(/^Bearer ([a-zA-Z0-9_.:%-]{1,8192})$/i)?.[1];
  if (!cfg || request.url !== cfg.resource || !token) return null;
  try {
    if ("mode" in cfg) {
      const signed = verifiedGrant.safeParse(
        await env.MCP_OAUTH_AUTHORITY?.validateToken(cfg.resource, token),
      );
      if (!signed.success) return null;
      const grant = signed.data;
      if (
        grant.audience !== cfg.resource ||
        grant.expiresAt * 1000 <= Date.now() ||
        !grant.scope.includes(readScope) ||
        !grant.scope.includes(projectScope("oauth-sandbox")) ||
        grant.scope.some(
          (scope) => ![readScope, projectScope("oauth-sandbox"), "offline_access"].includes(scope),
        ) ||
        !cfg.subjects.some((owner) => owner.sub === grant.userId)
      )
        return null;
      return {
        id: await principalId(cfg.issuer, grant.userId),
        projects: ["oauth-sandbox"],
        tokenExpiresAt: grant.expiresAt * 1000,
      };
    }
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
    return {
      id: await principalId(cfg.issuer, owner.sub),
      projects,
      ...(scopes.has(startScope) && owner.start_client_id
        ? { start_client_id: owner.start_client_id }
        : {}),
      tokenExpiresAt: Math.min(claims.exp, claims.iat + 3600) * 1000,
    };
  } catch {
    return null;
  }
}
