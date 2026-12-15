import { spawnSync } from "node:child_process";
import { loadWords, privateWordMatcher } from "./private-words.js";

const words = loadWords();
if (words.length === 0) {
  console.log(
    "check:private: 語の一覧が無いので飛ばす (QT_PRIVATE_WORDS か ~/.config/quartetto/private-words)",
  );
  process.exit(0);
}

// まだ git add していない新しいファイルも、コミットの前の verify で拾う (.gitignore の対象は除く)
// 語をコマンドラインにもエラーメッセージにも載せない。
const result = spawnSync(
  "git",
  ["grep", "--untracked", "-I", "-F", "-i", "-n", "-z", "-f", "-", "--", ".", ":!pnpm-lock.yaml"],
  { input: `${words.join("\n")}\n`, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
);
// git grep は一致が無いときに 1 を返す。
if (result.error || (result.status !== 0 && result.status !== 1)) {
  console.error("check:private: git grep による検査に失敗しました");
  process.exit(1);
}
const containsPrivateWord = privateWordMatcher(words);
const lines: string[] = [];
for (const [, file, number, content] of result.stdout.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/g)) {
  if (file && content && containsPrivateWord(content)) {
    const display = containsPrivateWord(file)
      ? "（指定語を含むパス）"
      : JSON.stringify(file).slice(1, -1);
    lines.push(`${display}:${number}`);
  }
}
if (lines.length > 0) {
  // 語そのものは出さず、場所だけを出す (CI のログも public)
  for (const line of lines) console.error(line);
  console.error(`check:private: 個人に関わる語が ${lines.length} 行に残っている`);
  process.exit(1);
}
console.log(`check:private: ${words.length} 語とも見つからない`);
