import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { connection } from "@quartetto/connection";
import { check } from "@quartetto/connection/devices";
import { executableDirectories, findExecutable } from "@quartetto/connection/executable";
import { requireProfile } from "@quartetto/connection/profile";
import { SERVICES } from "@quartetto/connection/service";
import { AGENT_EXECUTABLES, agentDefinition } from "@quartetto/core/pure/agent-catalog";
import { CONNECTION_ROLES, tokenVariable } from "@quartetto/core/pure/connection";
import { captureGuiCommand } from "@quartetto/qt-gui-run/system";
import { type Env, adminFile, origin, paths, readAdmin, readInstance, root } from "./config.js";
import { controller, job } from "./jobs.js";
import { hubClient } from "./registry.js";
import { assignedHere } from "./services.js";
import { profileEnvironment } from "./setup.js";

type Level = "ok" | "warn" | "error";
interface Finding {
  level: Level;
  message: string;
}
function privateFile(file: string) {
  try {
    const stat = statSync(file);
    return stat.isFile() && !(stat.mode & 0o077);
  } catch {
    return false;
  }
}

/** 鍵の値を直接渡す旧来の環境変数。名前だけを示し、値は読まない */
export function legacyKeyVariables(env: Env) {
  return [
    "HUB_TOKEN",
    "QT_HUB_TOKEN",
    "RELAY_AGENT_TOKEN",
    ...CONNECTION_ROLES.map((role) => tokenVariable(role)),
  ].filter((name) => env[name]);
}

/** 診断に載せる理由から、鍵や招待コードに見える値を除く */
export function redact(message: string) {
  return message.replace(/qt[a-z]_[A-Za-z0-9]{16,}|[A-Fa-f0-9]{32,}/g, "(伏せ字)");
}

function reason(error: unknown) {
  return error instanceof Error && error.message ? redact(error.message) : "理由を取得できません";
}

function loggedIn(text: string | undefined) {
  try {
    return !!text && JSON.parse(text).loggedIn === true;
  } catch {
    return false;
  }
}

export async function claudeLogin(
  command: string,
  env: Env,
  platform = process.platform,
  capture = captureGuiCommand,
) {
  const args = ["auth", "status", "--json"];
  const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8", timeout: 10000 });
  if (result.status === 0 && loggedIn(result.stdout)) return "shell";
  // SSH では常駐先のログインキーチェーンを参照できないことがある。
  if (platform !== "darwin" || !env.HOME || !(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY))
    return null;
  const status = await capture({
    command: [command, ...args],
    workdir: env.HOME,
    env: { HOME: env.HOME, PATH: executableDirectories(env).join(delimiter) },
    timeoutMs: 10000,
  }).catch(() => undefined);
  return loggedIn(status) ? "gui" : null;
}

export async function diagnose(env: Env, offline = false) {
  const results: Finding[] = [];
  const add = (level: Level, message: string) => results.push({ level, message });
  const ok = (msg: string) => add("ok", msg);
  const warn = (msg: string) => add("warn", msg);
  const fail = (msg: string) => add("error", msg);
  const dest = paths(env);
  const home = env.HOME;
  let profile: ReturnType<typeof requireProfile>;
  try {
    profile = requireProfile(env);
  } catch (error) {
    fail(`connection.json を読み込めません (${reason(error)})。quartetto init を実行してください`);
    return results;
  }
  try {
    profileEnvironment(env);
  } catch {
    const names = legacyKeyVariables(env);
    fail(
      `環境変数 ${names.join("・") || "の接続鍵"} が connection.json の鍵より優先されます。この端末を移行するなら quartetto connection join --migrate で鍵を登録し、変数を外してください`,
    );
    return results;
  }
  const host = profile.host;
  if (!host) warn("ホスト名が未設定です。常駐させる端末ではホスト名を設定してください");
  else ok(`接続設定  ${host}  ${profile.hub_url}`);
  if (!privateFile(dest.file)) warn("connection.json の読み取り権限を所有者に限定してください");
  if (existsSync(dest.instance)) {
    try {
      const config = readInstance(env);
      ok(`配信設定  ${config.mode}`);
      if (config.mode !== "existing" || existsSync(adminFile(env))) readAdmin(env);
      if (config.mode === "create" && !config.cloudflare?.deployed?.includes("hub"))
        warn("Hub は配信前です。quartetto deploy hub を実行してください");
    } catch {
      fail("instance.json の接続先、管理鍵の有無と読み取り権限を確認してください");
    }
  }
  if (
    process.platform === "darwin" &&
    home &&
    [root, dest.dir].some((dir) =>
      ["Documents", "Desktop", "Downloads"].some((name) => dir.startsWith(`${join(home, name)}/`)),
    )
  )
    warn(
      "macOS が常駐ジョブの読み取りを制限する場合があります。~/src と ~/.config の利用を推奨します",
    );
  const roles = CONNECTION_ROLES.filter((role) => profile.token_files?.[role]);
  const fixed = roles.filter((role) => profile.token_files?.[role]?.startsWith("/"));
  if (fixed.length)
    warn(
      `${fixed.join("・")} の鍵ファイルを絶対パスで指しています。別の端末へ移すときは設定フォルダーの keys/ に置くと書き直しが要りません`,
    );
  if (roles.includes("runner") && !profile.operations)
    fail(
      "Runner の運用リポジトリがありません。quartetto init --repo owner/name を実行してください",
    );
  if (!roles.length)
    fail("端末鍵がありません。quartetto setup または quartetto connection join を実行してください");
  let client: ReturnType<typeof hubClient> | undefined;
  for (const role of roles) {
    try {
      const c = connection(role, env);
      if (!c.tokenFile || !privateFile(c.tokenFile)) {
        fail(`${role} の鍵ファイルがないか、所有者以外に読み取り権限があります`);
        continue;
      }
      const token = c.token();
      if (offline) ok(`${role} の鍵ファイル`);
      else {
        ok(
          `${role} の端末認証  ${(await check(env, role, true)).match(/\(([^)]+)\)$/)?.[1] ?? ""}`.trimEnd(),
        );
        if (role === "hub") client = hubClient(c.hubUrl, token);
      }
    } catch (error) {
      fail(
        `${role} の設定か認証に問題があります (${reason(error)})。quartetto connection check ${role} で確認してください`,
      );
    }
  }
  let conductor = false;
  const commands = new Set<string>();
  if (client && host) {
    try {
      const [hosts, agents] = await Promise.all([client.rows("hosts"), client.rows("agents")]);
      if (!hosts.get(host)?.enabled)
        fail("ホストが未登録または無効です。Hub のホスト設定を確認してください");
      else ok("Hub のホスト登録");
      conductor = assignedHere(agents.values(), host);
      if (conductor) ok("Conductor の割り当て");
      for (const agent of agents.values()) {
        const def = agentDefinition(String(agent.kind));
        if (agent.enabled && def?.executable) commands.add(def.executable);
      }
      if (roles.includes("relay")) {
        if (await client.relayConnected(host)) ok("Relay が Hub に接続しています");
        else warn("Relay が未接続です。quartetto start relay で起動できます");
      }
    } catch {
      fail("Hub のホストと担当の登録を確認できません");
    }
  }
  if (profile.operations?.repository === origin())
    ok("運用リポジトリと Git の origin が一致しています");
  else if (conductor) fail("運用リポジトリと Git の origin が一致しません");
  else if (profile.operations) warn("この作業コピーでは Conductor が有効になりません");
  if (conductor || profile.operations) {
    if (!existsSync(join(root, "plugins/quartetto-conductor/hooks/register.ts")))
      fail("pnpm build:mods を実行してください");
    if (!findExecutable("tmux", env))
      warn("tmux がないため Conductor は quartetto conductor で直接開いてください");
  }
  const executables = AGENT_EXECUTABLES.filter((cmd) => findExecutable(cmd, env));
  if (executables.length) ok(`利用できる CLI  ${executables.join(", ")}`);
  for (const cmd of commands)
    if (!executables.includes(cmd)) warn(`${cmd} がこのホストの PATH にありません`);
  const claude = findExecutable("claude", env);
  if (conductor) {
    if (!claude) fail("Conductor の実行には Claude Code が必要です");
    else {
      const login = await claudeLogin(claude, env);
      if (!login) fail("Claude Code のログイン状態を確認できません");
      else if (login === "gui") ok("Claude Code のログイン（macOS の常駐先）");
      else ok("Claude Code のログイン");
    }
  }
  for (const exe of ["git", "gh", "python3"]) {
    if (!findExecutable(exe, env) && (conductor || roles.includes("runner")))
      warn(`${exe} がありません。作業の種類によって必要です`);
  }
  for (const service of SERVICES) {
    try {
      const state = controller(job(env, process.platform, service, host ?? "")).inspect();
      if (state.external) ok(`${service} は Nix で管理されています`);
      else if (state.ready) ok(`${service} は起動済みです`);
      else if (state.registered) warn(`${service} は登録済みですが起動または接続を確認できません`);
    } catch {
      warn(`${service} の常駐設定を確認できません`);
    }
  }
  if (offline) warn("オフラインのため Hub への接続と認証は省略しています");
  return results;
}

export async function doctor(env: Env, offline: boolean) {
  const findings = await diagnose(env, offline);
  const label = { ok: "確認済み", warn: "注意", error: "要対応" };
  for (const { level, message } of findings) console.log(`[${label[level]}] ${message}`);
  if (findings.some((f) => f.level === "error")) process.exitCode = 1;
}
