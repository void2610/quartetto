// quartetto-worker は user スコープに入れず、台の置き場から --plugin-dir でその Worker の claude だけに
// 読み込ませる (docs/design/worker-lifecycle.md の8節)。人間も Claude を使う台で人間のセッションに効かせないため
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { runOnLeaseHost } from "./adapters/workspace.js";
import type { Caps } from "./caps.js";
import { shellQuote } from "./host-shell.js";
import type { PrepareResult, StepEnv } from "./lifecycle.js";
import { operationRepository } from "./state.js";
import { armFlush, enqueue, persistWakeQueue } from "./wake-queue.js";

// clone / fetch を含むので ssh の既定より長く待つ
const TIMEOUT_MS = 3 * 60_000;

export type WorkerPluginOutcome =
  | { kind: "ready"; dir: string; sha: string; placed: boolean }
  | { kind: "stale"; dir: string; sha: string; why: string }
  | { kind: "failed"; why: string };

// 置き場は ~/.local/share/quartetto/worker-plugin/<コミット>/plugins/quartetto-worker。
// コミットごとに分けるので、ほかの Worker が動いていても置き場を書き換えずに新しい版を置ける。
// user スコープ (~/.claude) には何も書かない
export function workerPluginScript(
  repoUrl = `https://github.com/${operationRepository()}.git`,
): string {
  return [
    // launchd や ssh の非対話のシェルでは claude が PATH に無いことがある
    'export PATH="$PATH:/etc/profiles/per-user/$(id -un)/bin:/run/current-system/sw/bin:/opt/homebrew/bin:$HOME/.local/bin"',
    'root="$HOME/.local/share/quartetto/worker-plugin"',
    'repo="$root/repo"',
    'local_source=""',
    `if [ -n "$QT_WORKER_CHECKOUT" ] && [ "$QT_WORKER_ORIGIN" = ${shellQuote(repoUrl)} ]; then local_source="$QT_WORKER_CHECKOUT"; fi`,
    'wp_fail() { echo "QT_WP_FAIL=$1"; exit 0; }',
    'if ! command -v git >/dev/null 2>&1; then wp_fail "git が見つからない"; fi',
    // --plugin-dir の無い claude に渡すと Worker 自体が起動しないので、先に確かめて置き場だけ渡さない形にする
    "if command -v claude >/dev/null 2>&1 && ! claude --help 2>/dev/null | grep -q -- '--plugin-dir'; then wp_fail \"claude に --plugin-dir が無い\"; fi",
    'mkdir -p "$root" || wp_fail "プラグインの置き場 ($root) を作れない"',
    // 更新に失敗したときの控え: 前に置いた版があればそれを渡す (古くてもガードは効く)
    'existing=""; existing_sha=""',
    'if [ -z "$local_source" ] && [ -d "$repo/.git" ]; then',
    `  [ "$(git -C "$repo" config --get remote.origin.url)" = ${shellQuote(repoUrl)} ] || wp_fail "プラグインの取得元が運用設定と異なります"`,
    '  cur=$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)',
    '  if [ -n "$cur" ] && [ -f "$root/$cur/plugins/quartetto-worker/.claude-plugin/plugin.json" ]; then',
    '    existing="$root/$cur/plugins/quartetto-worker"; existing_sha="$cur"',
    "  fi",
    "fi",
    "wp_stale_or_fail() {",
    '  if [ -n "$existing" ]; then',
    '    echo "QT_WP_DIR=$existing"; echo "QT_WP_SHA=$existing_sha"; echo "QT_WP_STALE=$1"; exit 0',
    "  fi",
    '  wp_fail "$1"',
    "}",
    "ref=HEAD",
    // 起動元の作業コピーでは fetch や reset をせず、作業中のブランチも読まない。
    'if [ -n "$local_source" ]; then',
    '  repo="$local_source"',
    '  main=$(git -C "$repo" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || echo origin/main)',
    '  ref="refs/heads/${main#origin/}"',
    'elif [ -d "$repo/.git" ]; then',
    '  if ! out=$(git -C "$repo" fetch --depth 1 origin main 2>&1); then',
    `    wp_stale_or_fail "プラグインの置き場を最新にできない (fetch 失敗): $(printf '%s' "$out" | tail -1)"`,
    "  fi",
    '  if ! out=$(git -C "$repo" reset --hard -q FETCH_HEAD 2>&1); then',
    `    wp_stale_or_fail "プラグインの置き場を最新にできない (reset 失敗): $(printf '%s' "$out" | tail -1)"`,
    "  fi",
    "else",
    '  tmp="$root/.repo.tmp.$$"',
    '  rm -rf "${tmp:?}"',
    `  if ! out=$(git clone -q --depth 1 --branch main ${shellQuote(repoUrl)} "$tmp" 2>&1); then`,
    '    rm -rf "${tmp:?}"',
    `    wp_fail "プラグインの置き場を置けない (clone 失敗): $(printf '%s' "$out" | tail -1)"`,
    "  fi",
    // 同じ台で同時に起こした Worker が先に置いていたら、そちらを使う
    '  if [ -d "$repo/.git" ]; then rm -rf "${tmp:?}"; else mv "$tmp" "$repo" || wp_fail "プラグインの置き場を置けない (mv 失敗)"; fi',
    "fi",
    'sha=$(git -C "$repo" rev-parse --verify "$ref^{commit}" 2>/dev/null || true)',
    'if [ -z "$sha" ]; then wp_stale_or_fail "プラグインの置き場の版を読めない"; fi',
    'dest="$root/$sha"',
    'dir="$dest/plugins/quartetto-worker"',
    "placed=0",
    'if [ ! -f "$dir/.claude-plugin/plugin.json" ]; then',
    '  tmp="$root/.tmp.$$"',
    '  rm -rf "${tmp:?}"',
    '  mkdir -p "$tmp" || wp_fail "プラグインの置き場 ($tmp) を作れない"',
    '  if ! git -C "$repo" archive "$sha" plugins/quartetto-worker | tar -x -C "$tmp" 2>/dev/null; then',
    '    rm -rf "${tmp:?}"; wp_stale_or_fail "プラグインの置き場へ写せない (archive 失敗)"',
    "  fi",
    '  if [ ! -f "$tmp/plugins/quartetto-worker/.claude-plugin/plugin.json" ]; then',
    '    rm -rf "${tmp:?}"; wp_stale_or_fail "プラグインの置き場へ写せない (plugin.json が無い)"',
    "  fi",
    '  if [ -f "$dir/.claude-plugin/plugin.json" ]; then rm -rf "${tmp:?}"; else mv "$tmp" "$dest" || wp_fail "プラグインの置き場を置けない (mv 失敗)"; placed=1; fi',
    "fi",
    'echo "QT_WP_DIR=$dir"',
    'echo "QT_WP_SHA=$sha"',
    'if [ "$placed" = 1 ]; then echo QT_WP_PLACED; fi',
    "echo QT_WP_READY",
  ].join("\n");
}

export function parseWorkerPlugin(out: string): WorkerPluginOutcome {
  const line = (k: string) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
  const fail = line("QT_WP_FAIL");
  if (fail) return { kind: "failed", why: fail };
  const dir = line("QT_WP_DIR");
  const sha = line("QT_WP_SHA");
  const stale = line("QT_WP_STALE");
  if (dir && sha && stale) return { kind: "stale", dir, sha, why: stale };
  if (dir && sha && /^QT_WP_READY$/m.test(out)) {
    return { kind: "ready", dir, sha, placed: /^QT_WP_PLACED$/m.test(out) };
  }
  return { kind: "failed", why: `結果を読めない: ${out.trim().slice(-200) || "(出力なし)"}` };
}

const short = (sha: string) => sha.slice(0, 7);

export function workerPluginNote(o: WorkerPluginOutcome): string | null {
  switch (o.kind) {
    case "ready":
      return o.placed
        ? `quartetto-worker (${short(o.sha)}) を ${o.dir} に置き、--plugin-dir で渡します`
        : null;
    case "stale":
      return `quartetto-worker を最新にできませんでした (${o.why})。前に置いた ${short(o.sha)} を --plugin-dir で渡します`;
    case "failed":
      return `quartetto-worker の置き場を用意できませんでした: ${o.why} (Worker のガードが効きません)`;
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
      await runOnLeaseHost(caps, lease, workerPluginScript(), { timeoutMs: TIMEOUT_MS }),
    );
  } catch (err) {
    outcome = { kind: "failed", why: err instanceof Error ? err.message : String(err) };
  }
  const note = workerPluginNote(outcome);
  // ガードが効かない・古いままの Worker は、Conductor のターンの外でも気づけるよう起こしに出す
  if (outcome.kind !== "ready" && note) {
    const now = Date.now();
    enqueue(
      {
        kind: "worker-plugin",
        ref: lease.worker.id,
        action: "failed",
        category: "attention",
        text: `${lease.worker.id} の ${note} (lease ${lease.lease.id})`,
      },
      now,
    );
    await persistWakeQueue(caps).catch(() => undefined);
    if (env.hubUrl) armFlush(caps, env.hubUrl, now);
  }
  if (outcome.kind === "failed") return { note: note ?? undefined };
  // アダプターの start が --plugin-dir で渡す (claude-local は remote-control の前、claude-api は -p の引数)
  return {
    external_ref: { worker_plugin_dir: outcome.dir, worker_plugin_sha: outcome.sha },
    ...(note ? { note } : {}),
  };
}
