import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "esbuild";

// mods/* のソースを生成物へビルドする (MR-01, MR-02)。
// - mods/conductor -> .claude/skills/quartetto-conductor/
// - mods/worker    -> plugins/quartetto-worker/
// hooks module は単一ファイルに同梱する (core と zod を含む)。
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");

interface ModTarget {
  sourceDir: string;
  outDir: string;
  pluginName: string;
}

const TARGETS: ModTarget[] = [
  {
    sourceDir: join(ROOT, "mods/conductor"),
    outDir: join(ROOT, ".claude/skills/quartetto-conductor"),
    pluginName: "quartetto-conductor",
  },
  {
    sourceDir: join(ROOT, "mods/worker"),
    outDir: join(ROOT, "plugins/quartetto-worker"),
    pluginName: "quartetto-worker",
  },
];

export async function buildMod(target: ModTarget): Promise<boolean> {
  const entry = join(target.sourceDir, "src/register.ts");
  if (!existsSync(entry)) return false;
  await mkdir(join(target.outDir, ".claude-plugin"), { recursive: true });
  await mkdir(join(target.outDir, "hooks"), { recursive: true });
  await mkdir(join(target.outDir, "types"), { recursive: true });

  const pluginJson = JSON.parse(
    await readFile(join(target.sourceDir, "plugin.json"), "utf8"),
  ) as Record<string, unknown>;
  pluginJson.name = target.pluginName;
  await writeFile(
    join(target.outDir, ".claude-plugin/plugin.json"),
    `${JSON.stringify(pluginJson, null, 2)}\n`,
  );
  await writeFile(
    join(target.outDir, "hooks/hooks.json"),
    `${JSON.stringify({ modules: ["./register.js"] }, null, 2)}\n`,
  );
  const typesSource = join(target.sourceDir, "types/index.d.ts");
  if (existsSync(typesSource)) {
    await writeFile(join(target.outDir, "types/index.d.ts"), await readFile(typesSource, "utf8"));
  }
  await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outfile: join(target.outDir, "hooks/register.js"),
  });
  return true;
}

export async function buildAllMods(): Promise<string[]> {
  const built: string[] = [];
  for (const target of TARGETS) {
    if (await buildMod(target)) built.push(target.pluginName);
  }
  return built;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const built = await buildAllMods();
  console.log(built.length ? `built: ${built.join(", ")}` : "no mods to build");
}
