// 届いた録画・画像を Conductor が自分で見る道具と、見ていない録画のまま Worker へ返すのを止める関門 (docs/design/worker-recordings.md)。Worker が選んだコマだけでは崩れが抜け落ちる
import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { Caps } from "./caps.js";
import { HubRequestError, curlConfigQuote, hubGet, hubPut } from "./hub-client.js";
import { toToolResult } from "./tools.js";

/** この時刻より前に届いた録画は関門の対象にしない (関門を入れる前の録画まで見直させないため) */
export const VIDEO_GUARD_SINCE = "2026-12-11T15:00:00.000Z";
const MAX_FRAMES = 16;
const SHEET_COLUMNS = 4;
const CELL_WIDTH = 320;
const RUN_TIMEOUT_MS = 180_000;
const MEDIA_ID_RE = /\b(med_[0-9a-f]{16})\b/;
const GUARDED_TOOLS = new Set([
  "qt_exec_send",
  "qt_exec_close",
  "qt_exec_assign",
  "qt_task_accept",
]);

// 一覧画像・落とした画像のパス → 成果物の kind と ref。Read で開いたら、その録画・画像を見たことにする
const sheets = new Map<string, { kind: string; ref: string }>();

export const VIDEO_TOOLS = [
  {
    name: "qt_video_frames",
    description:
      "Worker の録画 (Hub の media の URL か med_…) から、from_frame〜to_frame のコマを抜いて全体のまま 4 列の一覧画像を作り、そのパスを返す (16 コマを超えると等間隔に間引く。並びは左上から右へ frames の順)。画像の media (kind: image の成果物) を渡すと、コマを抜かずにその画像を手元に落としてパスを返す。返したパスを Read で開くと、その録画・画像を Conductor が見たことが Hub の成果物に残る。見ていない録画が付いたタスクへは qt_exec_send・qt_exec_close・qt_exec_assign・qt_task_accept が断られる。Worker が選んだコマや切り出しだけで通さず、症状の出る場面の前後を、写っているもの全体 (腕・手・銃・飛ぶ物) が入る範囲で見る。crop は [x, y, 幅, 高さ] (px) で、写っているもの全体を入れたまま寄るときだけ使う",
    inputSchema: {
      type: "object",
      properties: {
        media: { type: "string", minLength: 1 },
        from_frame: { type: "integer", minimum: 0 },
        to_frame: { type: "integer", minimum: 0 },
        crop: {
          type: "array",
          minItems: 4,
          maxItems: 4,
          items: { type: "integer", minimum: 0 },
        },
      },
      required: ["media"],
      additionalProperties: false,
    },
  },
] as const;

export function isVideoToolName(name: string): boolean {
  return VIDEO_TOOLS.some((t) => t.name === name);
}

export function clearVideoSheetsForTest(): void {
  sheets.clear();
}

/** med_… の id か、それを含む URL (Console の /api/media/… も) から id を取る */
export function mediaIdOf(text: string): string | null {
  return MEDIA_ID_RE.exec(text)?.[1] ?? null;
}

export function mediaRefOf(hubUrl: string, mediaId: string): string {
  return `${hubUrl.replace(/\/+$/, "")}/v1/media/${mediaId}`;
}

/** 範囲から一覧に載せるコマを選ぶ。上限を超えたら両端を含めて等間隔に間引く */
export function pickFrames(total: number, from: number, to: number): number[] {
  const last = Math.max(0, total - 1);
  const a = Math.min(Math.max(0, from), last);
  const b = Math.min(Math.max(a, to), last);
  const count = b - a + 1;
  if (count <= MAX_FRAMES) return Array.from({ length: count }, (_, i) => a + i);
  const out = new Set<number>();
  for (let i = 0; i < MAX_FRAMES; i++) out.add(a + Math.round((i * (b - a)) / (MAX_FRAMES - 1)));
  return [...out];
}

/** 抜いたコマを 1 枚に並べる ffmpeg の -vf */
export function sheetFilter(frames: number[], crop?: readonly number[]): string {
  const select = frames.map((n) => `eq(n\\,${n})`).join("+");
  const rows = Math.ceil(frames.length / SHEET_COLUMNS);
  const cols = Math.min(SHEET_COLUMNS, frames.length);
  const parts = [`select='${select}'`];
  if (crop && crop.length === 4) parts.push(`crop=${crop[2]}:${crop[3]}:${crop[0]}:${crop[1]}`);
  parts.push(`scale=${CELL_WIDTH}:-2`, `tile=${cols}x${rows}:padding=4:color=red`);
  return parts.join(",");
}

function sh(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** 成果物の題 (元のファイル名) から画像の拡張子を取る。分からなければ .jpg */
function imageExtOf(title: unknown): string {
  if (typeof title !== "string") return ".jpg";
  const dot = title.lastIndexOf(".");
  const ext = dot < 0 ? "" : title.slice(dot).toLowerCase();
  return IMAGE_EXTS.has(ext) ? ext : ".jpg";
}

export async function runVideoFramesTool(
  caps: Caps,
  hubUrl: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const errors = validateJsonSchema(VIDEO_TOOLS[0].inputSchema as unknown as JsonSchema, input);
  if (errors.length > 0)
    return { error: { code: "validation_failed", message: errors.join("; ") } };
  try {
    const mediaId = mediaIdOf(String(input.media));
    if (!mediaId) {
      throw new HubRequestError(
        400,
        "validation_failed",
        "media に med_… の id か、その URL を渡してください",
      );
    }
    const ref = mediaRefOf(hubUrl, mediaId);
    const token = caps.hubToken ? await caps.hubToken() : null;
    const dir = '"$HOME"/.cache/quartetto/video-frames';
    // 画像の media はコマを抜かず、そのまま落として返す。成果物で見分ける (読めなければ録画として進める)
    const found = (await hubGet(
      caps.fetch,
      hubUrl,
      `/v1/artifacts?ref_prefix=${encodeURIComponent(ref)}&limit=5`,
    ).catch(() => null)) as {
      items?: { kind: string; ref: string; data?: { title?: unknown } | null }[];
    } | null;
    const artifact = (found?.items ?? []).find((a) => a.ref === ref);
    if (artifact?.kind === "image") {
      const name = `${mediaId}${imageExtOf(artifact.data?.title)}`;
      const image = `${dir}/${name}`;
      const fetchScript = [
        `mkdir -p ${dir}`,
        `if [ ! -s ${image} ]; then curl -sS --fail --max-time 150 -K - -o ${image}.part ${sh(ref)} && mv ${image}.part ${image}; fi`,
        `cd ${dir} && pwd -P`,
      ].join(" && ");
      const got = await caps.processRun(["/bin/bash", "-c", fetchScript], {
        timeoutMs: RUN_TIMEOUT_MS,
        stdin: token ? `header = ${curlConfigQuote(`Authorization: Bearer ${token}`)}\n` : "",
      });
      if (got.exitCode !== 0) {
        throw new HubRequestError(
          502,
          "image_fetch_failed",
          `画像を取れませんでした: ${got.stderr.slice(0, 300)}`,
        );
      }
      const imagePath = `${got.stdout.trim()}/${name}`;
      sheets.set(imagePath, { kind: "image", ref });
      return {
        image_path: imagePath,
        kind: "image",
        next: "image_path を Read で開いて見てください",
      };
    }
    const video = `${dir}/${mediaId}.mp4`;
    const fetchScript = [
      `mkdir -p ${dir}`,
      `if [ ! -s ${video} ]; then curl -sS --fail --max-time 150 -K - -o ${video}.part ${sh(ref)} && mv ${video}.part ${video}; fi`,
      `ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=nb_read_packets,r_frame_rate,width,height -of json ${video}`,
    ].join(" && ");
    const probed = await caps.processRun(["/bin/bash", "-c", fetchScript], {
      timeoutMs: RUN_TIMEOUT_MS,
      stdin: token ? `header = ${curlConfigQuote(`Authorization: Bearer ${token}`)}\n` : "",
    });
    if (probed.exitCode !== 0) {
      throw new HubRequestError(
        502,
        "video_fetch_failed",
        `録画を取れませんでした: ${probed.stderr.slice(0, 300)}`,
      );
    }
    const stream =
      (JSON.parse(probed.stdout) as { streams?: Record<string, string>[] }).streams?.[0] ?? {};
    const total = Number(stream.nb_read_packets ?? 0);
    const from = typeof input.from_frame === "number" ? input.from_frame : 0;
    const to = typeof input.to_frame === "number" ? input.to_frame : total - 1;
    const frames = pickFrames(total, from, to);
    const crop = Array.isArray(input.crop) ? (input.crop as number[]) : undefined;
    const name = `${mediaId}_f${frames[0]}-${frames[frames.length - 1]}${crop ? `_c${crop.join("-")}` : ""}.jpg`;
    const sheetScript = [
      `ffmpeg -nostdin -v error -y -i ${video} -vf ${sh(sheetFilter(frames, crop))} -frames:v 1 -fps_mode passthrough ${dir}/${name}`,
      `cd ${dir} && pwd -P`,
    ].join(" && ");
    const made = await caps.processRun(["/bin/bash", "-c", sheetScript], {
      timeoutMs: RUN_TIMEOUT_MS,
    });
    if (made.exitCode !== 0) {
      throw new HubRequestError(
        500,
        "video_sheet_failed",
        `一覧画像を作れませんでした: ${made.stderr.slice(0, 300)}`,
      );
    }
    const imagePath = `${made.stdout.trim()}/${name}`;
    sheets.set(imagePath, { kind: "video", ref });
    return {
      image_path: imagePath,
      frames,
      total_frames: total,
      fps: stream.r_frame_rate ?? null,
      size: `${stream.width ?? "?"}x${stream.height ?? "?"}`,
      next: "image_path を Read で開いて見てください。並びは左上から右へ frames の順です",
    };
  } catch (err) {
    return toToolResult(err);
  }
}

/** Conductor が一覧画像・落とした画像を Read したら、その録画・画像の成果物に見た時刻を残す (再起動しても見直しを求めないよう Hub に置く) */
export async function recordVideoSheetRead(
  caps: Caps,
  hubUrl: string,
  input: Record<string, unknown>,
  at: Date,
): Promise<void> {
  const path = input.file_path;
  if (typeof path !== "string") return;
  const sheet = sheets.get(path);
  if (!sheet) return;
  const found = (await hubGet(
    caps.fetch,
    hubUrl,
    `/v1/artifacts?kind=${sheet.kind}&ref_prefix=${encodeURIComponent(sheet.ref)}&limit=5`,
  )) as { items?: { ref: string }[] };
  // 無い成果物を作らないよう、タスクに付いた録画・画像だけを書き換える
  if (!(found.items ?? []).some((a) => a.ref === sheet.ref)) return;
  await hubPut(caps.fetch, hubUrl, "/v1/artifacts", {
    kind: sheet.kind,
    ref: sheet.ref,
    data: { conductor_viewed_at: at.toISOString() },
  });
}

interface VideoArtifact {
  ref: string;
  created_at: string;
  data?: { title?: string; conductor_viewed_at?: string } | null;
}

/** Worker へ返す・閉じる・受け取る前に、そのタスクに届いた録画を Conductor が見たかを確かめる。見ていなければ断る文を返す */
export async function videoGuardRefusal(
  caps: Caps,
  hubUrl: string | null,
  call: { tool: string; input: Record<string, unknown> },
): Promise<string | null> {
  if (!hubUrl) return null;
  const name = call.tool.replace(/^mcp__.*?__/, "");
  if (!GUARDED_TOOLS.has(name)) return null;
  // 承認のボタンを押すだけの送りは、録画の中身と関係ない
  if (name === "qt_exec_send" && (call.input.approve === true || call.input.deny === true)) {
    return null;
  }
  let taskId = typeof call.input.task_id === "string" ? call.input.task_id : null;
  const leaseId = typeof call.input.lease_id === "string" ? call.input.lease_id : null;
  if (!taskId && leaseId) {
    const lease = (await hubGet(caps.fetch, hubUrl, `/v1/leases/${leaseId}`)) as {
      task_id?: string | null;
    };
    taskId = lease.task_id ?? null;
  }
  if (!taskId) return null;
  const list = (await hubGet(
    caps.fetch,
    hubUrl,
    `/v1/artifacts?task_id=${taskId}&kind=video&limit=50`,
  )) as { items?: VideoArtifact[] };
  const unseen = (list.items ?? []).filter(
    (a) => a.created_at >= VIDEO_GUARD_SINCE && !a.data?.conductor_viewed_at,
  );
  if (unseen.length === 0) return null;
  const lines = unseen.map((a) => `- ${a.data?.title ?? "(題なし)"}: ${mediaIdOf(a.ref) ?? a.ref}`);
  return [
    `このタスクに、Conductor がまだ見ていない録画が ${unseen.length} 本あります。人間は届いた録画をそのまま見ます。`,
    ...lines,
    "qt_video_frames で症状の出る場面の前後のコマを抜き、返った image_path を Read で開いて、写っているもの全体を見てから呼び直してください。",
  ].join("\n");
}
