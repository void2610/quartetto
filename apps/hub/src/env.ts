export interface Env {
  DB: D1Database;
  HUB_TOKEN?: string;
  VERSION?: string;
  /** SSH の認証局 (CA) の秘密鍵 (6.11, 12.1)。値は人間が入力する */
  SSH_CA_PRIVATE_KEY?: string;
  /** 中継エージェントのトークン (ホスト名 → トークン の JSON) (6.11, RL-05) */
  RELAY_AGENT_TOKENS?: string;
  /** RelayHub Durable Object (6.13, H-10) */
  RELAY_HUB?: DurableObjectNamespace;
}
