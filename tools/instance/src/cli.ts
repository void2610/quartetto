import { existsSync } from "node:fs";
import { connectionCommand } from "@quartetto/connection/commands";
import { type Env, adminFile, init, paths, readAdmin, readInstance, root } from "./config.js";

const usage = `Quartetto
  ./quartetto package 保存先.tar.gz  検査したソースを履歴なしで保存
  ./quartetto audit [--history]  HEAD または手元の全履歴を検査
  ./quartetto init [--host desk] [--repo owner/name] [--repo-root ディレクトリ]
    ローカルで試す場合は http://127.0.0.1:8787 を使います。
    新しい Workers には --account ID --subdomain 名前 を指定します。
    Console を使うときは --access-team チーム名 --access-aud AUD を指定します。
    既存の Hub は --existing --hub URL、配信もする場合は --account ID --database-id UUID を指定します。
    --name で Worker 名の接頭辞を変更できます（既定は quartetto）。
  ./quartetto setup [--agents claude,codex] [--control-host ID] [--project owner/name]  端末と AI の初期登録
  ./quartetto doctor [--offline]  接続、鍵、実行環境の診断
  ./quartetto start|stop|status [relay|runner|monitor ...]  ログイン時の自動起動を管理
  ./quartetto provider add ID [--name 名前] [--base-url URL --model モデル] [--auth-env 環境変数名]
  ./quartetto provider put ID [--replace]  この端末に API キーを保存（標準入力）
  ./quartetto connection --help  端末鍵の管理
  ./quartetto guard  リポジトリへの操作を実行前に判定（標準入力）
  ./quartetto deploy [hub|console] [--dry-run]  Cloudflare に配信
  ./quartetto dev console [--port 8788]  ローカルのコンソールを開くためのログインファイルを発行
  ./quartetto dev [--migrate-only | --mcp-project ID]  ローカルの D1 と Hub。指定したプロジェクトの MCP を1時間有効にする
  ./quartetto wrangler hub|console 引数...  設定した配信先で Wrangler を実行
  設定先を分けるには QT_CONNECTION_FILE に別のディレクトリの connection.json を指定します。`;

async function connectionEnvironment(env: Env, operation?: string) {
  if (!operation || !["invite", "list", "revoke"].includes(operation)) return env;
  if (env.QT_HUB_TOKEN_FILE || env.QT_HUB_TOKEN || env.HUB_TOKEN) return env;
  const file = adminFile(env);
  if (!existsSync(paths(env).instance) || !existsSync(file)) return env;
  (await import("./setup.js")).assertProvisioned(readInstance(env));
  readAdmin(env);
  return { ...env, QT_HUB_TOKEN_FILE: file };
}

async function run([action, ...args]: string[]) {
  const env = process.env;
  if (!action || ["--help", "-h", "help"].includes(action)) return console.log(usage);
  if (action === "package" && args.length === 1 && args[0]) {
    const { auditReport, packageSource } = await import("./release-audit.js");
    const result = packageSource(root, args[0]);
    console.log(auditReport(result));
    console.log(`ツリー ${result.tree} のソースを保存しました`);
    return;
  }
  if (action === "audit" && (!args.length || (args.length === 1 && args[0] === "--history"))) {
    const { audit, auditReport } = await import("./release-audit.js");
    const result = audit(root, args.length === 1);
    console.log(auditReport(result));
    if (result.findings.length) process.exitCode = 1;
    return;
  }
  if (action === "provider") return (await import("./provider.js")).provider(env, args);
  if (action === "connection")
    return console.log(await connectionCommand(args, await connectionEnvironment(env, args[0])));
  if (action === "doctor" && (!args.length || (args.length === 1 && args[0] === "--offline")))
    return (await import("./doctor.js")).doctor(env, args.length === 1);
  if (action === "init") {
    const config = init(env, args);
    console.log(
      `${config.host} の接続先は ${config.hub_url} です。\n設定先は ${paths(env).dir} です。`,
    );
    return;
  }
  if (action === "dev" && (!args.length || (args.length === 1 && args[0] === "--migrate-only")))
    return (await import("./wrangler.js")).localHub(env, args.length === 1);
  if (action === "dev" && args[0] === "--mcp-project" && args.length === 2 && args[1])
    return (await import("./wrangler.js")).localHub(env, false, args[1]);
  if (action === "dev" && args[0] === "console")
    return (await import("./local-console.js")).localConsole(env, args.slice(1));
  if (action === "start" || action === "stop" || action === "status")
    return (await import("./services.js")).services(env, action, args);
  if (action === "setup") return (await import("./setup.js")).setup(env, args);
  if (action === "deploy") return (await import("./deploy.js")).deploy(env, args);
  const [target, ...rest] = args;
  if (action === "wrangler" && (target === "hub" || target === "console") && rest.length) {
    const { withWorker } = await import("./wrangler.js");
    return withWorker(
      env,
      readInstance(env),
      target,
      (run) => run(rest),
      rest.includes("--dry-run"),
    );
  }
  if (action === "preview-config" && target === "console") {
    const { workerConfig } = await import("./wrangler.js");
    return process.stdout.write(workerConfig(readInstance(env), "console", { preview: true }));
  }
  throw new Error(usage);
}

run(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : "処理に失敗しました");
  process.exitCode = 1;
});
