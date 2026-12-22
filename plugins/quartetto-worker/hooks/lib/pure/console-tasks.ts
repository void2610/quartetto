import type { ConsoleTaskStart } from "./console-types.js";

function startLine(start: ConsoleTaskStart, name: string) {
  if (start.status === "starting") return `${name} を起動しています`;
  if (start.status === "failed") return `${name} の作業に失敗しました`;
  switch (start.reason) {
    case "project_busy":
      return "同じプロジェクトの作業が終わるのを待っています";
    case "capacity_exceeded":
      return `${name} で次の作業を始められるまで待っています`;
    case "pool_paused":
    case "agent_disabled":
    case "provider_disabled":
      return `${name} は利用を停止しています`;
    case "usage_exhausted":
      return `${name} の利用上限が解除されるのを待っています`;
    case "project_archived":
      return "プロジェクトが保管されているため開始できません";
    case "task_changed":
      return "依頼時とタスクの状態が異なるため開始できません";
    case "requirements_unmet":
      return `${name} の実行条件を満たすホストがありません`;
    default:
      return `${name} の起動を待っています`;
  }
}
