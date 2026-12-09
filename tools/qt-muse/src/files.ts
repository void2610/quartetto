// ホームのファイル (~/MEMORY.md など) の読み書きの純粋な部分。
// ファイルの一覧と中身は WebSocket (暗号化されたチャネル) で届くため HTTP の API は無く、
// files コマンドは画面 (ライブラリのシステムファイル) を操作する (FEATURES.md 参照)。
// ここにはパスとツリーと書き出し文の整形だけを置く。
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/** Conductor が見直す Muse の記憶のパス (ホームの絶対パス) */
export const MUSE_MEMORY_PATH = "/MEMORY.md";

/** パスが Muse の記憶そのものか */
export function isMuseMemoryPath(path: string): boolean {
  return normalizeFilePath(path) === MUSE_MEMORY_PATH;
}

/**
 * 記憶の控えの置き場所。プロファイルの親の下の muse-memory/MEMORY.md で、
 * QT_MUSE_PROFILE を変えればプロファイルと一緒に移る (driver の PROFILE_DIR が追随する)。
 */
export function museMemoryBaselinePath(profileDir: string): string {
  return join(dirname(profileDir), "muse-memory", "MEMORY.md");
}

/**
 * files put が成功したときに控えを put した中身で書き換える (パスが /MEMORY.md のときだけ)。
 * Conductor が見直して置き直した版が、次の見比べの基準になる。書き換えたら true
 */
export function updateMuseMemoryBaseline(
  profileDir: string,
  path: string,
  content: Buffer | Uint8Array | string,
): boolean {
  if (!isMuseMemoryPath(path)) return false;
  const target = museMemoryBaselinePath(profileDir);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  return true;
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
