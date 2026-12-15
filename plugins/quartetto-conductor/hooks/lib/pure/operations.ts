import { AGENT_CATALOG, type AgentKind, publicAgentKind } from "./agent-catalog.js";

type HandoffMap = Partial<Record<Exclude<AgentKind, "conductor">, Exclude<AgentKind, "conductor">>>;

export interface Operations {
  limit_handoffs?: HandoffMap;
  repository: string;
  runner_owners?: string[];
  github_auth_hosts?: string[];
  organizer_environment_id?: string;
}

const ownerPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i;

export function repositoryName(input: string): string {
  const [owner, name, ...extra] = input.split("/");
  if (
    !owner ||
    !ownerPattern.test(owner) ||
    !name ||
    !/^[a-z0-9._-]+$/i.test(name) ||
    /^\.{1,2}$/.test(name) ||
    extra.length
  ) {
    throw new Error("repository には GitHub の owner/name を設定してください");
  }
  return input.toLowerCase();
}

// 同名のフォークや別ホストに置いた作業コピーで Conductor が起動しないよう、完全な remote を比較する。
export function githubRepository(remote: string): string | null {
  const match =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com(?::22)?\/|(?:git@)?github(?:\.com)?:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(
      remote.trim(),
    );
  if (!match?.[1]) return null;
  try {
    return repositoryName(match[1]);
  } catch {
    return null;
  }
}

export function limitHandoffOf(operations: Operations | undefined, kind: string) {
  const source = publicAgentKind(kind);
  return source && source !== "conductor" ? (operations?.limit_handoffs?.[source] ?? null) : null;
}

function handoffs(value: unknown): HandoffMap | undefined {
  if (value === undefined) return;
  const worker = (name: unknown) =>
    typeof name === "string" && name !== "conductor" && Object.hasOwn(AGENT_CATALOG, name);
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(([from, to]) => !worker(from) || !worker(to) || from === to)
  )
    throw new Error("limit_handoffs は別の担当種別への対応表です");
  return value as HandoffMap;
}

export function parseOperations(value: unknown): Operations {
  const obj = value as Record<string, unknown> | null;
  if (
    !obj ||
    typeof obj !== "object" ||
    Object.keys(obj).some(
      (key) =>
        ![
          "repository",
          "runner_owners",
          "organizer_environment_id",
          "github_auth_hosts",
          "limit_handoffs",
        ].includes(key),
    ) ||
    typeof obj.repository !== "string"
  )
    throw new Error(
      "operations には repository、runner_owners、organizer_environment_id、github_auth_hosts、limit_handoffs を指定できます",
    );
  const limits = handoffs(obj.limit_handoffs);
  const owners = obj.runner_owners;
  if (
    owners !== undefined &&
    (!Array.isArray(owners) || owners.some((o) => typeof o !== "string" || !ownerPattern.test(o)))
  )
    throw new Error("runner_owners には GitHub のユーザー名または組織名の配列を指定してください");
  const trustedHosts = obj.github_auth_hosts;
  if (
    trustedHosts !== undefined &&
    (!Array.isArray(trustedHosts) ||
      trustedHosts.some((host) => typeof host !== "string" || !/^[a-z0-9][a-z0-9.-]*$/i.test(host)))
  )
    throw new Error("github_auth_hosts は信頼する SSH ホスト名の配列です");
  const environment = obj.organizer_environment_id;
  if (
    environment !== undefined &&
    (typeof environment !== "string" || !/^env_[a-zA-Z0-9_-]+$/.test(environment))
  )
    throw new Error("organizer_environment_id が不正です");
  return {
    repository: repositoryName(obj.repository),
    ...(limits ? { limit_handoffs: limits } : {}),
    ...(trustedHosts ? { github_auth_hosts: [...new Set(trustedHosts)] } : {}),
    ...(owners
      ? { runner_owners: [...new Set(owners.map((owner: string) => owner.toLowerCase()))] }
      : {}),
    ...(environment ? { organizer_environment_id: environment } : {}),
  };
}

export function resolveOperations(
  env: Record<string, string | undefined>,
  settings?: Operations,
): Operations | undefined {
  const repository = env.QT_REPOSITORY?.trim();
  if (!repository && !settings) return;
  const environment = env.QT_ORGANIZER_ENVIRONMENT_ID?.trim();
  const local =
    repository && repository.toLowerCase() !== settings?.repository ? undefined : settings;
  return parseOperations({
    ...local,
    repository: repository || local?.repository,
    ...(environment ? { organizer_environment_id: environment } : {}),
  });
}
