// G-11 の pnpm verify を GitHub Actions (hosted ランナー) で走らせ、結果を Hub の記録だけから読む。
// push の関門と報告の受け取りの関門 (report-ci.ts) が同じ runCiVerify を共有する。
// Conductor の台の上で verify は走らせない。GitHub の API も叩かない (結果は Hub の webhook の記録が正本)。
// フックの持ち時間 (自分の時間で10秒。$.clock.sleep も数える) の中で結果を待てないので、待たずに断って後でやり直させる。
import type { HubFetch, ProcessRun } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { operationRepository } from "./state.js";

export interface VerifyResult {
  ok: boolean;
  stage: string;
  tail: string;
  /** 走らせずに断った・結果が決まらなかったときの理由。あれば deny の本文にそのまま使う */
  refusal?: string;
}

/** 一時ブランチを push してから結果が来ないまま、走らせ直すまでの時間 (install 込みの通常の実行は数分) */
export const VERIFY_STALE_MS = 20 * 60_000;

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

export interface RunCiVerifyDeps {
  lookupOnly?: boolean;
  repository?: string;
  run: ProcessRun;
  fetch: HubFetch;
  hubUrl: string;
  cwd?: string;
  now?: () => number;
  /** sha ごとに一時ブランチを push した時刻。起動し直しで消えても、Hub の pending を見て走行中とみなす */
  started?: Map<string, number>;
  /** 確かめるコミット。push の refspec の送り元 (無ければ HEAD) */
  rev?: string;
  /**
   * 確かめるコミットの sha そのもの (40桁)。報告の受け取りの関門が使う。
   * 手元にオブジェクトが無くても Hub の記録は読めるため、rev-parse を飛ばす
   * (始めるための push はオブジェクトが無いと失敗し、その理由で断る)
   */
  sha?: string;
}

/**
 * ほかの sha の一時ブランチのうち、もう要らないもの。今回のコミットに含まれる (main に入る) ものと、
 * コミットから VERIFY_STALE_MS を過ぎたもの (push し直しで捨てられた sha) を返す。
 * 一時ブランチは同じ sha をもう一度確かめない限り消えないため、決まるたびに残りもまとめて消す
 */
export async function leftoverVerifyShas(
  run: ProcessRun,
  init: { cwd?: string },
  sha: string,
  nowMs: number,
): Promise<string[]> {
  const listed = await run(["git", "ls-remote", "--heads", "origin", "refs/heads/verify/*"], init);
  if (listed.exitCode !== 0) return [];
  const others = [...listed.stdout.matchAll(/refs\/heads\/verify\/([0-9a-f]{40})$/gm)]
    .map((m) => m[1] ?? "")
    .filter((other) => other !== sha);
  if (others.length === 0) return [];
  // フックの持ち時間に収めるため、1 本ずつ git を呼ばず、履歴とコミットの時刻をまとめて読む
  const history = await run(["git", "rev-list", `--max-count=${HISTORY_DEPTH}`, sha], init);
  const inMain = new Set(history.exitCode === 0 ? history.stdout.split("\n") : []);
  // 手元に無いコミットは別の台の Conductor が確かめている途中かもしれないので、時刻が読めず残る
  const made = await run(
    ["git", "log", "--no-walk", "--ignore-missing", "--format=%H %ct", ...others],
    init,
  );
  const madeAt = new Map(
    (made.exitCode === 0 ? made.stdout.split("\n") : []).map((line) => {
      const [hash, ct] = line.trim().split(" ");
      return [hash ?? "", Number(ct) * 1000] as const;
    }),
  );
  return others.filter((other) => {
    if (inMain.has(other)) return true;
    const at = madeAt.get(other) ?? 0;
    return at > 0 && nowMs - at > VERIFY_STALE_MS;
  });
}

/** 今回のコミットに含まれるかを見る履歴の深さ。これより古いものはコミットの時刻で消える */
const HISTORY_DEPTH = 2000;

function retryHint(sha: string): string {
  return `Hub の記録 (GET /v1/ci/verify?repo=${operationRepository()}&sha=${sha}) が passed になってから、同じコマンドをやり直してください`;
}

/**
 * push するコミット (既定は HEAD) の CI verify の結果を Hub の記録で1回だけ見る。決まっていれば通す・止める (一時ブランチは消す)。
 * 決まっていなければ、まだなら一時ブランチ verify/<sha> を push して始め、どちらも待たずに断る。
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
  const rev = deps.rev ?? "HEAD";
  const given = deps.sha && /^[0-9a-f]{40}$/.test(deps.sha) ? deps.sha : null;
  const head = given
    ? null
    : await deps
        .run(["git", "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], init)
        .catch(() => null);
  const sha = given ?? (head && head.exitCode === 0 ? head.stdout.trim() : "");
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return {
      ok: false,
      stage: "準備",
      tail: "",
      refusal: `${rev} の sha を読めないため、CI verify を始められません`,
    };
  }
  const branch = verifyBranchForSha(sha);
  const now = deps.now ?? Date.now;
  const started = deps.started ?? new Map<string, number>();

  let record: VerifyRecord | null = null;
  try {
    record = (await hubGet(deps.fetch, deps.hubUrl, "/v1/ci/verify", {
      repo: deps.repository ?? operationRepository(),
      sha,
    })) as VerifyRecord | null;
  } catch (err) {
    return {
      ok: false,
      stage: "準備",
      tail: "",
      refusal: `CI verify の結果を Hub から読めませんでした (${String(err)})。Hub が止まっている間は main への push を通しません`,
    };
  }
  const decided = record ? resultFromRecord(record) : null;
  if (deps.lookupOnly) {
    return (
      decided ?? {
        ok: false,
        stage: "未確認",
        tail: "",
        refusal: "このコミットで成功した CI verify の記録がありません",
      }
    );
  }
  if (decided) {
    started.delete(sha);
    // 消し損ねても判定は変えない
    const leftovers = await leftoverVerifyShas(deps.run, init, sha, now()).catch(() => []);
    const branches = [sha, ...leftovers].map(verifyBranchForSha);
    await deps.run(["git", "push", "origin", "--delete", ...branches], init).catch(() => null);
    return decided;
  }

  const since = started.get(sha) ?? (record?.status === "pending" ? now() : undefined);
  if (since !== undefined && now() - since < VERIFY_STALE_MS) {
    started.set(sha, since);
    const minutes = Math.floor((now() - since) / 60_000);
    return {
      ok: false,
      stage: "走行中",
      tail: "",
      refusal: `CI verify を ${branch} で走らせています (${minutes} 分前に開始。通常は数分)。${retryHint(sha)}`,
    };
  }
  // 結果が来ないまま時間が過ぎた一時ブランチは、消してから push し直さないと Actions が走らない
  if (since !== undefined) {
    await deps.run(["git", "push", "origin", "--delete", branch], init).catch(() => null);
  }
  const pushed = await deps
    .run(["git", "push", "origin", `${sha}:refs/heads/${branch}`], init)
    .catch(() => null);
  if (!pushed || pushed.exitCode !== 0) {
    started.delete(sha);
    return {
      ok: false,
      stage: "準備",
      tail: (pushed?.stderr ?? "").split("\n").slice(-5).join("\n"),
      refusal: `一時ブランチ ${branch} への push に失敗したため、CI verify を始められません`,
    };
  }
  started.set(sha, now());
  const restarted =
    since !== undefined
      ? `前の開始から ${Math.round(VERIFY_STALE_MS / 60_000)} 分たっても結果が来なかったため、走らせ直しました。`
      : "";
  return {
    ok: false,
    stage: "開始",
    tail: "",
    refusal: `CI verify を ${branch} で始めました (通常は数分)。${restarted}${retryHint(sha)}`,
  };
}
