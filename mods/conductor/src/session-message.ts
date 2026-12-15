import { sessionPaths } from "@quartetto/core/pure/conductor-inbox";
import { type ConsoleAttachmentMeta, consoleMessageHead } from "@quartetto/core/pure/console";
import type { Caps } from "./caps.js";
import { hubGet } from "./hub-client.js";
import { runtimeFile } from "./state.js";

export interface SessionMessage {
  id: string;
  action: string;
  ref: string | null;
  text: string | null;
  /** CN-26: 添付のメタ (実体は Hub から取って手元に保存する) */
  attachments?: ConsoleAttachmentMeta[];
}

/** 起こす文の「人間」の節の1行。会話に入ったかは起こす文の連番の目印で確かめる */
export function humanEventText(msg: SessionMessage, attachmentPaths: string[] = []): string {
  const parts = [consoleMessageHead(msg.action, msg.ref), msg.text ?? ""].filter(
    (p) => p.length > 0,
  );
  const base = `(${msg.id}) ${parts.join(" ")}`;
  if (attachmentPaths.length === 0) return base;
  return `${base}\n  添付画像:\n${attachmentPaths.map((p) => `  - ${p}`).join("\n")}`;
}

/** CN-26: 添付の保存先 */
export const ATTACHMENTS_DIR = "attachments";

const ATTACHMENT_EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/avif": "avif",
};

/**
 * CN-26: 添付の実体を Hub から取り、手元に保存して絶対パスを返す。
 * $.fs.write はテキスト専用なので、base64 の復号と書き込みは python3 に任せる
 */
export async function saveConsoleAttachment(
  caps: Caps,
  hubUrl: string,
  att: ConsoleAttachmentMeta,
): Promise<string> {
  const data = (await hubGet(caps.fetch, hubUrl, `${sessionPaths.attachments}/${att.id}`)) as {
    data_base64?: string;
    mime?: string;
  } | null;
  if (!data?.data_base64) throw new Error("添付の実体が取れませんでした");
  const homeResult = await caps.processRun(["printenv", "HOME"]);
  const home = homeResult.exitCode === 0 ? homeResult.stdout.trim() : "";
  if (!home) throw new Error("HOME が分かりません");
  const dir = runtimeFile(home, ATTACHMENTS_DIR);
  await caps.processRun(["mkdir", "-p", dir]);
  const ext = ATTACHMENT_EXT[data.mime ?? att.mime] ?? "bin";
  const path = `${dir}/${att.id}.${ext}`;
  const written = await caps.processRun(
    [
      "python3",
      "-c",
      "import sys, base64; open(sys.argv[1], 'wb').write(base64.b64decode(sys.stdin.read()))",
      path,
    ],
    { stdin: data.data_base64 },
  );
  if (written.exitCode !== 0) throw new Error("添付を保存できませんでした");
  return path;
}
