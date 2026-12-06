// G-11 の pnpm verify を GitHub Actions (hosted ランナー) で走らせ、結果を Hub の記録だけから読む。
// mac01 の上で verify は走らせない。GitHub の API も叩かない (結果は Hub の webhook の記録が正本)。
import type { HubFetch, ProcessRun } from "./caps.js";
import { hubGet } from "./hub-client.js";

export interface VerifyResult {
  ok: boolean;
  stage: string;
  tail: string;
  /** 走らせずに断った・結果が決まらなかったときの理由。あれば deny の本文にそのまま使う */
  refusal?: string;
}

export const VERIFY_REPO = "sample-team/quartetto";
/** Hub の読み口を見に行く間隔 */
export const VERIFY_POLL_INTERVAL_MS = 10_000;
/** Actions のキュー待ちと実行 (install 込みで通常は数分) を見込んだ上限。これを超えたら時間切れで断る */
export const VERIFY_TIMEOUT_MS = 20 * 60_000;

export function verifyBranchForSha(sha: string): string {
  return `verify/${sha}`;
}

export interface VerifyRecord {
  status: string;
  stage?: string;
  tail?: string;
}

/** Hub の記録を G-11 の判定にする。pending / unknown は null (まだ決まっていない) */
export function resultFromRecord(record: VerifyRecord): VerifyResult | null {
  if (record.status === "passed") return { ok: true, stage: "", tail: "" };
  if (record.status === "failed") {
    return { ok: false, stage: record.stage || "verify", tail: record.tail ?? "" };
  }
  return null;
}

export interface PollDeps {
  fetchRecord: () => Promise<VerifyRecord | null>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  timeoutMs?: number;
  intervalMs?: number;
}

/** Hub の読み口を短い間隔で見て、結果が決まるか時間切れまで待つ。Hub に届かない間も時間切れまで数える */
export async function pollVerifyResult(deps: PollDeps): Promise<VerifyResult> {
  const timeoutMs = deps.timeoutMs ?? VERIFY_TIMEOUT_MS;
  const intervalMs = deps.intervalMs ?? VERIFY_POLL_INTERVAL_MS;
  const started = deps.now();
  let hubError = "";
  for (;;) {
    const record = await deps.fetchRecord().catch((err: unknown) => {
      hubError = String(err);
      return null;
    });
    if (record) {
      hubError = "";
      const result = resultFromRecord(record);
      if (result) return result;
    }
    if (deps.now() - started >= timeoutMs) {
      return {
        ok: false,
        stage: "時間切れ",
        tail: "",
        refusal: hubError
          ? `CI verify の結果を Hub から読めませんでした (${hubError})。Hub が止まっている間は main への push を通しません`
          : `CI verify が ${Math.round(timeoutMs / 60_000)} 分で終わりませんでした。Actions が止まっている間は main への push を通しません`,
      };
    }
    await deps.sleep(intervalMs);
  }
}

export interface RunCiVerifyDeps {
  run: ProcessRun;
  fetch: HubFetch;
  hubUrl: string;
  cwd?: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  intervalMs?: number;
}

/**
 * いまの HEAD を verify/<sha> へ push し、Hub の記録で結果を待ち、結果が出たら (時間切れでも) 一時ブランチを消す。
 * push そのものが失敗したら、その時点で断る。
 */
export async function runCiVerify(deps: RunCiVerifyDeps): Promise<VerifyResult> {
  if (!deps.hubUrl) {
    return {
      ok: false,
      stage: "準備",
      tail: "",
      refusal:
        "Hub の URL が無いため、CI verify の結果を読めません。Hub に届く間は main への push を通しません",
    };
  }
  const init = deps.cwd ? { cwd: deps.cwd } : {};
  const head = await deps.run(["git", "rev-parse", "HEAD"], init).catch(() => null);
  const sha = head && head.exitCode === 0 ? head.stdout.trim() : "";
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return {
      ok: false,
      stage: "準備",
      tail: "",
      refusal: "いまの HEAD の sha を読めないため、CI verify を始められません",
    };
  }
  const branch = verifyBranchForSha(sha);
  const pushed = await deps
    .run(["git", "push", "origin", `HEAD:refs/heads/${branch}`], init)
    .catch(() => null);
  if (!pushed || pushed.exitCode !== 0) {
    return {
      ok: false,
      stage: "準備",
      tail: (pushed?.stderr ?? "").split("\n").slice(-5).join("\n"),
      refusal: `一時ブランチ ${branch} への push に失敗したため、CI verify を始められません`,
    };
  }
  try {
    return await pollVerifyResult({
      fetchRecord: async () => {
        const body = (await hubGet(deps.fetch, deps.hubUrl, "/ci/verify", {
          repo: VERIFY_REPO,
          sha,
        })) as VerifyRecord | null;
        return body;
      },
      sleep: deps.sleep ?? (async () => undefined),
      now: deps.now ?? Date.now,
      timeoutMs: deps.timeoutMs,
      intervalMs: deps.intervalMs,
    });
  } finally {
    // 結果が出ても時間切れでも、一時ブランチは消す。消し損ねても push の判定は変えない
    await deps.run(["git", "push", "origin", "--delete", branch], init).catch(() => null);
  }
}
