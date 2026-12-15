import type { ThreadTarget } from "./agent-catalog.js";
import { isSlug } from "./ids.js";
import { isRunnerKind, runnerAdapterKind, workerProfile } from "./worker-profile.js";

type Ref = Record<string, unknown> | null | undefined;

export function runnerProfile(kind: string) {
  return isRunnerKind(kind) ? workerProfile(runnerAdapterKind(kind)) : null;
}

export function canInterruptRunner(start: {
  kind: string;
  status: string;
  control: string | null;
}) {
  return (
    !!runnerProfile(start.kind)?.interrupt &&
    (start.status === "running" || start.status === "held") &&
    (start.control === null || start.control === "interrupt")
  );
}

export function threadOwner(thread: ThreadTarget, ref: Ref) {
  const owner = ref?.[thread.ownerKey];
  return typeof owner === "string" && isSlug(owner) ? owner : null;
}

export function threadUrl(thread: ThreadTarget, ref: Ref) {
  const url = ref?.[thread.urlKey];
  return thread.validUrl(url) ? url : null;
}

// 同じ承認や指示が会話の移動後に届かないよう、操作先と会話を一緒に照合する
export function sameThread(thread: ThreadTarget, previous: Ref, next: Ref) {
  const owner = threadOwner(thread, previous);
  const url = threadUrl(thread, previous);
  return !!owner && !!url && owner === threadOwner(thread, next) && url === threadUrl(thread, next);
}

export function validRunnerTarget(kind: string, previous: Ref, next: Ref, running: boolean) {
  const profile = runnerProfile(kind);
  if (!profile) return false;
  const thread = profile.thread;
  if (!thread) return !running || (typeof next?.run_dir === "string" && next.run_dir.length > 0);
  if (!next) return !running;
  if (previous?.[thread.urlKey]) return sameThread(thread, previous, next);
  if (!running && !(thread.urlKey in next))
    return !(thread.ownerKey in next) || !!threadOwner(thread, next);
  return !!threadOwner(thread, next) && !!threadUrl(thread, next);
}
