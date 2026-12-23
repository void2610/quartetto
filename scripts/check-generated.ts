import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GENERATED_DIRS, buildAllMods } from "./build-mods.js";

// 生成物がソースから作り直したものと一致するか確認する。
// 一時ディレクトリへビルドし直し、既存の生成物とハッシュ比較する。
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");

async function hashTree(dir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!existsSync(dir)) return result;
  const walk = async (current: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path, rel);
      else {
        result.set(
          rel,
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex"),
        );
      }
    }
  };
  await walk(dir, "");
  return result;
}

const tmp = await mkdtemp(join(tmpdir(), "quartetto-check-"));
try {
  await buildAllMods(tmp);
  let ok = true;
  for (const rel of GENERATED_DIRS) {
    const expected = await hashTree(join(tmp, rel));
    const actual = await hashTree(join(ROOT, rel));
    if (expected.size === 0 && actual.size === 0) continue;
    const diffs: string[] = [];
    for (const [file, hash] of expected) {
      if (actual.get(file) !== hash) diffs.push(file);
    }
    for (const file of actual.keys()) {
      if (!expected.has(file)) diffs.push(file);
    }
    if (diffs.length > 0) {
      ok = false;
      console.log(`${rel}: 生成物がソースと一致しません: ${diffs.join(", ")}`);
    } else {
      console.log(`${rel}: ${actual.size} files, 一致`);
    }
  }
  console.log(ok ? "check:generated OK" : "check:generated NG (pnpm build:mods を実行すること)");
  // process.exit で抜けると、下の片付けが動かず一時フォルダが残る
  process.exitCode = ok ? 0 : 1;
} finally {
  await rm(tmp, { recursive: true, force: true });
}
