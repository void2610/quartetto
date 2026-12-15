import type { ConsoleMessage } from "./console.js";

export interface WakeRecheck {
  check: string;
  refs: string[];
  state?: string;
  reportKey?: string;
  approvalKey?: string;
}

export interface MonitorNotice {
  kind: string;
  ref: string;
  action: string;
  category: "attention" | "info";
  text: string;
  firstAt: number;
  lastAt: number;
  count: number;
  replaceRef?: boolean;
  recheck?: WakeRecheck;
}

export type InboxItem = { seq: number } & (
  | { notice: MonitorNotice }
  | { message: ConsoleMessage; note?: string }
);

export interface Receipt {
  seq: number;
  outcome: "delivered" | "failed" | "dismissed";
}

export interface PrimaryWait {
  projectId: string;
  requires?: string;
  since: number;
}

export interface MonitorCheckpoint {
  cursor: number;
  version: number;
  snapshot: Record<string, unknown>;
  waits: Record<string, PrimaryWait>;
}

export const sessionPaths = {
  state: "/v1/conductor/session/state",
  history: "/v1/conductor/session/history",
  output: "/v1/conductor/session/output",
  finalize: "/v1/conductor/session/output/finalize",
  input: "/v1/conductor/session/input",
  attachments: "/v1/conductor/session/attachments",
} as const;
