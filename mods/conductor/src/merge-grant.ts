import type { MergeGrant } from "@quartetto/core/pure/merge-grant";
import type { HubFetch } from "./caps.js";
import { hubGet } from "./hub-client.js";

export async function fetchUsageGrant(fetch: HubFetch, hubUrl: string): Promise<number | null> {
  const out = (await hubGet(fetch, hubUrl, "/v1/conductor/grants/usage").catch(() => null)) as {
    until?: number | null;
  } | null;
  return out?.until ?? null;
}

export async function fetchMergeGrant(fetch: HubFetch, hubUrl: string): Promise<MergeGrant> {
  const out = (await hubGet(fetch, hubUrl, "/v1/conductor/grants/merge").catch(
    () => null,
  )) as MergeGrant | null;
  return out?.prs ? out : { prs: [], unresolvedUntil: null };
}
