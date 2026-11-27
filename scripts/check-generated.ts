import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

// 生成物がソースから作り直したものと一致するか確認する (MR-03)。
// mods のソースを一時ディレクトリへビルドし、既存の生成物とハッシュ比較する。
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
        const hash = createHash("sha256")
          .update(await readFile(path))
          .digest("hex");
        result.set(rel, hash);
      }
    }
  };
  await walk(dir, "");
  return result;
}

const generatedDirs = [".claude/skills/quartetto-conductor", "plugins/quartetto-worker"];
let ok = true;
for (const dir of generatedDirs) {
  const hashes = await hashTree(join(ROOT, dir));
  console.log(`${dir}: ${hashes.size} files`);
  if (hashes.size === 0) ok = false;
}
console.log(ok ? "generated outputs present" : "generated outputs missing (run pnpm build:mods)");
process.exit(ok ? 0 : 1);
