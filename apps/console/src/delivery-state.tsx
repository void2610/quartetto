import { Check, CheckCheck, CircleAlert, Clock } from "lucide-react";

/** 配達・送信の状態の種類。画面ではアイコンだけで示し、意味は title と aria-label で伝える */
export type DeliveryIconKind = "delivered" | "failed" | "overdue" | "picked" | "sending" | "sent";

/** チャットアプリの慣例に合わせる: 灰の✓=送信済み、灰の✓✓=Hub が受け取った、青の✓✓=Conductor に届いた (既読) */
export function DeliveryStateIcon({ kind, label }: { kind: DeliveryIconKind; label: string }) {
  const icon =
    kind === "sending" || kind === "overdue" ? (
      <Clock size={14} aria-hidden="true" />
    ) : kind === "picked" || kind === "delivered" ? (
      <CheckCheck size={14} aria-hidden="true" />
    ) : kind === "failed" ? (
      <CircleAlert size={14} aria-hidden="true" />
    ) : (
      <Check size={14} aria-hidden="true" />
    );
  return (
    <span
      className={`delivery-state ${kind}`}
      data-delivery-state={kind}
      role="img"
      aria-label={label}
      title={label}
    >
      {icon}
    </span>
  );
}
