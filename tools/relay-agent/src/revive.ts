// 中継エージェントは Conductor と別の launchd の仕事なので、Conductor が見張りごと下りていても起こし直せる
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { ReviveResult } from "@quartetto/core/pure/relay";

export const CONDUCTOR_LABEL = "org.nixos.quartetto-conductor";
/** 読み込み直すエージェント。見張りも戻さないと、次に止まったときにまた誰も起こさない */
export const CONDUCTOR_AGENT_LABELS: readonly string[] = [
  CONDUCTOR_LABEL,
  `${CONDUCTOR_LABEL}-watch`,
  `${CONDUCTOR_LABEL}-claude-watch`,
];
/** scripts/apply-nix-config.sh の仕事。当てている間はエージェントの下ろしと読み込みが進行中 */
const APPLY_NIX_LABEL = "com.void2610.qt-apply-nix";

export interface ReviveDeps {
  platform: NodeJS.Platform;
  uid: number;
  launchAgentsDir: string;
  fileExists: (path: string) => boolean;
  launchctl: (args: string[]) => Promise<{ code: number; output: string }>;
}

export async function reviveConductor(deps: ReviveDeps): Promise<ReviveResult> {
  if (deps.platform !== "darwin") {
    return { ok: false, lines: ["この OS では起こし直しません"] };
  }
  const domain = `gui/${deps.uid}`;
  const loaded = async (label: string) =>
    (await deps.launchctl(["print", `${domain}/${label}`])).code === 0;
  if (await loaded(APPLY_NIX_LABEL)) {
    return { ok: false, lines: ["nix-config を当てている最中なので、起こし直しません"] };
  }
  const lines: string[] = [];
  let ok = true;
  let found = false;
  let bodyBootstrapped = false;
  for (const label of CONDUCTOR_AGENT_LABELS) {
    const plist = `${deps.launchAgentsDir}/${label}.plist`;
    if (!deps.fileExists(plist)) continue;
    found = true;
    if (await loaded(label)) continue;
    const r = await deps.launchctl(["bootstrap", domain, plist]);
    if (r.code === 0) {
      lines.push(`${label} を読み込み直しました`);
      if (label === CONDUCTOR_LABEL) bodyBootstrapped = true;
    } else {
      ok = false;
      lines.push(`${label} を読み込めませんでした: ${r.output.trim()}`);
    }
  }
  if (!found) {
    return { ok: false, lines: ["この Mac には Conductor のエージェントがありません"] };
  }
  // 読み込み直した本体は RunAtLoad で立つ。読み込まれたまま止まっていた本体だけを起動し直す
  if (!bodyBootstrapped) {
    const kick = await deps.launchctl(["kickstart", "-k", `${domain}/${CONDUCTOR_LABEL}`]);
    if (kick.code === 0) {
      lines.push("Conductor の本体を起動し直しました");
    } else {
      ok = false;
      lines.push(`Conductor の本体を起動し直せませんでした: ${kick.output.trim()}`);
    }
  }
  return { ok, lines };
}

export function defaultReviveDeps(): ReviveDeps {
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    launchAgentsDir: `${homedir()}/Library/LaunchAgents`,
    fileExists: existsSync,
    launchctl: (args) =>
      new Promise((resolve) => {
        execFile("/bin/launchctl", args, { timeout: 30_000 }, (err, stdout, stderr) => {
          const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
          resolve({ code, output: `${stdout}${stderr}` });
        });
      }),
  };
}
