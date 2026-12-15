import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 語の一覧を repo に書くと同じ語が public に出るので、環境変数か repo の外のファイルから読む
const LIST_FILE = join(homedir(), ".config", "quartetto", "private-words");

export function loadWords(): string[] {
  const raw =
    process.env.QT_PRIVATE_WORDS ?? (existsSync(LIST_FILE) ? readFileSync(LIST_FILE, "utf8") : "");
  return [
    ...new Set(
      raw
        .split(/[\n,]/)
        .map((w) => w.trim())
        .filter((w) => w.length > 0 && !w.startsWith("#")),
    ),
  ];
}

export function privateWordMatcher(words: readonly string[]) {
  // 短い英数字は SVG の座標やハッシュにも現れる。環境変数の区切りの _ は語に含めない。
  const short: string[] = [];
  const literals: string[] = [];
  for (const word of words) {
    if (/^[a-z0-9]{1,2}$/i.test(word)) short.push(word);
    else if (word) literals.push(word.toLowerCase());
  }
  const pattern = short.length
    ? new RegExp(`(?:^|[^a-z0-9])(?:${short.join("|")})(?![a-z0-9])`, "i")
    : null;
  return (text: string) => {
    if (pattern?.test(text)) return true;
    if (!literals.length) return false;
    const lower = text.toLowerCase();
    return literals.some((word) => lower.includes(word));
  };
}
