// plugin.json の version が変わらず `claude plugin update` が新しいコミットを取らないので、段で入れ直す (docs/design/worker-lifecycle.md の8節)
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "./caps.js";
import { runOnLeaseHost } from "./executors/claude-local.js";
import type { PrepareResult, StepEnv } from "./lifecycle.js";
import { armFlush, enqueue, persistWakeQueue } from "./wake-queue.js";

export const WORKER_PLUGIN = "quartetto-worker@quartetto";
export const WORKER_MARKETPLACE = "quartetto";
// marketplace の取得を含むので ssh の既定より長く待つ
const TIMEOUT_MS = 3 * 60_000;

export type WorkerPluginOutcome =
  | { kind: "current"; sha: string }
  | { kind: "reinstalled"; from: string; to: string }
  | { kind: "skipped_busy"; from: string; to: string; pids: string[] }
  | { kind: "not_installed" }
  | { kind: "failed"; why: string };

// uninstall は動いているセッションも読む enabledPlugins と同じ版の cache を消すので、ほかの Worker が動いていれば入れ直さない
export function workerPluginScript(leaseId: string): string {
  return [
    // launchd や ssh の非対話のシェルでは claude が PATH に無いことがある
    'export PATH="$PATH:/etc/profiles/per-user/$(id -un)/bin:/run/current-system/sw/bin:/opt/homebrew/bin:$HOME/.local/bin"',
    'cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"',
    'if ! command -v claude >/dev/null 2>&1; then echo "QT_WP_FAIL=claude が見つからない"; exit 0; fi',
    "wp_read() {",
    `python3 - "$cfg/plugins" "$1" <<'PYEOF'`,
    "import json, os, sys",
    "base, what = sys.argv[1], sys.argv[2]",
    "try:",
    '    if what == "sha":',
    '        d = json.load(open(os.path.join(base, "installed_plugins.json")))',
    `        for e in d.get("plugins", {}).get("${WORKER_PLUGIN}", []):`,
    '            if e.get("scope") == "user":',
    '                print(e.get("gitCommitSha") or "")',
    "                break",
    "    else:",
    '        d = json.load(open(os.path.join(base, "known_marketplaces.json")))',
    `        print(d.get("${WORKER_MARKETPLACE}", {}).get("installLocation") or "")`,
    "except Exception:",
    "    pass",
    "PYEOF",
    "}",
    "cur=$(wp_read sha)",
    'if [ -z "$cur" ]; then echo QT_WP_NOT_INSTALLED; exit 0; fi',
    `if ! out=$(claude plugin marketplace update ${WORKER_MARKETPLACE} 2>&1); then echo "QT_WP_FAIL=marketplace の update に失敗: $(printf '%s' "$out" | tail -1)"; exit 0; fi`,
    "mk=$(wp_read marketplace)",
    'head=$(git -C "$mk" rev-parse HEAD 2>/dev/null || true)',
    'if [ -z "$head" ]; then echo "QT_WP_FAIL=marketplace の HEAD を読めない ($mk)"; exit 0; fi',
    'echo "QT_WP_FROM=$cur"',
    'echo "QT_WP_TO=$head"',
    'if [ "$cur" = "$head" ]; then echo QT_WP_CURRENT; exit 0; fi',
    `busy=$(ps -axo pid=,args= 2>/dev/null | grep -E "claude[^ ]* remote-control" | grep "qt-lse_" | grep -v "qt-${leaseId}" | awk '{print $1}' | tr '\\n' ' ')`,
    'if [ -n "$busy" ]; then echo "QT_WP_BUSY=$busy"; exit 0; fi',
    `if ! out=$(claude plugin uninstall ${WORKER_PLUGIN} --scope user 2>&1); then echo "QT_WP_FAIL=uninstall に失敗: $(printf '%s' "$out" | tail -1)"; exit 0; fi`,
    `if ! out=$(claude plugin install ${WORKER_PLUGIN} --scope user 2>&1); then echo "QT_WP_FAIL=uninstall の後の install に失敗し、quartetto-worker が入っていない: $(printf '%s' "$out" | tail -1)"; exit 0; fi`,
    "new=$(wp_read sha)",
    'if [ "$new" != "$head" ]; then echo "QT_WP_FAIL=入れ直したが版が ${new:-無し} で HEAD $head と違う"; exit 0; fi',
    "echo QT_WP_REINSTALLED",
  ].join("\n");
}

export function parseWorkerPlugin(out: string): WorkerPluginOutcome {
  const line = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
  const fail = line("QT_WP_FAIL");
  if (fail) return { kind: "failed", why: fail };
  if (/^QT_WP_NOT_INSTALLED$/m.test(out)) return { kind: "not_installed" };
  const from = line("QT_WP_FROM");
  const to = line("QT_WP_TO");
  if (/^QT_WP_CURRENT$/m.test(out)) return { kind: "current", sha: to };
  const busy = line("QT_WP_BUSY");
  if (busy) return { kind: "skipped_busy", from, to, pids: busy.split(/\s+/).filter(Boolean) };
  if (/^QT_WP_REINSTALLED$/m.test(out)) return { kind: "reinstalled", from, to };
  return { kind: "failed", why: `結果を読めない: ${out.trim().slice(-200) || "(出力なし)"}` };
}

const short = (sha: string) => sha.slice(0, 7);

export function workerPluginNote(o: WorkerPluginOutcome): string | null {
  switch (o.kind) {
    case "current":
      return null;
    case "reinstalled":
      return `quartetto-worker を ${short(o.from)} から ${short(o.to)} に入れ直しました`;
    case "skipped_busy":
      return `quartetto-worker が ${short(o.from)} で古い (最新 ${short(o.to)}) が、同じ実行先でほかの Worker (pid ${o.pids.join(", ")}) が動いているので入れ直しませんでした。その Worker を閉じた後の起動で入れ直します`;
    case "not_installed":
      return "quartetto-worker が user スコープに入っていないので入れ直しませんでした (Worker のガードが効きません)";
    case "failed":
      return `quartetto-worker を最新にできませんでした: ${o.why}`;
  }
}

export async function prepareWorkerPlugin(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<PrepareResult | null> {
  let outcome: WorkerPluginOutcome;
  try {
    outcome = parseWorkerPlugin(
      await runOnLeaseHost(caps, lease, workerPluginScript(lease.lease.id), {
        timeoutMs: TIMEOUT_MS,
      }),
    );
  } catch (err) {
    outcome = { kind: "failed", why: err instanceof Error ? err.message : String(err) };
  }
  const note = workerPluginNote(outcome);
  if (!note) return null;
  // 古い mod のままの Worker はガードが効かないので、Conductor のターンの外でも気づけるよう起こしに出す
  if (outcome.kind === "failed" || outcome.kind === "not_installed") {
    const now = Date.now();
    enqueue(
      {
        kind: "worker-plugin",
        ref: lease.executor.id,
        action: "failed",
        category: "attention",
        text: `${lease.executor.id} の ${note} (lease ${lease.lease.id})`,
      },
      now,
    );
    await persistWakeQueue(caps).catch(() => undefined);
    if (env.hubUrl) armFlush(caps, env.hubUrl, now);
  }
  return { note };
}
