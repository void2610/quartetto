import { beforeAll, describe, expect, it } from "vitest";
import { AccessError, type AccessJwk, verifyAccessJwt } from "../src/access.js";
import { type ConsoleEnv, handleConsoleRequest } from "../src/index.js";
import { localRequest } from "../src/local.js";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "test-aud-tag";

let privateKey: CryptoKey;
let jwks: { keys: AccessJwk[] };

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function sign(payload: Record<string, unknown>): Promise<string> {
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "test-key", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${header}.${body}`),
  );
  return `${header}.${body}.${b64url(new Uint8Array(sig))}`;
}

const nowSec = Math.floor(Date.now() / 1000);
const validPayload = {
  iss: TEAM,
  aud: AUD,
  exp: nowSec + 600,
  email: "human@example.com",
};

beforeAll(async () => {
  // テストでは自前で作った鍵で署名した JWT を使う (CN-02)
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  privateKey = pair.privateKey;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwks = { keys: [{ ...pub, kid: "test-key" }] };
});

describe("Access JWT の検証 (CN-02)", () => {
  it("自前の鍵で署名した正しい JWT は通る", async () => {
    const token = await sign(validPayload);
    const payload = await verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks });
    expect(payload.email).toBe("human@example.com");
  });
  it("署名を改ざんすると AccessError", async () => {
    const token = await sign(validPayload);
    // 末尾の文字は詰め物のビットを含み、元が同じ文字だと改ざんにならないので、署名の中ほどの1文字を必ず違う文字にする
    const [head, body, sig = ""] = token.split(".");
    const i = Math.floor(sig.length / 2);
    const tampered = `${head}.${body}.${sig.slice(0, i)}${sig[i] === "A" ? "B" : "A"}${sig.slice(i + 1)}`;
    await expect(
      verifyAccessJwt(tampered, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("aud が違うと弾く", async () => {
    const token = await sign({ ...validPayload, aud: "other" });
    await expect(
      verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("期限切れは弾く", async () => {
    const token = await sign({ ...validPayload, exp: nowSec - 10 });
    await expect(
      verifyAccessJwt(token, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
  it("トークンが無ければ弾く", async () => {
    await expect(
      verifyAccessJwt(null, { teamDomain: TEAM, aud: AUD, jwks }),
    ).rejects.toBeInstanceOf(AccessError);
  });
});

describe("Console Worker の 403 (CN-02)", () => {
  const rpcCalls: unknown[] = [];
  const env: ConsoleEnv = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ACCESS_JWKS_JSON: "",
    HUB: {
      runnerDevices: async () => {
        rpcCalls.push("runners");
        return { devices: [] };
      },
      inviteRunner: async (host: string) => {
        rpcCalls.push({ invite: host });
        return { host };
      },
      changeRunner: async (input: unknown) => {
        rpcCalls.push({ change: input });
        return { ok: true };
      },
      changeWorkspace: async (input: unknown) => {
        rpcCalls.push({ workspace: input });
        return { ok: true };
      },
      connectionKeys: async () => {
        rpcCalls.push("keys");
        return [];
      },
      snapshot: async () =>
        ({ summary: {}, agenda: [], tasks: [], leases: [], prs: [], events: [] }) as never,
      task: async (id: string) => ({ task: { id } }) as never,
      agent: async (id: string) => ({ agent: { id } }) as never,
      submitWorkerInstruction: async (input: unknown) => {
        rpcCalls.push({ instruction: input });
        return { ...(input as object), state: "queued" };
      },
      answerQuestion: async (...args: unknown[]) => {
        rpcCalls.push({ question: args });
        return { ok: true };
      },
      reopenTask: async (...args: unknown[]) => {
        rpcCalls.push({ reopen: args });
        return { ok: true };
      },
      completeHumanTask: async (...args: unknown[]) => {
        rpcCalls.push({ manual: args });
        return { ok: true };
      },
      updateProjectLabel: async (id: string, input: unknown) => {
        rpcCalls.push({ label: id, ...(input as object) });
        return { ok: true } as never;
      },
      attachment: async (id: string) =>
        id === "att_0123456789abcdef"
          ? ({
              id,
              mime: "image/webp",
              size: 5,
              data_base64: Buffer.from([1, 2, 3, 4, 5]).toString("base64"),
            } as never)
          : null,
      waitForChange: async () => true,
      memoryData: async () => ({ memories: [], reviews: [] }) as never,
      runDreaming: async () => {
        rpcCalls.push({ dreaming: true });
        return {
          ref: "dreaming:2026-12-04T10:30",
          proposals: 1,
          merged: 0,
          already: false,
        } as never;
      },
      updateOrganizerSettings: async (input: {
        agent_id: string | null;
        provider_id: string | null;
        host_id: string | null;
      }) => {
        rpcCalls.push({ organizerSettings: input });
        return input.agent_id === "missing"
          ? ({
              ok: false,
              status: 422,
              error: "整理役の設定の組が候補にありません",
            } as never)
          : ({
              ok: true,
              settings: { ...input, updated_at: "2026-12-03T16:40:00.000Z" },
            } as never);
      },
      answerMemoryReview: async (id: string, input: unknown) => {
        rpcCalls.push({ answer: id, input });
        return { ok: true } as never;
      },
      markMemoryApplied: async (id: string) => {
        rpcCalls.push({ applied: id });
        return { ok: true };
      },
      memoryInstruction: async (id: string, text: string) => {
        rpcCalls.push({ instruction: id, text });
        return { ok: true } as never;
      },
      addMemory: async (input: unknown) => {
        rpcCalls.push({ add: input });
        return { id: "mem_new" } as never;
      },
      deleteMemory: async (id: string) => {
        rpcCalls.push({ delete: id });
        return { ok: true } as never;
      },
      cancelTask: async (id: string) => {
        rpcCalls.push({ cancel: id });
        return { ok: true } as never;
      },
      finishedTasks: async (projectId: string | null, limit?: number, offset?: number) => {
        rpcCalls.push({ finished: projectId, limit, offset });
        return { tasks: [], total: 0, limit: limit ?? 20, offset: offset ?? 0 } as never;
      },
    } as unknown as ConsoleEnv["HUB"],
  };

  it("端末管理の情報はログイン後だけ返し、参加コードもキャッシュしない", async () => {
    const token = await sign(validPayload);
    const base = "https://console.example";
    const request = (
      auth: string,
      action = "",
      input?: object,
      origin = base,
      type = "application/json",
    ) =>
      handleConsoleRequest(
        new Request(`${base}/api/runners${action}`, {
          method: input ? "POST" : "GET",
          headers: { "Cf-Access-Jwt-Assertion": auth, Origin: origin, "Content-Type": type },
          body: JSON.stringify(input),
        }),
        { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
      );
    const before = rpcCalls.length;
    expect((await request("")).status).toBe(403);
    expect((await request(token, "/invite", {})).status).toBe(400);
    expect(rpcCalls).toHaveLength(before);
    const res = await request(token);
    expect(await res.json()).toEqual({ devices: [] });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcCalls.pop()).toBe("runners");
    const host = "laptop";
    for (const [op, input] of [
      ["invite", { host }],
      ["change", { host, key_id: "dev_0123456789abcdef", enabled: true }],
      ["workspace", { host, project: null, previous: "~/src", path: "~/repos" }],
    ] as const) {
      const action = `/${op}`;
      expect((await request("", action, input)).status).toBe(403);
      expect((await request(token, action, input, "https://other.example")).status).toBe(403);
      expect((await request(token, action, input, base, "text/plain")).status).toBe(403);
      expect(rpcCalls).toHaveLength(before);
      const response = await request(token, action, input, base, "application/json; charset=utf-8");
      expect(response.status).toBe(op === "invite" ? 201 : 200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(rpcCalls.pop()).toEqual({ [op]: op === "invite" ? host : input });
    }
  });

  it("接続用の鍵はログイン後の一覧だけを許し、キャッシュしない", async () => {
    const token = await sign(validPayload);
    const request = (auth: string, method = "GET") =>
      handleConsoleRequest(
        new Request("https://console.example/api/connections", {
          method,
          headers: { "Cf-Access-Jwt-Assertion": auth },
        }),
        { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
      );
    const before = rpcCalls.length;
    expect((await request("")).status).toBe(403);
    expect((await request(token, "POST")).status).toBe(404);
    expect(rpcCalls).toHaveLength(before);
    const res = await request(token);
    expect(await res.json()).toEqual([]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(rpcCalls.pop()).toBe("keys");
  });

  it("追加指示はログイン済みの Console から JSON で受け付ける", async () => {
    const input = { request_id: "req", lease_id: "lease", task_id: "task", text: "条件" };
    const token = await sign(validPayload);
    const post = (auth: string, origin = "https://console.example", type = "application/json") =>
      handleConsoleRequest(
        new Request("https://console.example/api/worker-instructions", {
          method: "POST",
          headers: { "Cf-Access-Jwt-Assertion": auth, Origin: origin, "Content-Type": type },
          body: JSON.stringify(input),
        }),
        { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
      );
    const before = rpcCalls.length;
    expect((await post("")).status).toBe(403);
    expect((await post(token, "https://elsewhere.example")).status).toBe(403);
    expect((await post(token, undefined, "text/plain")).status).toBe(403);
    expect(rpcCalls).toHaveLength(before);
    const response = await post(token);
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ...input, state: "queued" });
    expect(rpcCalls.pop()).toEqual({ instruction: input });
  });

  it("JWT が無ければ /api/snapshot は 403", async () => {
    const res = await handleConsoleRequest(new Request("https://console.example/api/snapshot"), {
      ...env,
      ACCESS_JWKS_JSON: JSON.stringify(jwks),
    });
    expect(res.status).toBe(403);
  });
  it("検証に失敗した JWT は 403", async () => {
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/snapshot", {
        headers: { "Cf-Access-Jwt-Assertion": "a.b.c" },
      }),
      { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) },
    );
    expect(res.status).toBe(403);
  });
  it("正しい JWT では RPC の snapshot が返る", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const snap = await handleConsoleRequest(
      new Request("https://console.example/api/snapshot", { headers }),
      e,
    );
    expect(snap.status).toBe(200);
  });
  it("FIX-58: プロジェクトの目印と表示名は RPC の updateProjectLabel へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const before = rpcCalls.length;
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/projects/proj-a/label", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ emoji: "🧪", display_name: "粒子培養" }),
      }),
      e,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(rpcCalls.slice(before)).toEqual([
      { label: "proj-a", emoji: "🧪", display_name: "粒子培養" },
    ]);
  });
  it("CN-26: 質問への添付画像はバイナリで返る", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const img = await handleConsoleRequest(
      new Request("https://console.example/api/attachments/att_0123456789abcdef", { headers }),
      e,
    );
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/webp");
    expect(Array.from(new Uint8Array(await img.arrayBuffer()))).toEqual([1, 2, 3, 4, 5]);
    const missing = await handleConsoleRequest(
      new Request("https://console.example/api/attachments/att_0000000000000000", { headers }),
      e,
    );
    expect(missing.status).toBe(404);
  });
  it("CN-25: /api/wait は Hub の waitForChange の結果を返す", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/wait", { headers }),
      e,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ changed: true });
  });
  it("終わったタスクは finishedTasks の RPC へ届き、none はプロジェクト無しになる", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const before = rpcCalls.length;
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/projects/demo/finished-tasks?limit=20&offset=20", {
        headers,
      }),
      e,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tasks: [], total: 0, limit: 20, offset: 20 });
    const noneRes = await handleConsoleRequest(
      new Request("https://console.example/api/projects/none/finished-tasks", { headers }),
      e,
    );
    expect(noneRes.status).toBe(200);
    // limit=0 (件数だけの先読み) もそのまま Hub へ届く
    const countRes = await handleConsoleRequest(
      new Request("https://console.example/api/projects/demo/finished-tasks?limit=0&offset=0", {
        headers,
      }),
      e,
    );
    expect(countRes.status).toBe(200);
    expect(rpcCalls.slice(before)).toEqual([
      { finished: "demo", limit: 20, offset: 20 },
      { finished: null, limit: undefined, offset: undefined },
      { finished: "demo", limit: 0, offset: undefined },
    ]);
  });
  it("タスクとエージェントの詳細は task(id) / agent(id) の RPC へ届く (CN-23)", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token };
    const task = await handleConsoleRequest(
      new Request("https://console.example/api/tasks/tsk_0123456789abcdef", { headers }),
      e,
    );
    expect(task.status).toBe(200);
    expect(await task.json()).toEqual({ task: { id: "tsk_0123456789abcdef" } });
    const agent = await handleConsoleRequest(
      new Request("https://console.example/api/agents/mac-a", { headers }),
      e,
    );
    expect(agent.status).toBe(200);
    expect(await agent.json()).toEqual({ agent: { id: "mac-a" } });
  });
  it("記憶の画面: 中身は memoryData、答えと指示はそれぞれの RPC へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const data = await handleConsoleRequest(
      new Request("https://console.example/api/memory", { headers }),
      e,
    );
    expect(await data.json()).toEqual({ memories: [], reviews: [] });
    const before = rpcCalls.length;
    const answered = await handleConsoleRequest(
      new Request("https://console.example/api/memory-reviews/mrv_0123456789abcdef/answer", {
        method: "POST",
        headers,
        body: JSON.stringify({ choice: "merge", selected_ids: ["mem_a"] }),
      }),
      e,
    );
    expect(answered.status).toBe(200);
    const sent = await handleConsoleRequest(
      new Request("https://console.example/api/memories/mem_a/instruction", {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "もう古いので外して" }),
      }),
      e,
    );
    expect(sent.status).toBe(201);
    const blank = await handleConsoleRequest(
      new Request("https://console.example/api/memories/mem_a/instruction", {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "  " }),
      }),
      e,
    );
    expect(blank.status).toBe(400);
    expect(rpcCalls.slice(before)).toEqual([
      { answer: "mrv_0123456789abcdef", input: { choice: "merge", selected_ids: ["mem_a"] } },
      { instruction: "mem_a", text: "もう古いので外して" },
    ]);
  });
  it("修正済みの記録は認証したセッションから指定した 1 件だけを更新する", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const apply = (t: string) =>
      handleConsoleRequest(
        new Request("https://console.example/api/memory-reviews/mrv_0123456789abcdef/applied", {
          method: "POST",
          headers: { "Cf-Access-Jwt-Assertion": t, "Content-Type": "application/json" },
          body: "{}",
        }),
        e,
      );
    const before = rpcCalls.length;
    expect((await apply("")).ok).toBe(false);
    expect((await apply(token)).status).toBe(200);
    expect(rpcCalls.slice(before)).toEqual([{ applied: "mrv_0123456789abcdef" }]);
  });
  it("「見直し候補を探す」は runDreaming の RPC へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const before = rpcCalls.length;
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/dreaming/run", {
        method: "POST",
        headers,
        body: "{}",
      }),
      e,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ref: "dreaming:2026-12-04T10:30",
      proposals: 1,
      merged: 0,
      already: false,
    });
    expect(rpcCalls.slice(before)).toEqual([{ dreaming: true }]);
  });
  it("整理役の担当の保存は updateOrganizerSettings へ届き、422 は理由つきで返る", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const before = rpcCalls.length;
    const saved = await handleConsoleRequest(
      new Request("https://console.example/api/organizer/settings", {
        method: "POST",
        headers,
        body: JSON.stringify({ agent_id: "muse", provider_id: null, host_id: null }),
      }),
      e,
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      ok: true,
      settings: {
        agent_id: "muse",
        provider_id: null,
        host_id: null,
        updated_at: "2026-12-03T16:40:00.000Z",
      },
    });
    const refused = await handleConsoleRequest(
      new Request("https://console.example/api/organizer/settings", {
        method: "POST",
        headers,
        body: JSON.stringify({ agent_id: "missing", provider_id: null, host_id: null }),
      }),
      e,
    );
    expect(refused.status).toBe(422);
    expect(await refused.json()).toEqual({
      error: { code: "not_a_candidate", message: "整理役の設定の組が候補にありません" },
    });
    expect(rpcCalls.slice(before)).toEqual([
      { organizerSettings: { agent_id: "muse", provider_id: null, host_id: null } },
      { organizerSettings: { agent_id: "missing", provider_id: null, host_id: null } },
    ]);
  });
  it("記憶を足す・消すはそれぞれ addMemory・deleteMemory の RPC へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const before = rpcCalls.length;
    const added = await handleConsoleRequest(
      new Request("https://console.example/api/memories", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: " 足した決まり ", kind: "decision", scope: "color" }),
      }),
      e,
    );
    expect(added.status).toBe(201);
    expect(await added.json()).toEqual({ id: "mem_new" });
    const blank = await handleConsoleRequest(
      new Request("https://console.example/api/memories", {
        method: "POST",
        headers,
        body: JSON.stringify({ content: " ", kind: "decision", scope: "global" }),
      }),
      e,
    );
    expect(blank.status).toBe(400);
    const deleted = await handleConsoleRequest(
      new Request("https://console.example/api/memories/mem_a/delete", {
        method: "POST",
        headers,
        body: "{}",
      }),
      e,
    );
    expect(deleted.status).toBe(200);
    expect(rpcCalls.slice(before)).toEqual([
      { add: { content: "足した決まり", kind: "decision", scope: "color" } },
      { delete: "mem_a" },
    ]);
  });
  it("タスクを消すは cancelTask の RPC へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const before = rpcCalls.length;
    const cancelled = await handleConsoleRequest(
      new Request("https://console.example/api/tasks/tsk_a/cancel", {
        method: "POST",
        headers,
        body: "{}",
      }),
      e,
    );
    expect(cancelled.status).toBe(200);
    expect(rpcCalls.slice(before)).toEqual([{ cancel: "tsk_a" }]);
  });
  it("Hub がタスクの取り消しを断ったら、理由をそのまま返す", async () => {
    const token = await sign(validPayload);
    const reason = "開いた PR (owner/repo#9) があるため消せません";
    const e = {
      ...env,
      ACCESS_JWKS_JSON: JSON.stringify(jwks),
      HUB: {
        ...env.HUB,
        cancelTask: async () => {
          throw new Error(reason);
        },
      } as ConsoleEnv["HUB"],
    };
    const res = await handleConsoleRequest(
      new Request("https://console.example/api/tasks/tsk_a/cancel", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" },
        body: "{}",
      }),
      e,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe(reason);
  });
  it("確認の操作は同一オリジン・JSON・版の確認を経て対象の RPC へ届く", async () => {
    const token = await sign(validPayload);
    const e = { ...env, ACCESS_JWKS_JSON: JSON.stringify(jwks) };
    const headers = { "Cf-Access-Jwt-Assertion": token, "Content-Type": "application/json" };
    const before = rpcCalls.length;
    const post = (path: string, body: unknown, origin = "https://console.example") =>
      handleConsoleRequest(
        new Request(`https://console.example/api/${path}`, {
          method: "POST",
          headers: { ...headers, Origin: origin },
          body: JSON.stringify(body),
        }),
        e,
      );
    const updated_at = "2026-01-01T00:00:00.000Z";
    const task = "tasks/tsk_A/complete-human";
    const question = "agenda/agd_Q/answer";
    expect(
      (await post("tasks/tsk_A/reopen", { updated_at }, "https://elsewhere.example")).status,
    ).toBe(403);
    expect((await post("tasks/tsk_A/reopen", { updated_at })).status).toBe(200);
    expect((await post(task, {})).status).toBe(400);
    expect((await post(question, { updated_at })).status).toBe(400);
    expect((await post(task, { updated_at }, "https://example.org")).status).toBe(403);
    expect((await post(question, { updated_at, answer: null }, "https://example.org")).status).toBe(
      403,
    );
    expect((await post(task, { updated_at })).status).toBe(200);
    expect((await post(question, { updated_at, answer: "A" })).status).toBe(200);
    expect((await post(question, { updated_at, answer: null })).status).toBe(200);
    expect(rpcCalls.slice(before)).toEqual([
      { reopen: ["tsk_A", updated_at] },
      { manual: ["tsk_A", updated_at] },
      { question: ["agd_Q", updated_at, "A"] },
      { question: ["agd_Q", updated_at, null] },
    ]);
    expect((await post("messages", {})).status).toBe(404);
  });
});

it("ローカル用のログインは起動したオリジン、署名、送信元を照合し、本番の入口では使わない", async () => {
  const origin = `http://qt-${"1".repeat(24)}.localhost:8788`;
  const env = {
    LOCAL_ORIGIN: origin,
    ACCESS_JWKS_JSON: JSON.stringify(jwks),
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    HUB: { snapshot: async () => ({ ok: true }) } as unknown as ConsoleEnv["HUB"],
  };
  const login = (token: string) =>
    localRequest(
      new Request(`${origin}/__local/login`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ login: token }).toString(),
      }),
      env,
    );
  expect((await login("bad")).status).toBe(403);
  expect((await login(await sign({ ...validPayload, exp: 0 }))).status).toBe(403);
  const token = await sign(validPayload);
  const session = await login(token);
  expect(session.status).toBe(303);
  expect(session.headers.get("Set-Cookie")).toContain("HttpOnly");
  expect(session.headers.get("Set-Cookie")).toContain("SameSite=Strict");
  const cookie = session.headers.get("Set-Cookie")?.split(";")[0] ?? "";
  const request = (url = origin, source = origin) =>
    new Request(`${url}/api/snapshot`, { headers: { cookie, origin: source } });
  expect((await localRequest(request(), env)).status).toBe(200);
  expect((await localRequest(request("https://console.example.org"), env)).status).toBe(403);
  expect((await localRequest(request(origin, "https://other.example.org"), env)).status).toBe(403);
  expect(
    (
      await localRequest(
        new Request(`${origin}/api/snapshot`, { headers: { "Cf-Access-Jwt-Assertion": token } }),
        env,
      )
    ).status,
  ).toBe(403);
  expect((await handleConsoleRequest(request(), env)).status).toBe(403);
});
