import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 語の一覧を repo に書くと同じ語が public に出るので、環境変数か repo の外のファイルから読む
const LIST_FILE = join(homedir(), ".config", "quartetto", "private-words");

function loadWords(): string[] {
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

const words = loadWords();
if (words.length === 0) {
  console.log(
    "check:private: 語の一覧が無いので飛ばす (QT_PRIVATE_WORDS か ~/.config/quartetto/private-words)",
  );
  process.exit(0);
}

// まだ git add していない新しいファイルも、コミットの前の verify で拾う (.gitignore の対象は除く)
const args = ["grep", "--untracked", "-I", "-n", "-i", "-w"];
for (const w of words) args.push("-e", w);
args.push("--", ".", ":!pnpm-lock.yaml");
let hits = "";
try {
  hits = execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
} catch (e) {
  // git grep は一致が無いと終了コード 1 を返す
  if ((e as { status?: number }).status !== 1) throw e;
}

const lines = hits.split("\n").filter((l) => l.length > 0);
if (lines.length > 0) {
  // 語そのものは出さず、場所だけを出す (CI のログも public)
  for (const l of lines) console.error(l.split(":").slice(0, 2).join(":"));
  console.error(`check:private: 個人に関わる語が ${lines.length} 行に残っている`);
  process.exit(1);
}
console.log(`check:private: ${words.length} 語とも見つからない`);
