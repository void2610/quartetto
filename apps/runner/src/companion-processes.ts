// Worker と一体のプロセス (companion processes)。Worker を閉じるときに一緒に止める。
// Unity と Worker は完全に一体であり、Unity 以外 (開発用サーバー、iOS シミュレーターなど) も同じ扱いにする。
// 種類は CompanionKindDef を1件足すだけで増やせる形にし、閉じ方の共通処理は種類に依存させない。
// 設計は docs/design/worker-reuse.md の4節。

export interface CompanionProc {
  pid: number;
  ppid: number;
  command: string;
}

/** Worker と一体のプロセスの種類の定義。roots は ps の一覧と作業フォルダから根の pid を返す */
export interface CompanionKindDef {
  kind: string;
  /** TERM のあと、これだけ待って閉じていなければ KILL する */
  graceSeconds: number;
  roots: (procs: readonly CompanionProc[], workdir: string) => number[];
}

// Mac は /bin/ps (BSD) を先に引き、/bin/ps の無い NixOS (Windows の台) は PATH の procps に任せる (引数と出力は同じ)
export const COMPANION_SCAN_SCRIPT = "PATH=/bin:/usr/bin:$PATH ps -axo pid=,ppid=,command=";

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

export function parseCompanionPs(ps: string): CompanionProc[] {
  const out: CompanionProc[] = [];
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m?.[3]) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] });
  }
  return out;
}

/** 根の pid に、その子孫を親の pid でたどって足す。根でないプロセスの子は拾わない */
export function withDescendants(
  procs: readonly CompanionProc[],
  roots: readonly number[],
): number[] {
  const pids = new Set(roots);
  if (pids.size === 0) return [];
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

// --- unity-editor (従来の unity-close.ts の条件そのまま) ---
const UNITY_BIN_RE = /Unity\.app\/Contents\/MacOS\/Unity(?:\s|$)/;
const PROJECT_PATH_RE = /-projectPath\s+(.+?)(?=\s+-[A-Za-z]|$)/;

/** workdir を -projectPath に持ち -launchedByUloop で開いた Unity のエディターの pid (子は含まない) */
export function uloopUnityRoots(procs: readonly CompanionProc[], workdir: string): number[] {
  const target = trimSlash(workdir);
  return procs
    .filter(
      (p) =>
        UNITY_BIN_RE.test(p.command) &&
        !/\s-adb2(\s|$)/.test(p.command) &&
        /\s-launchedByUloop(\s|$)/.test(p.command) &&
        trimSlash(PROJECT_PATH_RE.exec(p.command)?.[1] ?? "") === target,
    )
    .map((p) => p.pid);
}

export const UNITY_EDITOR_KIND: CompanionKindDef = {
  kind: "unity-editor",
  // 閉じ忘れは数日かけて数十GB に膨らみ Mac を落とす。Unity は終了に時間がかかるので猶予は長め
  graceSeconds: 30,
  roots: uloopUnityRoots,
};

// --- dev-server ---
const DEV_SERVER_RE =
  /(?:^|[\s/])(?:vite|next-server|webpack|webpack-dev-server|nuxt|astro|remix)(?:[\s./]|$)|next\s+dev|pnpm\s+dev|npm\s+run\s+dev|yarn\s+dev/;

export const DEV_SERVER_KIND: CompanionKindDef = {
  kind: "dev-server",
  graceSeconds: 5,
  roots: (procs, workdir) =>
    procs
      .filter((p) => p.command.includes(trimSlash(workdir)) && DEV_SERVER_RE.test(p.command))
      .map((p) => p.pid),
};

// --- ios-simulator ---
const IOS_SIMULATOR_RE = /Simulator\.app|CoreSimulator|simctl|xcodebuild/;

export const IOS_SIMULATOR_KIND: CompanionKindDef = {
  kind: "ios-simulator",
  graceSeconds: 5,
  roots: (procs, workdir) =>
    procs
      .filter((p) => p.command.includes(trimSlash(workdir)) && IOS_SIMULATOR_RE.test(p.command))
      .map((p) => p.pid),
};

/** 組み込みの一体プロセスの種類。増やすときは定義を1件足してここに並べる */
export const COMPANION_KINDS: CompanionKindDef[] = [
  UNITY_EDITOR_KIND,
  DEV_SERVER_KIND,
  IOS_SIMULATOR_KIND,
];

/** 実行時に種類を足す (同名は置き換え)。テストや将来のエージェントごとの種類のための入口 */
export function registerCompanionKind(
  def: CompanionKindDef,
  kinds: CompanionKindDef[] = COMPANION_KINDS,
): CompanionKindDef[] {
  const at = kinds.findIndex((k) => k.kind === def.kind);
  if (at >= 0) kinds[at] = def;
  else kinds.push(def);
  return kinds;
}

export interface CompanionPids {
  kind: string;
  graceSeconds: number;
  pids: number[];
}

/** ps の出力から、種類ごとに「根 + その子孫」の pid を集める。該当の無い種類は含まない */
export function companionPids(
  ps: string,
  workdir: string,
  kinds: readonly CompanionKindDef[] = COMPANION_KINDS,
): CompanionPids[] {
  const procs = parseCompanionPs(ps);
  const out: CompanionPids[] = [];
  for (const def of kinds) {
    const pids = withDescendants(procs, def.roots(procs, workdir));
    if (pids.length > 0) out.push({ kind: def.kind, graceSeconds: def.graceSeconds, pids });
  }
  return out;
}

/** TERM を送り、猶予のうちに閉じなかったものだけ KILL する */
export function companionCloseScript(pids: readonly number[], graceSeconds: number): string {
  const list = pids.join(" ");
  return [
    `pids="${list}"`,
    "kill -TERM $pids 2>/dev/null || true",
    `i=0; while [ $i -lt ${graceSeconds} ]; do`,
    '  alive=""; for p in $pids; do kill -0 $p 2>/dev/null && alive="$alive $p"; done',
    '  [ -z "$alive" ] && break',
    "  sleep 1; i=$((i+1))",
    "done",
    "for p in $pids; do kill -0 $p 2>/dev/null && kill -KILL $p 2>/dev/null; done",
    "echo QT_COMPANION_CLOSED",
  ].join("\n");
}

export interface ClosedCompanions {
  kind: string;
  pids: number[];
}

/** 作業フォルダに属する一体プロセスを種類ごとに止め、止めた分を返す。該当が無ければ空 */
export async function closeCompanionProcesses(
  run: (script: string, init?: { timeoutMs?: number }) => Promise<string>,
  workdir: string,
  kinds: readonly CompanionKindDef[] = COMPANION_KINDS,
): Promise<ClosedCompanions[]> {
  const found = companionPids(await run(COMPANION_SCAN_SCRIPT), workdir, kinds);
  const closed: ClosedCompanions[] = [];
  for (const group of found) {
    await run(companionCloseScript(group.pids, group.graceSeconds), {
      timeoutMs: (group.graceSeconds + 30) * 1000,
    });
    closed.push({ kind: group.kind, pids: group.pids });
  }
  return closed;
}
