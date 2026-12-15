import { readFile } from "node:fs/promises";
import type { HubFetch } from "../src/caps.js";

export function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} を設定してください`);
  return value;
}

export async function connect(file: string) {
  const url = new URL(required("QT_HUB_URL"));
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  )
    throw new Error("Hub の URL は HTTPS で指定してください");
  const token = (await readFile(required(file), "utf8")).trim();
  if (!token) throw new Error("トークンが空です");
  const request: HubFetch = async (target, init) => {
    if (new URL(target).origin !== url.origin) throw new Error("Hub 以外には送れません");
    const response = await fetch(target, {
      method: init.method,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
      body: init.body,
      redirect: "error",
      signal: AbortSignal.timeout(init.timeoutMs ?? 30000),
    });
    return { status: response.status, ok: response.ok, text: await response.text() };
  };
  return { url: url.origin, request };
}
