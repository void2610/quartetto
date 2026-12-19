import { isMuseThread } from "./muse-run.js";

export interface ThreadTarget {
  urlKey: string;
  ownerKey: string;
  validUrl: (url: unknown) => url is string;
}

// Hub・Conductor・Console が共有する宣言。実行に必要な関数は各アダプターで実装する。
export type WorkerProfile = (
  | { session: "browser"; thread: ThreadTarget }
  | { session: "remote" | "cli"; thread?: never }
) & {
  hostFolder: boolean;
  workerPlugin?: boolean;
  organizerToken?: "file" | "directory" | "redeem";
  model: "work_kind" | "api" | "config" | "none";
  reuse: boolean;
  interrupt: boolean;
  send: "midway" | "after_turn";
  approval: boolean;
  publish: boolean;
};

const claudeSession = {
  session: "remote",
  hostFolder: false,
  model: "work_kind",
  reuse: true,
  interrupt: true,
  send: "midway",
  approval: false,
  publish: true,
} as const;

const headless = {
  session: "cli",
  hostFolder: false,
  model: "config",
  reuse: true,
  interrupt: false,
  send: "midway",
  approval: false,
  publish: false,
} as const;

export const API_AUTH_ENVS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;
export type ConfigKey = "string" | "string|null" | "string?" | readonly string[];
type RequiredKeys = Record<string, Exclude<ConfigKey, "string?">>;
interface Definition {
  label: string;
  logo?: "claude" | "muse" | "antigravity" | "codex";
  command?: string;
  executable?: string;
  tone?: "violet" | "blue";
  video?: boolean;
  config: Record<string, ConfigKey>;
  legacy: RequiredKeys;
  agentKindLabel?: string;
  usage?: { poolId: string; measureEveryMs: number; measuredBy: string };
  profile?: WorkerProfile;
  runner?: string;
  byHost?: { relay: string; container: string };
}

const cli = { cli_path: "string", model: "string|null" } as const;
const host = { ssh_host: "string", repo_root: "string" } as const;
const platformHost = (platform: readonly string[]) => ({
  ssh_host: host.ssh_host,
  platform,
  repo_root: host.repo_root,
});
const relay = { relay_host: "string" } as const;
const api = { api_key_file: "string", ...cli } as const;
const commandLine = { config: cli, legacy: { ...host, ...cli }, profile: headless };

export const AGENT_CATALOG = {
  conductor: { label: "Conductor", logo: "claude", config: relay, legacy: relay },
  claude: {
    label: "Claude",
    logo: "claude",
    command: "claude",
    executable: "claude",
    runner: "claude-cli",
    byHost: { relay: "claude-local", container: "claude-cloud" },
    config: {},
    legacy: platformHost(["darwin", "linux"]),
    usage: {
      measuredBy: "claude-local",
      poolId: "claude-subscription",
      measureEveryMs: 5 * 60_000,
    },
    profile: { ...claudeSession, hostFolder: true, workerPlugin: true },
  },
  "claude-api": {
    label: "Claude API",
    agentKindLabel: "Claude（API）",
    logo: "claude",
    command: "claude -p",
    executable: "claude",
    runner: "claude-api",
    config: { cli_path: "string" },
    legacy: {
      ...platformHost(["darwin"]),
      cli_path: cli.cli_path,
      api_key_file: api.api_key_file,
      model: cli.model,
    },
    profile: {
      ...headless,
      hostFolder: true,
      model: "api",
      workerPlugin: true,
      organizerToken: "file",
    },
  },
  muse: {
    label: "Muse",
    runner: "muse",
    agentKindLabel: "Web",
    logo: "muse",
    tone: "violet",
    video: false,
    // Muse は計測のたびにブラウザを開くため間隔を空ける。
    usage: { measuredBy: "muse", poolId: "muse-subscription", measureEveryMs: 15 * 60_000 },
    config: { control_host: "string" },
    legacy: { ...host, mac_access: "string|null" },
    profile: {
      organizerToken: "redeem",
      session: "browser",
      thread: { urlKey: "task_url", ownerKey: "muse_control_host", validUrl: isMuseThread },
      hostFolder: false,
      model: "none",
      reuse: false,
      interrupt: true,
      send: "midway",
      approval: true,
      publish: false,
    },
  },
  antigravity: {
    ...commandLine,
    profile: { ...headless, hostFolder: true },
    label: "Antigravity",
    executable: "agy",
    runner: "antigravity",
    logo: "antigravity",
    usage: { measuredBy: "antigravity", poolId: "google-pro", measureEveryMs: 5 * 60_000 },
  },
  codex: {
    ...commandLine,
    label: "Codex",
    executable: "codex",
    runner: "codex",
    logo: "codex",
    usage: { measuredBy: "codex", poolId: "chatgpt-subscription", measureEveryMs: 5 * 60_000 },
    profile: { ...headless, hostFolder: true, organizerToken: "directory" },
  },
} as const satisfies Record<string, Definition>;

export type AgentKind = keyof typeof AGENT_CATALOG;
export const AGENT_KINDS = Object.keys(AGENT_CATALOG) as [AgentKind, ...AgentKind[]];
export type MeteredKind = {
  [K in AgentKind]: (typeof AGENT_CATALOG)[K] extends { usage: unknown } ? K : never;
}[AgentKind];
export type MeteredAdapter = (typeof AGENT_CATALOG)[MeteredKind]["usage"]["measuredBy"];
export const METERED_KINDS = AGENT_KINDS.filter(
  (kind): kind is MeteredKind => "usage" in AGENT_CATALOG[kind],
);
const definitions: Record<AgentKind, Definition> = AGENT_CATALOG;

export const AGENT_EXECUTABLES = [
  ...new Set(AGENT_KINDS.flatMap((kind) => definitions[kind].executable ?? [])),
];

export function localAgentDefaults(kind: string) {
  if (!Object.hasOwn(definitions, kind)) return null;
  const def = definitions[kind as AgentKind];
  if (!def.executable) return null;
  return {
    kind: kind as AgentKind,
    name: def.label,
    needs: [`tool:${def.executable}`],
    pool_id: def.usage?.poolId ?? null,
    config: {
      ...("cli_path" in def.config ? { cli_path: def.executable } : {}),
      ...("model" in def.config ? { model: null } : {}),
    },
  };
}

export function initialAgent(kind: string, controlHost: string) {
  if (!Object.hasOwn(definitions, kind)) return null;
  const def = definitions[kind as AgentKind];
  if (def.profile?.session !== "browser") return localAgentDefaults(kind);
  return {
    kind: kind as AgentKind,
    name: def.label,
    needs: ["reach:ssh"],
    pool_id: def.usage?.poolId ?? null,
    config: { control_host: controlHost, mac_access: null },
  };
}

export function agentDefinition(kind: string): Definition | undefined {
  const agent = publicAgentKind(kind);
  return agent ? definitions[agent] : undefined;
}

/**
 * 台を持たずに動くエージェントか。ブラウザの会話で動く種類 (profile.session が browser) で、
 * 今の形の設定 (操作する台の指定など) がそろっているときだけ台なしで照らす。旧来の台付きの設定は台に縛る
 */
export function runsWithoutHost(kind: string, config: Record<string, unknown>): boolean {
  const def = agentDefinition(kind);
  if (def?.profile?.session !== "browser") return false;
  const keys = Object.keys(def.config);
  return keys.length > 0 && keys.every((key) => typeof config[key] === "string");
}

export function hostAdapter(kind: string, start?: string): string {
  if (!Object.hasOwn(definitions, kind)) return kind;
  const mapping = definitions[kind as AgentKind].byHost;
  return mapping ? mapping[start === "container" ? "container" : "relay"] : kind;
}

export function usesApiProvider(kind: string) {
  return agentDefinition(kind)?.profile?.model === "api";
}

export function agentPoolId(agent: { kind?: string; pool_id?: string | null }): string | null {
  return agent.pool_id ?? agentDefinition(agent.kind ?? "")?.usage?.poolId ?? null;
}

export function agentKindLabel(kind: string): string {
  return variantOf(kind)?.label ?? agentDefinition(kind)?.agentKindLabel ?? kind;
}

export function publicAgentKind(kind: string): AgentKind | null {
  const agent = variantOf(kind)?.agent ?? kind;
  if (!Object.hasOwn(definitions, agent)) return null;
  return agent as AgentKind;
}

// 一つの担当に複数の起動方式がある場合は、方式ごとに実行と旧形式の設定を定義する
const { claude, conductor, ...others } = AGENT_CATALOG;
const variants = {
  "claude-local": {
    agent: "claude",
    label: "Claude（ローカル）",
    legacy: claude.legacy,
    profile: claude.profile,
  },
  "claude-cli": {
    agent: "claude",
    label: "Claude（CLI）",
    legacy: claude.legacy,
    profile: { ...headless, model: "work_kind", hostFolder: true, workerPlugin: true },
  },
  "claude-cloud": {
    agent: "claude",
    label: "Claude（クラウド）",
    legacy: { environment_id: "string" },
    // 過去の履歴の読み取り用。現在の操作対象には出さない。
    profile: { ...claudeSession, interrupt: false, reuse: false, publish: false },
  },
} as const satisfies Record<
  string,
  { agent: AgentKind; label: string; legacy: RequiredKeys; profile: WorkerProfile }
>;

function variantOf(kind: string) {
  return Object.hasOwn(variants, kind) ? variants[kind as keyof typeof variants] : undefined;
}

const adapters = { ...others, ...variants };
export type WorkerKind = keyof typeof adapters;
export type ThreadKind = {
  [K in keyof typeof adapters]: (typeof adapters)[K]["profile"] extends { session: "browser" }
    ? K
    : never;
}[keyof typeof adapters];
export const WORKER_PROFILES = Object.fromEntries(
  Object.entries(adapters).map(([k, v]) => [k, v.profile]),
) as Readonly<Record<WorkerKind, WorkerProfile>>;
export const LEGACY_CONFIG = Object.fromEntries<RequiredKeys>(
  Object.entries({ ...adapters, conductor }).map(([k, v]) => [k, v.legacy]),
);
