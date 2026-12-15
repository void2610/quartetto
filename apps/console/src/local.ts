import { verifyAccessJwt } from "./access.js";
import { type ConsoleEnv, handleConsoleRequest } from "./index.js";

type LocalEnv = ConsoleEnv & { LOCAL_ORIGIN?: string };

function denied() {
  return new Response(
    "ローカルのコンソールは起動時に表示されたログインファイルから開いてください。",
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}

export async function localRequest(request: Request, env: LocalEnv) {
  const url = new URL(request.url);
  if (
    !/^http:\/\/qt-[0-9a-f]{24}\.localhost:\d+$/.test(url.origin) ||
    url.origin !== env.LOCAL_ORIGIN ||
    !env.ACCESS_JWKS_JSON ||
    !env.ACCESS_TEAM_DOMAIN ||
    !env.ACCESS_AUD
  )
    return denied();
  if (url.pathname === "/__local/login" && request.method === "POST") {
    if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded"))
      return denied();
    const token = new URLSearchParams(await request.text()).get("login");
    try {
      await verifyAccessJwt(token, {
        teamDomain: env.ACCESS_TEAM_DOMAIN,
        aud: env.ACCESS_AUD,
        jwks: JSON.parse(env.ACCESS_JWKS_JSON),
      });
    } catch {
      return denied();
    }
    return new Response(null, {
      status: 303,
      headers: {
        Location: "/",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `qt_local=${token}; Path=/api/; SameSite=Strict; HttpOnly`,
      },
    });
  }
  if (!url.pathname.startsWith("/api/")) return handleConsoleRequest(request, env);
  const site = request.headers.get("Sec-Fetch-Site");
  const origin = request.headers.get("Origin");
  if ((site && site !== "same-origin" && site !== "none") || (origin && origin !== url.origin))
    return denied();
  const token = request.headers.get("Cookie")?.match(/(?:^|;\s*)qt_local=([\w.-]+)(?:;|$)/)?.[1];
  if (!token) return denied();
  const headers = new Headers(request.headers);
  headers.set("Cf-Access-Jwt-Assertion", token);
  headers.delete("Cookie");
  return handleConsoleRequest(new Request(request, { headers }), env);
}

export default { fetch: localRequest };
