export interface Env {
  DB: D1Database;
  HUB_TOKEN?: string;
  TS_OAUTH_CLIENT_ID?: string;
  TS_OAUTH_CLIENT_SECRET?: string;
  /** テストで Tailscale API をモックするための差し替え先。通常は未設定 */
  TS_API_BASE?: string;
  VERSION?: string;
}
