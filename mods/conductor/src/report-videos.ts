// 人間は録画を Console のタスクから再生し、Conductor は画像を qt_video_frames で開くので、受け渡しに Conductor の呼び出しを使わない (docs/design/worker-recordings.md)
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import type { Caps } from "./caps.js";
import { isSelfHost, shellQuote, shellQuoteHomePath } from "./host-shell.js";
import { hubPut } from "./hub-client.js";

const MEDIA_MIMES: Record<string, Record<string, string>> = {
  video: {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
  },
  image: {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  },
};
const UPLOAD_TIMEOUT_MS = 300_000;
const inFlight = new Set<string>();

export function mediaMimeOf(kind: string, path: string): string | null {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? null : (MEDIA_MIMES[kind]?.[path.slice(dot).toLowerCase()] ?? null);
}

export function videoMimeOf(path: string): string | null {
  return mediaMimeOf("video", path);
}

/** 報告のパスをホストのシェルで読める形にする。Windows のパスは WSL の /mnt/<ドライブ> に、~ は $HOME に直す */
export function hostPathShell(ref: string): string | null {
  const win = /^([A-Za-z]):[\\/](.*)$/.exec(ref);
  if (win) {
    const rest = (win[2] as string).replace(/\\/g, "/");
    return shellQuote(`/mnt/${(win[1] as string).toLowerCase()}/${rest}`);
  }
  if (ref.startsWith("~/")) return shellQuoteHomePath(ref);
  if (ref.startsWith("/")) return shellQuote(ref);
  return null;
}

/** ホストの cat を Hub の POST /v1/media へそのまま流す。録画・画像のバイト列を mod の文字列に通さない */
export function uploadScript(input: {
  sshHost: string | null;
  tokenFile?: string | null;
  pathShell: string;
  hubUrl: string;
  mime: string;
  taskId: string;
  name: string;
}): string {
  const read = `cat ${input.pathShell}`;
  const source = input.sshHost
    ? `ssh -o BatchMode=yes -o ConnectTimeout=20 ${shellQuote(input.sshHost)} ${shellQuote(read)}`
    : read;
  const url = `${input.hubUrl}/v1/media?task_id=${encodeURIComponent(input.taskId)}&name=${encodeURIComponent(input.name)}`;
  // トークンは引数に出さず、curl の設定として fd 3 から渡す
  return [
    "set -o pipefail",
    ...(input.tokenFile ? [`QT_HUB_TOKEN_FILE=${shellQuote(input.tokenFile)}`] : []),
    `${source} | curl -sS --fail-with-body -X POST -H ${shellQuote(`Content-Type: ${input.mime}`)} --data-binary @- --config /dev/fd/3 ${shellQuote(url)} 3<<<"$(printf 'header = "Authorization: Bearer %s"' "$(tr -d '[:space:]' < "$QT_HUB_TOKEN_FILE")")"`,
  ].join("\n");
}

/** 報告ごとの鍵。Worker は撮り直した録画・画像を同じパスに置くので、パスではなく報告で上げ直しを決める */
export function reportKeyOf(report: unknown): string {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(report ?? null)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 報告の artifacts のうち、その報告でまだ上げていないホストの録画・画像を上げて成果物にする。上げた数を返す */
export async function linkReportedVideos(
  caps: Caps,
  hubUrl: string,
  ctx: LeaseWithContext,
  artifacts: readonly { kind: string; ref: string }[],
  linked: readonly { kind: string; ref: string; data?: Record<string, unknown> | null }[],
  reportKey: string,
): Promise<number> {
  const taskId = ctx.lease.task_id;
  if (!taskId) return 0;
  const have = new Set(
    linked
      .filter((a) => a.kind === "video" || a.kind === "image")
      .map((a) => {
        const data = (a.data ?? {}) as { host_path?: unknown; report_key?: unknown };
        return `${a.kind} ${String(data.host_path ?? "")} ${String(data.report_key ?? "")}`;
      }),
  );
  const sshHost = ctx.host?.config?.ssh_host;
  let uploaded = 0;
  for (const a of artifacts) {
    if ((a.kind !== "video" && a.kind !== "image") || have.has(`${a.kind} ${a.ref} ${reportKey}`))
      continue;
    const mime = mediaMimeOf(a.kind, a.ref);
    const pathShell = hostPathShell(a.ref);
    if (!mime || !pathShell) continue;
    const key = `${taskId} ${a.kind} ${a.ref} ${reportKey}`;
    if (inFlight.has(key)) continue;
    inFlight.add(key);
    try {
      const name = a.ref.split(/[\\/]/).pop() ?? a.ref;
      const self = await caps.selfHost?.();
      const script = uploadScript({
        tokenFile: caps.hubTokenFile?.(),
        sshHost:
          typeof sshHost === "string" && sshHost && !(self && isSelfHost(sshHost, self))
            ? sshHost
            : null,
        pathShell,
        hubUrl,
        mime,
        taskId,
        name,
      });
      const res = await caps.processRun(["/bin/bash", "-c", script], {
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
      if (res.exitCode !== 0) continue;
      const out = JSON.parse(res.stdout) as { id?: string };
      if (!out.id) continue;
      await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
        kind: a.kind,
        ref: `${hubUrl}/v1/media/${out.id}`,
        task_id: taskId,
        lease_id: ctx.lease.id,
        data: { title: name, host_path: a.ref, report_key: reportKey },
      });
      uploaded++;
    } catch {
      // 上げられなかった録画・画像は次の見回りでやり直す
    } finally {
      inFlight.delete(key);
    }
  }
  return uploaded;
}
