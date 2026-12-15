// 中継エージェントは Conductor と別の launchd の仕事なので、Conductor が見張りごと下りていても起こし直せる
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { configPath } from "@quartetto/connection/profile";
import { NIX_JOBS, serviceDir, serviceName } from "@quartetto/connection/service";
import type { PowerResult } from "@quartetto/core/pure/relay";

export const CONDUCTOR_LABEL = NIX_JOBS.conductor;
/** 読み込み直すエージェント。見張りも戻さないと、次に止まったときにまた誰も起こさない */
export const CONDUCTOR_AGENT_LABELS: readonly string[] = [
  CONDUCTOR_LABEL,
  `${CONDUCTOR_LABEL}-watch`,
  `${CONDUCTOR_LABEL}-claude-watch`,
];
/** scripts/apply-nix-config.sh の仕事。当てている間はエージェントの下ろしと読み込みが進行中 */
const APPLY_NIX_LABEL = "io.quartetto.apply-nix";

export interface ReviveDeps {
  platform: NodeJS.Platform;
  uid: number;
  launchAgentsDir: string;
  managedLabel?: string;
  systemctl?: (args: string[]) => Promise<{ code: number }>;
  fileExists: (path: string) => boolean;
  launchctl: (args: string[]) => Promise<{ code: number; output: string }>;
}

async function linuxPower(deps: ReviveDeps, action: "restart" | "stop"): Promise<PowerResult> {
  const unit = `${deps.managedLabel}.service`;
  if (!deps.managedLabel || !deps.systemctl || !deps.fileExists(`${deps.launchAgentsDir}/${unit}`))
    return { ok: false, lines: ["この設定の Conductor は登録されていません"] };
  const result = await deps.systemctl(["--user", action, unit]);
  const label = action === "restart" ? "再起動" : "停止";
  return {
    ok: result.code === 0,
    lines: [
      result.code === 0 ? `Conductor を${label}しました` : `Conductor を${label}できませんでした`,
    ],
  };
}

export async function reviveConductor(deps: ReviveDeps): Promise<PowerResult> {
  if (deps.platform === "linux" && deps.managedLabel) return linuxPower(deps, "restart");
  const body = deps.managedLabel ?? CONDUCTOR_LABEL;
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
  if (!deps.managedLabel && (await running(APPLY_NIX_LABEL))) {
    return { ok: false, lines: ["nix-config を当てている最中なので、起こし直しません"] };
  }
  const lines: string[] = [];
  let ok = true;
  let found = false;
  let bodyBootstrapped = false;
  for (const label of deps.managedLabel ? [body] : CONDUCTOR_AGENT_LABELS) {
    const plist = `${deps.launchAgentsDir}/${label}.plist`;
    if (!deps.fileExists(plist)) continue;
    found = true;
    if (await loaded(label)) continue;
    const r = await deps.launchctl(["bootstrap", domain, plist]);
    if (r.code === 0) {
      lines.push(`${label} を読み込み直しました`);
      if (label === body) bodyBootstrapped = true;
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
    const kick = await deps.launchctl(["kickstart", "-k", `${domain}/${body}`]);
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
  if (deps.platform === "linux" && deps.managedLabel) return linuxPower(deps, "stop");
  if (deps.platform !== "darwin") {
    return { ok: false, lines: ["この OS では終了しません"] };
  }
  const domain = `gui/${deps.uid}`;
  const print = (label: string) => deps.launchctl(["print", `${domain}/${label}`]);
  const applying = deps.managedLabel ? null : await print(APPLY_NIX_LABEL);
  if (applying?.code === 0 && /^\s*pid = \d+/m.test(applying.output)) {
    return { ok: false, lines: ["nix-config を当てている最中なので、終了しません"] };
  }
  const lines: string[] = [];
  let ok = true;
  for (const label of deps.managedLabel ? [deps.managedLabel] : STOP_ORDER) {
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

export function defaultReviveDeps(env = process.env): ReviveDeps {
  const standard = env.HOME && resolve(env.HOME, ".config/quartetto/connection.json");
  const managed = env.QT_SERVICE_MANAGER === "profile" || resolve(configPath(env)) !== standard;
  function execute(cmd: string, args: string[]) {
    return new Promise<{ code: number; output: string }>((resolve) => {
      execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, output: `${stdout}${stderr}` });
      });
    });
  }
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? 0,
    launchAgentsDir: serviceDir(env, process.platform),
    managedLabel: managed ? serviceName(env, "conductor") : undefined,
    fileExists: existsSync,
    launchctl: (args) => execute("/bin/launchctl", args),
    systemctl: (args) => execute("systemctl", args),
  };
}
