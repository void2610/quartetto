import { AuthorizationError, OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { consentScopes, isOwner, ownerId, projectScope, readScope } from "./identity.js";

export interface AuthEnv {
  OAUTH_KV: KVNamespace;
  ISSUER: string;
  RESOURCE: string;
  OPENAI_REDIRECT_URI: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
  GITHUB_OWNER_IDS: string;
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? "",
  );
const error = (message: string, status: number) =>
  new Response(message, { status, headers: { "Cache-Control": "no-store" } });

async function boundedConsentForm(request: Request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded"))
    throw new Error("Unsupported form encoding");
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing form body");
  const decoder = new TextDecoder();
  let size = 0;
  let form = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2048) throw new Error("Consent body is too large");
      form += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return new URLSearchParams(form + decoder.decode());
}

export function createAuthServer(
  env: AuthEnv,
  outbound: typeof fetch = (request, options) => globalThis.fetch(request, options),
) {
  const issuer = new URL(env.ISSUER);
  const resource = new URL(env.RESOURCE);
  const clientRedirect = new URL(env.OPENAI_REDIRECT_URI);
  if (
    issuer.protocol !== "https:" ||
    issuer.origin !== env.ISSUER ||
    resource.protocol !== "https:" ||
    resource.href !== env.RESOURCE ||
    resource.pathname !== "/mcp" ||
    resource.search ||
    resource.hash ||
    resource.username ||
    resource.password ||
    clientRedirect.origin !== "https://chatgpt.com" ||
    clientRedirect.search ||
    clientRedirect.hash ||
    clientRedirect.username ||
    clientRedirect.password ||
    !/^\/(connector_platform_oauth_redirect|connector\/oauth\/[a-zA-Z0-9_-]+)$/.test(
      clientRedirect.pathname,
    )
  )
    throw new Error("Invalid staging OAuth configuration");
  const authorizeUrl = new URL("/authorize", issuer).href;
  const githubCallback = new URL("/github/callback", issuer).href;

  const server = new OAuthAuthorizationServer<AuthEnv>({
    issuer: env.ISSUER,
    resources: [env.RESOURCE],
    authorizeEndpoint: authorizeUrl,
    clientRegistrationEndpoint: new URL("/oauth/register", issuer).href,
    accessTokenTTL: 1800,
    refreshTokenTTL: 24 * 3600,
    clientRegistrationTTL: 7 * 24 * 3600,
    scopesSupported: [readScope, projectScope, "offline_access"],
    clientRegistrationCallback({ clientMetadata }) {
      const redirects = clientMetadata.redirect_uris;
      if (
        !Array.isArray(redirects) ||
        redirects.length !== 1 ||
        redirects[0] !== clientRedirect.href
      )
        return { code: "invalid_redirect_uri" };
      if (
        clientMetadata.software_statement !== undefined ||
        ![undefined, "none", "client_secret_post", "client_secret_basic"].includes(
          clientMetadata.token_endpoint_auth_method as never,
        )
      )
        return { code: "invalid_client_metadata" };
    },
  });

  return {
    async validateToken(audience: string, credential: string) {
      if (audience !== env.RESOURCE || credential.length > 8192) return null;
      const token = await server.validateToken(audience, credential, env);
      if (
        !token ||
        !isOwner(token.userId, env.GITHUB_OWNER_IDS) ||
        !token.scope.includes(readScope) ||
        !token.scope.includes(projectScope)
      )
        return null;
      return {
        audience: token.audience,
        userId: token.userId,
        scope: token.scope,
        expiresAt: token.expiresAt,
      };
    },
    async fetch(request: Request, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      if (url.origin !== issuer.origin || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET)
        return error("OAuth unavailable", 404);
      let callbackStep:
        | "callback-state"
        | "github-exchange"
        | "github-identity"
        | "client-grant"
        | undefined;
      try {
        const api = server.getOAuthApi(env);
        if (url.pathname === "/authorize") {
          if (request.method === "GET") {
            const authorization = await api.parseAuthRequest(request);
            if (
              authorization.resource !== env.RESOURCE ||
              authorization.redirectUri !== clientRedirect.href ||
              authorization.codeChallengeMethod !== "S256" ||
              !authorization.codeChallenge ||
              !consentScopes(authorization.scope)
            )
              return error("Authorization is not permitted", 400);
            const consent = await api.beginConsent(authorization);
            const details = await api.describeConsent(authorization);
            consent.headers.set("Content-Type", "text/html; charset=utf-8");
            consent.headers.set("Cache-Control", "no-store");
            consent.headers.set("X-Frame-Options", "DENY");
            consent.headers.set(
              "Content-Security-Policy",
              "default-src 'none'; form-action 'self' https://github.com https://chatgpt.com; frame-ancestors 'none'",
            );
            return new Response(
              `<!doctype html><meta charset="utf-8"><title>Quartetto staging access</title>
              <h1>Quartetto staging access</h1>
              <p>Allow ${escapeHtml(details.clientName)} to read tasks and subscribe to events in the isolated OAuth test project?</p>
              <p>Response goes to ${escapeHtml(clientRedirect.hostname)}. No repository access or worker starts.</p>
              <form action="/authorize" method="post"><input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
              <button name="decision" value="approve">Continue to GitHub</button>
              <button name="decision" value="deny">Decline</button></form>`,
              { headers: consent.headers },
            );
          }
          if (request.method !== "POST") return error("Method not allowed", 405);
          const form = await boundedConsentForm(request);
          const handle = form.get("handle");
          if (typeof handle !== "string" || handle.length > 128)
            return error("Invalid consent", 400);
          if (form.get("decision") !== "approve") {
            const denied = await api.denyConsent(request, handle);
            return new Response(null, { status: 303, headers: denied.headers });
          }
          const approved = await api.approveConsent(request, handle);
          const verifier = crypto.randomUUID() + crypto.randomUUID();
          const { state, headers } = await api.beginUpstream(approved.request, {
            data: { verifier },
            headers: approved.headers,
          });
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
          const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, "");
          const upstream = new URL("https://github.com/login/oauth/authorize");
          upstream.search = new URLSearchParams({
            client_id: env.GITHUB_CLIENT_ID,
            redirect_uri: githubCallback,
            state,
            code_challenge: challenge,
            code_challenge_method: "S256",
          }).toString();
          headers.set("Location", upstream.href);
          return new Response(null, { status: 303, headers });
        }
        if (url.pathname === "/github/callback") {
          if (request.method !== "GET") return error("Method not allowed", 405);
          const code = url.searchParams.get("code");
          if (!code || code.length > 256) return error("Missing GitHub authorization code", 400);
          callbackStep = "callback-state";
          const resumed = await api.finishUpstream<{ verifier: string }>(request);
          callbackStep = "github-exchange";
          const tokenRes = await outbound("https://github.com/login/oauth/access_token", {
            method: "POST",
            // Fail closed without requiring Cloudflare's newer fetch_redirect_error flag.
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
            headers: { Accept: "application/json" },
            body: new URLSearchParams({
              client_id: env.GITHUB_CLIENT_ID,
              client_secret: env.GITHUB_CLIENT_SECRET,
              code,
              redirect_uri: githubCallback,
              code_verifier: resumed.data.verifier,
            }),
          });
          if (tokenRes.status >= 300 && tokenRes.status < 400)
            return error("GitHub code exchange rejected [github-exchange-redirect].", 502);
          if (!tokenRes.ok)
            return error("GitHub code exchange failed [github-exchange-http].", 502);
          const data = await tokenRes.json<{
            access_token?: string;
            scope?: string;
            error?: string;
          }>();
          if (data.error) {
            const diagnostic = [
              "incorrect_client_credentials",
              "redirect_uri_mismatch",
              "bad_verification_code",
              "unverified_user_email",
            ].includes(data.error)
              ? data.error
              : "rejected";
            return error(`GitHub rejected the code exchange [${diagnostic}].`, 403);
          }
          // No repo or account scopes. A previously granted broad upstream credential is not accepted.
          if (!data.access_token || !/^[A-Za-z0-9_-]{1,256}$/.test(data.access_token) || data.scope)
            return error("GitHub identity authorization was not minimal", 403);
          callbackStep = "github-identity";
          const identity = await outbound("https://api.github.com/user", {
            headers: {
              Authorization: `Bearer ${data.access_token}`,
              "User-Agent": "Quartetto-Staging-OAuth",
            },
            // Fail closed without requiring Cloudflare's newer fetch_redirect_error flag.
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
          });
          if (identity.status >= 300 && identity.status < 400)
            return error("GitHub identity request rejected [github-identity-redirect].", 502);
          if (!identity.ok)
            return error("Cannot verify GitHub identity [github-identity-http].", 502);
          const user = ownerId((await identity.json<{ id?: unknown }>()).id);
          const scope = consentScopes(resumed.request.scope);
          if (!user || !scope || !isOwner(user, env.GITHUB_OWNER_IDS))
            return error("GitHub identity is not allowed", 403);
          callbackStep = "client-grant";
          const authorized = await api.completeAuthorization({
            request: resumed.request,
            userId: user,
            metadata: {},
            scope,
            props: {},
          });
          resumed.headers.set("Location", authorized.redirectTo);
          return new Response(null, { status: 302, headers: resumed.headers });
        }
        return await server.fetch(request, env, ctx);
      } catch (failure) {
        if (callbackStep) {
          let diagnosis: string = callbackStep;
          if (callbackStep === "callback-state" && failure instanceof AuthorizationError) {
            // Only constant categories reach the page or log; no exception values, callback inputs or cookies.
            if (failure.description === "Missing state parameter")
              diagnosis = "callback-state-missing";
            else if (failure.description.includes("not started in this browser"))
              diagnosis = "callback-cookie-missing";
            else if (failure.description.includes("different browser session"))
              diagnosis = "callback-cookie-mismatch";
            else if (failure.description.includes("expired or was already used"))
              diagnosis = "callback-state-expired";
          }
          if (callbackStep === "github-exchange" || callbackStep === "github-identity") {
            if (
              failure instanceof DOMException &&
              (failure.name === "TimeoutError" || failure.name === "AbortError")
            )
              diagnosis = `${callbackStep}-timeout`;
            else if (failure instanceof TypeError) diagnosis = `${callbackStep}-transport`;
            else if (failure instanceof SyntaxError) diagnosis = `${callbackStep}-format`;
          }
          console.warn("Quartetto staging OAuth callback", diagnosis);
          return error(
            `OAuth callback rejected [${diagnosis}]. Restart Connect in the same browser.`,
            400,
          );
        }
        return error(
          url.pathname === "/authorize" && request.method === "POST"
            ? "This consent page was rejected or already used. Go back to ChatGPT and connect again."
            : "OAuth request rejected",
          400,
        );
      }
    },
  };
}
