import { expect, it } from "vitest";
import {
  AGENT_EXECUTABLES,
  AGENT_KINDS,
  agentDefinition,
  agentKindLabel,
  initialAgent,
  localAgentDefaults,
  runsWithoutHost,
  usesApiProvider,
} from "../src/pure/agent-catalog.js";
import {
  WORKER_PROFILES,
  isRunnerKind,
  organizerTokenMode,
  organizerUnavailable,
  resolveAdapterKind,
  runnerAdapterKind,
  workerOperations,
} from "../src/pure/worker-profile.js";
import { WORKER_CONFIG_KEYS } from "../src/pure/worker.js";

it("すべての働き方から台ごとの操作・旧形式の設定・表示名を引ける", () => {
  const adapters = new Set<string>();
  for (const kind of AGENT_KINDS) {
    expect(agentDefinition(kind)?.label).toBeTruthy();
    if (kind === "conductor") continue;
    if (isRunnerKind(kind)) {
      const runner = runnerAdapterKind(kind);
      adapters.add(runner);
      expect(agentDefinition(runner)).toBe(agentDefinition(kind));
    }
    for (const start of ["container", "ssh"]) {
      const adapter = resolveAdapterKind("", kind, start);
      adapters.add(adapter);
      expect(agentDefinition(adapter)).toBe(agentDefinition(kind));
      expect(workerOperations(adapter, {})?.send).toBe(agentDefinition(kind)?.profile?.send);
      expect(WORKER_CONFIG_KEYS[adapter]).toBeDefined();
    }
  }
  expect(adapters).toEqual(new Set(Object.keys(WORKER_PROFILES)));
});

it("起動方式ごとに表示名と登録元を同じ宣言から引く", () => {
  expect(resolveAdapterKind("", "claude", "container")).toBe("claude-cloud");
  expect(resolveAdapterKind("", "claude", "relay")).toBe("claude-local");
  expect(agentKindLabel("claude-cli")).toBe("Claude（CLI）");
  expect(resolveAdapterKind("", "claude-cloud", "relay")).toBe("claude-cloud");
  expect(agentDefinition("constructor")).toBeUndefined();
});

it("提供先の鍵とモデルを使う種類はプロファイルが決める", () => {
  expect(AGENT_KINDS.filter(usesApiProvider)).toEqual(["claude-api"]);
  for (const kind of ["claude-local", "claude-cloud", "unknown", "constructor"]) {
    expect(usesApiProvider(kind)).toBe(false);
  }
});

it("追加のプラグインと整理役の認証方式は実際の起動方法に従う", () => {
  expect(
    Object.entries(WORKER_PROFILES)
      .filter(([, profile]) => profile.workerPlugin)
      .map(([kind]) => kind)
      .sort(),
  ).toEqual(["claude-api", "claude-cli", "claude-local"]);
  expect(organizerTokenMode("claude-api")).toBe("file");
  expect(organizerTokenMode("codex")).toBe("directory");
  expect(organizerTokenMode("muse")).toBe("redeem");
  expect(organizerUnavailable("muse", null)).toBeNull();
  expect(organizerUnavailable("codex", null)).toContain("ホスト");
  expect(organizerUnavailable("codex", "mac")).toBeNull();
  for (const kind of ["antigravity", "claude", "claude-cloud", "conductor", "unknown"])
    expect(organizerUnavailable(kind, "mac")).toContain("対応していません");
});

it("提供元のモデルは働き方で決まり、未知の名前は解釈しない", () => {
  expect(
    workerOperations("claude-api", { base_url: "https://example.org", model: "test" }),
  ).toMatchObject({ model_source: "config", model: "test" });
  expect(workerOperations("claude-api", {})?.model_source).toBe("work_kind");
  expect(agentDefinition("toString")).toBeUndefined();
  expect(workerOperations("unknown", {})).toBeNull();
});

it("ホストで検出する CLI とローカル登録の依存条件が一致する", () => {
  const tools = new Set<string>();
  for (const kind of AGENT_KINDS) {
    const agent = localAgentDefaults(kind);
    if (!agent) continue;
    const cli = agentDefinition(kind)?.executable;
    expect(agent.needs).toEqual([`tool:${cli}`]);
    if (cli) tools.add(cli);
  }
  expect(AGENT_EXECUTABLES).toEqual([...tools]);
  expect(localAgentDefaults("claude")?.config).toEqual({});
  expect(localAgentDefaults("codex")?.config).toEqual({ cli_path: "codex", model: null });
  expect(localAgentDefaults("claude-api")?.config).toEqual({ cli_path: "claude" });
  expect(localAgentDefaults("constructor")).toBeNull();
});

it("初期登録は実行に使う CLI とブラウザの操作先を区別する", () => {
  for (const kind of AGENT_KINDS) {
    const def = agentDefinition(kind);
    const agent = initialAgent(kind, "desk");
    if (!def?.profile) expect(agent).toBeNull();
    else if (def.profile.session === "browser") {
      expect(agent?.needs).toEqual(["reach:ssh"]);
      expect(agent?.config).toEqual({ control_host: "desk", mac_access: null });
    } else expect(agent).toEqual(localAgentDefaults(kind));
  }
  expect(initialAgent("constructor", "desk")).toBeNull();
});

it("台なしで照らすかはプロファイルと設定の形で決め、種類の名前では決めない", () => {
  for (const kind of AGENT_KINDS) {
    const def = agentDefinition(kind);
    const agent = initialAgent(kind, "desk");
    const browser = def?.profile?.session === "browser";
    expect(runsWithoutHost(kind, agent?.config ?? {})).toBe(browser);
    // 旧来の台付きの設定 (操作先の指定が無い) は台に縛る
    expect(runsWithoutHost(kind, { ssh_host: "desk", repo_root: "~/src" })).toBe(false);
  }
  expect(runsWithoutHost("constructor", { control_host: "desk" })).toBe(false);
});
