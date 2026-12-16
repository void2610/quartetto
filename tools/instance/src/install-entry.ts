import { execFileSync } from "node:child_process";
import { checkServiceManager, installDevice } from "./install-device.js";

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
  const result = await installDevice({
    env: process.env,
    hub: process.argv[2] ?? "",
    code: () => ask("Console に表示された参加コードを貼り付けてください　", true),
    chooseRoot: () => ask("作業リポジトリの親フォルダ（Enter で ~/src）　") || "~/src",
  });
  console.log(
    `${result.host} が Hub に接続しました。Console の「リソース」でタスクの実行と作業フォルダを確認できます。`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "端末を登録できませんでした");
  process.exitCode = 1;
}
