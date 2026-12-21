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
  /** 探したのに見つからなかった物と、その理由 */
  notes?: Record<string, string>;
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

// Spotlight の索引が無い場所や索引を止めた台でも、Unity Hub の既定の置き場所と Hub の設定から見つける
const MAC_UNITY_GLOBS = (home: string) => [
  "/Applications/Unity/Hub/Editor/*/Unity.app",
  `${home}/Applications/Unity/Hub/Editor/*/Unity.app`,
  "/Applications/Unity/Unity.app",
];
const LINUX_UNITY_GLOBS = (home: string) => [`${home}/Unity/Hub/Editor/*/Editor/Unity`];
const UNITY_HUB_SETTINGS = {
  darwin: (home: string) =>
    `${home}/Library/Application Support/UnityHub/secondaryInstallPath.json`,
  linux: (home: string) => `${home}/.config/UnityHub/secondaryInstallPath.json`,
};

function localUnityEditors(deps: HostProbeDeps, mac: boolean): string[] {
  const found = (mac ? MAC_UNITY_GLOBS : LINUX_UNITY_GLOBS)(deps.home).flatMap((p) => deps.glob(p));
  const settings = (mac ? UNITY_HUB_SETTINGS.darwin : UNITY_HUB_SETTINGS.linux)(deps.home);
  try {
    const dir = JSON.parse(deps.readText(settings) ?? "null");
    if (typeof dir === "string" && dir.startsWith("/"))
      found.push(
        ...deps.glob(`${dir.replace(/\/+$/, "")}/*/${mac ? "Unity.app" : "Editor/Unity"}`),
      );
  } catch {}
  return found;
}

/** QT_UNITY_PATH で端末の人が置き場所を明示する。Windows の書き方は WSL から見たパスにする */
function configuredUnity(deps: HostProbeDeps, wsl: boolean) {
  const raw = deps.env.QT_UNITY_PATH?.trim();
  if (!raw) return { found: [] as string[], missing: [] as string[] };
  const entries = raw
    .split(wsl ? /[;\n]/ : /[:\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
  const found: string[] = [];
  const missing: string[] = [];
  for (const entry of entries) {
    const path = wsl ? (windowsToWslPath(entry) ?? entry) : entry;
    if (deps.glob(path).length > 0) found.push(path);
    else missing.push(entry);
  }
  return { found, missing };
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
  const notes: Record<string, string> = {};
  const wsl = deps.platform === "linux" && isWsl(deps);
  let spotlight: string | null = null;
  if (deps.platform === "darwin") {
    labels.push("os:macos");
    for (const [tool, bundleId] of Object.entries(MAC_BUNDLES)) {
      const found = await deps.findBundles(bundleId).catch((error: unknown) => {
        spotlight = error instanceof Error ? error.message : String(error);
        return [];
      });
      if (found.length > 0) tools[tool] = found;
    }
  } else if (deps.platform === "linux") {
    labels.push("os:linux");
    if (wsl) {
      labels.push("os:windows");
      for (const [tool, patterns] of Object.entries(WINDOWS_GLOBS)) {
        const extra = tool === "unity" ? unityHubEditors(deps) : [];
        const found = [...new Set([...patterns.flatMap((p) => deps.glob(p)), ...extra])];
        if (found.length > 0) tools[tool] = found;
      }
    }
  }
  if (deps.platform === "darwin" || deps.platform === "linux") {
    const local = wsl ? [] : localUnityEditors(deps, deps.platform === "darwin");
    const configured = configuredUnity(deps, wsl);
    const unity = [...new Set([...(tools.unity ?? []), ...local, ...configured.found])];
    if (unity.length > 0) tools.unity = unity;
    if (configured.missing.length > 0)
      notes.unity = `QT_UNITY_PATH のパスが見つかりません: ${configured.missing.join(", ")}`;
    else if (unity.length === 0)
      notes.unity = `Unity の Editor が見つかりません (${
        deps.platform === "darwin"
          ? `Spotlight${spotlight ? ` は失敗: ${spotlight}` : ""}、/Applications/Unity/Hub/Editor、Unity Hub の設定`
          : wsl
            ? "Windows の Unity Hub の既定の置き場所と Unity Hub の設定"
            : "~/Unity/Hub/Editor と Unity Hub の設定"
      } を探しました)。置き場所が別なら QT_UNITY_PATH に Editor のパスを書いてください`;
  }
  for (const cli of AGENT_EXECUTABLES) {
    const found = findExecutable(cli, deps.env, deps.home, deps.isExecutable);
    if (found) tools[cli] = [found];
  }
  for (const tool of Object.keys(tools).sort()) labels.push(`tool:${tool}`);
  labels.push(...keyLabels(deps, files));
  // 中継のエージェントが動いていれば、外のエージェントは中継の ssh でこの台に入れる
  labels.push("reach:ssh");
  return { labels, tools, ...(Object.keys(notes).length > 0 ? { notes } : {}) };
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
      new Promise((resolve, reject) => {
        execFile(
          "/usr/bin/mdfind",
          [`kMDItemCFBundleIdentifier == '${bundleId}'`],
          { timeout: 15_000 },
          (err, stdout) => (err ? reject(err) : resolve(stdout.split("\n").filter(Boolean))),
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
