import { AGENT_CATALOG } from "./agent-catalog.js";

export const DELEGATE = { id: "muse", label: AGENT_CATALOG.muse.label } as const;
export const SEARCH_FREE_CALLS = 3;
export const UNANSWERED_FREE_CALLS = 1;
export const MERGE_GRANT_MS = 60 * 60_000;
export const USAGE_GRANT_MS = 60 * 60_000;
export const USAGE_WAIVER_MS = 12 * 60 * 60_000;
export const GUARD_HISTORY_LIMIT = 100;
export const GUARD_EVENT = "conductor.guard_denied";
export const DELEGATED_DIRS = ["apps/console/", "tools/"] as const;
export const SUBAGENT_MODELS = ["sonnet", "haiku"] as const;
const hours = (ms: number) => ms / 3600000;
const shared = "Claude の共有枠を使うか、エージェントを省略した起動";
const quartetto = "quartetto（別のリポジトリと判明した操作を除く）";

export const SYNC_RULES = [
  "G-12",
  "G-08",
  "G-10",
  "G-06",
  "G-09",
  "G-15",
  "G-16",
  "G-17",
  "G-18",
  "G-19",
  "G-20",
] as const;
export type SyncRuleId = (typeof SYNC_RULES)[number];
export const GUARD_ORDER = [...SYNC_RULES, "G-11", "video", "console", "search"] as const;
export type GuardId = (typeof GUARD_ORDER)[number];
export function isGuardId(id: unknown): id is GuardId {
  return GUARD_ORDER.some((key) => key === id);
}

interface Rule {
  title: string;
  scope: string;
  condition: string;
  reason: string;
  exception?: string;
  alternative: string;
  action: "deny" | "confirm" | "warn";
}

export const GUARD_RULES: Record<GuardId, Rule> = {
  "G-12": {
    title: "シークレットの変更",
    scope: "全プロジェクト",
    condition: "wrangler secret の put・delete・bulk を実行する。",
    reason: "秘密の設定は人間が管理するため。",
    alternative: "管理者に設定を依頼する。",
    action: "deny",
  },
  "G-08": {
    title: "PR のマージ",
    scope: "全プロジェクト",
    condition: "対象の PR に有効なマージ指示がない。",
    reason: "人間が選んだ PR だけをマージするため。",
    exception: `Console で対象を指定した指示から ${hours(MERGE_GRANT_MS)} 時間以内。`,
    alternative: "対象のリポジトリと PR 番号を明示して確認する。",
    action: "deny",
  },
  "G-10": {
    title: "生成物の直接編集",
    scope: "plugins/ 配下",
    condition: "編集ツールで生成物に書き込む。",
    reason: "次のビルドで編集が消えるため。",
    alternative: "mods/ のソースを編集して pnpm build:mods を実行する。",
    action: "deny",
  },
  "G-06": {
    title: "直接 push するプロジェクトの PR",
    scope: "branch_policy が direct のプロジェクト",
    condition: "PR を作成する。",
    reason: "プロジェクトのブランチ運用を守るため。",
    alternative: "既定ブランチへ直接 push する。",
    action: "deny",
  },
  "G-09": {
    title: "push 先と強制更新",
    scope: quartetto,
    condition: "強制 push または main 以外への push を行う。",
    reason: "履歴の上書きや別ブランチへの公開を防ぐため。",
    alternative: "検証済みの main を通常の方法で push する。",
    action: "deny",
  },
  "G-15": {
    title: "共有枠の使用量",
    scope: shared,
    condition: "使用量が節約水準または上限手前に達している。",
    reason: "Conductor の実行枠を確保するため。",
    exception: `Claude を指定してから ${hours(USAGE_GRANT_MS)} 時間、使用量制限の解除指示から ${hours(USAGE_WAIVER_MS)} 時間。`,
    alternative: `${DELEGATE.label} など別の枠のエージェントを指定する。`,
    action: "deny",
  },
  "G-16": {
    title: "常駐プロセスの停止",
    scope: "Conductor からの起動・スクリプト作成",
    condition: "自身を停止する設定の適用やエージェントの停止を行う。",
    reason: "設定の適用中に子プロセスも停止するため。",
    alternative: "起動前の確認を済ませ、scripts/apply-nix-config.sh を使う。",
    action: "deny",
  },
  "G-17": {
    title: "Claude に委任する理由",
    scope: shared,
    condition: "claude_reason が空のまま作業を開始する。",
    reason: "Conductor と Worker が同じ契約枠を消費するため。",
    alternative: `qt_candidates で別のエージェントを選ぶか、${DELEGATE.label} で進められない理由を claude_reason に書く。`,
    action: "deny",
  },
  "G-18": {
    title: "サブエージェントのモデル",
    scope: "Agent の起動",
    condition: `fork を指定するか、${SUBAGENT_MODELS.join("・")} 以外のモデルを使う。モデルの省略も対象。`,
    reason: "会話の再読み込みと使用量を抑えるため。",
    alternative: "軽量モデルを指定し、必要な文脈だけを prompt で渡す。",
    action: "deny",
  },
  "G-19": {
    title: "Xcode の署名",
    scope: "署名を伴う xcodebuild",
    condition: "GUI セッションを経由せずに実行する。",
    reason: "SSH セッションからログインキーチェーンを使えないため。",
    alternative: "qt-gui-run を経由して実行する。",
    action: "deny",
  },
  "G-20": {
    title: "Console とツールの編集",
    scope: DELEGATED_DIRS.join("・"),
    condition: "作業コピー内の対象に直接書き込む。",
    reason: "実装を Worker に任せて Conductor が応答できるようにするため。",
    alternative: `qt_exec_start で ${DELEGATE.label} に渡す。`,
    action: "deny",
  },
  "G-11": {
    title: "公開前の検証",
    scope: quartetto,
    condition: "push・デプロイ前の検証に失敗するか、同じ呼び出しで HEAD を動かす。",
    reason: "検証したコミットと公開対象を一致させるため。",
    exception: "DP-02 のロールバック単独では検証を省略。",
    alternative: "コミットを先に済ませ、対象の CI が成功してから公開する。",
    action: "deny",
  },
  video: {
    title: "録画の確認",
    scope: "本体の送信・終了・引き継ぎ・受け入れ",
    condition: "対象タスクに未確認の録画がある。",
    reason: "成果物を確認して判断するため。",
    alternative: "録画の一覧画像を開いて内容を確認する。",
    action: "deny",
  },
  console: {
    title: "Console への返事",
    scope: "本体の会話",
    condition: `未返信の発言を受け取った後、ツール利用が ${UNANSWERED_FREE_CALLS} 回を超える。`,
    reason: "作業中の指示への返事を優先するため。",
    exception: "ToolSearch と返信操作。",
    alternative: "qt_console_reply で返事をする。",
    action: "deny",
  },
  search: {
    title: "連続した調査",
    scope: "本体の同じターン内",
    condition: `Worker への委任を挟まず、調査が ${SEARCH_FREE_CALLS} 回を超える。`,
    reason: "長い調査中も応答できるようにするため。",
    exception: "画像の読み取りや指定の一時作業領域など。",
    alternative: "調査を Worker に委任する。",
    action: "deny",
  },
};
