import { describe, expect, it } from "vitest";
import { type HostProbeDeps, probeHost } from "../src/host-report.js";

function deps(over: Partial<HostProbeDeps>): HostProbeDeps {
  return {
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin", USER: "u" },
    home: "/home/u",
    readText: () => null,
    isExecutable: () => false,
    glob: () => [],
    findBundles: async () => [],
    ...over,
  };
}

describe("台の報告", () => {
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
