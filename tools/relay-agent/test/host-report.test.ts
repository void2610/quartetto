import { AGENT_EXECUTABLES } from "@quartetto/core/pure/agent-catalog";
import { describe, expect, it } from "vitest";
import {
  type HostProbeDeps,
  hostReporter,
  probeHost,
  windowsToWslPath,
} from "../src/host-report.js";

function deps(over: Partial<HostProbeDeps>): HostProbeDeps {
  return {
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin", USER: "u" },
    home: "/home/u",
    readText: () => null,
    isExecutable: () => false,
    listFiles: () => [],
    glob: () => [],
    findBundles: async () => [],
    ...over,
  };
}

describe("台の報告", () => {
  it("接続中は提供先の名前が変わった時だけ再調査し、失敗した報告を再試行する", async () => {
    let names = ["relay"];
    let probes = 0;
    const sent: string[][] = [];
    let fail = false;
    const update = hostReporter(
      deps({
        listFiles: () => names,
        findBundles: async () => {
          probes++;
          return [];
        },
      }),
      async (report) => {
        if (fail) throw new Error("offline");
        sent.push(report.labels.filter((x) => x.startsWith("key:")));
      },
    );
    await Promise.all([update(), update()]);
    const first = probes;
    expect(first).toBeGreaterThan(0);
    names = ["relay", "runner"];
    await update();
    expect(probes).toBe(first);
    names.push("demo");
    fail = true;
    await expect(update()).rejects.toThrow("offline");
    fail = false;
    await update();
    await update();
    names = [];
    await update();
    expect(sent).toEqual([[], ["key:demo"], []]);
  });
  it("別の設定を使うときは既定の API 鍵の名前や SDK 設定を調べない", async () => {
    const folders: string[] = [];
    const report = await probeHost(
      deps({
        env: { QT_CONNECTION_FILE: "/home/u/test instance/connection.json" },
        listFiles: (dir) => {
          folders.push(dir);
          return dir.endsWith("/providers") ? ["demo"] : [];
        },
        readText: (path) => {
          if (path.includes("claude-sdk-chat")) throw new Error("既定の設定");
          return null;
        },
      }),
    );
    expect(folders).toEqual(["/home/u/test instance/providers", "/home/u/test instance/keys"]);
    expect(report.labels.filter((name) => name.startsWith("key:"))).toEqual(["key:demo"]);
  });
  it("claude-sdk-chat の設定に API キーがあれば key:anthropic-api を付け、鍵の値は載せない", async () => {
    const key = "sk-test-value";
    const withKey = await probeHost(
      deps({
        readText: (p) =>
          p === "/home/u/.config/claude-sdk-chat/config.json"
            ? JSON.stringify({ apiKey: key })
            : null,
      }),
    );
    expect(withKey.labels).toEqual(["os:macos", "key:anthropic-api", "reach:ssh"]);
    expect(JSON.stringify(withKey)).not.toContain(key);
    const empty = await probeHost(
      deps({ readText: (p) => (p.endsWith("config.json") ? '{"apiKey":""}' : null) }),
    );
    expect(empty.labels).not.toContain("key:anthropic-api");
  });

  it("鍵の置き場のファイル名から key:<名前> のラベルを作り、鍵の値は載せない", async () => {
    const read: string[] = [];
    const report = await probeHost(
      deps({
        listFiles: (dir) =>
          dir === "/home/u/.config/quartetto/keys"
            ? [
                "provider-b",
                "provider-a",
                ".DS_Store",
                "Bad Name",
                "runner",
                "relay",
                "request",
                "hub",
                "admin",
              ]
            : dir.endsWith("/providers")
              ? ["provider-a", "provider-c"]
              : [],
        readText: (p) => {
          read.push(p);
          return p.includes("/keys/") ? "sk-test-value" : null;
        },
      }),
    );
    // 鍵のファイルの中身は読まない (有無だけを見る)
    expect(read.filter((p) => p.includes("/keys/"))).toEqual([]);
    expect(report.labels).toEqual([
      "os:macos",
      "key:provider-a",
      "key:provider-b",
      "key:provider-c",
      "reach:ssh",
    ]);
    expect(JSON.stringify(report)).not.toContain("sk-test-value");
    // claude-sdk-chat の鍵と同名のファイルがあっても、ラベルは 1 つだけ
    const both = await probeHost(
      deps({
        listFiles: () => ["anthropic-api"],
        readText: (p) =>
          p === "/home/u/.config/claude-sdk-chat/config.json"
            ? JSON.stringify({ apiKey: "sk-test-value" })
            : null,
      }),
    );
    expect(both.labels).toEqual(["os:macos", "key:anthropic-api", "reach:ssh"]);
  });

  it("macOS では Spotlight で見つけた物を tool: のラベルにし、claude と中継の ssh を足す", async () => {
    const bundles: Record<string, string[]> = {
      "com.unity3d.UnityEditor5.x": ["/Applications/Unity/Hub/Editor/6000.0.0f1/Unity.app"],
      "com.epicgames.UnrealEditor": ["/src/UnrealEngine/Engine/Binaries/Mac/UnrealEditor.app"],
    };
    const report = await probeHost(
      deps({
        findBundles: async (id) => bundles[id] ?? [],
        isExecutable: (p) => p === "/opt/homebrew/bin/claude" || p === "/opt/homebrew/bin/agy",
      }),
    );
    expect(report.labels).toEqual([
      "os:macos",
      "tool:agy",
      "tool:claude",
      "tool:unity",
      "tool:unreal",
      "reach:ssh",
    ]);
    expect(report.tools.claude).toEqual(["/opt/homebrew/bin/claude"]);
    expect(report.tools.xcode).toBeUndefined();
  });

  it("WSL では Windows の物をドライブの下から探し、OS は linux と windows の両方にする", async () => {
    const report = await probeHost(
      deps({
        platform: "linux",
        readText: (p) =>
          p === "/proc/version" ? "Linux version 6.6 (microsoft-standard-WSL2)" : null,
        glob: (p) =>
          p === "/mnt/*/*/Engine/Binaries/Win64/UnrealEditor.exe"
            ? ["/mnt/d/UnrealEngine/Engine/Binaries/Win64/UnrealEditor.exe"]
            : [],
        isExecutable: (p) => p === "/usr/bin/claude",
      }),
    );
    expect(report.labels).toEqual([
      "os:linux",
      "os:windows",
      "tool:claude",
      "tool:unreal",
      "reach:ssh",
    ]);
  });

  it("WSL では Unity Hub で置き場所を変えた Editor も、Hub の設定から見つける", async () => {
    const hubSetting = "/mnt/c/Users/u/AppData/Roaming/UnityHub/secondaryInstallPath.json";
    const report = await probeHost(
      deps({
        platform: "linux",
        readText: (p) =>
          p === "/proc/version"
            ? "Linux version 6.6 (microsoft-standard-WSL2)"
            : p === hubSetting
              ? JSON.stringify("C:\\Unity\\Editors")
              : null,
        glob: (p) =>
          p === "/mnt/*/Users/*/AppData/Roaming/UnityHub/secondaryInstallPath.json"
            ? [hubSetting]
            : p === "/mnt/c/Unity/Editors/*/Editor/Unity.exe"
              ? ["/mnt/c/Unity/Editors/6000.3.10f1/Editor/Unity.exe"]
              : [],
      }),
    );
    expect(report.labels).toEqual(["os:linux", "os:windows", "tool:unity", "reach:ssh"]);
    expect(report.tools.unity).toEqual(["/mnt/c/Unity/Editors/6000.3.10f1/Editor/Unity.exe"]);
  });

  it("Windows のパスを WSL から見たパスにする", () => {
    expect(windowsToWslPath("C:\\Unity\\Editors")).toBe("/mnt/c/Unity/Editors");
    expect(windowsToWslPath("D:/Game Editors/")).toBe("/mnt/d/Game Editors");
    expect(windowsToWslPath("relative\\path")).toBeNull();
  });

  it("WSL でない Linux では Windows の物を探さない", async () => {
    let globbed = false;
    const report = await probeHost(
      deps({
        platform: "linux",
        readText: () => "Linux version 6.6",
        glob: () => {
          globbed = true;
          return [];
        },
      }),
    );
    expect(globbed).toBe(false);
    expect(report.labels).toEqual(["os:linux", "reach:ssh"]);
  });
});

it("カタログで定義した全 CLI の実行場所を報告する", async () => {
  const report = await probeHost(deps({ isExecutable: (path) => path.startsWith("/bin/") }));
  for (const tool of AGENT_EXECUTABLES) {
    expect(report.labels).toContain(`tool:${tool}`);
    expect(report.tools[tool]).toEqual([`/bin/${tool}`]);
  }
});
