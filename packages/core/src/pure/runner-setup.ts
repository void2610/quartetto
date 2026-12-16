export const RUNNER_HEALTH_TTL_MS = 150_000;
export const WORKSPACE_CHECKS = [
  "ok",
  "missing",
  "denied",
  "timeout",
  "invalid",
  "read_only",
  "unavailable",
] as const;
export type WorkspaceCheck = (typeof WORKSPACE_CHECKS)[number];

export interface RunnerPlan {
  enabled: boolean;
  root: string;
  projects: Record<string, string>;
}

export interface RunnerHealth {
  root: WorkspaceCheck;
  projects: Record<string, WorkspaceCheck>;
  muse: boolean;
}

export interface RunnerDevice {
  host: string;
  key_id: string | null;
  enabled: boolean;
  state:
    | "uninstalled"
    | "legacy"
    | "pending"
    | "disabled"
    | "checking"
    | "offline"
    | "revoked"
    | "ready"
    | "blocked";
  checked_at: string | null;
  health: RunnerHealth | null;
}

export type RunnerChange = { host: string; key_id: string; enabled: boolean };
export type RunnerInvitation = { host: string; code: string; expires_at: string; hub_url: string };

export function workspaceProblem(status: WorkspaceCheck) {
  return {
    ok: "読み書きできます",
    missing: "フォルダがありません",
    denied: "フォルダを開く権限がありません",
    timeout: "フォルダが応答しません。端末に許可の確認が出ていないか確認してください",
    invalid: "フォルダの指定を確認してください",
    read_only: "フォルダに書き込めません",
    unavailable: "フォルダを開けません",
  }[status];
}

export interface WorkspaceChange {
  host: string;
  project: string | null;
  previous: string | null;
  path: string | null;
}

export interface RunnerConsole {
  runnerDevices(): Promise<{ hub_url: string | null; devices: RunnerDevice[] }>;
  changeRunner(input: RunnerChange): Promise<{ ok: boolean }>;
  inviteRunner(host: string): Promise<RunnerInvitation>;
  changeWorkspace(input: WorkspaceChange): Promise<{ ok: boolean }>;
}
