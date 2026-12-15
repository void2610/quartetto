import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { MUSE_TOOL_OUT_REL, buildMuseTool } from "./build-muse-tool.js";

// mods/* のソースを生成物へコピーする (MR-01, MR-02)。
// - mods/conductor -> plugins/quartetto-conductor/
// - mods/worker    -> plugins/quartetto-worker/
// 置き場所は plugins/ にそろえる (FIX-02。.claude/skills/ はクラウドで読まれない: V-01)
// バンドルはしない (V-12)。mod のソースと @quartetto/core の src/pure/ を
// plugin フォルダへコピーし、import を相対パスへ書き換えるだけにする。
// 生成物の形 (5.2):
//   .claude-plugin/plugin.json
//   hooks/hooks.json        {"modules": ["./register.ts"]}
//   hooks/register.ts       mods/<name>/src/register.ts のコピー
//   hooks/lib/              mod のソース (register.ts 以外) と core/src/pure のコピー
//   types/index.d.ts
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");
const PURE_DIR = join(ROOT, "packages/core/src/pure");

interface ModTarget {
  sourceDir: string;
  /** 生成先 (outRoot からの相対パス) */
  outRel: string;
  pluginName: string;
}

const TARGETS: ModTarget[] = [
  {
    sourceDir: join(ROOT, "mods/conductor"),
    outRel: "plugins/quartetto-conductor",
    pluginName: "quartetto-conductor",
  },
  {
    sourceDir: join(ROOT, "mods/worker"),
    outRel: "plugins/quartetto-worker",
    pluginName: "quartetto-worker",
  },
];

// import の書き換え (MR-02: plugin フォルダ内の相対パスだけが許可される)。
// - "@quartetto/core/pure/<name>" -> そのファイルから見た lib/pure/<name>.ts への相対パス
// - "@quartetto/core"             -> lib/pure/index.ts への相対パス
// それ以外の外部 import は mod では使えないため、そのまま残して検証で落とす。
function rewriteImports(
  source: string,
  fromDir: string,
  libDir: string,
  filePath?: string,
  hooksDir?: string,
): string {
  let result = source;
  // register.ts (hooks/ 直下) の相対 import は lib/ を指すように直す
  if (filePath && hooksDir && filePath === join(hooksDir, "register.ts")) {
    result = result.replaceAll(
      /from\s+"\.\/([a-z0-9-]+)\.js"/g,
      (_m, name: string) => `from "./lib/${name}.js"`,
    );
  }
  // lib/ 内のファイルから types/ への相対 import は階層が1つ深くなる
  if (filePath && hooksDir && filePath.startsWith(join(hooksDir, "lib"))) {
    result = result.replaceAll('from "../types/', 'from "../../types/');
  }
  const toRelative = (target: string) => {
    const rel = relative(fromDir, target).replaceAll("\\", "/");
    return rel.startsWith(".") ? rel : `./${rel}`;
  };
  return result
    .replaceAll(
      /from\s+"@quartetto\/core\/pure\/([a-z0-9-]+)"/g,
      (_m, name: string) => `from "${toRelative(join(libDir, "pure", `${name}.js`))}"`,
    )
    .replaceAll(
      /from\s+"@quartetto\/core"/g,
      () => `from "${toRelative(join(libDir, "pure", "index.js"))}"`,
    );
}

async function copyTreeWithRewrite(srcDir: string, destDir: string, libDir: string): Promise<void> {
  if (srcDir !== destDir) {
    await cp(srcDir, destDir, {
      recursive: true,
      filter: (src) => !src.endsWith("node_modules"),
    });
  }
  // .ts ファイルの import を書き換える
  const { readdir } = await import("node:fs/promises");
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
        const text = await readFile(path, "utf8");
        const rewritten = rewriteImports(text, dirname(path), libDir, path, destDir);
        if (rewritten !== text) await writeFile(path, rewritten);
      }
    }
  };
  await walk(destDir);
}

export async function buildMod(target: ModTarget, outRoot: string = ROOT): Promise<boolean> {
  const entry = join(target.sourceDir, "src/register.ts");
  if (!existsSync(entry)) return false;

  const outDir = join(outRoot, target.outRel);
  await rm(outDir, { recursive: true, force: true });
  const hooksDir = join(outDir, "hooks");
  const libDir = join(hooksDir, "lib");
  await mkdir(join(outDir, ".claude-plugin"), { recursive: true });
  await mkdir(libDir, { recursive: true });
  await mkdir(join(outDir, "types"), { recursive: true });

  const pluginJson = JSON.parse(
    await readFile(join(target.sourceDir, "plugin.json"), "utf8"),
  ) as Record<string, unknown>;
  pluginJson.name = target.pluginName;
  await writeFile(
    join(outDir, ".claude-plugin/plugin.json"),
    `${JSON.stringify(pluginJson, null, 2)}\n`,
  );
  await writeFile(
    join(hooksDir, "hooks.json"),
    `${JSON.stringify({ modules: ["./register.ts"] }, null, 2)}\n`,
  );

  // register.ts は hooks/ 直下、それ以外の mod ソースは hooks/lib/ へ
  const { readdir } = await import("node:fs/promises");
  const srcDir = join(target.sourceDir, "src");
  await cp(entry, join(hooksDir, "register.ts"));
  for (const name of await readdir(srcDir)) {
    if (name === "register.ts") continue;
    await cp(join(srcDir, name), join(libDir, name), { recursive: true });
  }
  // core の pure/ を hooks/lib/pure/ へ
  if (existsSync(PURE_DIR)) {
    await cp(PURE_DIR, join(libDir, "pure"), { recursive: true });
  }
  await copyTreeWithRewrite(hooksDir, hooksDir, libDir);

  const typesSource = join(target.sourceDir, "types/index.d.ts");
  if (existsSync(typesSource)) {
    await writeFile(join(outDir, "types/index.d.ts"), await readFile(typesSource, "utf8"));
  }
  // フロー試験 (claude plugin test 用) があればプラグイン直下へ写す
  const flowTest = join(target.sourceDir, "flow.test.ts");
  if (existsSync(flowTest)) {
    await cp(flowTest, join(outDir, "flow.test.ts"));
  }
  return true;
}

export async function buildAllMods(outRoot: string = ROOT): Promise<string[]> {
  const built: string[] = [];
  for (const target of TARGETS) {
    if (await buildMod(target, outRoot)) built.push(target.pluginName);
  }
  await buildMuseTool(outRoot);
  built.push("qt-muse-ssh");
  return built;
}

export const GENERATED_DIRS = [...TARGETS.map((t) => t.outRel), MUSE_TOOL_OUT_REL];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const built = await buildAllMods();
  console.log(built.length ? `built: ${built.join(", ")}` : "no mods to build");
}
