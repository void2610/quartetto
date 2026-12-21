import type { MuseRun } from "@quartetto/core/pure/muse-run";
import type { SelfHost } from "./host-shell.js";

export type ProcessRun = (
  argv: readonly string[],
  options?: { cwd?: string; env?: Record<string, string>; stdin?: string; timeoutMs?: number },
) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  isStdoutTruncated: boolean;
  isStderrTruncated: boolean;
}>;

export interface HubResponse {
  status: number;
  ok: boolean;
  text: string;
}
export type HubFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    maxTimeSeconds?: number;
    timeoutMs?: number;
  },
) => Promise<HubResponse>;

export type ToolCall = (
  input: { tool: string } & Record<string, unknown>,
) => Promise<{ result?: unknown; deny?: string; isError?: boolean }>;

// Runner、Monitor と guard の入出力。対話クライアントの SDK に依存しない。
export interface Caps {
  runtime?: "monitor" | "runner" | "guard";
  selfHost?: () => Promise<SelfHost>;
  fetch: HubFetch;
  hubTokenFile?: () => string | null;
  processRun: ProcessRun;
  museControl?: {
    host: string;
    run: (request: MuseRun | { op: "restart" }, timeoutMs: number) => ReturnType<ProcessRun>;
  };
  toolCall: ToolCall;
  fsRead: (path: string) => Promise<string>;
  fsExists: (path: string) => Promise<boolean>;
  repositoryRoot?: () => string | null;
}
