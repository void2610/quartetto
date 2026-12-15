import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configPath } from "./profile.js";

export const SERVICES = ["relay", "runner", "conductor"] as const;
export type Service = (typeof SERVICES)[number];
export const NIX_JOBS = {
  relay: "org.nixos.quartetto-relay-agent",
  runner: "org.nixos.quartetto-runner",
  conductor: "org.nixos.quartetto-conductor",
} satisfies Record<Service, string>;

export function serviceName(env: NodeJS.ProcessEnv, service: Service) {
  // 鍵を更新しても同じジョブを停止できるよう、ファイルの場所だけを識別に使う
  const id = createHash("sha256")
    .update(resolve(configPath(env)))
    .digest("hex")
    .slice(0, 16);
  return `io.quartetto.${id}.${service}`;
}

export function serviceDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const home = env.HOME ?? homedir();
  if (platform === "darwin") return join(home, "Library/LaunchAgents");
  if (platform === "linux")
    return join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd/user");
  throw new Error("常駐設定には macOS または Linux が必要です");
}
