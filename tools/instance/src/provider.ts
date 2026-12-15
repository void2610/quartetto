import { join } from "node:path";
import { parseArgs } from "node:util";
import { requireProfile, writePrivate } from "@quartetto/connection/profile";
import { localAgentDefaults } from "@quartetto/core/pure/agent-catalog";
import {
  PROVIDER_AUTH_ENVS,
  providerConfigProblems,
  providerKeyName,
} from "@quartetto/core/pure/agents-hosts";
import { connectionUrl, parseHubTokenText } from "@quartetto/core/pure/connection";
import { isSlug } from "@quartetto/core/pure/ids";
import { type Env, paths, readInstance } from "./config.js";
import type { Registration } from "./registry.js";
import { managementHub } from "./setup.js";

function keyName(id: string | undefined) {
  if (!id || !isSlug(id) || !providerKeyName(id))
    throw new Error(
      "API 提供先には端末鍵と重複しない英小文字・数字・ハイフンの ID を指定してください",
    );
  return id;
}

export async function saveKey(
  env: Env,
  id: string,
  input: AsyncIterable<Uint8Array>,
  replace = false,
) {
  requireProfile(env);
  const destination = join(paths(env).dir, "providers", keyName(id));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.byteLength;
    if (size > 16384) throw new Error("API キーが長すぎます");
    chunks.push(Buffer.from(chunk));
  }
  const token = parseHubTokenText(Buffer.concat(chunks).toString("utf8"));
  if (!token) throw new Error("標準入力から API キーを 1 件だけ渡してください");
  writePrivate(destination, `${token}\n`, replace);
}

export function providerPlan(id: string, args: string[]): Registration[] {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "base-url": { type: "string" },
      "auth-env": { type: "string" },
      model: { type: "string" },
    },
  });
  const data = {
    name: values.name?.trim() ?? id,
    pool_id: null,
    base_url: values["base-url"] ?? null,
    auth_env: values["auth-env"] ?? PROVIDER_AUTH_ENVS[0],
    api_key_file: keyName(id),
    model: values.model?.trim() ?? null,
    max_concurrency: 1,
    enabled: true,
    sort_order: 10,
  };
  if (data.base_url !== null) {
    try {
      const url = new URL(data.base_url);
      if (
        url.username ||
        url.password ||
        /[?#\\\s]/.test(data.base_url) ||
        !/^https?:\/\//.test(data.base_url)
      )
        throw new Error();
      connectionUrl(url.origin);
    } catch {
      throw new Error(
        "--base-url は認証情報・クエリを含まない HTTPS の URL を指定してください。ローカルでは HTTP も使えます",
      );
    }
  }
  const problems = providerConfigProblems(data);
  if (!data.name || data.model === "" || problems.length)
    throw new Error(
      `提供先の名前・認証方式・モデルを確認してください（--base-url には --model が必要です）。--auth-env は ${PROVIDER_AUTH_ENVS.join(" または ")} を使えます`,
    );
  const agent = localAgentDefaults("claude-api");
  if (!agent) throw new Error("Claude API を利用できません");
  return [
    {
      resource: "agents",
      id: agent.kind,
      data: {
        ...agent,
        abilities: ["coding"],
        enabled: true,
        max_concurrency: null,
        sort_order: 50,
      },
    },
    { resource: "providers", id, data },
  ];
}

export async function provider(env: Env, [action, raw, ...args]: string[]) {
  const id = keyName(raw);
  if (action === "put" && (args.length === 0 || (args.length === 1 && args[0] === "--replace"))) {
    if (process.stdin.isTTY)
      throw new Error("API キーはファイルからのリダイレクトかパイプで渡してください");
    await saveKey(env, id, process.stdin, args.length === 1);
    console.log(`この端末に ${id} の API キーを保存しました`);
    return;
  }
  if (action !== "add")
    throw new Error(
      "provider add ID または provider put ID [--replace] を指定してください。API キーは標準入力で受け取ります",
    );
  const plan = providerPlan(id, args);
  const { hub } = await managementHub(env, readInstance(env));
  const created = await hub.register(plan);
  console.log(
    `新規登録 ${created.length} 件。利用する端末で ./quartetto provider put ${id} を実行してください`,
  );
}
