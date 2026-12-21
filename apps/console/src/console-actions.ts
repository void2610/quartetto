import { apiFetch } from "./session.js";

export async function postJson(
  path: string,
  body: unknown,
  options?: { keepalive?: boolean },
): Promise<Response> {
  const res = await apiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: options?.keepalive ?? false,
  });
  if (!res.ok) {
    const parsed = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(parsed?.error?.message || String(res.status));
  }
  return res;
}
