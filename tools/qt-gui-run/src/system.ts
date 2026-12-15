import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type GuiRunDeps, type GuiRunOptions, runGuiCommand } from "./run.js";

export function realDeps(): GuiRunDeps {
  return {
    exec: (argv) =>
      new Promise((resolve) => {
        const [bin, ...rest] = argv as [string, ...string[]];
        execFile(bin, rest, { encoding: "utf8" }, (err, stdout, stderr) => {
          const code =
            err && typeof (err as { code?: unknown }).code === "number"
              ? ((err as { code: number }).code as number)
              : err
                ? 1
                : 0;
          resolve({ exitCode: code, stdout: String(stdout), stderr: String(stderr) });
        });
      }),
    writeFile: (path, content) => writeFile(path, content, "utf8"),
    readFile: (path) => readFile(path, "utf8"),
    exists: async (path) => {
      try {
        await access(path);
        return true;
      } catch {
        return false;
      }
    },
    remove: (path) => rm(path, { force: true }),
    mkdirp: async (path) => {
      await mkdir(path, { recursive: true });
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    uid: async () => process.getuid?.() ?? 0,
    home: homedir(),
    randomSuffix: () => randomBytes(3).toString("hex"),
  };
}

export async function captureGuiCommand(
  options: Pick<GuiRunOptions, "command" | "workdir" | "env"> & { timeoutMs: number },
  deps = realDeps(),
) {
  // 認証状態などを調べる出力は他のジョブと同じログに残さない。
  const dir = await mkdtemp(join(tmpdir(), "quartetto-probe-"));
  try {
    const result = await runGuiCommand(
      { ...deps, home: dir },
      {
        command: options.command,
        workdir: options.workdir,
        env: options.env,
        stderrPath: "/dev/null",
        timeoutMs: options.timeoutMs,
      },
    );
    return result.exitCode === 0 ? await deps.readFile(result.stdoutPath) : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
