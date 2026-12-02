// デプロイ直後のスモークを Conductor の mod から走らせる (recordDeployed の続き)。
// 2026-11-30 の事故 (デプロイ直後に Console の snapshot が 400) を、デプロイした
// その場で拾うため。落ちたら要対応の出来事として控えに入れる。
import type { Caps } from "./caps.js";
import { armFlush, enqueue, persistWakeQueue } from "./wake-queue.js";

export interface SmokeFailure {
  url: string;
  status: string;
  /** 応答の先頭200字 */
  head: string;
}

/** smoke.ts の `SMOKE FAIL <名前>: <URL> -> <状態> <応答の先頭200字>` の行を拾う */
export function parseSmokeFailures(output: string): SmokeFailure[] {
  const failures: SmokeFailure[] = [];
  for (const line of output.split("\n")) {
    const m = /^SMOKE FAIL .+?: (https?:\/\/\S+) -> (\d+) ?(.*)$/.exec(line.trim());
    if (m) failures.push({ url: m[1] ?? "", status: m[2] ?? "", head: (m[3] ?? "").slice(0, 200) });
  }
  return failures;
}

export interface DeploySmokeResult {
  ok: boolean;
  output: string;
  failures: SmokeFailure[];
}

/** `pnpm smoke:console` を作業コピーで走らせる (本番の Console を remote の Hub で読む) */
export async function runDeploySmoke(caps: Caps, root: string): Promise<DeploySmokeResult> {
  const r = await caps
    .processRun(["pnpm", "smoke:console"], { cwd: root, timeoutMs: 600_000 })
    .catch(() => null);
  if (!r) {
    return {
      ok: false,
      output: "",
      failures: [
        { url: "pnpm smoke:console", status: "0", head: "スモークを実行できませんでした" },
      ],
    };
  }
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  const ok = r.exitCode === 0;
  let failures = parseSmokeFailures(output);
  if (!ok && failures.length === 0) {
    failures = [
      {
        url: "pnpm smoke:console",
        status: String(r.exitCode),
        head: output.trim().slice(-200),
      },
    ];
  }
  return { ok, output, failures };
}

/** スモークを走らせ、落ちたら失敗した URL と応答の先頭200字を控えに入れる */
export async function smokeAfterDeploy(caps: Caps, hubUrl: string, root: string): Promise<boolean> {
  const result = await runDeploySmoke(caps, root);
  if (result.ok) {
    caps.uiLog("デプロイ後のスモーク: OK (Console の snapshot と詳細が 200 で読めました)");
    return true;
  }
  const lines = result.failures.map((f) => `- ${f.url} -> ${f.status} ${f.head}`.trim());
  const now = Date.now();
  enqueue(
    {
      kind: "deploy",
      ref: "smoke",
      action: "failed",
      category: "attention",
      text: `デプロイ後のスモークが落ちました。Console が読めない可能性があります:\n${lines.map((l) => `  ${l}`).join("\n")}`,
    },
    now,
  );
  await persistWakeQueue(caps);
  armFlush(caps, hubUrl, now);
  return false;
}
