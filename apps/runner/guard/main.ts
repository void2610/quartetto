import { readFileSync } from "node:fs";
import { guardCommandSchema } from "@quartetto/core";
import type { GuardId } from "@quartetto/core/pure/guard-rules";
import { type ToolCallLike, checkToolCall } from "@quartetto/core/pure/guards";
import { githubRepository } from "@quartetto/core/pure/operations";
import { connect } from "../runner/connection.js";
import { localCaps } from "../runner/runtime.js";
import { runtimeGuardContext } from "../src/runtime-guards.js";
import { state } from "../src/state.js";

const help = `使い方: ./quartetto guard < operation.json
運用リポジトリのルートで操作の JSON を標準入力から渡します。
  {"type":"shell","command":"git status"}
  {"type":"write","path":"README.md","content":"本文"}
  {"type":"edit","path":"README.md","content":"置き換える文"}
  {"type":"create_pr","owner":"example","repo":"project"}
  {"type":"merge_pr","owner":"example","repo":"project","number":42}
コマンドの実行、書き込み、CI の開始は行いません。
終了コードは許可が 0、拒否が 1、入力または環境のエラーが 2 です。`;

function readCall(): ToolCallLike {
  const parsed = guardCommandSchema.safeParse(JSON.parse(readFileSync(0, "utf8")));
  if (!parsed.success)
    throw new Error("操作の形式が違います。quartetto guard --help で確認してください");
  const data = parsed.data;
  switch (data.type) {
    case "shell":
      return { tool: "Bash", input: { command: data.command } };
    case "write":
      return { tool: "Write", input: { file_path: data.path, content: data.content } };
    case "edit":
      return { tool: "Edit", input: { file_path: data.path, new_string: data.content } };
    case "create_pr":
      return {
        tool: "mcp__github__create_pull_request",
        input: { owner: data.owner, repo: data.repo },
      };
    case "merge_pr":
      return {
        tool: "mcp__github__merge_pull_request",
        input: { owner: data.owner, repo: data.repo, pullNumber: data.number },
      };
  }
}

async function main() {
  if (process.argv[2] === "--help") {
    console.log(help);
    return;
  }
  if (process.argv.length !== 2) throw new Error("操作は標準入力から渡してください");
  const call = readCall();
  const { url, request, host, operations } = connect("hub");
  if (!operations) throw new Error("運用リポジトリが設定されていません");
  state.operations = operations;
  const caps = localCaps(request, host ?? "", undefined, "guard");
  const root = process.cwd();
  const remote = async (cwd: string) => {
    const r = await caps.processRun(["git", "config", "--get", "remote.origin.url"], { cwd });
    return r.exitCode === 0 ? r.stdout.trim() : null;
  };
  const prefix = await caps.processRun(["git", "rev-parse", "--show-prefix"], { cwd: root });
  if (
    prefix.exitCode !== 0 ||
    prefix.stdout.trim() ||
    githubRepository((await remote(root)) ?? "") !== operations.repository
  )
    throw new Error("接続設定の運用リポジトリのルートで実行してください");
  const ctx = await runtimeGuardContext(caps, url, call, { root, remote, lookupOnly: true });
  let rule: GuardId | undefined;
  const result = await checkToolCall(call, ctx, (id) => {
    rule = id;
  });
  console.log(JSON.stringify({ ...result, rule }));
  if (result.action !== "allow") process.exitCode = 1;
}
main().catch((error) => {
  const reason = error instanceof SyntaxError ? "操作の JSON を読み取れません" : String(error);
  console.log(JSON.stringify({ action: "deny", reason }));
  process.exitCode = 2;
});
