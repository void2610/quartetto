// 中継エージェントは Conductor と別の launchd の仕事なので、Conductor が見張りごと下りていても起こし直せる
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { PowerResult } from "@quartetto/core/pure/relay";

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

export async function reviveConductor(deps: ReviveDeps): Promise<PowerResult> {
  if (deps.platform !== "darwin") {
    return { ok: false, lines: ["この OS では起こし直しません"] };
  }
  const domain = `gui/${deps.uid}`;
  const loaded = async (label: string) =>
    (await deps.launchctl(["print", `${domain}/${label}`])).code === 0;
  // 当て終わった仕事は読み込まれたまま残るので、動いている (pid がある) ときだけ当て中とみなす
  const running = async (label: string) => {
    const r = await deps.launchctl(["print", `${domain}/${label}`]);
    return r.code === 0 && /^\s*pid = \d+/m.test(r.output);
  };
  if (await running(APPLY_NIX_LABEL)) {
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

/** 見張りを先に下ろす。本体を先に下ろすと、見張りが 1 分以内に読み込み直して起こしてしまう */
const STOP_ORDER: readonly string[] = [
  `${CONDUCTOR_LABEL}-watch`,
  `${CONDUCTOR_LABEL}-claude-watch`,
  CONDUCTOR_LABEL,
];

export async function stopConductor(deps: ReviveDeps): Promise<PowerResult> {
  if (deps.platform !== "darwin") {
    return { ok: false, lines: ["この OS では終了しません"] };
  }
  const domain = `gui/${deps.uid}`;
  const print = (label: string) => deps.launchctl(["print", `${domain}/${label}`]);
  const applying = await print(APPLY_NIX_LABEL);
  if (applying.code === 0 && /^\s*pid = \d+/m.test(applying.output)) {
    return { ok: false, lines: ["nix-config を当てている最中なので、終了しません"] };
  }
  const lines: string[] = [];
  let ok = true;
  for (const label of STOP_ORDER) {
    if ((await print(label)).code !== 0) continue;
    const r = await deps.launchctl(["bootout", `${domain}/${label}`]);
    if (r.code === 0) {
      lines.push(`${label} を下ろしました`);
    } else {
      ok = false;
      lines.push(`${label} を下ろせませんでした: ${r.output.trim()}`);
    }
  }
  return { ok, lines: lines.length > 0 ? lines : ["Conductor はすでに止まっています"] };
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
