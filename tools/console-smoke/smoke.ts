// デプロイ後のスモークの実行部。run.sh が立てた wrangler dev (Hub は本番に remote) へ
// 試験用の Access 鍵で読みに行き、結果を1行ずつ出す。落ちたら exit 1。
// 失敗の行は `SMOKE FAIL <名前>: <URL> -> <状態> <応答の先頭200字>` の形で、
// Conductor の mod がそのまま通知へ拾えるようにする。
import { readFileSync } from "node:fs";
import { runConsoleSmoke, smokeFailureLine } from "../../apps/console/src/smoke.ts";

const [baseUrl, jwtPath] = process.argv.slice(2);
if (!baseUrl || !jwtPath) {
  console.error("使い方: smoke.ts <baseUrl> <jwt ファイル>");
  process.exit(2);
}
const headers = { "Cf-Access-Jwt-Assertion": readFileSync(jwtPath, "utf8").trim() };
const result = await runConsoleSmoke({
  baseUrl,
  fetchFn: (url, init) => fetch(url, init),
  headers,
});
for (const check of result.checks) {
  if (check.ok) {
    console.log(
      `SMOKE OK ${check.name}: ${check.url} -> ${check.status}${check.note ? ` (${check.note})` : ""}`,
    );
  } else {
    console.log(`SMOKE FAIL ${smokeFailureLine(check)}${check.note ? ` (${check.note})` : ""}`);
  }
}
if (!result.ok) {
  console.error(`SMOKE RESULT: FAIL (${result.failures.length} 件)`);
  process.exit(1);
}
console.log("SMOKE RESULT: OK");
