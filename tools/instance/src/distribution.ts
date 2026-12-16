import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { requireProfile } from "@quartetto/connection/profile";
import { build } from "esbuild";
import { type Env, type Instance, root } from "./config.js";

async function bundle(source: string) {
  const result = await build({
    entryPoints: [join(root, source)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "node22",
    minify: true,
    legalComments: "inline",
    external: ["bufferutil", "utf-8-validate"],
    banner: {
      js: 'import { createRequire as __qtRequire } from "node:module";const require=__qtRequire(import.meta.url);',
    },
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error("端末用のプログラムを作れませんでした");
  return output.text;
}

export async function buildDistribution(dir: string) {
  const [installer, runner, relay, gui] = await Promise.all([
    bundle("tools/instance/src/install-entry.ts"),
    bundle("mods/conductor/runner/main.ts"),
    bundle("tools/relay-agent/src/cli.ts"),
    bundle("tools/qt-gui-run/src/cli.ts"),
  ]);
  writeFileSync(join(dir, "install.mjs"), installer, { mode: 0o600 });
  writeFileSync(join(dir, "client.json"), JSON.stringify({ runner, relay, gui }), { mode: 0o600 });
}

export async function withDistribution<T>(
  env: Env,
  config: Instance,
  run: (fragment: string) => Promise<T>,
) {
  const repository = requireProfile(env).operations?.repository;
  if (!repository) throw new Error("運用リポジトリを quartetto init --repo で指定してください");
  const hub = join(root, "apps/hub");
  mkdirSync(join(hub, "dist"), { recursive: true });
  const dir = mkdtempSync(join(hub, "dist/runner-"));
  try {
    await buildDistribution(dir);
    // 認証を経ずに静的ファイルを配らないよう、すべての要求を Hub に通す。
    return await run(`
[vars]
RUNNER_HUB_URL = ${JSON.stringify(config.hub_url)}
RUNNER_REPOSITORY = ${JSON.stringify(repository)}

[assets]
directory = ${JSON.stringify(relative(hub, dir))}
binding = "RUNNER_BUNDLE"
run_worker_first = true
`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
