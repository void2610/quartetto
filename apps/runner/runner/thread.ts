import { type ThreadTarget, agentDefinition } from "@quartetto/core/pure/agent-catalog";
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { type RunnerKind, runnerAdapterKind } from "@quartetto/core/pure/worker-profile";
import { runnerProfile, threadOwner, threadUrl } from "@quartetto/core/pure/worker-target";
import { type ThreadControl, threadControl } from "../src/adapters/registry.js";
import type { Caps } from "../src/caps.js";
import type { Obj } from "../src/exec-context.js";

export interface ThreadBinding {
  target: ThreadTarget;
  control: ThreadControl;
  label: string;
}

export function runnerBinding(caps: Caps, kind: RunnerKind) {
  const target = runnerProfile(kind)?.thread;
  if (!target) return { thread: null };
  const control = threadControl(caps, runnerAdapterKind(kind));
  if (!control) return null;
  return { thread: { target, control, label: agentDefinition(kind)?.label ?? kind } };
}

export async function restoreThread(
  binding: ThreadBinding,
  ctx: LeaseWithContext,
  recorded: Obj,
  remote: Obj | null,
  reconnect = false,
) {
  const { target, control, label } = binding;
  if (
    threadOwner(target, recorded) !== control.host ||
    (remote?.[target.ownerKey] != null && threadOwner(target, remote) !== control.host)
  )
    throw new Error(`${label} の操作ホストが起動時と異なります`);
  // 起動の報告が届いていない場合だけ、操作先が保存した同じ会話を探す
  const url = remote?.[target.urlKey] ?? (await control.lookup(ctx, reconnect));
  if (
    !target.validUrl(url) ||
    (recorded[target.urlKey] != null && threadUrl(target, recorded) !== url)
  )
    throw new Error(`${label} の起動先を確認できません`);
  recorded[target.urlKey] = url;
  if (remote?.cancel_requested === true) {
    recorded.cancel_requested = true;
    if (remote.cancel_click_acknowledged === true) recorded.cancel_click_acknowledged = true;
  }
}
