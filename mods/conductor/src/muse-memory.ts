// Muse が作業中に自分で書き足した MEMORY.md を、lease を閉じるたびに Conductor が見直せるようにする段の本体。
// 控えは qt-muse の Mac の ~/.local/share/qt-muse/muse-memory/MEMORY.md (プロファイルの親の下)。
// 仕組みは差分を Conductor に届けるところまでで、記憶の中身は自動で消したり書き換えたりしない。
import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { decodeBase64Utf8, encodeBase64Utf8 } from "./base64.js";
import type { Caps } from "./caps.js";
import { sshHost as museHost, runQtMuseOnHost } from "./executors/muse.js";
import { runShellOnHost, shellQuote } from "./host-shell.js";
import { hubGet, hubPost } from "./hub-client.js";
import type { StepEnv } from "./lifecycle.js";

/** 見直しの agenda の種類。open な followup は wake.ts が未処理の依頼として category: attention (要対応) で起こす */
export const MUSE_MEMORY_AGENDA_KIND = "followup";
/** 同じ見直しの agenda が開いているかを見分ける固定の ref */
export const MUSE_MEMORY_AGENDA_REF = "muse-memory";
/** agenda に付ける差分の上限 (字) */
export const MUSE_MEMORY_DIFF_MAX_CHARS = 4000;

export interface MuseMemoryDiff {
  added: number;
  removed: number;
  /** 足した行は +、消した行は - を頭に付けた並び */
  lines: string[];
}

/** 行単位の差分。最長共通部分列で比べ、追加と削除の件数と +/- 付きの行を返す */
export function diffLines(baseline: string, current: string): MuseMemoryDiff {
  const a = baseline.split("\n");
  const b = current.split("\n");
  // 末尾の改行だけの違いを行の増減に数えない
  if (a.length > 0 && a[a.length - 1] === "") a.pop();
  if (b.length > 0 && b[b.length - 1] === "") b.pop();
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = dp[i] as number[];
      const next = dp[i + 1] as number[];
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      lines.push(`-${a[i]}`);
      removed++;
      i++;
    } else {
      lines.push(`+${b[j]}`);
      added++;
      j++;
    }
  }
  while (i < a.length) {
    lines.push(`-${a[i]}`);
    removed++;
    i++;
  }
  while (j < b.length) {
    lines.push(`+${b[j]}`);
    added++;
    j++;
  }
  return { added, removed, lines };
}

/** 差分の本文 (4000 字まで)。行の途中で切らない */
export function diffText(diff: MuseMemoryDiff, maxChars = MUSE_MEMORY_DIFF_MAX_CHARS): string {
  let out = "";
  for (const line of diff.lines) {
    const next = out ? `${out}\n${line}` : line;
    if (next.length > maxChars) break;
    out = next;
  }
  return out;
}

/**
 * 見直しの agenda の本文。1 行目が指定の文で、差分は attachments (画像のバイナリ用) ではなく
 * content の続きに付ける (Hub の agenda の attachments は mime と base64 の画像添付のため)。
 */
export function museMemoryAgendaContent(diff: MuseMemoryDiff): string {
  const head = `Muse の MEMORY.md に、控えから ${diff.added} 行の追加・${diff.removed} 行の削除があります。記憶の整え方で整えて qt-muse files put で置いてください`;
  const body = diffText(diff);
  return body ? `${head}\n${body}` : head;
}

export interface MuseMemoryDeps {
  /** qt-muse files cat --path /MEMORY.md (--out なし) の今の中身。busy・失敗は投げる */
  fetchCurrent(): Promise<string>;
  /** 控えの中身。無ければ null */
  readBaseline(): Promise<string | null>;
  /** 控えを書く */
  writeBaseline(content: string): Promise<void>;
  /** Hub の open な agenda */
  listOpenAgenda(): Promise<{ kind: string; ref: string | null }[]>;
  /** Hub に agenda を1件足す */
  postAgenda(body: { kind: string; content: string; ref: string }): Promise<void>;
}

/**
 * 控えと今の中身を比べる本体。
 * - 控えが無い: 今の中身を控えにして終わる (agenda は作らない)
 * - 同じ: 何もしない (null)
 * - 違う: 開いている同じ見直しが無ければ agenda を1件足す
 * - qt-muse が busy・失敗: 投げず、理由を note にして返す (段は失敗にしない)
 */
export async function checkMuseMemory(deps: MuseMemoryDeps): Promise<string | null> {
  let current: string;
  try {
    current = await deps.fetchCurrent();
  } catch (err) {
    return `Muse の MEMORY.md を qt-muse で読めなかったので、比べ直しは次に閉じたときに延ばしました: ${err instanceof Error ? err.message : String(err)}`;
  }
  let baseline: string | null;
  try {
    baseline = await deps.readBaseline();
  } catch (err) {
    return `Muse の MEMORY.md の控えを読めなかったので、比べ直しは次に閉じたときに延ばしました: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (baseline === null) {
    try {
      await deps.writeBaseline(current);
    } catch (err) {
      return `Muse の MEMORY.md の控えが無く、書けなかったので、比べ直しは次に閉じたときに延ばしました: ${err instanceof Error ? err.message : String(err)}`;
    }
    return "Muse の MEMORY.md の控えが無かったので、今の中身を控えにしました";
  }
  if (baseline === current) return null;
  const diff = diffLines(baseline, current);
  if (diff.added === 0 && diff.removed === 0) return null;
  let open: { kind: string; ref: string | null }[];
  try {
    open = await deps.listOpenAgenda();
  } catch (err) {
    return `Muse の MEMORY.md に控えから ${diff.added} 行の追加・${diff.removed} 行の削除がありますが、開いている agenda を確かめられなかったので作りませんでした: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (open.some((a) => a.kind === MUSE_MEMORY_AGENDA_KIND && a.ref === MUSE_MEMORY_AGENDA_REF)) {
    return `Muse の MEMORY.md に控えから ${diff.added} 行の追加・${diff.removed} 行の削除がありますが、見直しの agenda が開いているので新しく作りませんでした`;
  }
  try {
    await deps.postAgenda({
      kind: MUSE_MEMORY_AGENDA_KIND,
      content: museMemoryAgendaContent(diff),
      ref: MUSE_MEMORY_AGENDA_REF,
    });
  } catch (err) {
    return `Muse の MEMORY.md の見直しの agenda を作れませんでした: ${err instanceof Error ? err.message : String(err)}`;
  }
  return `Muse の MEMORY.md に控えから ${diff.added} 行の追加・${diff.removed} 行の削除があったので、見直しの agenda を作りました`;
}

/** 控えの置き場所を qt-muse の Mac のシェルで決める文。QT_MUSE_PROFILE があればその親に追随する */
export const BASELINE_PATH_SHELL =
  'if [ -n "${QT_MUSE_PROFILE:-}" ]; then parent=$(dirname "$QT_MUSE_PROFILE"); else parent="$HOME/.local/share/qt-muse"; fi; baseline="$parent/muse-memory/MEMORY.md"';

/** 控えを読むシェル。無ければ __MUSE_MEMORY_MISSING__ だけを出す。中身は base64 で運ぶ */
export function baselineReadScript(): string {
  return `${BASELINE_PATH_SHELL}; if [ -f "$baseline" ]; then base64 < "$baseline"; else echo __MUSE_MEMORY_MISSING__; fi`;
}

/** 控えを書くシェル。中身は base64 で渡す */
export function baselineWriteScript(content: string): string {
  const b64 = encodeBase64Utf8(content);
  return `${BASELINE_PATH_SHELL}; mkdir -p "$(dirname "$baseline")" && printf %s ${shellQuote(b64)} | base64 -d > "$baseline.tmp" && mv "$baseline.tmp" "$baseline"`;
}

/** base64 の出力 (Mac は折り返す) から控えの中身に戻す。控えが無ければ null */
export function decodeBaseline(stdout: string): string | null {
  if (stdout.includes("__MUSE_MEMORY_MISSING__")) return null;
  const compact = stdout.replace(/\s/g, "");
  if (!compact) return "";
  return decodeBase64Utf8(compact);
}

/** cleanup の段の本体。Hub を引けないときは比べず、理由を note にする */
export async function checkMuseMemoryOnClose(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<string | null> {
  if (!env.hubUrl)
    return "Hub の URL が無いので、Muse の MEMORY.md の控えとの比べ直しをしませんでした";
  const hubUrl = env.hubUrl;
  const host = museHost(lease);
  const run = async (script: string): Promise<string> => {
    const { result } = await runShellOnHost(caps, host, script);
    if (result.exitCode !== 0)
      throw new Error(`${host} で失敗しました (exit ${result.exitCode}): ${result.stderr}`.trim());
    return result.stdout;
  };
  return checkMuseMemory({
    async fetchCurrent() {
      const out = await runQtMuseOnHost(caps, host, ["files", "cat", "--path", "/MEMORY.md"]);
      if (out.state === "busy") throw new Error(`qt-muse が busy です: ${out.error ?? ""}`.trim());
      if (typeof out.content !== "string") {
        throw new Error(
          `qt-muse files cat が中身を返しませんでした: ${out.error ?? out.state ?? "不明"}`,
        );
      }
      return out.content;
    },
    async readBaseline() {
      return decodeBaseline(await run(baselineReadScript()));
    },
    async writeBaseline(content) {
      await run(baselineWriteScript(content));
    },
    async listOpenAgenda() {
      const out = (await hubGet(caps.fetch, hubUrl, "/v1/agenda", { status: "open" })) as {
        items?: { kind: string; ref: string | null }[];
      };
      return out.items ?? [];
    },
    async postAgenda(body) {
      await hubPost(caps.fetch, hubUrl, "/v1/agenda", body);
    },
  });
}
