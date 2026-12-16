import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readProfile } from "@quartetto/connection";
import {
  configPath,
  requireProfile,
  storeProfile,
  writePrivate,
} from "@quartetto/connection/profile";
import { connectionUrl, parseHubTokenText, parseProfile } from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { githubRepository, repositoryName } from "@quartetto/core/pure/operations";
import { z } from "zod";

export const root = fileURLToPath(new URL("../../../", import.meta.url));
export type Env = NodeJS.ProcessEnv;
const access = z
  .object({
    team_domain: z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/),
    aud: z.string().regex(/^[0-9a-f]{64}$/i),
  })
  .strict();
const cloud = z
  .object({
    account_id: z.string().regex(/^[0-9a-f]{32}$/i),
    database_id: z.string().uuid().optional(),
    access: access.optional(),
    deployed: z.array(z.enum(["hub", "console"])).optional(),
  })
  .strict();
const schema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{0,46}[a-z0-9]$/),
    mode: z.enum(["local", "create", "existing"]),
    hub_url: z.string().transform(connectionUrl),
    host: z.string().refine(isSlug),
    repo_root: z.string().refine((dir) => isAbsolute(dir) && !/[\0\r\n]/.test(dir)),
    cloudflare: cloud.optional(),
    initializing: z.literal(true).optional(),
  })
  .strict();

export type Instance = z.infer<typeof schema>;

function validate(value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join(".") || "instance.json");
    throw new Error(`設定の形式を確認してください（${fields.join("、")}）`);
  }
  const config = result.data;
  const url = new URL(config.hub_url);
  const localHub =
    url.protocol === "http:" && url.hostname === "127.0.0.1" && !!url.port && !config.cloudflare;
  if (config.mode === "local" && !localHub)
    throw new Error("ローカルの Hub は http://127.0.0.1:ポート番号 に指定してください");
  // 別のプロファイルから開発用 Hub に参加するときも管理鍵を作らない。
  if (url.protocol !== "https:" && (!localHub || config.mode === "create"))
    throw new Error("公開先の Hub には HTTPS が必要です");
  if (
    config.mode === "create" &&
    (!config.cloudflare ||
      !url.hostname.startsWith(`${config.name}-hub.`) ||
      !/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname) ||
      url.port)
  )
    throw new Error("Worker 名と Hub のサブドメインが一致しません");
  if (config.mode === "existing" && config.cloudflare && !config.cloudflare.database_id)
    throw new Error("既存の D1 を使うときは --database-id が必要です");
  return config;
}

export function paths(env: Env) {
  const file = resolve(configPath(env));
  const dir = dirname(file);
  return { file, dir, instance: join(dir, "instance.json"), admin: join(dir, "private", "admin") };
}

function load(file: string) {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(
      "instance.json を読めません。quartetto init とファイルの権限を確認してください",
    );
  }
  return validate(value);
}

export function readInstance(env: Env) {
  const config = load(paths(env).instance);
  if (config.initializing)
    throw new Error("初期設定が途中です。quartetto init をもう一度実行してください");
  const profile = requireProfile(env);
  if (profile.hub_url !== config.hub_url || profile.host !== config.host)
    throw new Error("connection.json と instance.json の接続先またはホストが一致しません");
  if (
    (env.QT_HUB_URL && connectionUrl(env.QT_HUB_URL) !== config.hub_url) ||
    (env.QT_RELAY_HOST && env.QT_RELAY_HOST !== config.host)
  )
    throw new Error("環境変数と接続設定の Hub またはホストが異なります");
  if (
    config.cloudflare &&
    env.CLOUDFLARE_ACCOUNT_ID &&
    env.CLOUDFLARE_ACCOUNT_ID !== config.cloudflare.account_id
  )
    throw new Error("CLOUDFLARE_ACCOUNT_ID が設定と異なります");
  return config;
}

export function saveInstance(env: Env, config: Instance, replace = false) {
  writePrivate(paths(env).instance, `${JSON.stringify(validate(config), null, 2)}\n`, replace);
}

export function adminFile(env: Env) {
  return env.QT_ADMIN_TOKEN_FILE || paths(env).admin;
}

export function readAdmin(env: Env) {
  const file = adminFile(env);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || (stat.mode & 0o077) !== 0)
    throw new Error(
      "管理鍵がありません。QT_ADMIN_TOKEN_FILE または private/admin と読み取り権限（0600）を確認してください",
    );
  const token = parseHubTokenText(readFileSync(file, "utf8"));
  if (!token) throw new Error("管理鍵の形式を確認してください");
  return token;
}

export function origin() {
  try {
    return githubRepository(
      execFileSync("git", ["config", "--get", "remote.origin.url"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    );
  } catch {
    return null;
  }
}

const stringOption = { type: "string" } as const;
export function init(env: Env, args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      name: stringOption,
      host: stringOption,
      repo: stringOption,
      "repo-root": stringOption,
      hub: stringOption,
      subdomain: stringOption,
      account: stringOption,
      "database-id": stringOption,
      "access-team": stringOption,
      "access-aud": stringOption,
      existing: { type: "boolean" },
    },
  });
  const dest = paths(env);
  if (dest.file === dest.instance || dest.file === dest.admin)
    throw new Error("接続設定のファイル名を変更してください");
  const old = existsSync(dest.instance) ? load(dest.instance) : undefined;
  const profile = existsSync(dest.file) ? readProfile(env) : undefined;
  const name = v.name ?? old?.name ?? "quartetto";
  if (v.hub && v.subdomain) throw new Error("--hub と --subdomain のどちらかを指定してください");
  if (v.subdomain !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(v.subdomain))
    throw new Error("workers.dev のサブドメインを指定してください");
  const hub_url = connectionUrl(
    v.hub ??
      (v.subdomain
        ? `https://${name}-hub.${v.subdomain}.workers.dev`
        : (old?.hub_url ?? profile?.hub_url ?? "http://127.0.0.1:8787")),
  );
  const host = v.host ?? old?.host ?? profile?.host ?? "desk";
  const mode = v.existing
    ? "existing"
    : (old?.mode ??
      (v["database-id"] || profile
        ? "existing"
        : hub_url.startsWith("http:")
          ? "local"
          : "create"));
  const prior = old?.cloudflare;
  const account_id =
    v.account ?? prior?.account_id ?? (mode === "local" ? undefined : env.CLOUDFLARE_ACCOUNT_ID);
  const database_id = v["database-id"] ?? prior?.database_id;
  const team = v["access-team"]?.replace(/\/$/, "");
  const team_domain = team && !team.includes(".") ? `https://${team}.cloudflareaccess.com` : team;
  const aud = v["access-aud"];
  if ((team_domain !== undefined) !== (aud !== undefined))
    throw new Error("--access-team と --access-aud は両方指定してください");
  if (!account_id && (mode === "create" || database_id || team_domain))
    throw new Error("--account に Cloudflare のアカウント ID が必要です");
  const config = validate({
    name,
    mode,
    hub_url,
    host,
    repo_root: v["repo-root"] ? resolve(v["repo-root"]) : (old?.repo_root ?? dirname(root)),
    cloudflare: account_id
      ? {
          account_id,
          database_id,
          deployed: prior?.deployed,
          access: team_domain ? { team_domain, aud } : prior?.access,
        }
      : undefined,
  });
  const repository = repositoryName(v.repo ?? profile?.operations?.repository ?? origin() ?? "");
  if (
    profile &&
    (profile.hub_url !== hub_url ||
      (profile.host && profile.host !== host) ||
      (profile.operations && profile.operations.repository !== repository))
  )
    throw new Error("別の接続設定があります。QT_CONNECTION_FILE でフォルダを分けてください");
  if (
    old &&
    (old.mode !== mode ||
      old.hub_url !== hub_url ||
      old.host !== host ||
      old.name !== name ||
      old.repo_root !== config.repo_root ||
      (prior && prior.account_id !== account_id) ||
      (prior?.database_id && prior.database_id !== database_id))
  )
    throw new Error(
      "既存のインスタンスと指定が異なります。接続先を切り替えるには QT_CONNECTION_FILE でフォルダを分けてください",
    );
  const next = parseProfile(
    JSON.stringify({
      ...profile,
      hub_url,
      host,
      operations: profile?.operations ?? { repository },
    }),
  );
  const initializing = mode !== "existing" && (!old || old.initializing);
  if (initializing && (env.QT_ADMIN_TOKEN_FILE || (!old && existsSync(dest.admin))))
    throw new Error("既存の管理鍵があります。フォルダを分けるか --existing を指定してください");
  // 初期化の中断と、運用中に紛失した管理鍵を区別する。
  if (initializing) {
    if (!old) saveInstance(env, { ...config, initializing: true });
    if (!existsSync(dest.admin)) writePrivate(dest.admin, `${randomBytes(32).toString("hex")}\n`);
    readAdmin(env);
  }
  if (!profile || !profile.host || !profile.operations) storeProfile(env, next, !!profile);
  if (!old || JSON.stringify(old) !== JSON.stringify(config))
    saveInstance(env, config, !!old || !!initializing);
  return config;
}
