import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  accessSync,
  existsSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { connection, readProfile } from "@quartetto/connection";
import { configPath, storeProfile, writePrivate } from "@quartetto/connection/profile";
import {
  type ConnectionProfile,
  connectionUrl,
  runtimeDirectory,
} from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { repositoryName } from "@quartetto/core/pure/operations";
import { workspacePath } from "@quartetto/core/pure/workspace-path";
import type { Env } from "./config.js";
import { controller, job } from "./jobs.js";

type Programs = Record<"runner" | "relay", string>;
type Delivery = { host: string; existing: boolean; repository: string; files: Programs };
type Options = {
  env: Env;
  hub: string;
  code: () => string;
  chooseRoot: () => string;
  start?: typeof startPrograms;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const makeKey = () => `qtd_${randomBytes(32).toString("hex")}`;

export function checkRoot(value: string, home = homedir()) {
  const root = workspacePath(value);
  if (!root) throw new Error("作業フォルダは ~/ または / から始まるパスで指定してください");
  const absolute = root.startsWith("~/") ? join(home, root.slice(2)) : root;
  try {
    mkdirSync(absolute, { recursive: true, mode: 0o700 });
    opendirSync(absolute).closeSync();
    accessSync(absolute, constants.W_OK | constants.R_OK | constants.X_OK);
  } catch {
    throw new Error("作業フォルダを読み書きできません。利用できる場所を選んでください");
  }
  return root;
}

async function send(hub: string, path: string, token: string, body: unknown) {
  const res = await fetch(`${hub}/v1/connections/${path}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    if (res.status === 401)
      throw new Error(
        "参加コードまたは端末の鍵を確認してください。参加コードは発行から15分間、1回だけ使えます",
      );
    throw new Error(`Hub が端末を登録できませんでした（${res.status}）`);
  }
  return res.json();
}

async function enroll(env: Env, code: string, profile: ConnectionProfile, root: string) {
  const base = dirname(configPath(env));
  const relay = makeKey();
  const runner = makeKey();
  const files = { relay: "keys/relay", runner: "keys/runner" };
  const created: string[] = [];
  try {
    for (const [name, key] of [
      [files.relay, relay],
      [files.runner, runner],
    ] as const) {
      const file = join(base, name);
      writePrivate(file, `${key}\n`);
      created.push(file);
    }
    storeProfile(env, { ...profile, token_files: files });
    created.push(configPath(env));
  } catch (error) {
    for (const file of created.reverse()) unlinkSync(file);
    throw error;
  }
  try {
    await send(profile.hub_url, "enroll", code, {
      host: profile.host,
      platform: process.platform,
      root,
      relay_hash: hash(relay),
      runner_hash: hash(runner),
    });
  } catch (error) {
    // 応答だけを失ったときは登録した鍵を消さず、同じコマンドで続行できるようにする。
    const result = await fetch(`${profile.hub_url}/v1/connections/self`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${runner}` },
      signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (result?.ok) return;
    if (result?.status === 401) {
      for (const file of created.reverse()) unlinkSync(file);
    }
    throw error;
  }
}

function writeProgram(file: string, source: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.uid !== process.getuid?.()))
    throw new Error("端末用のプログラムの所有者と種類を確認してください");
  if (stat && readFileSync(file, "utf8") === source) return;
  writePrivate(file, source, !!stat);
}

async function startPrograms(env: Env, host: string, dir: string, roles: (keyof Programs)[]) {
  const targets = roles.map((role) => {
    const def = job(env, process.platform, role, host, dir);
    return { def, api: controller(def) };
  });
  for (const { api, def } of targets) {
    const state = api.inspect();
    if (state.external)
      throw new Error(`${def.service} はシステム側で管理されています。そちらで更新してください`);
    if (state.registered && !readFileSync(def.file, "utf8").includes(dir))
      throw new Error(`${def.service} は別の場所から起動されています`);
  }
  for (const { api } of targets) api.start();
  const end = Date.now() + 25_000;
  for (;;) {
    const pending = targets.filter(({ api }) => !api.inspect().ready);
    if (!pending.length) return;
    if (Date.now() > end) {
      const failed = pending.map(({ def }) =>
        def.mac ? def.log : `journalctl --user -u ${def.label}.service`,
      );
      throw new Error(`接続の確認が終わりません。${failed.join("、")} を確認してください`);
    }
    await delay(350);
  }
}

export async function installDevice({
  env,
  hub,
  code,
  chooseRoot,
  start = startPrograms,
}: Options) {
  if (!["darwin", "linux"].includes(process.platform))
    throw new Error("対応する環境は macOS と Linux です。Windows では WSL を使用してください");
  const url = connectionUrl(hub);
  const runtime = runtimeDirectory(env);
  if (!runtime) throw new Error("HOME を確認してください");
  const dir = join(runtime, "client");
  const profile = existsSync(configPath(env)) ? readProfile(env) : undefined;
  if (profile && (profile.hub_url !== url || !profile.host))
    throw new Error("別の接続設定があります。Hub と端末名を確認してください");
  if (env.QT_HUB_URL && connectionUrl(env.QT_HUB_URL) !== url)
    throw new Error("Hub の接続先が一致しません");
  const role = profile?.token_files?.relay ? "relay" : "runner";
  const key = profile
    ? connection(role, { HOME: env.HOME, QT_CONNECTION_FILE: configPath(env) }).token()
    : code();
  if (!profile && !/^[0-9a-f]{32}$/.test(key))
    throw new Error("参加コードの形式を確認してください");
  const delivery = (await send(url, "installer", key, {})) as Delivery;
  if (
    !isSlug(delivery.host) ||
    delivery.existing !== !!profile ||
    (profile && profile.host !== delivery.host)
  )
    throw new Error("端末名が接続設定と異なります");
  const repository = repositoryName(delivery.repository);
  if (typeof delivery.files?.relay !== "string" || typeof delivery.files?.runner !== "string")
    throw new Error("配信ファイルが不足しています");
  const roles: (keyof Programs)[] =
    !profile || existsSync(join(dir, "relay.mjs")) ? ["relay", "runner"] : ["runner"];
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) === realpathSync(homedir()))
    throw new Error("プログラムの保存先が不正です");
  for (const role of roles) writeProgram(join(dir, `${role}.mjs`), delivery.files[role]);
  if (!profile) {
    const root = checkRoot(chooseRoot(), env.HOME);
    await enroll(env, key, { host: delivery.host, hub_url: url, operations: { repository } }, root);
  } else if (!profile.operations) {
    storeProfile(env, { ...profile, operations: { repository } }, true);
  }
  await start(env, delivery.host, dir, roles);
  return { host: delivery.host, existing: !!profile };
}

export function checkServiceManager() {
  if (process.getuid?.() === 0) throw new Error("普段作業するユーザーで実行してください");
  try {
    const mac = process.platform === "darwin";
    execFileSync(
      mac ? "/bin/launchctl" : "systemctl",
      mac ? ["print", `gui/${process.getuid?.()}`] : ["--user", "show-environment"],
      { stdio: "ignore", timeout: 5000 },
    );
  } catch {
    throw new Error(
      process.platform === "darwin"
        ? "この Mac にログインした状態で実行してください"
        : "systemd のユーザーサービスが利用できません。WSL では systemd を有効にしてください",
    );
  }
}
