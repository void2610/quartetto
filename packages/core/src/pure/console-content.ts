/** 作業記録への画像の添付。実体は Hub の D1 に置き、一覧にはメタだけを載せる */
export interface ConsoleAttachmentMeta {
  id: string;
  mime: string;
  size: number;
}

/** 添付の入力 (Console から Hub へ送る形) */
export interface ConsoleAttachmentInput {
  mime: string;
  data_base64: string;
}

/** 添付の実体 (取得の応答) */
export interface ConsoleAttachmentData extends ConsoleAttachmentMeta {
  data_base64: string;
}

/** CN-26: 伝言1件に付けられる画像の数と1枚の大きさの上限 */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

export const MAX_ATTACHMENT_BYTES = 1_572_864;

/** base64 の文字列から元のバイト数を出す (パディング込み) */
export function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/** GFM の自動リンクは空白まで URL とみなし、直後の全角の文字までリンクにするので、その境目で URL を <> で閉じる (コードの中は触らない) */
export function closeBareUrls(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/(?<!\]\(|<)https?:\/\/[!-~]+(?=[^\s!-~])/g, (url) => {
            const end = urlEnd(url);
            return `<${url.slice(0, end)}>${url.slice(end)}`;
          }),
    )
    .join("");
}

/** URL の後ろに付いた句読点と、対の無い閉じ括弧を外した長さ */
function urlEnd(url: string): number {
  let end = url.length;
  while (end > 0 && /[.,;:!?'"*]/.test(url.charAt(end - 1))) end--;
  const open = (url.match(/\(/g) ?? []).length;
  const close = (url.match(/\)/g) ?? []).length;
  if (url.charAt(end - 1) === ")" && close > open) end--;
  return end;
}

export interface TextPiece {
  kind: "text" | "url";
  text: string;
  start: number;
}

/** Markdown で描かない文の裸の URL を切り出す。URL の終わりは closeBareUrls と同じ */
export function splitBareUrls(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  let last = 0;
  for (const m of text.matchAll(/https?:\/\/[!-~]+/g)) {
    const start = m.index ?? 0;
    const url = m[0].slice(0, urlEnd(m[0]));
    if (url.length <= "https://".length) continue;
    if (start > last) pieces.push({ kind: "text", text: text.slice(last, start), start: last });
    pieces.push({ kind: "url", text: url, start });
    last = start + url.length;
  }
  if (last < text.length) pieces.push({ kind: "text", text: text.slice(last), start: last });
  return pieces;
}

/** 先頭 maxLines 行だけを返す。超えたら truncated が true (CN-14, CN-17) */
export function truncateLines(text: string, maxLines = 20): { text: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return { text, truncated: false };
  return { text: lines.slice(0, maxLines).join("\n"), truncated: true };
}
