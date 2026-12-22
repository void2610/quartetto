import type { Caps } from "../src/caps.js";
import { hubPost } from "../src/hub-client.js";
import { usageTicks } from "../src/usage-scheduler.js";
import { platformUsage } from "./platform-usage.js";

// A single monitor samples shared account quotas, independently of any chat session.
export function createMonitor(caps: Caps, hubUrl: string, owner: string) {
  if (caps.runtime !== "monitor") throw new Error("監視用の実行環境が必要です");
  const post = (path: "claim" | "renew" | "release") =>
    hubPost(caps.fetch, hubUrl, `/v1/monitor/${path}`, { owner });
  const platform = platformUsage(caps, hubUrl, process.env);
  return {
    claim: () => post("claim"),
    renew: () => post("renew"),
    release: () => post("release"),
    tick: async (now = new Date()) => {
      const [usage] = await Promise.allSettled([
        usageTicks(caps, hubUrl, now),
        platform(now).catch((error) => {
          console.error(error instanceof Error ? error.message : "Cloudflare の使用量を読めません");
        }),
      ]);
      if (usage.status === "rejected") throw usage.reason;
      return usage.value;
    },
  };
}
