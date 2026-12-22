import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { profilePath } from "@quartetto/core/pure/connection";
import type { PlatformDay } from "@quartetto/core/pure/console";
import type { Caps } from "../src/caps.js";
import { hubPost } from "../src/hub-client.js";

const ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const EVERY_MS = 15 * 60_000;
const DAYS = 7;
const QUERY = `query($account:String!,$from:Date!,$to:Date!){viewer{accounts(filter:{accountTag:$account}){
workers:workersInvocationsAdaptive(limit:1000,filter:{date_geq:$from,date_leq:$to}){dimensions{date} sum{requests}}
d1:d1AnalyticsAdaptiveGroups(limit:1000,filter:{date_geq:$from,date_leq:$to}){dimensions{date} sum{rowsRead rowsWritten}}}}}`;

interface Row {
  dimensions: { date: string };
  sum: { requests?: number; rowsRead?: number; rowsWritten?: number };
}

/** 無料枠はアカウント全体で数えられるので、Hub 以外の Worker と D1 の分も含める */
export function platformDays(reply: unknown): PlatformDay[] {
  const account = (
    reply as { data?: { viewer?: { accounts?: { workers?: Row[]; d1?: Row[] }[] } } } | null
  )?.data?.viewer?.accounts?.[0];
  if (!account?.workers || !account.d1) throw new Error("Cloudflare の使用量を読めません");
  const days = new Map<string, PlatformDay>();
  for (const { dimensions, sum } of [...account.workers, ...account.d1]) {
    const { date } = dimensions;
    const day = days.get(date) ?? { date, requests: 0, rows_read: 0, rows_written: 0 };
    day.requests += sum.requests ?? 0;
    day.rows_read += sum.rowsRead ?? 0;
    day.rows_written += sum.rowsWritten ?? 0;
    days.set(date, day);
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 配信に使う設定と鍵がある端末でだけ測る。無ければ null */
export function platformSource(env: NodeJS.ProcessEnv): { account: string; token: string } | null {
  try {
    const profile = profilePath(env);
    if (!profile) return null;
    const instance = JSON.parse(readFileSync(join(dirname(profile), "instance.json"), "utf8"));
    const file = env.QT_CLOUDFLARE_TOKEN_FILE;
    const token = (env.CLOUDFLARE_API_TOKEN ?? (file ? readFileSync(file, "utf8") : "")).trim();
    const account = instance?.cloudflare?.account_id;
    return typeof account === "string" && token ? { account, token } : null;
  } catch {
    return null;
  }
}

export function platformUsage(
  caps: Pick<Caps, "fetch">,
  hubUrl: string,
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
) {
  let measuredAt = Number.NEGATIVE_INFINITY;
  return async (now: Date): Promise<boolean> => {
    if (+now - measuredAt < EVERY_MS) return false;
    const source = platformSource(env);
    if (!source) return false;
    measuredAt = +now;
    const date = (days: number) => new Date(+now - days * 86_400_000).toISOString().slice(0, 10);
    const reply = await request(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${source.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: QUERY,
        variables: { account: source.account, from: date(DAYS - 1), to: date(0) },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!reply.ok) throw new Error(`Cloudflare の使用量を読めません（${reply.status}）`);
    await hubPost(caps.fetch, hubUrl, "/v1/monitor/platform", {
      days: platformDays(await reply.json()),
    });
    return true;
  };
}
