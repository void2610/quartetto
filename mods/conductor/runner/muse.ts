import { homedir } from "node:os";
import { join } from "node:path";
import { isSlug } from "@quartetto/core/pure/ids";
import type { Caps, ProcessRun } from "../src/caps.js";

// SSH のコマンドと接続先は依頼から組み立てず、指示書は標準入力でだけ渡す。
const remoteCommand =
  'export PATH="$HOME/.local/node24/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"; exec "$HOME/.local/bin/qt-muse" runner';

export function museControl(
  host: string,
  execute: ProcessRun,
  env: NodeJS.ProcessEnv = process.env,
): Caps["museControl"] {
  const control = env.QT_MUSE_CONTROL_HOST;
  const alias = env.QT_MUSE_SSH_HOST;
  if (!control && !alias) return undefined;
  if (
    !control ||
    !isSlug(control) ||
    (control === host ? !!alias : !alias || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(alias))
  )
    throw new Error("Muse の操作ホストと SSH の接続先を確認してください");
  const argv = alias
    ? [
        "/usr/bin/ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ClearAllForwardings=yes",
        alias,
        remoteCommand,
      ]
    : [join(homedir(), ".local/bin/qt-muse"), "runner"];
  return {
    host: control,
    run: (request, timeoutMs) => execute(argv, { timeoutMs, stdin: JSON.stringify(request) }),
  };
}
