#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseProfile } from "@quartetto/core/pure/connection";
import { installKey, requireProfile, roleOf, setKeyFile, storeProfile } from "./profile.js";

const usage = `qt-connection init <Hub URL> [ホストID]
qt-connection export
qt-connection import [ホストID] < connection.json
qt-connection link <用途> <鍵ファイル>
qt-connection put <用途> [--replace] < 鍵ファイル`;
async function main(args: string[], env: NodeJS.ProcessEnv) {
  const [op, one, two, ...extra] = args;
  if (!op || op === "--help") return usage;
  if (extra.length) throw new Error(usage);
  if (op === "init" && one) storeProfile(env, { hub_url: one, host: two });
  else if (op === "export" && !one) return JSON.stringify({ hub_url: requireProfile(env).hub_url });
  else if (op === "import" && !two) {
    const { hub_url } = parseProfile(readFileSync(0, "utf8"));
    storeProfile(env, { hub_url, host: one });
  } else if (op === "link" && two) setKeyFile(env, roleOf(one), two);
  else if (op === "put" && (!two || two === "--replace"))
    installKey(env, roleOf(one), readFileSync(0, "utf8"), two === "--replace");
  else throw new Error(usage);
  return "接続設定を保存しました";
}
main(process.argv.slice(2), process.env)
  .then((result) => console.log(result))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "接続設定を処理できませんでした");
    process.exitCode = 1;
  });
