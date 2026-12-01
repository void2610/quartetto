// デプロイが通った後に、出した版 (作業コピーの HEAD) を手元の記録に書く。
// Conductor の通知の「未デプロイ」はこの記録と origin/main を比べるので、誰がデプロイしても記録が残るようにする
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const target = process.argv[2];
if (target !== "hub" && target !== "console") {
  console.error("usage: node tools/record-deployed/record.mjs <hub|console>");
  process.exit(2);
}
const file = join(homedir(), ".local", "share", "quartetto", "deployed.json");
const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
let current = {};
try {
  current = JSON.parse(readFileSync(file, "utf8"));
} catch {
  // 記録がまだ無ければ空から始める
}
current[target] = head;
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, JSON.stringify(current));
console.log(`recorded ${target} = ${head}`);
