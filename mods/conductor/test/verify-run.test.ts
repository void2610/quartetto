import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkG11 } from "../src/guards.js";
import {
  EXIT_LOCKED,
  EXIT_TIMEOUT,
  MIN_AVAILABLE_MB,
  availableMbFromVmStat,
  buildVerifyScript,
  runGuardedVerify,
} from "../src/verify-run.js";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "qt-verify-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function runScript(script: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn("/bin/sh", ["-c", script]);
    let stderr = "";
    p.stderr.on("data", (c) => {
      stderr += c;
    });
    p.on("close", (code) => resolve({ code, stderr }));
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// verify の代わりに、孫まで sleep を残すコマンド。孫の pid をファイルへ書く
function leaky(dir: string): string[] {
  const pidFile = join(dir, "grandchild.pid");
  return ["sh", "-c", `sleep 300 & echo $! > ${pidFile}; sleep 300`];
}

describe("availableMbFromVmStat", () => {
  const sample = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              1000.
Pages active:                            9999.
Pages inactive:                          2000.
Pages speculative:                        500.
Pages purgeable:                          100.
`;
  it("free + inactive + speculative + purgeable をMBにする", () => {
    expect(availableMbFromVmStat(sample)).toBe(Math.floor((3600 * 16384) / 1024 / 1024));
  });
  it("読めなければ null", () => {
    expect(availableMbFromVmStat("garbage")).toBeNull();
  });
});

describe("runGuardedVerify のメモリ確認", () => {
  const vm = (pages: number) => ({
    exitCode: 0,
    stdout: `Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: ${pages}.\n`,
    stderr: "",
  });
  it("空きが足りなければ verify を走らせず理由つきで断る", async () => {
    const calls: string[][] = [];
    const run = (async (argv: string[]) => {
      calls.push(argv);
      return vm(100);
    }) as never;
    const r = await runGuardedVerify(run);
    expect(r.ok).toBe(false);
    expect(r.refusal).toContain("メモリ不足で verify を走らせません");
    expect(calls).toEqual([["vm_stat"]]);
  });
  it("足りていれば verify を走らせる", async () => {
    const pages = Math.ceil((MIN_AVAILABLE_MB * 1024 * 1024) / 16384) + 10;
    const run = (async (argv: string[]) =>
      argv[0] === "vm_stat" ? vm(pages) : { exitCode: 0, stdout: "ok", stderr: "" }) as never;
    expect((await runGuardedVerify(run)).ok).toBe(true);
  });
  it("G-11 は断りの理由をそのまま deny に使う", async () => {
    const d = await checkG11(
      { tool: "Bash", input: { command: "git push origin main" } },
      {
        runVerify: async () => ({ ok: false, stage: "実行中", tail: "", refusal: "実行中です" }),
      },
    );
    expect(d).toEqual({ action: "deny", reason: "実行中です (G-11)" });
  });
});

describe("verify のロックとプロセスグループ", () => {
  it("同時に走らせると、2つ目は理由つきで断られ、1つ目は影響を受けない", async () => {
    const dir = tmp();
    const lockDir = join(dir, "lock");
    const first = runScript(
      buildVerifyScript({ command: ["sleep", "2"], lockDir, timeoutSec: 30 }),
    );
    await sleep(500);
    const second = await runScript(
      buildVerifyScript({ command: ["true"], lockDir, timeoutSec: 30 }),
    );
    expect(second.code).toBe(EXIT_LOCKED);
    expect(second.stderr).toContain("別の pnpm verify が実行中です");
    expect((await first).code).toBe(0);
    // 終わったらロックは消え、次が走れる
    expect((await runScript(buildVerifyScript({ command: ["true"], lockDir }))).code).toBe(0);
  }, 20_000);

  it("時間切れでは孫の子プロセスまで止め、ロックも消す", async () => {
    const dir = tmp();
    const lockDir = join(dir, "lock");
    const r = await runScript(buildVerifyScript({ command: leaky(dir), lockDir, timeoutSec: 2 }));
    expect(r.code).toBe(EXIT_TIMEOUT);
    const grandchild = Number(readFileSync(join(dir, "grandchild.pid"), "utf8").trim());
    await sleep(300);
    expect(alive(grandchild)).toBe(false);
    expect(() => readFileSync(join(lockDir, "pid"))).toThrow();
  }, 20_000);

  it("中断 (SIGTERM) でも子プロセスまで止める", async () => {
    const dir = tmp();
    const lockDir = join(dir, "lock");
    const p = spawn("/bin/sh", ["-c", buildVerifyScript({ command: leaky(dir), lockDir })]);
    const closed = new Promise<void>((resolve) => p.on("close", () => resolve()));
    await sleep(1000);
    const grandchild = Number(readFileSync(join(dir, "grandchild.pid"), "utf8").trim());
    expect(alive(grandchild)).toBe(true);
    p.kill("SIGTERM");
    await closed;
    await sleep(300);
    expect(alive(grandchild)).toBe(false);
  }, 20_000);

  it("持ち主が SIGKILL で消えて残ったグループは、次に取る人が止める", async () => {
    const dir = tmp();
    const lockDir = join(dir, "lock");
    const p = spawn("/bin/sh", ["-c", buildVerifyScript({ command: leaky(dir), lockDir })]);
    await sleep(1000);
    const grandchild = Number(readFileSync(join(dir, "grandchild.pid"), "utf8").trim());
    p.kill("SIGKILL");
    await sleep(300);
    expect(alive(grandchild)).toBe(true);
    const next = await runScript(buildVerifyScript({ command: ["true"], lockDir }));
    expect(next.code).toBe(0);
    await sleep(300);
    expect(alive(grandchild)).toBe(false);
  }, 20_000);

  it("verify の終了コードをそのまま返す", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "x"), "");
    const r = await runScript(
      buildVerifyScript({ command: ["sh", "-c", "exit 3"], lockDir: join(dir, "lock") }),
    );
    expect(r.code).toBe(3);
  });
});
