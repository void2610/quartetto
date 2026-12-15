// FIX-68: 人間が Console で一目でわかる状態を、Conductor も起こす文で見落とさないよう添える (差分だけ)
import { DEPLOY_SURFACES } from "@quartetto/core/pure/deploy";
import { deploymentArgs, splitCommandSegments } from "@quartetto/core/pure/guard-context";
import type { Caps } from "./caps.js";
import { deployWaitingText, fetchDeployWaiting, syncDeployments } from "./deploy-gate.js";
import { hubGet } from "./hub-client.js";
import { runtimeFile, state } from "./state.js";
import type { SummaryShape } from "./ui.js";

/** 最後にデプロイした版の記録。デプロイのコマンドが通ったときに mod が書く */
export const DEPLOYED_FILE = "deployed.json";

interface ActiveLease {
  id: string;
  agent_id: string;
  task_id: string | null;
  external_ref?: Record<string, unknown> | null;
}

/** コマンドに含まれるデプロイの対象 (hub / console) */
export function deployTargetsOf(command: string): string[] {
  const commands = splitCommandSegments(command)
    .map(deploymentArgs)
    .filter((args) => !args.includes("--dry-run"));
  return DEPLOY_SURFACES.filter((t) =>
    commands.some(([cmd]) => cmd !== undefined && t.commandRe.test(cmd)),
  ).map((t) => t.name);
}

async function home(caps: Caps): Promise<string> {
  const r = await caps.processRun(["printenv", "HOME"]).catch(() => null);
  return r && r.exitCode === 0 ? r.stdout.trim() : "";
}

/** 手元の deployed.json (面ごとの最後にデプロイした版) */
export async function readDeployed(caps: Caps): Promise<Record<string, string>> {
  const h = await home(caps);
  if (!h) return {};
  try {
    return JSON.parse(await caps.fsRead(runtimeFile(h, DEPLOYED_FILE))) as Record<string, string>;
  } catch {
    return {};
  }
}

/**
 * デプロイのコマンドが通ったあと、その対象を作業コピーの HEAD で出したと記録する。
 * 記録の続きで register.ts が deploy-smoke の smokeAfterDeploy を走らせ、
 * 本番の Console が読めるかを確かめる (落ちたら Conductor を起こす)
 */
export async function recordDeployed(
  caps: Caps,
  root: string,
  targets: string[],
  hubUrl?: string,
): Promise<void> {
  if (targets.length === 0) return;
  const head = await caps.processRun(["git", "-C", root, "rev-parse", "HEAD"]).catch(() => null);
  if (!head || head.exitCode !== 0) return;
  const h = await home(caps);
  if (!h) return;
  const current = await readDeployed(caps);
  for (const t of targets) current[t] = head.stdout.trim();
  await caps.fsWrite(runtimeFile(h, DEPLOYED_FILE), JSON.stringify(current)).catch(() => undefined);
  // 本番のデプロイの記録を Hub にも入れる。含む待ちコミットは祖先判定で決める
  if (hubUrl) await syncDeployments(caps, hubUrl, root, current).catch(() => undefined);
}

/** origin/main と、出した版の間で、その対象のフォルダが変わったコミットの数 */
async function undeployed(caps: Caps, root: string): Promise<string[]> {
  const deployed = await readDeployed(caps);
  const out: string[] = [];
  for (const t of DEPLOY_SURFACES) {
    const from = deployed[t.name];
    if (!from) continue;
    const r = await caps
      .processRun([
        "git",
        "-C",
        root,
        "rev-list",
        "--count",
        `${from}..origin/main`,
        "--",
        ...t.paths,
      ])
      .catch(() => null);
    const n = r && r.exitCode === 0 ? Number(r.stdout.trim()) : 0;
    if (n > 0) out.push(`${t.label} ${n} コミット`);
  }
  return out;
}

/** 入っている mod の版と origin/main の間で、mod が変わったコミットの数 */
async function modBehind(caps: Caps, root: string): Promise<number> {
  const h = await home(caps);
  if (!h) return 0;
  let sha = "";
  try {
    const installed = JSON.parse(
      await caps.fsRead(`${h}/.claude/plugins/installed_plugins.json`),
    ) as {
      plugins?: Record<string, { gitCommitSha?: string }[]>;
    };
    sha = installed.plugins?.["quartetto-conductor@quartetto"]?.[0]?.gitCommitSha ?? "";
  } catch {
    return 0;
  }
  if (!sha) return 0;
  const r = await caps
    .processRun([
      "git",
      "-C",
      root,
      "rev-list",
      "--count",
      `${sha}..origin/main`,
      "--",
      "plugins/quartetto-conductor",
    ])
    .catch(() => null);
  return r && r.exitCode === 0 ? Number(r.stdout.trim()) : 0;
}

/**
 * CI の失敗が、プロジェクトで無視すると決めた workflow (config.ci_ignore_workflows) だけかを gh で確かめる。
 * Hub の check_suite の知らせには workflow の名前が無いため、Hub の state だけでは見分けられない
 */
async function onlyIgnoredChecksFail(caps: Caps, hubUrl: string, ref: string): Promise<boolean> {
  const m = ref.match(/^([^#]+)#(\d+)$/);
  if (!m) return false;
  const [, repo, number] = m;
  const projects = (await hubGet(caps.fetch, hubUrl, "/v1/projects").catch(() => null)) as {
    items?: { repo?: string; config?: { ci_ignore_workflows?: string[] } }[];
  } | null;
  const ignored = projects?.items?.find((p) => p.repo === repo)?.config?.ci_ignore_workflows ?? [];
  if (ignored.length === 0) return false;
  const r = await caps
    .processRun([
      "gh",
      "pr",
      "checks",
      String(number),
      "-R",
      String(repo),
      "--json",
      "state,workflow",
    ])
    .catch(() => null);
  if (!r) return false;
  try {
    const checks = JSON.parse(r.stdout) as { state?: string; workflow?: string }[];
    const failing = checks.filter((c) =>
      ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(c.state ?? ""),
    );
    return failing.length > 0 && failing.every((c) => ignored.includes(c.workflow ?? ""));
  } catch {
    return false;
  }
}

/** 経過時間を「n分」「h時間m分」で出す */
export function elapsed(fromIso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return "0分";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}分`;
  return `${Math.floor(minutes / 60)}時間${minutes % 60}分`;
}

/** まとめの1項目。label が同じものを前回と比べる */
export interface BriefItem {
  label: string;
  value: string;
}

/**
 * いまの状態のまとめを項目の並びで作る (Worker ごとの状態、判断待ち、要対応の PR、未デプロイ、mod の古さ)。
 * 「最後の動き」は停滞の出来事に任せてここには載せない。Hub や git に届かない部分は省く
 */
export async function briefItems(
  caps: Caps,
  hubUrl: string,
  root: string | null,
  now: Date = new Date(),
): Promise<BriefItem[]> {
  const items: BriefItem[] = [];
  const summary = (await hubGet(caps.fetch, hubUrl, "/v1/summary").catch(() => null)) as
    | (SummaryShape & { active_leases?: ActiveLease[] })
    | null;
  if (summary) {
    for (const lease of (summary.active_leases ?? []).filter(
      (l) => l.external_ref?.organizer !== true,
    )) {
      let title = state.briefTitles[lease.task_id ?? ""] ?? "";
      if (!title && lease.task_id) {
        const task = (await hubGet(caps.fetch, hubUrl, `/v1/tasks/${lease.task_id}`).catch(
          () => null,
        )) as { title?: string } | null;
        title = (task?.title ?? "").slice(0, 30);
        if (title) state.briefTitles = { ...state.briefTitles, [lease.task_id]: title };
      }
      const cached = state.execStatusCache[lease.id];
      const since = cached?.since ? `（${elapsed(cached.since, now)}前から）` : "";
      items.push({
        label: `Worker ${lease.id}（${lease.agent_id}${title ? `・${title}` : ""}）`,
        value: `${cached?.deliverableWaiting ? "成果物待ち" : cached?.state && cached.state !== "unknown" ? cached.state : "不明"}${since}`,
      });
    }
    items.push({ label: "判断待ち", value: `${summary.agenda?.open_questions ?? 0} 件` });
    const prs: string[] = [];
    for (const p of summary.prs_needing_attention ?? []) {
      if (p.state === "ci_failing" && (await onlyIgnoredChecksFail(caps, hubUrl, p.ref))) continue;
      prs.push(`${p.ref} ${p.state}`);
    }
    items.push({ label: "対応の要る PR", value: prs.length > 0 ? prs.join("、") : "なし" });
  }
  if (root) {
    await caps.processRun(["git", "-C", root, "fetch", "-q", "origin", "main"]).catch(() => null);
    const pending = await undeployed(caps, root).catch(() => []);
    const waiting = await fetchDeployWaiting(caps, hubUrl).catch(() => []);
    const waitingText = waiting.length > 0 ? `デプロイ待ち：${deployWaitingText(waiting)}` : "";
    const value =
      pending.length > 0
        ? `${pending.join("、")}${waitingText ? `（${waitingText}）` : ""}`
        : waitingText || "なし";
    items.push({ label: "未デプロイ", value });
    const behind = await modBehind(caps, root).catch(() => 0);
    items.push({
      label: "mod",
      value: behind > 0 ? `origin/main より ${behind} コミット古い（起動し直しで入る）` : "最新",
    });
  }
  return items;
}

/** 経過の「（n分前から）」は状態が変わったかの比べに入れない */
function briefValueKey(value: string): string {
  return value.replace(/（[^）]*前から）$/, "");
}

/**
 * まとめの節の行。full なら全部、そうでなければ前回から変わった項目だけを「前 → 後」で出す。
 * 何も変わらなければ空の配列を返す (節ごと出さない)
 */
export function briefLines(
  prev: Record<string, string> | null,
  items: readonly BriefItem[],
  full: boolean,
): string[] {
  if (full || !prev) return items.map((i) => `- ${i.label}：${i.value}`);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const i of items) {
    seen.add(i.label);
    const before = prev[i.label];
    if (before === undefined) {
      lines.push(`- ${i.label}：${i.value}`);
    } else if (briefValueKey(before) !== briefValueKey(i.value)) {
      lines.push(`- ${i.label}：${briefValueKey(before)} → ${i.value}`);
    }
  }
  for (const label of Object.keys(prev)) {
    if (!seen.has(label)) lines.push(`- ${label}：${briefValueKey(prev[label] ?? "")} → 終わった`);
  }
  return lines;
}

export function briefRecord(items: readonly BriefItem[]): Record<string, string> {
  return Object.fromEntries(items.map((i) => [i.label, i.value]));
}
