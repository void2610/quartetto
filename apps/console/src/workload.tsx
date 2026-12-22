import {
  type ConsoleLeaseItem,
  type ConsoleSnapshot,
  routeHash,
} from "@quartetto/core/pure/console";
import {
  CHECK_EVERY_MS,
  FALLBACK_MEMORY_MB,
  RESERVED_MB,
  WORKLOADS,
  type WorkloadDecision,
} from "@quartetto/core/pure/workloads";

function size(mb: number) {
  return mb % 1024 === 0 ? `${mb / 1024} GiB` : `${mb.toLocaleString("ja-JP")} MiB`;
}

export function WorkloadRules() {
  return (
    <div className="memory-check">
      <p>
        Mac 上で直接動く Worker が対象です。総メモリから OS 用の {size(RESERVED_MB)}{" "}
        を引き、起動中の作業と今回の見積もりの合計が残りに収まれば起動できます。
      </p>
      <table>
        <thead>
          <tr>
            <th>作業と検出条件</th>
            <th>見積もり</th>
            <th>警告</th>
          </tr>
        </thead>
        <tbody>
          {WORKLOADS.map((w) => (
            <tr key={w.id}>
              <th scope="row">
                {w.label}
                <code>
                  {w.projectMarker?.split("/").map((part, i) => (
                    <span key={part}>
                      {i > 0 && (
                        <>
                          /<wbr />
                        </>
                      )}
                      {part}
                    </span>
                  )) ?? `workload = ${w.id}`}
                </code>
              </th>
              <td>{size(w.estimateMb)}</td>
              <td>{size(w.alertMb)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <details>
        <summary>判定の順序と例外</summary>
        <p>
          タスクの workload
          指定を優先し、指定がなければ作業フォルダを表の上から照合します。memory_mb
          に正の整数を指定すると見積もりを上書きできます。
        </p>
        <p>
          起動中の対象プロセスは見積もりと RSS の大きい方で計上します。総メモリが不明なら{" "}
          {size(FALLBACK_MEMORY_MB)} と仮定し、マシンの情報を取得できない場合は起動を許可します。
        </p>
        {WORKLOADS.map((w) => (
          <p key={w.id}>
            <strong>{w.label}</strong>（{w.id}）<code>{w.binary}</code>
            {w.childFlag && <>引数が {w.childFlag} の子プロセスは起動時の予算から除きます。</>}
            {w.allowFirst &&
              "対象プロセスがなく、メモリ量の指定もない場合は予算を超えても最初の 1 件を許可します。"}
          </p>
        ))}
        <p>
          起動後は約 {CHECK_EVERY_MS / 60000} 分ごとに確認し、RSS と footprint
          の大きい方が警告値を超えると通知します。自動停止はしません。
        </p>
      </details>
    </div>
  );
}

const outcomes = {
  allow: "予算内",
  first: "初回の例外で許可",
  block: "予算不足で見送り",
  unmatched: "対象外",
  unavailable: "確認できず許可",
} satisfies Record<WorkloadDecision["outcome"], string>;

function isDecision(value: unknown): value is WorkloadDecision {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.outcome === "string" &&
    Object.hasOwn(outcomes, v.outcome) &&
    typeof v.label === "string" &&
    typeof v.matchedBy === "string" &&
    typeof v.assumed === "boolean" &&
    [v.usedMb, v.budgetMb, v.reservedMb, v.estimateMb].every(Number.isSafeInteger)
  );
}

export function WorkloadHistory({
  leases,
  snapshot,
  taskId,
}: { leases: ConsoleLeaseItem[]; snapshot: ConsoleSnapshot; taskId: string }) {
  const checks = leases.flatMap((lease) => {
    const decision = lease.external_ref?.workload_check;
    if (lease.task_id !== taskId || !isDecision(decision)) return [];
    const host = snapshot.hosts?.find((h) => h.id === lease.host_id);
    return [
      <div className="memory-check" key={lease.id}>
        <div className="memory-result">
          <strong>{decision.label || "作業フォルダ"}</strong>
          <span
            className={
              decision.outcome === "block"
                ? "chip chip-red"
                : decision.outcome === "allow"
                  ? "chip chip-green"
                  : "chip chip-plain"
            }
          >
            {outcomes[decision.outcome]}
          </span>
          {host ? (
            <a href={routeHash({ kind: "host", hostId: host.id })}>{host.name}</a>
          ) : (
            lease.host_id
          )}
          <time dateTime={lease.acquired_at}>
            {new Date(lease.acquired_at).toLocaleString("ja-JP", {
              month: "numeric",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        </div>
        {decision.matchedBy && <code>{decision.matchedBy}</code>}
        {decision.outcome === "unavailable" ? (
          <p>マシンの状態を取得できなかったため、メモリによる制限は適用していません。</p>
        ) : decision.outcome === "unmatched" ? (
          <p>該当する作業の定義がありません。</p>
        ) : (
          <>
            <p>
              使用見込み {size(decision.usedMb)} ＋ 今回 {size(decision.estimateMb)} ／ 予算{" "}
              {size(decision.budgetMb)}
            </p>
            <p>
              OS 用に {size(decision.reservedMb)} を確保
              {decision.assumed ? "（総メモリは推定）" : ""}
            </p>
          </>
        )}
      </div>,
    ];
  });
  return checks.length ? (
    <section className="section-card bordered" aria-label="起動時のメモリ判定">
      <h2 className="section-title">起動時のメモリ判定</h2>
      {checks}
    </section>
  ) : null;
}
