import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivate } from "@quartetto/connection/profile";
import { isSlug } from "@quartetto/core/pure/ids";
import { RUNNER_KINDS } from "@quartetto/core/pure/worker-profile";
import { type Env, type Instance, paths, readAdmin, readInstance, root } from "./config.js";
import { withDistribution } from "./distribution.js";

export type Surface = "hub" | "console";
export const appDir = (app: Surface) => join(root, "apps", app);

export function templateFor(target: Surface) {
  let template = readFileSync(join(appDir(target), "wrangler.toml"), "utf8");
  function set(key: string, value: string) {
    const re = new RegExp(`^${key} = "[^"]*"`, "gm");
    if (template.match(re)?.length !== 1) throw new Error(`Wrangler の設定に ${key} が必要です`);
    template = template.replace(re, () => `${key} = ${JSON.stringify(value)}`);
  }
  return { set, render: () => template };
}

export function workerConfig(
  config: Instance,
  target: Surface,
  opts: { preview?: boolean; dry?: boolean } = {},
) {
  const cf = config.cloudflare;
  if (!cf)
    throw new Error("配信先がありません。quartetto init で Cloudflare の設定を指定してください");
  const { set, render } = templateFor(target);
  set("name", `${config.name}-${target}${opts.preview ? "-e2e" : ""}`);
  if (target === "hub") {
    if (!cf.database_id && !opts.dry)
      throw new Error("D1 の ID が未設定です。quartetto deploy hub を実行してください");
    set("database_name", config.name);
    set("database_id", cf.database_id ?? "00000000-0000-4000-8000-000000000000");
  } else {
    if (!cf.access && !opts.preview)
      throw new Error("Console の Cloudflare Access には --access-team と --access-aud が必要です");
    set("service", `${config.name}-hub`);
    if (!opts.preview && cf.access) {
      set("ACCESS_TEAM_DOMAIN", cf.access.team_domain);
      set("ACCESS_AUD", cf.access.aud);
    }
  }
  const template =
    opts.preview && target === "console"
      ? render().replace("[[services]]", "[[services]]\nremote = true")
      : render();
  return `account_id = "${cf.account_id}"\n${template}`;
}

export async function temporary<T>(path: string, body: string, run: (file: string) => Promise<T>) {
  writePrivate(path, body);
  try {
    return await run(path);
  } finally {
    rmSync(path, { force: true });
  }
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Command = (args: string[], capture?: boolean) => Promise<CommandResult>;
export const command =
  (cwd: string, env: Env, binary = "wrangler"): Command =>
  (args, capture = false) =>
    new Promise((resolve, reject) => {
      const child = spawn(join(cwd, "node_modules/.bin", binary), args, {
        cwd,
        env,
        stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.setEncoding("utf8").on("data", (data) => {
        stdout += data;
      });
      child.stderr?.setEncoding("utf8").on("data", (data) => {
        stderr += data;
      });
      const interrupt = () => child.kill("SIGINT");
      const terminate = () => child.kill("SIGTERM");
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      child.once("error", () => reject(new Error(`${binary} を起動できません`)));
      child.once("close", (code) => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
        if (code !== 0 && !capture)
          reject(new Error(`${binary} が終了しました（${code ?? "中断"}）`));
        else resolve({ code: code ?? 1, stdout, stderr });
      });
    });

export async function withWorker<T>(
  env: Env,
  config: Instance,
  target: Surface,
  run: (wrangler: Command) => Promise<T>,
  dry = false,
) {
  const dir = appDir(target);
  const file = join(dir, `wrangler.instance.${randomUUID()}.toml`);
  return temporary(file, workerConfig(config, target, { dry }), async (path) => {
    const execute = command(dir, { ...env, CLOUDFLARE_ACCOUNT_ID: config.cloudflare?.account_id });
    return run((args, capture) => {
      const uploadsHubCode =
        ["deploy", "dev"].includes(args[0] ?? "") ||
        (args[0] === "versions" && args[1] === "upload");
      if (target !== "hub" || !uploadsHubCode) return execute([...args, "--config", path], capture);
      return withDistribution(env, config, (fragment) =>
        temporary(
          join(dir, `wrangler.instance.${randomUUID()}.toml`),
          workerConfig(config, target, { dry }) + fragment,
          (conf) => execute([...args, "--config", conf], capture),
        ),
      );
    });
  });
}

export function localService(env: Env, target: Surface) {
  // Wrangler のローカルなサービス名は同一ユーザーの開発サーバー間で共有される。
  const id = createHash("sha256").update(paths(env).file).digest("hex").slice(0, 16);
  return `quartetto-${target}-local-${id}`;
}

/** One local project and the caller's own Worker runs. No Console-wide or webhook access. */
export function localMcpGrant(project: string, now = Date.now()) {
  if (!isSlug(project))
    throw new Error("--mcp-project に登録するプロジェクトの ID を指定してください");
  const token = randomBytes(32).toString("base64url");
  const token_sha256 = createHash("sha256").update(token).digest("hex");
  const projects = [project];
  const expires_at = new Date(now + 3_600_000).toISOString();
  const id = "local-mcp";
  const principal = {
    id,
    token_sha256,
    projects,
    expires_at,
    start_client_id: id,
    run_permissions: ["read", "instruct", "control", "reuse"],
    existing_task_start_projects: projects,
    task_write_projects: projects,
    review_read_projects: projects,
  };
  const grant = { id, projects, kinds: RUNNER_KINDS, expires_at };
  return {
    token,
    vars: `MCP_ENABLED=1\nMCP_EVENTS_CLIENTS='${JSON.stringify([principal])}'\nEXTERNAL_START_CLIENTS='${JSON.stringify([grant])}'\n`,
  };
}

export async function localHub(env: Env, migrateOnly = false, project?: string) {
  const config = readInstance(env);
  if (config.mode !== "local")
    throw new Error(
      "dev はローカル専用です。QT_CONNECTION_FILE を別のディレクトリに指定してください",
    );
  const mcp = project === undefined ? undefined : localMcpGrant(project);
  const dir = paths(env).dir;
  const persist = ["--persist-to", join(dir, "dev-state")];
  const run = command(appDir("hub"), {
    ...env,
    CLOUDFLARE_API_TOKEN: undefined,
    CLOUDFLARE_ACCOUNT_ID: undefined,
  });
  await run(["d1", "migrations", "apply", "quartetto", "--local", "--force", ...persist]);
  if (migrateOnly) return;
  const vars = `HUB_TOKEN=${readAdmin(env)}\nSTART_RUNNER_HOST=${config.host}\n`;
  const file = join(dir, "private", `dev.${randomUUID()}.env`);
  const port = new URL(config.hub_url).port;
  const serve = () =>
    withDistribution(env, config, (fragment) =>
      temporary(
        join(appDir("hub"), `wrangler.instance.${randomUUID()}.toml`),
        templateFor("hub").render() + fragment,
        (conf) =>
          temporary(file, vars + (mcp?.vars ?? ""), (path) =>
            run([
              "dev",
              "--config",
              conf,
              "--local",
              "--name",
              localService(env, "hub"),
              "--ip",
              "127.0.0.1",
              "--port",
              port,
              "--env-file",
              path,
              ...persist,
            ]),
          ),
      ),
    );
  if (!mcp) return serve();
  return temporary(join(dir, "private", `mcp-${randomUUID()}.token`), mcp.token, async (path) => {
    console.log(
      `ローカル MCP  ${config.hub_url}/mcp  対象 ${project}  Bearer 鍵（1時間有効） ${path}`,
    );
    return serve();
  });
}
