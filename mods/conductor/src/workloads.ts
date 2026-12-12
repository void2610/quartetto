/** 作業名は Hub のタスク、プロセスの判定、通知の重複排除で共用する。 */
export interface Workload extends Demand {
  alertMb: number;
  binary: string;
  projectMarker?: string;
  projectPath?: (command: string) => string | null;
  isChild?: (command: string) => boolean;
}

export const WORKLOADS: readonly Workload[] = [
  {
    id: "unity",
    allowFirst: true,
    label: "Unity",
    estimateMb: 4096,
    alertMb: 8192,
    binary: "Unity.app/Contents/MacOS/Unity",
    projectMarker: "ProjectSettings/ProjectVersion.txt",
    projectPath: (cmd) => /-projectPath\s+(.+?)(?=\s+-[A-Za-z]|$)/.exec(cmd)?.[1] ?? null,
    isChild: (cmd) => /\s-adb2(\s|$)/.test(cmd),
  },
  {
    id: "unreal",
    label: "Unreal Editor",
    estimateMb: 8192,
    alertMb: 16384,
    binary: "UnrealEditor.app/Contents/MacOS/UnrealEditor",
    projectMarker: "*.uproject",
    projectPath: (cmd) => /UnrealEditor\s+"?(.+)\/[^/]+?\.uproject\b/.exec(cmd)?.[1] ?? null,
  },
  {
    id: "xcodebuild",
    label: "Xcode ビルド",
    estimateMb: 4096,
    alertMb: 8192,
    binary: "xcodebuild",
    projectPath: (cmd) =>
      /-(?:workspace|project)\s+"?(.+?)\/[^/]+?\.xc(?:workspace|odeproj)\b/.exec(cmd)?.[1] ?? null,
  },
];

export interface Demand {
  allowFirst?: boolean;
  id: string;
  label: string;
  estimateMb: number;
}

export function demandFor(data: unknown, detected: Workload | null): Demand | null {
  const task = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const profile = WORKLOADS.find((w) => w.id === task.workload) ?? detected;
  const mb = task.memory_mb;
  if (typeof mb !== "number" || !Number.isSafeInteger(mb) || mb <= 0) return profile;
  return { id: profile?.id ?? "custom", label: profile?.label ?? "指定した作業", estimateMb: mb };
}
