import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONNECTION_ROLES,
  type ConnectionProfile,
  type ConnectionRole,
  parseHubTokenText,
  parseProfile,
  profilePath,
} from "@quartetto/core/pure/connection";
import { readProfile } from "./files.js";

export function configPath(env: NodeJS.ProcessEnv) {
  const path = profilePath(env);
  if (!path) throw new Error("接続設定の保存には HOME または QT_CONNECTION_FILE が必要です");
  return path;
}

export function roleOf(input: string | undefined) {
  const role = CONNECTION_ROLES.find((item) => item === input);
  if (!role) throw new Error("用途を hub / relay / runner / request から選んでください");
  return role;
}

export function writePrivate(path: string, text: string, replace = false) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const scratch = join(dir, `.qt-${randomUUID()}`);
  try {
    writeFileSync(scratch, text, { flag: "wx", mode: 0o600, flush: true });
    if (replace) renameSync(scratch, path);
    else linkSync(scratch, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error("保存先に既存のファイルがあります");
    throw new Error("保存先と書き込み権限を確認してください");
  } finally {
    rmSync(scratch, { force: true });
  }
}

export function storeProfile(env: NodeJS.ProcessEnv, profile: ConnectionProfile, replace = false) {
  const value = parseProfile(JSON.stringify(profile));
  writePrivate(configPath(env), `${JSON.stringify(value, null, 2)}\n`, replace);
}

export function requireProfile(env: NodeJS.ProcessEnv) {
  const profile = readProfile(env);
  if (!profile) throw new Error("先に init で接続先を設定してください");
  return profile;
}

export function setKeyFile(env: NodeJS.ProcessEnv, role: ConnectionRole, path: string) {
  const profile = requireProfile(env);
  storeProfile(env, { ...profile, token_files: { ...profile.token_files, [role]: path } }, true);
}

export type InstallMode = "create" | "replace" | "migrate";
export function keyDestination(
  env: NodeJS.ProcessEnv,
  profile: ConnectionProfile,
  role: ConnectionRole,
  mode: InstallMode,
) {
  const ref = `keys/${role}`;
  const current = profile.token_files?.[role];
  if (mode === "migrate" && (!current || current === ref))
    throw new Error("--migrate は外部管理の鍵からの移行に使います");
  if (current && current !== ref && mode !== "migrate")
    throw new Error(
      "外部管理の鍵は元の管理先で更新してください。端末鍵に移行するには join に --migrate を指定してください",
    );
  const path = join(dirname(configPath(env)), ref);
  if (
    (mode === "create" && current) ||
    (mode !== "replace" && lstatSync(path, { throwIfNoEntry: false }))
  )
    throw new Error("この用途の鍵は設定済みです。更新する場合は --replace を指定してください");
  return { ref, path };
}

export function installKey(
  env: NodeJS.ProcessEnv,
  role: ConnectionRole,
  text: string,
  mode: InstallMode = "create",
) {
  const profile = requireProfile(env);
  const token = parseHubTokenText(text);
  if (!token) throw new Error("標準入力に有効な鍵がありません");
  const { ref, path } = keyDestination(env, profile, role, mode);
  writePrivate(path, `${token}\n`, mode === "replace");
  if (profile.token_files?.[role] !== ref) setKeyFile(env, role, ref);
}
