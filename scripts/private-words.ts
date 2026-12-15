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
