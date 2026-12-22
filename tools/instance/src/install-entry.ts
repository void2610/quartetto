import { execFileSync } from "node:child_process";
import { checkServiceManager, installDevice, stopDevice } from "./install-device.js";

function ask(label: string, hidden = false) {
  process.stderr.write(label);
  const command = hidden
    ? 'trap "stty echo </dev/tty" EXIT; stty -echo </dev/tty; IFS= read -r answer </dev/tty && printf %s "$answer"'
    : 'IFS= read -r answer </dev/tty && printf %s "$answer"';
  try {
    return execFileSync("/bin/sh", ["-c", command], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error("ターミナルから実行してください");
  } finally {
    if (hidden) process.stderr.write("\n");
  }
}

try {
  checkServiceManager();
  const [hub = "", ...args] = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--stop") {
    const roles = await stopDevice(process.env, hub);
    console.log(
      roles.length
        ? `${roles.join("、")} の自動起動を解除しました。端末の設定と鍵は残ります。`
        : "この方法で起動したサービスはありません。",
    );
  } else {
    if (args.length) throw new Error("指定できるオプションは --stop です");
    const result = await installDevice({
      env: process.env,
      hub,
      code: () => ask("Console に表示された参加コードを貼り付けてください　", true),
      chooseRoot: () => ask("作業リポジトリの親フォルダ（Enter で ~/src）　") || "~/src",
    });
    console.log(
      `${result.host} が Hub に接続しました。Console の「マシンと AI」でタスクの実行と作業フォルダを確認できます。`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "端末を登録できませんでした");
  process.exitCode = 1;
}
