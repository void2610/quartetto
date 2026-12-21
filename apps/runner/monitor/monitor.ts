import type { Caps } from "../src/caps.js";
import { hubPost } from "../src/hub-client.js";
import { usageTicks } from "../src/usage-scheduler.js";

// A single monitor samples shared account quotas, independently of any chat session.
export function createMonitor(caps: Caps, hubUrl: string, owner: string) {
  if (caps.runtime !== "monitor") throw new Error("監視用の実行環境が必要です");
  const post = (path: "claim" | "renew" | "release") =>
    hubPost(caps.fetch, hubUrl, `/v1/monitor/${path}`, { owner });
  return {
    claim: () => post("claim"),
    renew: () => post("renew"),
    release: () => post("release"),
    tick: (now = new Date()) => usageTicks(caps, hubUrl, now),
  };
}
