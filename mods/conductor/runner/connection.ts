import { connection } from "@quartetto/connection";
import { connectionUrl } from "@quartetto/core/pure/connection";
import type { HubFetch } from "../src/caps.js";

export function connect(
  role: "request" | "runner" | "hub" | "relay",
  env: NodeJS.ProcessEnv = process.env,
) {
  const { token, tokenFile, host, hubUrl, operations } = connection(role, env);
  const url = connectionUrl(hubUrl);
  const request: HubFetch = async (target, init) => {
    if (new URL(target).origin !== url) throw new Error("Hub 以外には送れません");
    const response = await fetch(target, {
      method: init.method,
      headers: { ...init.headers, Authorization: `Bearer ${token()}` },
      body: init.body,
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? 30000),
    });
    return { status: response.status, ok: response.ok, text: await response.text() };
  };
  return { url, request, host, tokenFile, operations, token };
}
