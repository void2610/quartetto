import type { MonitorCheckpoint } from "@quartetto/core/pure/conductor-inbox";
import {
  type ConductorState,
  type ConsoleConversationItem,
  isConductorStale,
} from "@quartetto/core/pure/console";
import type { Caps } from "../src/caps.js";
import {
  execApproveAutoForLease,
  execNudgeForLease,
  execSendForLease,
  execStatusForLease,
} from "../src/exec-status.js";
import { hubGet, hubPost } from "../src/hub-client.js";
import { noteConversation } from "../src/organizer.js";
import { state } from "../src/state.js";
import { type WakeDeps, monitorUsage, wakeTick } from "../src/wake.js";
import { checkpointBody, restore } from "./checkpoint.js";
import { consoleReceiver } from "./console.js";

async function readSession(caps: Caps, hubUrl: string, now: Date) {
  const latest = (await hubGet(caps.fetch, hubUrl, "/v1/console/conversation").catch(
    () => null,
  )) as {
    conductor?: ConductorState;
    items?: ConsoleConversationItem[];
  } | null;
  const session = latest?.conductor;
  state.conductorWorking =
    session?.state === "working" && !isConductorStale(session, now) && !session.stopped_by_human_at;
  state.turnStartedAt = session?.turn_started_at ?? null;
  state.turnCompletedAt = session?.turn_completed_at ?? null;
  for (const row of latest?.items ?? []) {
    if (row.kind === "message" && (row.action === "go" || row.action === "note"))
      noteConversation({ humanAt: Date.parse(row.created_at) });
  }
}

export function createMonitor(runtime: Caps, hubUrl: string, owner: string) {
  const caps = { ...runtime, monitorOwner: owner };
  if (caps.runtime !== "monitor") throw new Error("監視用の実行環境が必要です");
  const post = (path: string, body: unknown = { owner }) =>
    hubPost(caps.fetch, hubUrl, `/v1/monitor/${path}`, body);
  const receive = consoleReceiver(caps, hubUrl, owner);
  const deps: WakeDeps = {
    getExecStatus: (lease) => execStatusForLease(caps, hubUrl, lease),
    sendExec: (lease, text) => execSendForLease(caps, hubUrl, lease, text),
    nudgeExec: (lease, text) => execNudgeForLease(caps, hubUrl, lease, text),
    approveAutoExec: (lease, approval) => execApproveAutoForLease(caps, hubUrl, lease, approval),
  };
  async function tick(base: MonitorCheckpoint, scan = true, now = new Date()) {
    restore(base);
    const check = async () => {
      if (!scan) return;
      await readSession(caps, hubUrl, now);
      await wakeTick(caps, hubUrl, deps, now);
    };
    await Promise.all([check(), monitorUsage(caps, hubUrl, now)]);
    return post("checkpoint", checkpointBody(owner, base));
  }
  return {
    claim: async () => (await post("claim")) as MonitorCheckpoint,
    renew: () => post("renew"),
    release: () => post("release"),
    receive,
    tick,
  };
}
