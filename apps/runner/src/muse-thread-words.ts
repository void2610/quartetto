// Muse のスレッドから引き継いだ作業で、スレッドで人間が繰り返した要求を Worker が知らずに作り直さないよう、人間の発言を原文で指示書に載せる
import type { LeaseWithContext } from "@quartetto/core/pure/worker";
import { QT_MUSE_LOCK_WAIT_MS, museHostOf, runQtMuseOnHost } from "./adapters/muse.js";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import type { StepEnv } from "./lifecycle.js";

/** 指示書に載せる人間の発言の字数の上限。超えたら古い発言から省く (773 件のスレッドで人間の発言は約1万字) */
export const MUSE_WORDS_MAX_CHARS = 16_000;
// 773 件のスレッドを遡って読むのに約97秒かかった (12/6)。長いスレッドでも切らないよう余裕を取る
const HISTORY_RUN_MS = 300_000;

export interface ThreadMessage {
  role: string;
  text: string;
}

/** タスクの data.from_muse_thread (引き継ぎ元の Muse のスレッドの URL)。無ければ null */
export function museThreadOf(lease: LeaseWithContext): string | null {
  const data = lease.task?.data;
  if (!data || typeof data !== "object") return null;
  const url = (data as Record<string, unknown>).from_muse_thread;
  return typeof url === "string" && url.trim() ? url.trim() : null;
}

// Muse の画面は人間の発言の頭に話し手の表示名「自分:」を出し、history の本文にもそれが入る
const SPEAKER_LABEL = /^\s*自分\s*[:：]?\s*\n/;

function quote(text: string): string {
  const body = text.replace(SPEAKER_LABEL, "").trim();
  if (!body) return "- ［文字の無い発言（画像など）］";
  return `- ${body.split("\n").join("\n  ")}`;
}

/** 人間の発言を古い順に、原文のまま指示書の節にする。人間の発言が無ければ null */
export function formatHumanWords(
  url: string,
  messages: readonly ThreadMessage[],
  maxChars: number = MUSE_WORDS_MAX_CHARS,
): { brief: string; count: number; omitted: number; chars: number } | null {
  const human = messages.filter((m) => m.role === "human");
  if (human.length === 0) return null;
  // 新しい発言ほど最後の要求なので、上限を超えたら古い方から省く
  const kept: string[] = [];
  let chars = 0;
  for (let i = human.length - 1; i >= 0; i--) {
    const line = quote(human[i]?.text ?? "");
    if (kept.length > 0 && chars + line.length > maxChars) break;
    kept.unshift(line);
    chars += line.length;
  }
  const omitted = human.length - kept.length;
  const lines = [
    "# 人間の言葉（Muse のスレッドでの人間の発言。原文のまま、古い順）",
    `この作業は Muse のスレッド ${url} からの引き継ぎ。人間はここで同じ要求を何度も繰り返している。受け入れ条件と合わせてこの要求に照らして確かめ、報告にはどの要求をどう満たしたか（満たせないものは理由）を書く。`,
    ...(omitted > 0 ? [`（古い ${omitted} 件は長さの上限で省いた）`] : []),
    ...kept,
  ];
  return { brief: lines.join("\n"), count: kept.length, omitted, chars };
}

/** 指示書の段の口。スレッドを読めなかったときは断らず、載せられなかったことを note に書く */
export async function museThreadWords(
  caps: Caps,
  lease: LeaseWithContext,
  env: StepEnv,
): Promise<{ brief?: string; note?: string } | null> {
  const url = museThreadOf(lease);
  if (!url) return null;
  if (!env.hubUrl) return { note: `Hub の URL が無く、${url} の人間の発言を載せられませんでした` };
  const [agentsOut, hostsOut] = await Promise.all([
    hubGet(caps.fetch, env.hubUrl, "/v1/agents"),
    hubGet(caps.fetch, env.hubUrl, "/v1/hosts"),
  ]);
  const host = museHostOf(agentsOut, hostsOut);
  if (!host)
    return { note: `Muse のエージェントが無く、${url} の人間の発言を載せられませんでした` };
  const out = await runQtMuseOnHost(
    caps,
    host,
    ["history", "--task", url],
    QT_MUSE_LOCK_WAIT_MS + HISTORY_RUN_MS,
  );
  if (out.error || !Array.isArray(out.messages)) {
    return {
      note: `${url} を読めず、人間の発言を載せられませんでした: ${out.error ?? "messages がありません"}`,
    };
  }
  const words = formatHumanWords(url, out.messages);
  if (!words) return { note: `${url} に人間の発言がありませんでした` };
  const omitted = words.omitted > 0 ? `（古い ${words.omitted} 件は省いた）` : "";
  return {
    brief: words.brief,
    note: `${url} の人間の発言 ${words.count} 件（${words.chars} 字）を指示書に載せました${omitted}`,
  };
}
