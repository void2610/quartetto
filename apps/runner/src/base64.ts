// mod の実行環境には Buffer・btoa・TextEncoder が無いため、ECMAScript の範囲だけで UTF-8 の文字列と base64 を変換する
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return bytes;
}

function utf8Text(bytes: number[]): string {
  const parts: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i] ?? 0;
    const n = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
    let cp = n === 1 ? lead : lead & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) cp = (cp << 6) | ((bytes[i + k] ?? 0) & 0x3f);
    parts.push(String.fromCodePoint(cp));
    i += n;
  }
  return parts.join("");
}

/** 文字列を UTF-8 にして base64 にする */
export function encodeBase64Utf8(text: string): string {
  const bytes = utf8Bytes(text);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const n = ((bytes[i] ?? 0) << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    parts.push(
      ALPHABET.charAt((n >> 18) & 63) +
        ALPHABET.charAt((n >> 12) & 63) +
        (b1 === undefined ? "=" : ALPHABET.charAt((n >> 6) & 63)) +
        (b2 === undefined ? "=" : ALPHABET.charAt(n & 63)),
    );
  }
  return parts.join("");
}

/** base64 (改行や空白が混ざっていてよい) を UTF-8 として文字列に戻す */
export function decodeBase64Utf8(b64: string): string {
  const bytes: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const ch of b64.replace(/[^A-Za-z0-9+/]/g, "")) {
    buf = ((buf << 6) | ALPHABET.indexOf(ch)) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buf >> bits) & 0xff);
    }
  }
  return utf8Text(bytes);
}
