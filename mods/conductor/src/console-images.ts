// Conductor からの画像 (返事と判断のカードへの添付)。
// 手元の画像を Hub の上限に収まる大きさにして ConsoleAttachmentInput にする。
// 大きいときだけ縮める (Pillow があれば使い、無ければ macOS の sips)。中身は加工しない。
import {
  type ConsoleAttachmentInput,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_BYTES,
} from "@quartetto/core/pure/console";
import type { ProcessRun } from "./caps.js";

export const IMAGE_EXTENSIONS: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/** 決まった形の印: 返事の本文に1行で書く `[qt-image: /絶対パス/画像.png]` */
export const QT_IMAGE_MARKER_RE = /\[qt-image:\s*(\/[^\]\s]+)\s*\]/g;
/** Markdown の画像で絶対パスを指す形も印として扱う */
export const MD_IMAGE_MARKER_RE = /!\[[^\]]*\]\((\/[^)\s]+)\)/g;

export interface ExtractedImages {
  text: string;
  paths: string[];
}

/** 本文から画像の印を取り除き、パスの並びと残りの本文を返す。印が無ければ本文はそのまま */
export function extractImageMarkers(text: string): ExtractedImages {
  const paths: string[] = [];
  let out = text.replace(QT_IMAGE_MARKER_RE, (_m, p: string) => {
    paths.push(p);
    return "";
  });
  out = out.replace(MD_IMAGE_MARKER_RE, (whole, p: string) => {
    const ext = p.slice(p.lastIndexOf(".")).toLowerCase();
    if (!(ext in IMAGE_EXTENSIONS)) return whole;
    paths.push(p);
    return "";
  });
  // 印だけの行が空行として残るので、3つ以上続く改行を2つに畳む
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return { text: out, paths: paths.slice(0, MAX_ATTACHMENTS_PER_MESSAGE) };
}

const LOADER_PY = `
import sys, os, json, base64, io
path = sys.argv[1]
limit = int(sys.argv[2])
ext = os.path.splitext(path)[1].lower()
mime0 = {".png":"image/png",".jpg":"image/jpeg",".jpeg":"image/jpeg",".webp":"image/webp"}.get(ext)
if not mime0:
    print(json.dumps({"error":"対応していない画像の形式です: "+ext})); sys.exit(0)
data = open(path,"rb").read()
if len(data) <= limit:
    print(json.dumps({"mime":mime0,"data_base64":base64.b64encode(data).decode()})); sys.exit(0)
# 大きすぎる場合は大きさだけを縮める
try:
    from PIL import Image
    img = Image.open(io.BytesIO(data)); img.load()
    fmt = {"image/png":"PNG","image/jpeg":"JPEG","image/webp":"WEBP"}[mime0]
    scale = 0.85
    for _ in range(12):
        w = max(1,int(img.width*scale)); h = max(1,int(img.height*scale))
        resized = img.resize((w,h))
        buf = io.BytesIO()
        if fmt=="JPEG":
            resized.convert("RGB").save(buf, fmt, quality=85)
        elif fmt=="WEBP":
            resized.save(buf, fmt, quality=85)
        else:
            resized.save(buf, fmt)
        out = buf.getvalue()
        if len(out) <= limit:
            print(json.dumps({"mime":mime0,"data_base64":base64.b64encode(out).decode()})); sys.exit(0)
        scale *= 0.8
    print(json.dumps({"error":"縮めても上限に収まりませんでした"})); sys.exit(0)
except ImportError:
    pass
# Pillow が無い Mac では sips で長辺を縮めてから読み直す
import subprocess, tempfile
tmp = tempfile.mktemp(suffix=ext)
try:
    size = 2048
    for _ in range(8):
        subprocess.run(["sips","-Z",str(size),path,"--out",tmp], check=True, capture_output=True)
        out = open(tmp,"rb").read()
        if len(out) <= limit:
            print(json.dumps({"mime":mime0,"data_base64":base64.b64encode(out).decode()})); sys.exit(0)
        size = int(size*0.75)
    print(json.dumps({"error":"縮めても上限に収まりませんでした"}))
finally:
    try: os.unlink(tmp)
    except OSError: pass
`;

export type LoadImage = (path: string) => Promise<ConsoleAttachmentInput>;

/** processRun で python3 を使い、手元の画像を読み (必要なら縮めて) 添付の入力にする */
export function makeImageLoader(processRun: ProcessRun): LoadImage {
  return async (path: string) => {
    const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
    if (!(ext in IMAGE_EXTENSIONS)) throw new Error(`対応していない画像の形式です: ${path}`);
    if (!path.startsWith("/")) throw new Error(`画像は絶対パスで渡してください: ${path}`);
    const result = await processRun(
      ["python3", "-c", LOADER_PY, path, String(MAX_ATTACHMENT_BYTES)],
      {},
    );
    if (result.exitCode !== 0) throw new Error(`画像を読めませんでした: ${path}`);
    const parsed = JSON.parse(result.stdout.trim()) as {
      mime?: string;
      data_base64?: string;
      error?: string;
    };
    if (parsed.error) throw new Error(`${parsed.error}: ${path}`);
    if (!parsed.mime || !parsed.data_base64) throw new Error(`画像を読めませんでした: ${path}`);
    return { mime: parsed.mime, data_base64: parsed.data_base64 };
  };
}

export interface LoadedImages {
  attachments: ConsoleAttachmentInput[];
  warnings: string[];
}

/** パスの並びを読み、読めたものだけを添付にする。読めなくても全体は壊さない */
export async function loadImages(paths: string[], load: LoadImage): Promise<LoadedImages> {
  const attachments: ConsoleAttachmentInput[] = [];
  const warnings: string[] = [];
  for (const path of paths.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    try {
      attachments.push(await load(path));
    } catch (err) {
      warnings.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { attachments, warnings };
}

/** ツールの引数の image_paths / attachments をまとめて添付の入力にする */
export async function attachmentsFromToolInput(
  input: Record<string, unknown>,
  processRun?: ProcessRun,
): Promise<LoadedImages> {
  const direct = Array.isArray(input.attachments)
    ? (input.attachments as ConsoleAttachmentInput[])
    : [];
  const paths = Array.isArray(input.image_paths)
    ? input.image_paths.filter((p): p is string => typeof p === "string")
    : [];
  if (paths.length === 0) return { attachments: direct, warnings: [] };
  if (!processRun) {
    return { attachments: direct, warnings: paths.map((p) => `画像を読めませんでした: ${p}`) };
  }
  const loaded = await loadImages(paths, makeImageLoader(processRun));
  return {
    attachments: [...direct, ...loaded.attachments].slice(0, MAX_ATTACHMENTS_PER_MESSAGE),
    warnings: loaded.warnings,
  };
}

// Muse の画面の診断や設定の画像には、アカウントや鍵が写るので Console へ出さない
const PRIVATE_IMAGE_DIR_RE = /\/(?:\.local\/share\/qt-muse|\.config|\.ssh)\//;
const pendingViewed: string[] = [];

/** Conductor が Read で開いた画像を、そのターンの返事に付ける控えに積む (人間も同じ画像を見られるように) */
export function noteViewedImageForConsole(path: unknown): void {
  if (typeof path !== "string" || !path.startsWith("/")) return;
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  if (!(ext in IMAGE_EXTENSIONS) || PRIVATE_IMAGE_DIR_RE.test(path)) return;
  if (!pendingViewed.includes(path)) pendingViewed.push(path);
}

/** 返事に別の形で付けた画像は、控えから外して二重に付けない */
export function forgetViewedImagesForConsole(paths: readonly string[]): void {
  for (const p of paths) {
    const i = pendingViewed.indexOf(p);
    if (i >= 0) pendingViewed.splice(i, 1);
  }
}

/** 控えから最大 max 枚を取り出す。残りは次の返事に回る */
export function takeViewedImagesForConsole(max: number): string[] {
  return max > 0 ? pendingViewed.splice(0, max) : [];
}

export function clearViewedImagesForConsole(): void {
  pendingViewed.length = 0;
}
