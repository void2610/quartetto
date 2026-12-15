import {
  type ConsoleMessageLike,
  type MergeGrant,
  mergeGrantOf,
  usageGrantedUntil,
} from "@quartetto/core/pure/merge-grant";
import type { HubFetch } from "./caps.js";
import { hubGet } from "./hub-client.js";

/** Hub の Console の伝言の直近 50 件から、G-15 を通してよい時刻を求める */
export async function fetchUsageGrant(fetch: HubFetch, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/messages").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return usageGrantedUntil(out?.items ?? []);
}

/** Hub の Console の会話 (人間の伝言と Conductor の返事) の直近から、マージを通してよい PR を求める */
export async function fetchMergeGrant(fetch: HubFetch, hubUrl: string): Promise<MergeGrant> {
  const out = (await hubGet(fetch, hubUrl, "/v1/console/conversation").catch(() => null)) as {
    items?: ConsoleMessageLike[];
  } | null;
  return mergeGrantOf(out?.items ?? []);
}
