// ローカルの運用コマンドに適用する順。拒否できる操作は CI を照会する前に判定する。
export const SYNC_RULES = ["G-12", "G-08", "G-10", "G-06", "G-09", "G-16", "G-19"] as const;
export type SyncRuleId = (typeof SYNC_RULES)[number];
export type GuardId = SyncRuleId | "G-11";
