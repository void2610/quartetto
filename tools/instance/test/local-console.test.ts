import { expect, it } from "vitest";
import { consoleLogin, consolePort } from "../src/local-console.js";
import { localService } from "../src/wrangler.js";

it("ログインファイル以外に署名した JWT を出さず、同じ接続設定の Hub にだけ接続する", () => {
  const env = { HOME: "/home/test", CLOUDFLARE_API_TOKEN: "never-copy" };
  const first = consoleLogin(env, "18488");
  const next = consoleLogin(env, "18488");
  const token = first.html.match(/name="login" value="([\w.-]+)"/)?.[1];
  const origin = first.html.match(
    /action="(http:\/\/qt-[a-f0-9]{24}\.localhost:18488)\/__local\/login"/,
  )?.[1];
  expect(token?.split(".")).toHaveLength(3);
  expect(origin).toBeTruthy();
  expect(first.config).toContain(`LOCAL_ORIGIN = "${origin}"`);
  expect(first.config).toContain(`service = "${localService(env, "hub")}"`);
  expect(first.config).toContain('main = "src/local.ts"');
  expect(first.config).not.toMatch(/never-copy|remote = true|PRIVATE KEY|account_id|HUB_TOKEN\s*=/);
  expect(first.config).not.toContain(token);
  expect(next.config).not.toContain(origin);
  expect(next.html).not.toContain(token);
});
it("Console の待ち受けが Hub や既知のサービスのポートとぶつからないようにする", () => {
  const hub = "http://127.0.0.1:8787";
  expect(consolePort([], hub)).toBe("8788");
  expect(consolePort(["--port", "18488"], hub)).toBe("18488");
  for (const port of ["0", "22", "8787", "65536", "port", "-1", "8788/"])
    expect(() => consolePort(["--port", port], hub)).toThrow();
});
