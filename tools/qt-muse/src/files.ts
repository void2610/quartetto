// ホームのファイル (~/MEMORY.md など) の読み書きの純粋な部分。
// ファイルの一覧と中身は WebSocket (暗号化されたチャネル) で届くため HTTP の API は無く、
// files コマンドは画面 (ライブラリのシステムファイル) を操作する (FEATURES.md 参照)。
// ここにはパスとツリーと書き出し文の整形だけを置く。

/** ファイルのパスを整える。～ と相対指定を絶対パスにする */
export function normalizeFilePath(path: string): string {
  let p = path.trim();
  if (p === "~" || p === "") return "/";
  if (p.startsWith("~/")) p = p.slice(1);
  if (!p.startsWith("/")) p = `/${p}`;
  return p.replace(/\/+$/, "") || "/";
}

/** 絶対パスを節の並びにする ("/" は空) */
export function pathSegments(path: string): string[] {
  return normalizeFilePath(path)
    .split("/")
    .filter((s) => s.length > 0);
}

/** システムファイルのツリーの1行 (画面から読んだ形) */
export interface FileRow {
  /** div[role=button] の中での通し番号 */
  index: number;
  name: string;
  is_dir: boolean;
  /** 名前の表示位置から求めた深さ (ルートが 0) */
  depth: number;
  /** 中身を読み込み中で、行のアイコンが読み込み中の印になっているか */
  loading: boolean;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

/**
 * rows の範囲 [start, endIndex) の中から、深さ depth で name が一致する最初の行を探す。
 * 範囲は親フォルダの部分ツリーに絞って渡す前提で、それより浅い行 (途中のフォルダ) と
 * 深い行 (別のフォルダの中身) は読み飛ばす。
 */
export function findChildRow(
  rows: FileRow[],
  name: string,
  depth: number,
  start = 0,
  endIndex = rows.length,
): FileRow | null {
  for (let i = start; i < Math.min(endIndex, rows.length); i++) {
    const row = rows[i];
    if (!row) continue;
    if (row.depth === depth && row.name === name) return row;
  }
  return null;
}

/** フォルダ行の直下の子 (深さ+1) の範囲 [start, end) を返す。子が無ければ start=end=フォルダの次 */
export function childRange(rows: FileRow[], folder: FileRow): { start: number; end: number } {
  const pos = rows.indexOf(folder);
  const start = pos + 1;
  let end = start;
  while (end < rows.length && (rows[end]?.depth ?? 0) > folder.depth) end++;
  return { start, end };
}

/** フォルダ行が展開済みか (直下の子が既に並んでいるか) */
export function isExpanded(rows: FileRow[], folder: FileRow): boolean {
  const { start, end } = childRange(rows, folder);
  return end > start && rows[start]?.depth === folder.depth + 1;
}

/** パスの節をたどって行を探す (展開はしない)。途中の節が無ければ null */
export function findRowBySegments(rows: FileRow[], segments: string[]): FileRow | null {
  let start = 0;
  let end = rows.length;
  let current: FileRow | null = null;
  for (let depth = 0; depth < segments.length; depth++) {
    current = findChildRow(rows, segments[depth] as string, depth, start, end);
    if (!current) return null;
    const range = childRange(rows, current);
    start = range.start;
    end = range.end;
  }
  return current;
}

/** 親フォルダの直下の子の範囲。親が一覧に無ければ null */
export function childScope(
  rows: FileRow[],
  parentSegments: string[],
): { parent: FileRow; start: number; end: number } | null {
  const parent = findRowBySegments(rows, parentSegments);
  if (!parent) return null;
  return { parent, ...childRange(rows, parent) };
}

/** 1階層ぶんの待ち直しの上限。読み込みが終わる前に「見つからない」と決めないため */
export const FILE_LOCATE_TIMEOUT_MS = 15_000;

export type FileRowWaitDecision = "found" | "wait" | "missing";

/**
 * 名前を探す待ち直しの判定。読み込み中の印が出ている間と、印がまだ出ていない間は待ち、
 * 印が消えた後か時間切れになって初めて「見つからない」と決める。
 */
export function decideFileRowWait(input: {
  found: boolean;
  loading: boolean;
  sawLoading: boolean;
  elapsedMs: number;
  timeoutMs: number;
}): FileRowWaitDecision {
  if (input.found) return "found";
  if (input.elapsedMs >= input.timeoutMs) return "missing";
  if (input.loading) return "wait";
  return input.sawLoading ? "missing" : "wait";
}

/**
 * 行の一覧を読み直しながら、目的の行が出るか読み込み中の印が消えるまで待つ。
 * 時間切れまで出なければ row は null で、最後に読んだ一覧を返す。
 */
export async function waitForFileRow(args: {
  readRows: () => Promise<FileRow[]>;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  find: (rows: FileRow[]) => FileRow | null;
  isLoading: (rows: FileRow[]) => boolean;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<{ rows: FileRow[]; row: FileRow | null }> {
  const now = args.now ?? Date.now;
  const timeoutMs = args.timeoutMs ?? FILE_LOCATE_TIMEOUT_MS;
  const pollMs = args.pollMs ?? 250;
  const startedAt = now();
  let sawLoading = false;
  for (;;) {
    const rows = await args.readRows();
    const row = args.find(rows);
    const loading = args.isLoading(rows);
    if (loading) sawLoading = true;
    const decision = decideFileRowWait({
      found: row !== null,
      loading,
      sawLoading,
      elapsedMs: now() - startedAt,
      timeoutMs,
    });
    if (decision === "found") return { rows, row };
    if (decision === "missing") return { rows, row: null };
    await args.sleep(pollMs);
  }
}

const EXPORT_NOTE_MARKER = "This note is not part of the file.";

/**
 * ファイルのダウンロードは、先頭に説明の注記 (引用の段落) が付いた形で書き出される。
 * 注記はファイルの一部ではないため、付いている場合だけ取り除く。
 */
export function stripExportNote(content: string): string {
  if (!content.startsWith("> **About this file.**")) return content;
  const firstBreak = content.indexOf("\n\n");
  if (firstBreak < 0) return content;
  const head = content.slice(0, firstBreak);
  if (!head.includes(EXPORT_NOTE_MARKER)) return content;
  return content.slice(firstBreak + 2);
}
