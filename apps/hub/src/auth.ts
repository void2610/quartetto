// Bearer トークン認証 (H-03)。比較は定数時間 (両者の SHA-256 を比較)。
import { ApiError } from "./errors.js";

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function verifyBearer(header: string | undefined, expected: string): Promise<boolean> {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = header.slice("Bearer ".length);
  const [a, b] = await Promise.all([sha256Hex(presented), sha256Hex(expected)]);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function requireAuth(
  header: string | undefined,
  expected: string | undefined,
): Promise<void> {
  if (!expected) throw new ApiError("internal", "HUB_TOKEN is not configured");
  if (!(await verifyBearer(header, expected))) {
    throw new ApiError("unauthorized", "invalid or missing bearer token");
  }
}
