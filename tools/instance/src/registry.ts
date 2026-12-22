import { HubNotPublished, hubFetch } from "@quartetto/connection/hub-fetch";
import { connectionUrl } from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";

export type Row = Record<string, unknown>;
export type Resource = "hosts" | "pools" | "agents" | "providers" | "projects";
export interface Registration {
  resource: Resource;
  id: string;
  data: Row;
}
export function hubClient(url: string, token: string) {
  const hub = connectionUrl(url);
  async function request(path: string, data?: Row) {
    const response = await hubFetch(`${hub}/v1/${path}`, {
      method: data ? "PUT" : "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(data ? { "Content-Type": "application/json", "If-None-Match": "*" } : {}),
      },
      body: data ? JSON.stringify(data) : undefined,
    }).catch((error) => {
      if (error instanceof HubNotPublished) throw error;
      throw new Error("Hub に接続できません。接続先と起動状態を確認してください");
    });
    if (data && response.status === 412) return null;
    if (!response.ok)
      throw new Error(`Hub の ${path} にアクセスできません（HTTP ${response.status}）`);
    const value = await response.json().catch(() => null);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(`Hub の ${path} の応答が不正です`);
    return value as Row;
  }
  async function rows(resource: Resource) {
    const result = new Map<string, Row>();
    let offset = 0;
    while (true) {
      const body = await request(`${resource}?limit=500&cursor=${offset}`);
      if (!Array.isArray(body?.items)) throw new Error(`${resource} の一覧を読み取れません`);
      for (const item of body.items) {
        if (typeof item?.id !== "string") throw new Error(`${resource} の ID を読み取れません`);
        result.set(item.id, item);
      }
      if (body.next_cursor == null) return result;
      const next = Number(body.next_cursor);
      if (!Number.isSafeInteger(next) || next <= offset)
        throw new Error("一覧の続きを取得できません");
      offset = next;
    }
  }
  return {
    self: () => request("connections/self"),
    rows,
    async relayConnected(host: string) {
      if (!isSlug(host)) throw new Error("ホスト ID が不正です");
      return (await request(`relay/${host}/status`))?.agent_connected === true;
    },
    async register(plan: Registration[]) {
      const existing = new Map<Resource, Map<string, Row>>();
      for (const resource of new Set(plan.map((item) => item.resource)))
        existing.set(resource, await rows(resource));
      const missing = plan.filter(({ resource, id, data }) => {
        if (!isSlug(id)) throw new Error(`${resource} の ID が不正です`);
        const item = existing.get(resource)?.get(id);
        if (!item) return true;
        const control = (data.config as Row | undefined)?.control_host;
        if (control !== undefined && control !== (item.config as Row | undefined)?.control_host)
          throw new Error(`${resource}/${id} には別の操作ホストが登録されています`);
        if (
          ["kind", "start", "repo", "base_url", "auth_env", "api_key_file", "model"].some(
            (key) => data[key] !== undefined && data[key] !== item[key],
          )
        )
          throw new Error(`${resource}/${id} は別の設定で登録されています`);
        return false;
      });
      for (const { resource, id, data } of missing) {
        const path = `${resource}/${id}`;
        if (!(await request(path, data)))
          throw new Error(`${path} が別の端末で登録されました。設定を確認して再実行してください`);
      }
      return missing.map(({ resource, id }) => `${resource}/${id}`);
    },
  };
}
