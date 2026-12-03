// G-11 の pnpm verify を、Mac ごとに1つだけ・メモリを見て・止めるときはプロセスグループごと走らせる
import type { ProcessRun } from "./caps.js";

export interface VerifyResult {
  ok: boolean;
  stage: string;
  tail: string;
  /** 走らせずに断ったときの理由。あれば deny の本文にそのまま使う */
  refusal?: string;
}

/** 空きメモリがこれ未満なら verify を走らせない。テストは1パッケージずつ・並列2で走り、最大で約1.8GB (12/3 に mac01 で測った) */
export const MIN_AVAILABLE_MB = 2048;
export const VERIFY_LOCK_DIR = "/tmp/qt-verify.lock";
/** processRun の上限 (600秒) より手前で自分で止め、後始末を済ませる */
export const VERIFY_TIMEOUT_SEC = 570;
export const EXIT_LOCKED = 75;
export const EXIT_TIMEOUT = 124;

/** vm_stat の出力から、すぐ使えるメモリ (free + inactive + speculative + purgeable) を MB で返す */
export function availableMbFromVmStat(output: string): number | null {
  const size = /page size of (\d+) bytes/.exec(output)?.[1];
  if (!size) return null;
  const pages = (label: string): number => {
    const m = new RegExp(`^${label}:\\s+(\\d+)\\.`, "m").exec(output);
    return m ? Number(m[1]) : 0;
  };
  const total =
    pages("Pages free") +
    pages("Pages inactive") +
    pages("Pages speculative") +
    pages("Pages purgeable");
  return Math.floor((total * Number(size)) / 1024 / 1024);
}

const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * ロックを取り、verify を新しいプロセスグループで走らせ、終わり・時間切れ・中断のどれでもグループごと止める。
 * ロックの持ち主が SIGKILL で消えて残ったグループは、次に取る人が止める
 */
export function buildVerifyScript(opts: {
  command: readonly string[];
  lockDir?: string;
  timeoutSec?: number;
}): string {
  const lock = opts.lockDir ?? VERIFY_LOCK_DIR;
  const timeout = opts.timeoutSec ?? VERIFY_TIMEOUT_SEC;
  const cmd = opts.command.map(q).join(" ");
  return `LOCK=${q(lock)}
PGID=
killgroup() {
  [ -n "$1" ] || return 0
  kill -TERM -- "-$1" 2>/dev/null
  kill -TERM "$1" 2>/dev/null
  i=0
  while [ $i -lt 10 ] && kill -0 -- "-$1" 2>/dev/null; do sleep 0.5; i=$((i+1)); done
  kill -KILL -- "-$1" 2>/dev/null
  kill -KILL "$1" 2>/dev/null
  return 0
}
acquire() {
  mkdir "$LOCK" 2>/dev/null && return 0
  holder=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then return 1; fi
  killgroup "$(cat "$LOCK/pgid" 2>/dev/null)"
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null
}
if ! acquire; then
  echo "別の pnpm verify が実行中です (pid $(cat "$LOCK/pid" 2>/dev/null))" >&2
  exit ${EXIT_LOCKED}
fi
echo $$ > "$LOCK/pid"
cleanup() {
  killgroup "$PGID"
  rm -rf "$LOCK"
}
trap 'cleanup; exit 143' TERM INT HUP
perl -e 'setpgrp(0,0); exec @ARGV' -- ${cmd} &
PGID=$!
echo "$PGID" > "$LOCK/pgid"
waited=0
while kill -0 "$PGID" 2>/dev/null; do
  if [ $waited -ge ${timeout} ]; then
    echo "pnpm verify が ${timeout} 秒で終わらず、プロセスグループごと止めました" >&2
    cleanup
    exit ${EXIT_TIMEOUT}
  fi
  sleep 1
  waited=$((waited+1))
done
wait "$PGID"
code=$?
cleanup
exit $code`;
}

export async function runGuardedVerify(run: ProcessRun, cwd?: string): Promise<VerifyResult> {
  const vm = await run(["vm_stat"]).catch(() => null);
  const available = vm && vm.exitCode === 0 ? availableMbFromVmStat(vm.stdout) : null;
  if (available !== null && available < MIN_AVAILABLE_MB) {
    return {
      ok: false,
      stage: "メモリ不足",
      tail: "",
      refusal: `メモリ不足で verify を走らせません (空き ${available}MB < ${MIN_AVAILABLE_MB}MB)。ほかの重い処理が終わってからやり直すこと`,
    };
  }
  const script = buildVerifyScript({ command: ["pnpm", "verify"] });
  const init = cwd ? { cwd, timeoutMs: 600_000 } : { timeoutMs: 600_000 };
  const result = await run(["/bin/sh", "-c", script], init);
  if (result.exitCode === EXIT_LOCKED) {
    return {
      ok: false,
      stage: "実行中",
      tail: "",
      refusal: `${result.stderr.trim()}。終わるのを待ってからやり直すこと`,
    };
  }
  const tail = (result.stderr || result.stdout).split("\n").slice(-5).join("\n");
  const ok = result.exitCode === 0;
  return { ok, stage: ok ? "" : result.exitCode === EXIT_TIMEOUT ? "時間切れ" : "verify", tail };
}
