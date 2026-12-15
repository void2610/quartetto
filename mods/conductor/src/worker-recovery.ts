import { resolveAdapterKind } from "@quartetto/core/pure/worker-profile";
import { recoveryPolicy } from "./adapters/registry.js";
import type { ActiveLease, ObservedWorker, WakeContext } from "./wake-context.js";

export interface RecoveryPolicy {
  skipResting: boolean;
  nudge?: {
    text: (minutes: number) => string;
    runningText: (minutes: number) => string;
    failureText: (input: {
      label: string;
      waitedMinutes: number;
      failed: string;
      panelStatus?: string | null;
      approvalWaiting?: boolean;
    }) => string;
  };
  recover?: (
    ctx: WakeContext,
    lease: ActiveLease,
    label: string,
    status: ObservedWorker,
  ) => Promise<boolean>;
}

const passive: RecoveryPolicy = { skipResting: false };
export function recoveryFor(kind: string | undefined): RecoveryPolicy {
  return recoveryPolicy(resolveAdapterKind(kind ?? "", kind)) ?? passive;
}
