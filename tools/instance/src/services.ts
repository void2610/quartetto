import { setTimeout as delay } from "node:timers/promises";
import { connection, requireHost } from "@quartetto/connection";
import { check } from "@quartetto/connection/devices";
import { requireProfile } from "@quartetto/connection/profile";
import { SERVICES, type Service } from "@quartetto/connection/service";
import type { ConnectionProfile, ConnectionRole } from "@quartetto/core/pure/connection";
import { conductorCommand, foreground } from "./conductor.js";
import type { Env } from "./config.js";
import { controller, job } from "./jobs.js";
import { type Row, hubClient } from "./registry.js";
import { profileEnvironment } from "./setup.js";

const roles = {
  relay: "relay",
  runner: "runner",
  monitor: "hub",
  conductor: "hub",
} satisfies Record<Service, ConnectionRole>;

export function selected(args: string[]) {
  return [...new Set(args)].map((value) => {
    const service = SERVICES.find((s) => s === value);
    if (!service) throw new Error(`${SERVICES.join(" / ")} を指定してください`);
    return service;
  });
}

export function assignedHere(agents: Iterable<Row>, host: string) {
  for (const agent of agents) {
    if (agent.kind !== "conductor" || !agent.enabled) continue;
    const config = agent.config as Row | null;
    if (config?.relay_host === host) return true;
  }
  return false;
}

export async function configured(env: Env, profile: ConnectionProfile, requested: Service[]) {
  profileEnvironment(env);
  const host = requireHost(profile.host);
  if (env.QT_RELAY_HOST && env.QT_RELAY_HOST !== host)
    throw new Error("QT_RELAY_HOST と接続設定のホストが異なります");
  const withRelay = !!(profile.token_files?.relay && profile.operations);
  const services = requested.length
    ? requested
    : SERVICES.filter(
        (service) => profile.token_files?.[roles[service]] || (service === "runner" && withRelay),
      );
  if (services.includes("runner") && !profile.operations)
    throw new Error(
      "Runner の運用リポジトリがありません。quartetto init --repo owner/name を実行してください",
    );
  if (!services.length)
    throw new Error(
      "端末鍵がありません。quartetto setup または quartetto connection join を実行してください",
    );
  await Promise.all(
    // 承認前の鍵は Hub に未登録なので、待機する端末の本人確認には中継の鍵を使う。
    [
      ...new Set(
        services.map((service) =>
          service === "runner" && withRelay && !profile.token_files?.runner
            ? "relay"
            : roles[service],
        ),
      ),
    ].map(async (role) => {
      if (!profile.token_files?.[role]) throw new Error(`${role} の端末鍵がありません`);
      try {
        await check(env, role, true);
      } catch (error) {
        if (role !== "runner" || !withRelay) throw error;
        await check(env, "relay", true);
      }
    }),
  );
  if (!services.includes("conductor")) return services;
  const hub = connection("hub", env);
  const agents = await hubClient(hub.hubUrl, hub.token()).rows("agents");
  if (assignedHere(agents.values(), host)) return services;
  if (requested.length || !services.some((s) => roles[s] !== "hub"))
    throw new Error("このホストには有効な Conductor が割り当てられていません");
  return services.filter((s) => roles[s] !== "hub");
}

export async function services(
  env: Env,
  action: "start" | "stop" | "status" | "conductor",
  args: string[],
) {
  const list = selected(args);
  if (action === "start" && list.includes("conductor") && !list.includes("monitor"))
    list.unshift("monitor");
  const start = action === "start" || action === "conductor";
  const profile = start ? requireProfile(env) : null;
  const targets = profile
    ? await configured(env, profile, action === "conductor" ? ["conductor"] : list)
    : list.length
      ? list
      : [...SERVICES];
  const jobs = targets.map((service) => {
    const def = job(
      { ...env, QT_RUNNER_MANAGED: profile?.token_files?.relay ? "1" : undefined },
      process.platform,
      service,
      profile?.host ?? "",
    );
    return { def, api: controller(def) };
  });
  if (action === "stop") {
    for (const { def, api } of jobs.reverse()) console.log(`${def.service}  ${await api.stop()}`);
    return;
  }
  if (action === "status") {
    for (const { def, api } of jobs) {
      const state = api.inspect();
      const status = state.external
        ? "Nix で管理"
        : state.ready
          ? def.service === "conductor"
            ? "セッション起動済み"
            : "Hub 接続済み"
          : state.active
            ? "接続を確認中"
            : state.registered
              ? "停止中"
              : "未登録";
      console.log(`${def.service}  ${status}`);
    }
    return;
  }
  for (const { def, api } of jobs) {
    const state = api.inspect();
    if (state.external) throw new Error(`${def.service} は Nix で管理されています`);
    if (action === "conductor" && state.active)
      throw new Error("Conductor は起動済みです。quartetto attach を使ってください");
    if (def.service === "conductor") conductorCommand(env, action === "start");
  }
  if (action === "conductor") return foreground(env);
  for (const { def, api } of jobs) console.log(`${def.service}  ${api.start()}`);
  const deadline = Date.now() + 15_000;
  while (true) {
    const pending = jobs.filter(({ api }) => !api.inspect().ready);
    if (!pending.length) break;
    if (Date.now() >= deadline) {
      const logs = pending.map(({ def }) =>
        def.mac ? def.log : `journalctl --user -u ${def.label}.service`,
      );
      throw new Error(
        `${pending.map(({ def }) => def.service).join("、")} の起動・接続を確認できません。${logs.join("、")} を確認してください`,
      );
    }
    await delay(400);
  }
  console.log("起動と接続を確認しました。");
  if (targets.includes("conductor"))
    console.log("quartetto attach で Conductor の初回確認と会話ができます。");
}
