import { existsSync, readFileSync } from "node:fs";
import {
  type ConnectionRole,
  connectionKeyState,
  connectionUrl,
  tokenVariable,
} from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { connection, readProfile, requireHost } from "./files.js";
import { HubNotPublished, hubFetch } from "./hub-fetch.js";
import {
  type InstallMode,
  configPath,
  installKey,
  keyDestination,
  requireProfile,
  roleOf,
  storeProfile,
  writePrivate,
} from "./profile.js";

type Env = NodeJS.ProcessEnv;
type Json = Record<string, unknown>;
function invalid(): never {
  throw new Error("Hub の応答または招待ファイルの形式が不正です");
}
function object(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Json;
}
function keyId(id: unknown) {
  if (typeof id !== "string" || !/^dev_[0-9a-f]{16}$/.test(id)) throw new Error("鍵 ID が不正です");
  return id;
}
function identity(value: Json) {
  const { device, role } = value;
  if (typeof device !== "string" || !isSlug(device) || typeof role !== "string") invalid();
  return { device, role: roleOf(role), id: keyId(value.id) };
}
function ticket(value: Json) {
  const { invitation, invitation_expires_at: expires } = value;
  if (
    typeof invitation !== "string" ||
    !/^qti_[a-f0-9]{64}$/.test(invitation) ||
    typeof expires !== "string" ||
    !Number.isFinite(Date.parse(expires))
  )
    invalid();
  return { ...identity(value), invitation, invitation_expires_at: new Date(expires).toISOString() };
}

async function api(hub: string, token: string, path: string, data?: Json) {
  const url = `${connectionUrl(hub)}/v1/connections/${path}`;
  const res = await hubFetch(url, {
    method: data ? "POST" : "GET",
    redirect: "error",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  }).catch((error) => {
    if (error instanceof HubNotPublished) throw error;
    throw new Error("Hub に接続できません。接続先と通信状態を確認してください");
  });
  if (!res.ok) {
    if (res.status === 401)
      throw new Error(
        path === "redeem"
          ? "招待が無効、期限切れ、または使用済みです。再発行してください"
          : "鍵が無効または失効しています",
      );
    if (res.status === 403)
      throw new Error("この操作に必要な権限がありません。鍵の管理には HUB_TOKEN が必要です");
    if (res.status === 404)
      throw new Error("Hub に指定のホスト、鍵、または接続管理 API がありません");
    if (res.status === 400)
      throw new Error(
        "用途とホスト ID を確認してください。Runner には START_RUNNER_HOST を指定します",
      );
    if (path.endsWith("/revoke"))
      throw new Error("失効または Relay の切断を確認できません。再試行してください");
    throw new Error(`Hub がエラーを返しました (HTTP ${res.status})`);
  }
  return object(await res.json().catch(invalid));
}

function admin(env: Env) {
  const conf = connection("hub", env);
  const hub = connectionUrl(conf.hubUrl);
  return { hub, request: (path: string, data?: Json) => api(hub, conf.token(), path, data) };
}

export async function invite(env: Env, role: ConnectionRole, device: string, file: string) {
  if (!isSlug(device)) throw new Error("端末名は英小文字と数字、ハイフンで指定してください");
  if (existsSync(file)) throw new Error("招待の保存先に既存のファイルがあります");
  const { hub, request } = admin(env);
  const item = ticket(await request("invite", { role, device }));
  if (item.role !== role || item.device !== device) invalid();
  try {
    writePrivate(file, `${JSON.stringify({ hub_url: hub, ...item })}\n`);
  } catch (error) {
    await request(`keys/${item.id}/revoke`, {}).catch(() => undefined);
    throw error;
  }
  return `${item.id} の招待を保存しました。有効期限は ${item.invitation_expires_at} です`;
}

export async function joinDevice(env: Env, file: string, mode: InstallMode) {
  let value: Json;
  try {
    value = object(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new Error("招待ファイルを読み取れません");
  }
  return redeem(env, value, mode);
}

export async function enroll(env: Env, role: ConnectionRole, adminToken: string) {
  const profile = requireProfile(env);
  const device = requireHost(profile.host);
  keyDestination(env, profile, role, "create");
  const hub = profile.hub_url;
  const item = ticket(await api(hub, adminToken, "invite", { role, device }));
  try {
    if (item.role !== role || item.device !== device) invalid();
    return await redeem(env, { ...item, hub_url: hub }, "create");
  } catch (error) {
    // 引き換えや保存に失敗した端末から、権限だけを持つ鍵を取り残さない。
    await api(hub, adminToken, `keys/${item.id}/revoke`, {}).catch(() => {
      throw new Error(`登録に失敗しました。管理端末で ${item.id} の失効を確認してください`);
    });
    throw error;
  }
}

async function redeem(env: Env, value: Json, mode: InstallMode) {
  const { device, role, id, invitation, invitation_expires_at } = ticket(value);
  if (typeof value.hub_url !== "string") invalid();
  const hub_url = connectionUrl(value.hub_url);
  const profile = existsSync(configPath(env)) ? readProfile(env) : undefined;
  if (
    (profile && profile.hub_url !== hub_url) ||
    (env.QT_HUB_URL && connectionUrl(env.QT_HUB_URL) !== hub_url)
  )
    throw new Error("招待の接続先と Hub の設定が異なります");
  const bound = role === "runner" || role === "relay";
  if (bound && [profile?.host, env.QT_RELAY_HOST].some((h) => h && h !== device))
    throw new Error("招待の端末名とホスト ID が異なります");
  if (
    env[tokenVariable(role)] ||
    (role === "hub" && (env.QT_HUB_TOKEN || env.HUB_TOKEN)) ||
    (role === "relay" && env.RELAY_AGENT_TOKEN)
  )
    throw new Error("環境変数で指定された鍵が優先されます。設定を確認してください");
  if (Date.parse(invitation_expires_at) <= Date.now())
    throw new Error("招待が期限切れです。再発行してください");
  const next = { ...profile, hub_url, host: bound ? device : profile?.host };
  keyDestination(env, next, role, mode);
  const issued = await api(hub_url, invitation, "redeem", {});
  if (
    issued.role !== role ||
    issued.id !== id ||
    issued.device !== device ||
    typeof issued.token !== "string" ||
    !/^qtd_[a-f0-9]{64}$/.test(issued.token)
  )
    invalid();
  try {
    if (!profile || profile.host !== next.host) storeProfile(env, next, !!profile);
    installKey(env, role, issued.token, mode);
  } catch {
    throw new Error(
      `鍵を保存できませんでした。管理端末で ${id} を失効させ、招待を再発行してください`,
    );
  }
  return `${device} の ${role} 用の鍵を登録しました (${id})`;
}

export async function check(env: Env, role: ConnectionRole, deviceOnly = false) {
  const conf = connection(role, env);
  const self = await api(conf.hubUrl, conf.token(), "self");
  if (deviceOnly && (self.role !== role || !self.id || self.admin || self.legacy))
    throw new Error("用途に合う端末鍵が必要です");
  const legacy = self.role === "relay" && self.legacy === true;
  if (role === "runner") {
    if (requireHost(conf.host) !== self.runner_host)
      throw new Error("Runner の鍵またはホスト ID が登録先と異なります");
  } else if (self.role !== role && !(legacy && role === "hub"))
    throw new Error("指定した用途と鍵の権限が異なります");
  if (role === "relay" && requireHost(conf.host) !== self.device)
    throw new Error("Relay のホスト ID が鍵の登録先と異なります");
  const id = self.id ? keyId(self.id) : self.admin ? "管理用" : "従来の鍵";
  return `${role} の接続を確認しました (${id})`;
}

export async function list(env: Env) {
  const { items } = await admin(env).request("keys");
  if (!Array.isArray(items)) invalid();
  return (
    items
      .map((item) => {
        const value = object(item);
        const { device, role, id } = identity(value);
        const state = connectionKeyState(value);
        const created = new Date(String(value.created_at)).toISOString();
        return `${id}\t${device}\t${role}\t${state}\t${created}`;
      })
      .join("\n") || "登録された鍵はありません"
  );
}

export async function revoke(env: Env, id: string) {
  const value = await admin(env).request(`keys/${keyId(id)}/revoke`, {});
  if (value.id !== id || !value.revoked_at) invalid();
  return `${id} を失効させました`;
}
