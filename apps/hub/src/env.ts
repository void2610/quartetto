import type { AuthPrincipal } from "./auth.js";

export interface Env {
  DB: D1Database;
  HUB_TOKEN?: string;
  CONNECTION_INVITES?: string;
  START_RUNNER_HOST?: string;
  RUNNER_HUB_URL?: string;
  RUNNER_REPOSITORY?: string;
  RUNNER_BUNDLE?: Pick<Fetcher, "fetch">;
  START_REQUEST_TOKEN?: string;
  /** 外部起動クライアントごとの資格情報ダイジェスト、許可範囲と期限 */
  EXTERNAL_START_CLIENTS?: string;
  EXTERNAL_START_CLIENTS_EPHEMERAL?: string;
  /** Project-scoped read-only MCP observer identities and subscription-secret encryption key. */
  MCP_ENABLED?: string;
  MCP_EVENTS_CLIENTS?: string;
  MCP_EVENTS_OAUTH?: string;
  /** Optional MCP-only operation grant for one existing Access identity. */
  MCP_ACCESS_OPERATOR?: string;
  /** Separate Access app for project-scoped task status and artifact-kind reads only. */
  MCP_READ_OAUTH?: string;
  MCP_EVENTS_ENCRYPTION_KEY?: string;
  /** Canonical, publicly routable HTTPS callback origins, JSON array. No default. */
  MCP_WEBHOOK_ORIGINS?: string;
  /** Allowed client browser Origin values; separate from webhook egress. */
  MCP_CLIENT_ORIGINS?: string;
  /** Opt in only after compatible Runner reporting is deployed and verified. */
  MCP_STALLED_EVENTS_ENABLED?: string;
  /** Request-scoped, not a Worker binding. Cron remains the durable recovery path. */
  scheduleTaskEvent?: (taskId: string, occurredAt: string) => void;
  VERSION?: string;
  /** SSH の認証局 (CA) の秘密鍵 (6.11, 12.1)。値は人間が入力する */
  SSH_CA_PRIVATE_KEY?: string;
  /** 中継エージェントのトークン (ホスト名 → トークン の JSON) (6.11, RL-05)。ローカルの Conductor の認証にも使う (FIX-32) */
  RELAY_AGENT_TOKENS?: string;
  /** GitHub webhook の署名検証用シークレット (H-09)。値は人間が入れる */
  GITHUB_WEBHOOK_SECRET?: string;
  /** GitHub App の ID (GH-06, PJ-01)。値は人間が入れる */
  GITHUB_APP_ID?: string;
  /** GitHub App の秘密鍵 (PKCS#1 の PEM) (GH-06, PJ-01)。値は人間が入れる */
  GITHUB_APP_PRIVATE_KEY?: string;
  /** RelayHub Durable Object (6.13, H-10) */
  RELAY_HUB?: DurableObjectNamespace;
  /** ConsoleInbox Durable Object (CN-12)。1インスタンスで伝言の待ち受けを解く */
  CONSOLE_INBOX?: DurableObjectNamespace;
  /** MediaStore Durable Object。Worker の録画を 1 インスタンスに置く */
  MEDIA_STORE?: DurableObjectNamespace;
}

/** 認証のミドルウェアが経路へ渡す値 */
export interface HubVariables {
  principal: AuthPrincipal;
}
