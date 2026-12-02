import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "esbuild";

// Muse の VM へ Hub から配る qt-muse-ssh を1ファイルに束ね、Hub が読む TS の文字列として書く。
// Muse の VM の node の版が分からないため、古めの版と CommonJS に合わせる
const ROOT = join(dirname(new URL(import.meta.url).pathname), "..");

export const MUSE_TOOL_OUT_REL = "apps/hub/src/generated";

export async function buildMuseTool(outRoot: string = ROOT): Promise<void> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: ["tools/qt-relay/src/muse-cli.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    write: false,
    legalComments: "none",
    banner: { js: "#!/usr/bin/env node" },
  });
  const source = result.outputFiles[0]?.text ?? "";
  if (!source.includes("__QUARTETTO_HUB_URL__"))
    throw new Error("Hub の URL の置き場所がありません");
  const outDir = join(outRoot, MUSE_TOOL_OUT_REL);
  await mkdir(outDir, { recursive: true });
  await writeFile(
    join(outDir, "muse-tool.ts"),
    `// pnpm build:mods が tools/qt-relay/src/muse-cli.ts から生成する。手で直さない\nexport const MUSE_TOOL_SOURCE: string = ${JSON.stringify(source)};\n`,
  );
}
