import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RunnerHealth, RunnerPlan, WorkspaceCheck } from "@quartetto/core/pure/runner-setup";
import { workspacePath } from "@quartetto/core/pure/workspace-path";

// macOS でアクセス許可の返答を待つ間も、他のタスクの監視を止めない。
const inspect = `
const fs = require("node:fs");
const path = process.argv[1];
try {
  const dir = fs.opendirSync(path);
  try { dir.readSync(); } finally { dir.closeSync(); }
  fs.accessSync(path,fs.constants.R_OK|fs.constants.X_OK);
  try { fs.accessSync(path,fs.constants.W_OK); process.stdout.write("ok"); }
  catch { process.stdout.write("read_only"); }
} catch (e) {
  process.stdout.write(({ENOENT:"missing",ENOTDIR:"invalid",EACCES:"denied",EPERM:"denied"})[e.code] || "unavailable");
}`;

export function checkFolder(folder: string, timeout = 6000): Promise<WorkspaceCheck> {
  const path = workspacePath(folder);
  if (!path) return Promise.resolve("invalid");
  const absolute = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--input-type=commonjs", "-e", inspect, "--", absolute],
      { timeout, killSignal: "SIGKILL", env: { HOME: homedir() }, maxBuffer: 1024 },
      (error, stdout) =>
        resolve(error ? (error.killed ? "timeout" : "unavailable") : (stdout as WorkspaceCheck)),
    );
  });
}

export async function checkWorkspaces(
  plan: RunnerPlan,
  muse: boolean,
  probe = checkFolder,
): Promise<RunnerHealth> {
  const root = await probe(plan.root);
  const cache = new Map<string, Promise<WorkspaceCheck>>([[plan.root, Promise.resolve(root)]]);
  const projects: Record<string, WorkspaceCheck> = Object.create(null);
  const entries = Object.entries(plan.projects);
  // 同じフォルダへの確認をまとめ、権限のない親フォルダの下で何度も許可を求めない。
  for (let start = 0; start < entries.length; start += 4) {
    await Promise.all(
      entries.slice(start, start + 4).map(async ([id, path]) => {
        if (root !== "ok" && root !== "read_only" && path.startsWith(`${plan.root}/`)) {
          projects[id] = root;
          return;
        }
        const check = cache.get(path) ?? probe(path);
        cache.set(path, check);
        projects[id] = await check;
      }),
    );
  }
  return { root, projects, muse };
}
