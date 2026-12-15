import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findExecutable } from "@quartetto/connection/executable";
import { requireProfile } from "@quartetto/connection/profile";
import { serviceName } from "@quartetto/connection/service";
import { type Env, origin, root } from "./config.js";
import { jobEnvironment } from "./jobs.js";

function program(name: string, env: Env) {
  const path = findExecutable(name, env);
  if (!path) throw new Error(`${name} を PATH に追加してください`);
  return path;
}

export function conductorCommand(env: Env, background: boolean) {
  const profile = requireProfile(env);
  if (!profile.operations || profile.operations.repository !== origin())
    throw new Error("Conductor の運用リポジトリとこの作業コピーの origin が一致しません");
  if (!profile.host || !profile.token_files?.hub)
    throw new Error("Conductor のホストと hub の端末鍵を設定してください");
  const plugin = join(root, "plugins/quartetto-conductor");
  if (!existsSync(join(plugin, "hooks/register.ts")))
    throw new Error("pnpm build:mods でプラグインを生成してください");
  if (background) program("tmux", env);
  const settings = {
    enabledPlugins: { "quartetto-conductor@synced": false, "quartetto-conductor@quartetto": false },
  };
  return {
    command: program("claude", env),
    args: ["--plugin-dir", plugin, "--name", "Conductor", "--settings", JSON.stringify(settings)],
    env: { ...env, ...jobEnvironment(env, profile.host) },
  };
}

export function foreground(env: Env) {
  const cli = conductorCommand(env, false);
  const result = spawnSync(cli.command, cli.args, { cwd: root, stdio: "inherit", env: cli.env });
  if (result.error || result.status !== 0) throw new Error("Conductor が正常に終了しませんでした");
}

export function tmux(env: Env, args: string[], interactive = false) {
  const name = serviceName(env, "conductor");
  const result = spawnSync(program("tmux", env), ["-L", name, "-f", "/dev/null", ...args], {
    cwd: root,
    stdio: interactive ? "inherit" : "ignore",
    env: { ...env, TMUX: undefined, TMUX_TMPDIR: "/tmp" },
    timeout: interactive ? undefined : 10000,
  });
  return result.status === 0;
}

export function attach(env: Env) {
  if (!tmux(env, ["attach-session", "-t", "=conductor"], true))
    throw new Error("Conductor に接続できません。quartetto status で起動状態を確認してください");
}
