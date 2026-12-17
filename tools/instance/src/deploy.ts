import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivate } from "@quartetto/connection/profile";
import { runtimeDirectory } from "@quartetto/core/pure/connection";
import { z } from "zod";
import {
  type Env,
  type Instance,
  paths,
  readAdmin,
  readInstance,
  root,
  saveInstance,
} from "./config.js";
import {
  type Command,
  type Surface,
  appDir,
  command,
  temporary,
  withWorker,
  workerConfig,
} from "./wrangler.js";

const databases = z.array(z.object({ name: z.string(), uuid: z.string().uuid() }));

async function databaseId(run: Command, name: string) {
  const result = await run(["d1", "list", "--json"], true);
  if (result.code === 0) {
    const list = databases.safeParse(JSON.parse(result.stdout));
    if (list.success) return list.data.find((db) => db.name === name)?.uuid;
  }
  throw new Error("D1 の一覧を取得できません。Wrangler のログイン先と D1 の権限を確認してください");
}

export async function provisionDatabase(run: Command, name: string) {
  const previous = await databaseId(run, name);
  if (previous)
    throw new Error(
      "同じ名前の D1 があります。既存環境として ID を指定するか、別の名前を選んでください",
    );
  await run(["d1", "create", name, "--update-config=false"]);
  const id = await databaseId(run, name);
  if (!id)
    throw new Error(
      "作成した D1 の ID を確認できません。Cloudflare の D1 一覧で ID を確認してください",
    );
  return id;
}

export async function checkVacant(run: Command, target: Surface) {
  const result = await run(["deployments", "list", "--json"], true);
  if (result.code === 0)
    throw new Error(`同名の ${target} Worker があります。既存環境の上書きを中止しました`);
  // 存在しないという Cloudflare の応答だけを初回配信とみなす。
  if (!/\bcode"?\s*:\s*(?:10007|10090)\b/i.test(`${result.stdout}\n${result.stderr}`))
    throw new Error(`${target} Worker の有無を確認できません。アカウントと権限を確認してください`);
}

export async function uploadHub(run: Command, env: Env, config: Instance, initial: boolean) {
  const secrets = initial ? { HUB_TOKEN: readAdmin(env), START_RUNNER_HOST: config.host } : null;
  await run(["d1", "migrations", "apply", "DB", "--remote", "--force"]);
  // Updating an existing Hub must not remove settings managed in Cloudflare.
  if (!secrets) return run(["deploy", "--keep-vars"]);
  const file = join(paths(env).dir, "private", `deploy.${randomUUID()}.json`);
  await temporary(file, JSON.stringify(secrets), async (path) => {
    const result = await run(["deploy", "--secrets-file", path], true);
    if (result.code !== 0)
      throw new Error("Hub を配信できません。Workers の権限と配信履歴を確認してください");
    const urls = result.stdout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev(?=\/?(?:\s|$))/g);
    if (!urls?.includes(config.hub_url))
      throw new Error(
        "配信結果の URL と hub_url が一致しません。鍵を送信せずに Cloudflare のサブドメインを確認してください",
      );
  });
}

export function deployTargets(config: Instance, selected?: string, dry = false): Surface[] {
  const cf = config.cloudflare;
  if (!cf || config.mode === "local") throw new Error("Cloudflare の配信先がありません");
  const targets: Surface[] =
    selected === "hub" || selected === "console"
      ? [selected]
      : selected
        ? []
        : cf.access
          ? ["hub", "console"]
          : ["hub"];
  if (!targets.length) throw new Error("配信対象は hub または console です");
  if (!dry && selected === "console" && config.mode === "create" && !cf.deployed?.includes("hub"))
    throw new Error("先に Hub を配信してください");
  for (const target of targets) workerConfig(config, target, { dry: true });
  return targets;
}

export function recordDeployment(env: Env, target: Surface, head: string) {
  const runtime = runtimeDirectory({ ...env, QT_CONNECTION_FILE: paths(env).file });
  if (!runtime) throw new Error("デプロイの記録先を確認してください");
  const file = join(runtime, "deployed.json");
  const current = existsSync(file)
    ? z
        .object({ hub: z.string().optional(), console: z.string().optional() })
        .parse(JSON.parse(readFileSync(file, "utf8")))
    : {};
  writePrivate(file, JSON.stringify({ ...current, [target]: head }), true);
}

export async function deploy(env: Env, args: string[]) {
  const config = readInstance(env);
  const dry = args.includes("--dry-run");
  const names = args.filter((arg) => arg !== "--dry-run");
  if (names.length > 1) throw new Error("quartetto deploy [hub|console] [--dry-run]");
  const targets = deployTargets(config, names[0], dry);
  const cloud = config.cloudflare;
  if (!cloud) throw new Error("配信設定がありません");
  const first = (target: Surface) => config.mode === "create" && !cloud.deployed?.includes(target);
  if (targets.includes("console"))
    await command(
      appDir("console"),
      { ...env, CLOUDFLARE_API_TOKEN: undefined },
      "vite",
    )(["build"]);
  if (dry) {
    for (const target of targets)
      await withWorker(env, config, target, (run) => run(["deploy", "--dry-run"]), true);
    return;
  }
  for (const target of targets) {
    if (first(target))
      await withWorker(env, config, target, (run) => checkVacant(run, target), true);
  }
  if (first("hub") && targets.includes("hub")) readAdmin(env);
  if (!cloud.database_id && targets.includes("hub")) {
    cloud.database_id = await withWorker(
      env,
      config,
      "hub",
      (run) => provisionDatabase(run, config.name),
      true,
    );
    saveInstance(env, config, true);
  }
  for (const target of targets) {
    const initial = first(target);
    console.log(`${config.name}-${target} を配信します`);
    await withWorker(env, config, target, async (run) => {
      if (target === "console") await run(["deploy"]);
      else {
        const id = await databaseId(run, config.name);
        if (!id || id !== cloud.database_id) throw new Error("D1 の名前と ID が設定に一致しません");
        await uploadHub(run, env, config, initial);
      }
    });
    if (initial) {
      cloud.deployed = [...(cloud.deployed ?? []), target];
      saveInstance(env, config, true);
    }
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      recordDeployment(env, target, head);
    } catch {
      throw new Error(
        `${target} の配信は完了しましたが、版を記録できません。Git の作業コピーと deployed.json を確認してください`,
      );
    }
  }
  if (!cloud.access)
    console.log("Console を使う場合は init --access-team と --access-aud を設定してください。");
}
