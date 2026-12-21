import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { applyMigrations } from "./read-cost.js";

it("利用者の空の Hub に CLI で端末を登録し、設定を保ったまま AI を増やせる", async () => {
  const home = await mkdtemp(join(tmpdir(), "qt empty hub-"));
  const dir = join(home, ".config/quartetto");
  const mf = new Miniflare({
    modules: true,
    script: "export default {}",
    d1Databases: { DB: "fresh" },
  });
  const db = await mf.getD1Database("DB");
  const env = { DB: db, START_RUNNER_HOST: "desk" } as unknown as Env;
  const app = createApp();
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const response = await app.request(
      `http://${req.headers.host}${req.url}`,
      {
        method: req.method,
        headers: {
          Authorization: req.headers.authorization ?? "",
          "Content-Type": "application/json",
          "If-None-Match": req.headers["if-none-match"] ?? "",
        },
        body: data || undefined,
      },
      env,
    );
    res.writeHead(response.status);
    res.end(await response.text());
  });
  try {
    await applyMigrations(db);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("テスト用アドレスがありません");
    const hub = `http://127.0.0.1:${address.port}`;
    const run = async (...args: string[]) => {
      const result = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "tools/instance/src/cli.ts", ...args],
        { cwd: resolve("../.."), env: { HOME: home, PATH: process.env.PATH } },
      );
      const text = result.stdout + result.stderr;
      expect(text).not.toMatch(/qti_|qtd_|[a-f0-9]{64}/);
      return text;
    };
    await run("init", "--hub", hub, "--repo", "test-team/fork");
    env.HUB_TOKEN = (await readFile(join(dir, "private/admin"), "utf8")).trim();
    expect(await run("setup")).toContain("端末鍵 3 件");
    const keys = async () =>
      await db.prepare("SELECT id,role FROM connection_keys ORDER BY id").all();
    const before = await keys();
    expect(before.results.map((key) => key.role).sort()).toEqual(["hub", "relay", "runner"]);
    await db.prepare("UPDATE agents SET sort_order=77,enabled=0 WHERE id='claude'").run();
    expect(await run("setup", "--agents", "claude,codex")).toContain("新規登録 2 件");
    expect(await run("setup", "--agents", "claude,codex")).toContain("新規登録 0 件");
    expect((await keys()).results).toEqual(before.results);
    expect(
      await db.prepare("SELECT sort_order,enabled FROM agents WHERE id='claude'").first(),
    ).toEqual({ sort_order: 77, enabled: 0 });
    const token = async (role: string) => (await readFile(join(dir, "keys", role), "utf8")).trim();
    const report = await app.request(
      "/v1/relay/desk/report",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await token("relay")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          labels: ["tool:codex", "reach:ssh"],
          tools: { codex: ["/usr/bin/codex"] },
        }),
      },
      env,
    );
    expect(report.ok).toBe(true);
    const endpoint = "/v1/candidates?project_id=quartetto";
    const request = (role: string) =>
      token(role).then((auth) =>
        app.request(endpoint, { headers: { Authorization: `Bearer ${auth}` } }, env),
      );
    await expect(token("request")).rejects.toMatchObject({ code: "ENOENT" });
    const snapshot = await (await request("hub")).json<{ candidates: unknown[] }>();
    expect(snapshot.candidates).toContainEqual(
      expect.objectContaining({ agent_id: "codex", host_id: "desk", available: true }),
    );
    const provider = [
      "provider",
      "add",
      "example-api",
      "--base-url",
      "https://example.org/api",
      "--auth-env",
      "ANTHROPIC_AUTH_TOKEN",
      "--model",
      "sample",
    ];
    expect(await run(...provider)).toContain("新規登録 2 件");
    expect(await run(...provider)).toContain("新規登録 0 件");
    await expect(run(...provider.slice(0, -1), "another")).rejects.toThrow("別の設定");
    expect(
      await db
        .prepare("SELECT api_key_file,model,auth_env FROM providers WHERE id='example-api'")
        .first(),
    ).toEqual({ api_key_file: "example-api", model: "sample", auth_env: "ANTHROPIC_AUTH_TOKEN" });
    await expect(run("setup", "--agents", "muse", "--control-host", "missing")).rejects.toThrow(
      "操作ホスト",
    );
    expect(await run("setup", "--agents", "muse", "--control-host", "desk")).toContain(
      "新規登録 2 件",
    );
    const browser = await db
      .prepare("SELECT config,needs FROM agents WHERE id='muse'")
      .first<{ config: string; needs: string }>();
    expect(JSON.parse(browser?.config ?? "null")).toEqual({
      control_host: "desk",
      mac_access: null,
    });
    expect(JSON.parse(browser?.needs ?? "null")).toEqual(["reach:ssh"]);
    const ticket = join(home, "desk.invite");
    await run("connection", "invite", "hub", "second", ticket);
    const id = JSON.parse(await readFile(ticket, "utf8")).id;
    expect(await run("connection", "list")).toContain(id);
    expect(await run("connection", "revoke", id)).toContain("失効");
    expect(await run("connection", "check", "hub")).not.toContain("管理用");
  } finally {
    server.close();
    await mf.dispose();
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
