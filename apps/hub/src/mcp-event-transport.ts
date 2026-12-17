import { equalHex, sha256Hex } from "./auth.js";

const bytes = new TextEncoder();
const trustedOrigin = "https://connectors.api.openai.com";

/** Fixed, first-party callback origin only. No subscriber-controlled host or redirect. */
export function callbackTarget(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.origin === trustedOrigin &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname !== "/"
      ? url
      : null;
  } catch {
    return null;
  }
}

function base64(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("Invalid base64");
  const decoded = atob(value);
  if (btoa(decoded).replace(/=+$/, "") !== value.replace(/=+$/, ""))
    throw new Error("Invalid base64");
  return Uint8Array.from(decoded, (c) => c.charCodeAt(0));
}

export function callbackSecret(value: string) {
  if (!value.startsWith("whsec_")) throw new Error("Invalid callback signing secret");
  const data = base64(value.slice(6));
  if (data.length < 24 || data.length > 64) throw new Error("Invalid callback signing secret");
  return data;
}

async function encryptionKey(secret: string) {
  const key = base64(secret);
  if (key.length !== 32) throw new Error("Invalid event encryption key");
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptCallbackSecret(
  secret: string,
  masterKey: string,
  subscriptionId: string,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: bytes.encode(subscriptionId) },
    await encryptionKey(masterKey),
    bytes.encode(secret),
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(cipher)));
}

export async function decryptCallbackSecret(
  value: string,
  masterKey: string,
  subscriptionId: string,
) {
  const data = base64(value);
  const decoded = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: data.slice(0, 12), additionalData: bytes.encode(subscriptionId) },
    await encryptionKey(masterKey),
    data.slice(12),
  );
  return new TextDecoder().decode(decoded);
}

export async function signedCallback(
  target: string,
  subscriptionId: string,
  secret: string,
  eventId: string,
  body: string,
  transport: typeof fetch,
  previousSecret?: string,
): Promise<Response> {
  const url = callbackTarget(target);
  if (!url) throw new Error("Callback origin not allowed");
  const at = String(Math.floor(Date.now() / 1000));
  const message = bytes.encode(`${eventId}.${at}.${body}`);
  async function signature(raw: string) {
    const key = await crypto.subtle.importKey(
      "raw",
      callbackSecret(raw),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
    return `v1,${btoa(String.fromCharCode(...mac))}`;
  }
  const signatures = await Promise.all(
    (previousSecret ? [secret, previousSecret] : [secret]).map(signature),
  );
  return transport(url.href, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": eventId,
      "webhook-timestamp": at,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": subscriptionId,
    },
    body,
  });
}

export async function verifyCallback(
  url: string,
  id: string,
  secret: string,
  transport: typeof fetch,
): Promise<"challenge_failed" | "callback_http_error" | "timeout" | null> {
  const challenge = crypto.randomUUID();
  try {
    const response = await signedCallback(
      url,
      id,
      secret,
      `verify_${crypto.randomUUID()}`,
      JSON.stringify({ type: "verification", challenge }),
      transport,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return "callback_http_error";
    }
    const reader = response.body?.getReader();
    if (!reader) return "challenge_failed";
    try {
      const decoder = new TextDecoder();
      let text = "";
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 4096) return "challenge_failed";
        text += decoder.decode(value, { stream: true });
      }
      const reply: unknown = JSON.parse(text + decoder.decode());
      if (
        !reply ||
        typeof reply !== "object" ||
        !("challenge" in reply) ||
        typeof reply.challenge !== "string"
      )
        return "challenge_failed";
      return equalHex(await sha256Hex(challenge), await sha256Hex(reply.challenge))
        ? null
        : "challenge_failed";
    } catch {
      return "challenge_failed";
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  } catch {
    return "timeout";
  }
}
