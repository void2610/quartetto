import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** ps の出力から、このプロファイルを開いたまま残っているブラウザのプロセスを選ぶ */
export function profileProcesses(ps: string, profileDir: string): number[] {
  const flag = `--user-data-dir=${profileDir}`;
  return ps.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const args = match[2] ?? "";
    const at = args.indexOf(flag);
    // 名前が前方一致する別のプロファイルを巻き込まない
    const end = args[at + flag.length];
    return at >= 0 && (end === undefined || end === " ") ? [Number(match[1])] : [];
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** プロファイルのロックを持ったまま、残ったブラウザを止めて起動の妨げになる印を消す */
export async function stopProfileBrowser(profileDir: string): Promise<number> {
  const ps = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  const pids = profileProcesses(ps, profileDir).filter((pid) => pid !== process.pid);
  for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGTERM");
  const end = Date.now() + 5_000;
  while (Date.now() < end && pids.some(alive)) await sleep(200);
  for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"])
    rmSync(join(profileDir, name), { force: true });
  return pids.length;
}
