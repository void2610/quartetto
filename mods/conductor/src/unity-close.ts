// lease を閉じるとき、uloop が開いた Unity のエディターを閉じる。閉じ忘れは数日かけて数十GB に膨らみ Mac を落とす
const UNITY_BIN_RE = /Unity\.app\/Contents\/MacOS\/Unity(?:\s|$)/;
const PROJECT_PATH_RE = /-projectPath\s+(.+?)(?=\s+-[A-Za-z]|$)/;

/** TERM のあと、これだけ待って閉じていなければ KILL する */
export const UNITY_CLOSE_GRACE_SECONDS = 30;

export const UNITY_CLOSE_SCAN_SCRIPT = "/bin/ps -axo pid=,ppid=,command=";

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

function parsePs(ps: string): Proc[] {
  const out: Proc[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m?.[3]) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

/** workdir を -projectPath に持ち -launchedByUloop で開いた Unity のエディターと、その子 (AssetImportWorker) の pid */
export function uloopUnityPids(ps: string, workdir: string): number[] {
  const target = trimSlash(workdir);
  const procs = parsePs(ps).filter((p) => UNITY_BIN_RE.test(p.command));
  const isEditorOf = (p: Proc): boolean =>
    !/\s-adb2(\s|$)/.test(p.command) &&
    /\s-launchedByUloop(\s|$)/.test(p.command) &&
    trimSlash(PROJECT_PATH_RE.exec(p.command)?.[1] ?? "") === target;
  const pids = new Set(procs.filter(isEditorOf).map((p) => p.pid));
  if (pids.size === 0) return [];
  // 子は親の pid だけでたどる。同じ -projectPath でも人間のエディターの worker を巻き込まない
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs) {
      if (!pids.has(p.pid) && pids.has(p.ppid)) {
        pids.add(p.pid);
        grew = true;
      }
    }
  }
  return [...pids];
}

/** TERM を送り、猶予のうちに閉じなかったものだけ KILL する */
export function unityCloseScript(pids: readonly number[]): string {
  const list = pids.join(" ");
  return [
    `pids="${list}"`,
    "kill -TERM $pids 2>/dev/null || true",
    `i=0; while [ $i -lt ${UNITY_CLOSE_GRACE_SECONDS} ]; do`,
    '  alive=""; for p in $pids; do kill -0 $p 2>/dev/null && alive="$alive $p"; done',
    '  [ -z "$alive" ] && break',
    "  sleep 1; i=$((i+1))",
    "done",
    "for p in $pids; do kill -0 $p 2>/dev/null && kill -KILL $p 2>/dev/null; done",
    "echo QT_UNITY_CLOSED",
  ].join("\n");
}

/** 閉じた pid を返す。該当が無ければ空。close 全体を止めないよう、失敗は呼び出し側で握る */
export async function closeUloopUnity(
  run: (script: string, init?: { timeoutMs?: number }) => Promise<string>,
  workdir: string,
): Promise<number[]> {
  const pids = uloopUnityPids(await run(UNITY_CLOSE_SCAN_SCRIPT), workdir);
  if (pids.length === 0) return [];
  await run(unityCloseScript(pids), { timeoutMs: (UNITY_CLOSE_GRACE_SECONDS + 30) * 1000 });
  return pids;
}
