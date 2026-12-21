import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_RUNNER_KIND,
  isRunnerKind,
  runnerAdapterKind,
} from "@quartetto/core/pure/worker-profile";
import { runnerProfile, threadOwner } from "@quartetto/core/pure/worker-target";
import type { ProcessRun } from "../src/caps.js";
import type { Obj } from "../src/exec-context.js";

interface Identity {
  kind?: string;
  provider_id?: string | null;
  request_id: string;
  task_id: string;
  lease_id: string;
}
function directory(id: Identity) {
  if (!/^lse_[a-f0-9]+$/.test(id.lease_id)) throw new Error("lease ID が不正です");
  const kind = id.kind ?? DEFAULT_RUNNER_KIND;
  if (!isRunnerKind(kind)) throw new Error("Runner の実行先が不正です");
  return join(homedir(), ".local/share/quartetto", runnerAdapterKind(kind), id.lease_id);
}

export async function checkpoint(id: Identity, ref: Obj) {
  const dir = directory(id);
  const thread = runnerProfile(id.kind ?? DEFAULT_RUNNER_KIND)?.thread;
  if (thread ? !threadOwner(thread, ref) : dir !== ref.run_dir)
    throw new Error("実行先が自ホストと異なります");
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir, { mode: 0o700 });
  await writeFile(
    join(dir, "owner.json"),
    JSON.stringify({
      request_id: id.request_id,
      task_id: id.task_id,
      lease_id: id.lease_id,
      kind: id.kind,
      provider_id: id.provider_id,
      ref,
    }),
    { flag: "wx", mode: 0o600, flush: true },
  );
}

type Execution =
  | { source: "absent" }
  | { source: "launching" }
  | { source: "thread"; ref: Obj }
  | { source: "process"; ref: Obj; exit: number | null };

export async function inspect(id: Identity, run: ProcessRun): Promise<Execution> {
  const dir = directory(id);
  const read = (name: string) => readFile(join(dir, name), "utf8");
  // 起動の記録は Worker を起こす前に書く。無ければこの台ではまだ起こしていない
  const recorded = await read("owner.json").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (recorded === null) return { source: "absent" };
  const owner = JSON.parse(recorded);
  const thread = runnerProfile(id.kind ?? DEFAULT_RUNNER_KIND)?.thread;
  if (
    owner.request_id !== id.request_id ||
    owner.lease_id !== id.lease_id ||
    owner.task_id !== id.task_id ||
    (owner.kind ?? DEFAULT_RUNNER_KIND) !== (id.kind ?? DEFAULT_RUNNER_KIND) ||
    (owner.provider_id ?? null) !== (id.provider_id ?? null) ||
    (thread ? !threadOwner(thread, owner.ref) : owner.ref?.run_dir !== dir)
  )
    throw new Error("起動記録が一致しません");
  if (thread) return { source: "thread", ref: owner.ref as Obj };
  const brief = await read("brief.txt");
  if (!brief.startsWith(`QT-LEASE: ${id.lease_id}\nQT-TASK: ${id.task_id}\n`))
    throw new Error("Worker の指示書が一致しません");
  const gui = owner.ref.gui_session === true;
  const pid = (
    await read(gui ? "run.pid" : "pid").catch((err: NodeJS.ErrnoException) => {
      if (gui && err.code === "ENOENT") return "";
      throw err;
    })
  ).trim();
  // GUI への引き渡し中は仲介プロセスの pid だけが存在する。Worker を再起動せず次の照会で照合する。
  if (gui && !pid) {
    const age = Date.now() - Math.floor((await stat(join(dir, "pid"))).mtimeMs);
    if (age >= 0 && age < 30_000) return { source: "launching" };
  }
  if (!/^[1-9]\d*$/.test(pid)) throw new Error("PID が不明です");
  const command = await run(["ps", "-ww", "-p", pid, "-o", "command="]);
  const ref: Obj = { ...owner.ref, pid: Number(pid) };
  if (
    command.exitCode === 0 &&
    [`sh ${dir}/run.sh`, `/bin/sh ${dir}/run.sh`].includes(command.stdout.trim())
  )
    return { source: "process", ref, exit: null };
  const exit = (await read("exit_code")).trim();
  if (!/^\d{1,3}$/.test(exit)) throw new Error("終了記録が不明です");
  return { source: "process", ref, exit: Number(exit) };
}
