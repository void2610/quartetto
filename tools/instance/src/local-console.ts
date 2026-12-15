import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { check } from "@quartetto/connection/devices";
import { localAccess, localAudience, localIssuer } from "../../../scripts/local-access.js";
import { type Env, paths, readInstance } from "./config.js";
import { profileEnvironment } from "./setup.js";
import { appDir, command, localService, templateFor, temporary } from "./wrangler.js";

export function consolePort(args: string[], hub: string) {
  const { values } = parseArgs({ args, options: { port: { type: "string", default: "8788" } } });
  if (
    !/^[1-9]\d{3,4}$/.test(values.port) ||
    Number(values.port) < 1024 ||
    Number(values.port) > 65535 ||
    values.port === new URL(hub).port
  )
    throw new Error("Console には Hub と異なる 1024〜65535 のポートを指定してください");
  return values.port;
}

export function consoleLogin(env: Env, port: string) {
  const { token, jwks } = localAccess();
  const origin = `http://qt-${randomBytes(12).toString("hex")}.localhost:${port}`;
  const { set, render } = templateFor("console");
  set("name", localService(env, "console"));
  set("service", localService(env, "hub"));
  set("main", "src/local.ts");
  set("ACCESS_TEAM_DOMAIN", localIssuer);
  set("ACCESS_AUD", localAudience);
  const config = `${render()}\nACCESS_JWKS_JSON = ${JSON.stringify(jwks)}\nLOCAL_ORIGIN = ${JSON.stringify(origin)}\n`;
  const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Quartetto</title><form method="post" action="${origin}/__local/login">
<input type="hidden" name="login" value="${token}"><noscript><button>Quartetto を開く</button></noscript></form>
<script>document.forms[0].submit()</script></html>`;
  return { config, html };
}

export async function localConsole(env: Env, args: string[]) {
  const instance = readInstance(env);
  if (instance.mode !== "local") throw new Error("ローカルの Hub 専用です");
  const port = consolePort(args, instance.hub_url);
  profileEnvironment(env);
  await check(env, "hub", true);
  const dir = appDir("console");
  const local = { ...env, CLOUDFLARE_API_TOKEN: undefined, CLOUDFLARE_ACCOUNT_ID: undefined };
  await command(dir, local, "vite")(["build"]);
  const { config, html } = consoleLogin(env, port);
  const wrapper = join(dir, `wrangler.instance.${randomUUID()}.toml`);
  const page = join(paths(env).dir, "private", `console-${randomUUID()}.html`);
  await temporary(wrapper, config, (file) =>
    temporary(page, html, async (login) => {
      console.log(
        `起動完了後、ブラウザでこのファイルを開いてください（1 時間有効）。\n${pathToFileURL(login).href}`,
      );
      await command(
        dir,
        local,
      )([
        "dev",
        "--local",
        "--config",
        file,
        "--ip",
        "127.0.0.1",
        "--port",
        port,
        "--persist-to",
        join(paths(env).dir, "console-state"),
      ]);
    }),
  );
}
