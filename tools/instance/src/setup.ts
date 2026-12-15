import { parseArgs } from "node:util";
import { check, enroll } from "@quartetto/connection/devices";
import { keyDestination, requireProfile } from "@quartetto/connection/profile";
import { AGENT_CATALOG, AGENT_KINDS, initialAgent } from "@quartetto/core/pure/agent-catalog";
import {
  CONNECTION_ROLES,
  type ConnectionProfile,
  type ConnectionRole,
  tokenVariable,
} from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { repositoryName } from "@quartetto/core/pure/operations";
import { type Env, type Instance, readAdmin, readInstance, root } from "./config.js";
import { type Registration, hubClient } from "./registry.js";

export function registrationPlan(
  config: Instance,
  profile: ConnectionProfile,
  agents: string[],
  project?: string,
  controlHost?: string,
): Registration[] {
  const operations = profile.operations;
  if (!operations) throw new Error("quartetto init でリポジトリを指定してください");
  if (!["darwin", "linux"].includes(process.platform))
    throw new Error("macOS または Linux の環境で実行してください");
  const host = config.host;
  const plan: Registration[] = [];
  const pools = new Map<string, string>();
  const common = { enabled: true, max_concurrency: null };
  const conductor = AGENT_CATALOG.claude.usage.poolId;
  pools.set(conductor, AGENT_CATALOG.claude.label);
  const workers = [...new Set(agents)].map((kind) => {
    const agent = initialAgent(kind, controlHost ?? host);
    if (!agent)
      throw new Error(
        `--agents は ${AGENT_KINDS.filter((id) => initialAgent(id, host)).join(", ")} から選んでください`,
      );
    if (agent.pool_id) pools.set(agent.pool_id, agent.name);
    return agent;
  });
  if (
    controlHost !== undefined &&
    (!isSlug(controlHost) || !workers.some((agent) => "control_host" in agent.config))
  )
    throw new Error(
      "--control-host にはブラウザを操作するホストの ID を指定し、--agents にブラウザ型の AI を含めてください",
    );
  for (const [id, description] of pools)
    plan.push({ resource: "pools", id, data: { description, capacity: null, paused_until: null } });
  plan.push({
    resource: "hosts",
    id: host,
    data: {
      ...common,
      name: host,
      start: "relay",
      sort_order: 10,
      max_concurrency: 1,
      one_lease_per_project: true,
      access_policy: null,
      config: { ssh_host: host, repo_root: config.repo_root, platform: process.platform },
    },
  });
  plan.push({
    resource: "agents",
    id: "conductor",
    data: {
      ...common,
      name: "Conductor",
      kind: "conductor",
      pool_id: conductor,
      needs: [],
      abilities: ["coding", "see:image"],
      config: { relay_host: host },
      sort_order: 0,
    },
  });
  for (const [i, agent] of workers.entries())
    plan.push({
      resource: "agents",
      id: agent.kind,
      data: { ...common, ...agent, abilities: ["coding"], sort_order: (i + 1) * 10 },
    });
  const repo = project ? repositoryName(project) : operations.repository;
  const isSelf = repo === operations.repository;
  const name = repo.split("/")[1] ?? "";
  const id = isSelf
    ? "quartetto"
    : name
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+/, "")
        .slice(0, 63);
  if (!isSelf && (!id || id === "quartetto"))
    throw new Error("プロジェクトの ID が重複するためコンソールで登録してください");
  plan.push({
    resource: "projects",
    id,
    data: {
      name: isSelf ? "Quartetto" : name,
      repo,
      status: "active",
      config: {
        branch_policy: { base: "main", mode: "pr" },
        default_requires: ["coding"],
        ...(isSelf ? { local: { host, path: root.replace(/\/$/, "") } } : {}),
      },
    },
  });
  return plan;
}

export function assertProvisioned(config: Instance) {
  if (config.mode === "create" && !config.cloudflare?.deployed?.includes("hub"))
    throw new Error(
      "未確認の Hub に管理鍵を送信できません。先に quartetto deploy hub を実行してください",
    );
}

export function profileEnvironment(env: Env) {
  if (
    env.QT_HUB_TOKEN ||
    env.HUB_TOKEN ||
    env.RELAY_AGENT_TOKEN ||
    CONNECTION_ROLES.some((role) => env[tokenVariable(role)])
  )
    throw new Error("環境変数に既存の接続鍵があります。端末の設定と混在させずに実行してください");
}

export async function managementHub(env: Env, config: Instance) {
  assertProvisioned(config);
  profileEnvironment(env);
  const admin = readAdmin(env);
  const hub = hubClient(config.hub_url, admin);
  const self = await hub.self();
  if (self?.admin !== true) throw new Error("初期登録には管理鍵が必要です");
  return { admin, hub, self };
}

export async function setup(env: Env, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      agents: { type: "string", default: "claude" },
      project: { type: "string" },
      "control-host": { type: "string" },
    },
  });
  const config = readInstance(env);
  const profile = requireProfile(env);
  const plan = registrationPlan(
    config,
    profile,
    values.agents.split(",").map((item) => item.trim()),
    values.project,
    values["control-host"],
  );
  const { admin, hub, self } = await managementHub(env, config);
  const control = values["control-host"];
  if (control && control !== config.host && !(await hub.rows("hosts")).get(control)?.enabled)
    throw new Error("操作ホストを先に Hub に登録し、有効にしてください");
  const roles: ConnectionRole[] =
    self.runner_host === config.host ||
    (Array.isArray(self.runner_hosts) && self.runner_hosts.includes(config.host))
      ? [...CONNECTION_ROLES]
      : ["hub", "relay"];
  const needed: ConnectionRole[] = [];
  for (const role of roles) {
    if (profile.token_files?.[role]) await check(env, role, true);
    else {
      keyDestination(env, profile, role, "create");
      needed.push(role);
    }
  }
  const created = await hub.register(plan);
  for (const role of needed) {
    await enroll(env, role, admin);
    await check(env, role, true);
  }
  console.log(
    `新規登録 ${created.length} 件、発行した端末鍵 ${needed.length} 件。${roles.join(" / ")} の接続を確認しました。`,
  );
  return { created, needed };
}
