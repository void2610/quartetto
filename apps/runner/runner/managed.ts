import { createHash, randomBytes } from "node:crypto";
import { installKey, requireProfile } from "@quartetto/connection/profile";
import type { MachineReport } from "@quartetto/core/pure/machine";
import type { RunnerHealth, RunnerPlan, WorkspaceWork } from "@quartetto/core/pure/runner-setup";
import { connect } from "./connection.js";
import { checkWorkspaces, scanWork } from "./workspace-check.js";

const WORK_SCAN_MS = 5 * 60_000;

export function ensureRunnerKey(env: NodeJS.ProcessEnv) {
  const profile = requireProfile(env);
  if (!profile.token_files?.runner && !env.QT_RUNNER_TOKEN_FILE) {
    if (!profile.token_files?.relay || !profile.host)
      throw new Error("この端末の接続設定がありません");
    installKey(env, "runner", `qtd_${randomBytes(32).toString("hex")}`);
  }
}

export function managedRunner(
  env: NodeJS.ProcessEnv,
  runner: ReturnType<typeof connect>,
  muse: boolean,
  measure?: () => Promise<MachineReport | undefined>,
) {
  const path = `${runner.url}/v1/connections/runner`;
  let nextCheck = 0;
  let previous: string | undefined;
  let proposedAt = 0;
  const work: {
    version: string;
    at: number;
    busy: boolean;
    found?: Record<string, WorkspaceWork>;
  } = { version: "", at: 0, busy: false };
  // 大きいリポジトリでは時間がかかるので、接続の報告を待たせずに裏で調べ、次の報告に載せる
  const refreshWork = (plan: RunnerPlan & { version: string }, health: RunnerHealth) => {
    const moved = work.version !== plan.version;
    if (moved) work.found = undefined;
    if (work.busy || (!moved && Date.now() - work.at < WORK_SCAN_MS)) return;
    work.busy = true;
    work.version = plan.version;
    void scanWork(plan, health)
      .then((found) => {
        if (work.version !== plan.version) return;
        if (JSON.stringify(found) !== JSON.stringify(work.found)) nextCheck = 0;
        work.found = found;
      })
      .finally(() => {
        work.at = Date.now();
        work.busy = false;
      });
  };
  return async function reconcile() {
    if (Date.now() < nextCheck) return "enabled";
    const reply = await runner.request(path, { method: "GET", headers: {}, timeoutMs: 10000 });
    if (reply.status === 401) {
      if (Date.now() - proposedAt >= 60_000) {
        const relay = connect("relay", env);
        if (!relay.host || relay.host !== runner.host || relay.url !== runner.url)
          throw new Error("中継の接続先が一致しません");
        const result = await relay.request(`${runner.url}/v1/relay/${relay.host}/runner`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            key_hash: createHash("sha256").update(runner.token()).digest("hex"),
          }),
          timeoutMs: 10000,
        });
        if (!result.ok)
          throw new Error(`Runner の鍵が未登録または失効しています（${result.status}）`);
        proposedAt = Date.now();
      }
      return "pending";
    }
    if (!reply.ok) throw new Error(`Runner の設定を取得できません（${reply.status}）`);
    const plan: RunnerPlan & { version: string } = JSON.parse(reply.text);
    if (!plan.enabled) return "disabled";
    const [health, machine] = await Promise.all([checkWorkspaces(plan, muse), measure?.()]);
    refreshWork(plan, health);
    const report = await runner.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        health: {
          ...health,
          ...(work.found ? { work: work.found } : {}),
          ...(machine ? { machine } : {}),
        },
        version: plan.version,
      }),
      timeoutMs: 10000,
    });
    if (!report.ok) throw new Error(`作業フォルダの確認結果を送信できません（${report.status}）`);
    const summary = JSON.stringify(health);
    if (summary !== previous) {
      const statuses = Object.values(health.projects);
      console.log(
        `作業フォルダ ${health.root}、利用可能なプロジェクト ${statuses.filter((x) => x === "ok").length}/${statuses.length}`,
      );
      previous = summary;
    }
    nextCheck = Date.now() + 120_000;
    return "enabled";
  };
}
