import {
  MUSE_NOT_SENT,
  MUSE_NOT_SENT_ACTION,
  isMuseNotSentReason,
} from "@quartetto/core/pure/muse-run";

const uncertain = new Map([
  ["muse_command_timeout", "command_timeout"],
  ["muse_transport_failed", "transport_failed"],
  ["muse_empty_output", "empty_output"],
  ["muse_invalid_output", "invalid_output"],
  ["muse_delivery_unconfirmed", "delivery_unconfirmed"],
  ["Muse の送信結果を確認できないため再送を保留します", "delivery_unconfirmed"],
  ["Muse の起動記録がありません", "missing_receipt"],
  ["操作先で Muse の起動記録を確認できません", "missing_receipt"],
]);

// MCP へは固定の分類だけを返し、エラーの原文・パス・他の会話を公開しない。
// 再試行の判断は UI の文面には依存させず、操作先が確定した未送信に限る。
export function museLaunchIssue(run: {
  kind: string;
  control?: string | null;
  status: string;
  reason: string | null;
  external_ref?: Record<string, unknown> | null;
  result?: Record<string, unknown> | null;
}) {
  if (run.kind !== "muse") return {};
  const reason = (run.reason ?? "").replace(/^(?:Worker を照合できません。 )?(?:Error: )?/, "");
  const failure = run.status === "held" ? uncertain.get(reason) : undefined;
  if (run.external_ref?.task_url != null) {
    // 状態照会で例外が出ると external_ref には直前の成功が残る。送信記録は
    // 保ったまま今回の失敗を優先する。旧版のエラーには生の出力が続く場合がある。
    const legacy = "qt-muse の出力を解釈できません:";
    const code =
      run.status === "held" && reason.startsWith(legacy)
        ? reason.slice(legacy.length).trim()
          ? "invalid_output"
          : "empty_output"
        : failure;
    if (code && code !== "missing_receipt")
      return {
        delivery_status: "confirmed",
        connection_status: "observation_failed",
        failure_code: code,
        can_reconnect: false,
        next_action: "wait",
        detail: "送信済みの会話を確認できませんでした。再送せず同じ実行の次の照会を待ってください",
      };
    const sample = run.external_ref.muse_observation;
    const connection_status =
      sample === "profile_busy" ||
      sample === "observation_timeout" ||
      sample === "missing_receipt" ||
      sample === "responding"
        ? sample
        : "thread_recorded";
    return { delivery_status: "confirmed", connection_status };
  }
  if (
    run.status === "failed" &&
    (run.reason?.startsWith("unity_slots_full: ") ||
      run.reason?.startsWith("workload_memory_full: "))
  ) {
    return {
      delivery_status: "not_sent",
      failure_code: run.reason.split(":")[0],
      next_action: "other_host_or_wait",
      detail:
        "作業ホストの空きメモリが不足しています。別のホストを指定するか、先の仕事の終了を待ってください",
    };
  }
  const code = run.result?.failure_code;
  if (
    run.status === "failed" &&
    run.result?.launch === "not_submitted" &&
    isMuseNotSentReason(code) &&
    (run.reason === `muse_not_sent:${code}` ||
      run.reason === "cancelled" ||
      run.reason === "task_cancelled")
  ) {
    return {
      delivery_status: "not_sent",
      failure_code: code,
      next_action: MUSE_NOT_SENT_ACTION[code],
      detail: MUSE_NOT_SENT[code],
    };
  }
  if (failure)
    return {
      delivery_status: "unknown",
      failure_code: failure,
      connection_status: run.result?.reconnect_requested === true ? "reconnecting" : "unconfirmed",
      can_reconnect: failure !== "missing_receipt" && run.result == null && !run.control,
      next_action: "wait",
      detail: "送信の成否を確認中です。同じ依頼を再送しないでください",
    };
  return {};
}
