import { parseHubTokenText } from "@quartetto/core/pure/connection";
export { parseHubTokenText };

export function resolveHubTokenFile(envValue: string | null | undefined): string | null {
  const trimmed = (envValue ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** path が null なら null を返し、プロキシの注入に任せる (CM-02) */
export async function readHubToken(
  path: string | null,
  read: (path: string) => Promise<string>,
): Promise<string | null> {
  if (!path) return null;
  let text: string;
  try {
    text = await read(path);
  } catch {
    throw new Error(`QT_HUB_TOKEN_FILE (${path}) を読めませんでした`);
  }
  // 設定があるのに読めないときは注入に任せず例外にし、401 の原因を見えるようにする
  const token = parseHubTokenText(text);
  if (!token) throw new Error(`QT_HUB_TOKEN_FILE (${path}) に有効なトークンがありません`);
  return token;
}
