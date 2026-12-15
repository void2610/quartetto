import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
// ホスト情報の報告 (docs/design/agents-hosts.md)。人が台のラベルを書かず、入れた物は次の起動で台のラベルに出る
import { findExecutable, isExecutable } from "@quartetto/connection/executable";
import { configPath } from "@quartetto/connection/profile";
import { AGENT_EXECUTABLES } from "@quartetto/core/pure/agent-catalog";
import { providerKeyName } from "@quartetto/core/pure/agents-hosts";

export interface HostReport {
  labels: string[];
  /** 見つけた物の置き場所 (道具の名前ごと) */
  tools: Record<string, string[]>;
}

export interface HostProbeDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  home: string;
  readText: (path: string) => string | null;
  isExecutable: (path: string) => boolean;
  /** ディレクトリ直下のファイルの名前。無ければ空 */
  listFiles: (dir: string) => string[];
  /** "*" の段を含むパスを展開する */
  glob: (pattern: string) => string[];
  /** macOS の Spotlight でバンドル ID から .app を探す */
  findBundles: (bundleId: string) => Promise<string[]>;
}

const MAC_BUNDLES: Record<string, string> = {
  unity: "com.unity3d.UnityEditor5.x",
  unreal: "com.epicgames.UnrealEditor",
  xcode: "com.apple.dt.Xcode",
};

// WSL からは Windows の物がドライブの下に見える。ソースからビルドした Unreal はドライブの直下に置かれる
const WINDOWS_GLOBS: Record<string, string[]> = {
  unity: [
    "/mnt/*/Program Files/Unity/Hub/Editor/*/Editor/Unity.exe",
    "/mnt/*/Unity/Hub/Editor/*/Editor/Unity.exe",
  ],
  unreal: [
    "/mnt/*/Program Files/Epic Games/*/Engine/Binaries/Win64/UnrealEditor.exe",
    "/mnt/*/*/Engine/Binaries/Win64/UnrealEditor.exe",
  ],
};

// Unity Hub で置き場所を変えた Editor は、Hub の設定 (secondaryInstallPath.json) にだけ置き場所が残る
const UNITY_HUB_INSTALL_PATH = "/mnt/*/Users/*/AppData/Roaming/UnityHub/secondaryInstallPath.json";

/** "C:\\Unity\\Editors" を WSL から見たパス (/mnt/c/Unity/Editors) にする */
export function windowsToWslPath(path: string): string | null {
  const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(path.trim());
  const [, drive, tail] = m ?? [];
  if (drive === undefined) return null;
  const rest = (tail ?? "")
    .split(/[\\/]+/)
    .filter(Boolean)
    .join("/");
  return `/mnt/${drive.toLowerCase()}${rest ? `/${rest}` : ""}`;
}

function unityHubEditors(deps: HostProbeDeps): string[] {
  const found: string[] = [];
  for (const file of deps.glob(UNITY_HUB_INSTALL_PATH)) {
    let dir: unknown;
    try {
      dir = JSON.parse(deps.readText(file) ?? "null");
    } catch {
      continue;
    }
    const wsl = typeof dir === "string" ? windowsToWslPath(dir) : null;
    if (wsl) found.push(...deps.glob(`${wsl}/*/Editor/Unity.exe`));
  }
  return found;
}

// Claude API の Worker は、この台の claude-sdk-chat の設定から鍵を読む。鍵は有無だけを見て、値は報告に載せない
const ANTHROPIC_KEY_FILE = ".config/claude-sdk-chat/config.json";

function hasAnthropicKey(deps: HostProbeDeps): boolean {
  const text = deps.readText(join(deps.home, ANTHROPIC_KEY_FILE));
  if (!text) return false;
  try {
    const key = (JSON.parse(text) as { apiKey?: unknown }).apiKey;
    return typeof key === "string" && key.length > 0;
  } catch {
    return false;
  }
}

function providerLabels(deps: HostProbeDeps): string[] {
  const base = dirname(resolve(configPath({ ...deps.env, HOME: deps.home })));
  const names = ["providers", "keys"].flatMap((dir) =>
    deps.listFiles(join(base, dir)).filter(providerKeyName),
  );
  return [...new Set(names)].sort().map((name) => `key:${name}`);
}

function keyLabels(deps: HostProbeDeps, files: string[]) {
  const base = dirname(resolve(configPath({ ...deps.env, HOME: deps.home })));
  const labels = [...files];
  if (
    base === join(deps.home, ".config/quartetto") &&
    hasAnthropicKey(deps) &&
    !labels.includes("key:anthropic-api")
  ) {
    labels.push("key:anthropic-api");
    labels.sort();
  }
  return labels;
}

function isWsl(deps: HostProbeDeps): boolean {
  return /microsoft/i.test(deps.readText("/proc/version") ?? "");
}

export function hostReporter(deps: HostProbeDeps, send: (report: HostReport) => Promise<void>) {
  let reported: string | undefined;
  let busy = false;
  return async () => {
    if (busy) return;
    const files = providerLabels(deps);
    const names = files.join("\n");
    if (names === reported) return;
    busy = true;
    try {
      await send(await probeHost(deps, files));
      reported = names;
    } finally {
      busy = false;
    }
  };
}

export async function probeHost(
  deps: HostProbeDeps,
  files = providerLabels(deps),
): Promise<HostReport> {
  const labels: string[] = [];
  const tools: Record<string, string[]> = {};
  if (deps.platform === "darwin") {
    labels.push("os:macos");
    for (const [tool, bundleId] of Object.entries(MAC_BUNDLES)) {
      const found = await deps.findBundles(bundleId).catch(() => []);
      if (found.length > 0) tools[tool] = found;
    }
  } else if (deps.platform === "linux") {
    labels.push("os:linux");
    if (isWsl(deps)) {
      labels.push("os:windows");
      for (const [tool, patterns] of Object.entries(WINDOWS_GLOBS)) {
        const extra = tool === "unity" ? unityHubEditors(deps) : [];
        const found = [...new Set([...patterns.flatMap((p) => deps.glob(p)), ...extra])];
        if (found.length > 0) tools[tool] = found;
      }
    }
  }
  for (const cli of AGENT_EXECUTABLES) {
    const found = findExecutable(cli, deps.env, deps.home, deps.isExecutable);
    if (found) tools[cli] = [found];
  }
  for (const tool of Object.keys(tools).sort()) labels.push(`tool:${tool}`);
  labels.push(...keyLabels(deps, files));
  // 中継のエージェントが動いていれば、外のエージェントは中継の ssh でこの台に入れる
  labels.push("reach:ssh");
  return { labels, tools };
}

function globSync(pattern: string): string[] {
  const parts = pattern.split("/").filter(Boolean);
  let paths = ["/"];
  for (const part of parts) {
    const next: string[] = [];
    for (const base of paths) {
      if (part === "*") {
        let entries: string[] = [];
        try {
          entries = readdirSync(base);
        } catch {
          continue;
        }
        for (const entry of entries) next.push(join(base, entry));
      } else {
        const p = join(base, part);
        if (existsSync(p)) next.push(p);
      }
    }
    paths = next;
  }
  return paths;
}

export function defaultProbeDeps(env: NodeJS.ProcessEnv = process.env): HostProbeDeps {
  return {
    platform: process.platform,
    env,
    home: homedir(),
    readText: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    isExecutable,
    listFiles: (dir) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    glob: globSync,
    findBundles: (bundleId) =>
      new Promise((resolve) => {
        execFile(
          "/usr/bin/mdfind",
          [`kMDItemCFBundleIdentifier == '${bundleId}'`],
          { timeout: 15_000 },
          (err, stdout) => resolve(err ? [] : stdout.split("\n").filter(Boolean)),
        );
      }),
  };
}

/** Hub のホスト情報の報告の口。送れなくても中継は止めない */
export async function sendHostReport(
  hubUrl: string,
  host: string,
  token: string,
  report: HostReport,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `${hubUrl.replace(/\/+$/, "")}/v1/relay/${encodeURIComponent(host)}/report`;
  const res = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(report),
  });
  if (!res.ok) throw new Error(`ホスト情報の送信が拒否されました (${res.status})`);
}
