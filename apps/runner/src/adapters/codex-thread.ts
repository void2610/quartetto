import { type LeaseWithContext, leaseConfigString } from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runShellOnHost, shellQuote, shellQuoteHomePath } from "../host-shell.js";
import { preservesWorkspace } from "../task-waiting.js";
import { hostOf } from "./cli-common.js";

// App Server を一度だけ起こし、1件の会話に1つの操作を送って結果を1行の JSON で返す
const THREAD_RPC = String.raw`import json,signal,subprocess,sys
signal.alarm(20)
binary,method,thread=sys.argv[1:4]
p=subprocess.Popen([binary,"app-server"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
def send(m):
    p.stdin.write(json.dumps(m)+"\n"); p.stdin.flush()
def wait(i):
    for line in p.stdout:
        try: m=json.loads(line)
        except ValueError: continue
        if m.get("id")==i: return m
    return {"error":{"message":"app-server が応答せずに終わりました"}}
send({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"quartetto","version":"0.1.0"}}})
r=wait(1)
if "error" not in r:
    send({"jsonrpc":"2.0","method":"initialized"})
    send({"jsonrpc":"2.0","id":2,"method":method,"params":{"threadId":thread}})
    r=wait(2)
p.terminate()
print(json.dumps({"error":str(r["error"].get("message"))} if "error" in r else {"ok":True}))
`;

const SESSION_ID = /^[A-Za-z0-9-]{8,128}$/;

/** 実行の記録から会話 ID を読む。続きの実行は events.jsonl を上書きするので、控えた session_id を先に見る */
export function codexSessionFrom(saved: string, head: string): string | null {
  const id = saved.trim();
  if (SESSION_ID.test(id)) return id;
  for (const line of head.split("\n")) {
    try {
      const ev = JSON.parse(line) as { type?: unknown; id?: unknown; thread_id?: unknown };
      // App Server で動かすと qt.session、exec で動かすと thread.started に会話 ID が載る
      const found =
        ev.type === "qt.session" ? ev.id : ev.type === "thread.started" ? ev.thread_id : null;
      if (typeof found === "string") return SESSION_ID.test(found) ? found : null;
    } catch {}
  }
  return null;
}

async function threadCall(
  caps: Caps,
  lease: LeaseWithContext,
  method: "thread/archive" | "thread/unarchive",
  thread: string,
) {
  const binary = leaseConfigString(lease, "cli_path");
  const name = binary.split("/").pop() || binary;
  // 動かす元の置き場所にその会話が無ければ、App Server を起こさない
  const from = method === "thread/unarchive" ? "archived_sessions" : "sessions";
  const script = [
    `find "\${CODEX_HOME:-$HOME/.codex}/${from}" -name ${shellQuote(`*${thread}*`)} 2>/dev/null | grep -q . || { echo '{"ok":true,"skipped":true}'; exit 0; }`,
    `qt_bin=${shellQuoteHomePath(binary)}`,
    `[ -x "$qt_bin" ] || qt_bin=$(command -v ${shellQuote(name)} || printf %s "$qt_bin")`,
    `python3 -I -c ${shellQuote(THREAD_RPC)} "$qt_bin" ${shellQuote(method)} ${shellQuote(thread)}`,
  ].join("\n");
  const { result } = await runShellOnHost(caps, hostOf(lease), script, { timeoutMs: 30_000 });
  const line = result.stdout.trim().split("\n").pop() ?? "";
  let out: { ok?: boolean; skipped?: boolean; error?: string } = {};
  try {
    out = JSON.parse(line);
  } catch {}
  if (out.ok) return out.skipped ? "skipped" : "done";
  throw new Error(
    `Codex の ${method} に失敗しました: ${out.error ?? (result.stderr.trim().slice(-300) || `exit ${result.exitCode}`)}`,
  );
}

/** 後片付けの段: 終わった Codex の会話をアーカイブし、Codex の一覧に残さない */
export async function archiveCodexThread(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null> {
  const dir = lease.lease.external_ref?.run_dir;
  if (typeof dir !== "string" || !dir) return null;
  // 人がその会話で続ける (人が止めた・人を待つ) タスクは一覧に残す
  if (lease.task && preservesWorkspace(lease.task as Parameters<typeof preservesWorkspace>[0]))
    return "Codex の会話は人が使うタスクのものなので残しました";
  const { result } = await runShellOnHost(
    caps,
    hostOf(lease),
    [
      `cat ${shellQuote(`${dir}/session_id`)} 2>/dev/null`,
      "echo QT_HEAD",
      `head -c 65536 ${shellQuote(`${dir}/events.jsonl`)} 2>/dev/null`,
    ].join("\n"),
    { timeoutMs: 30_000 },
  );
  const [saved = "", head = ""] = result.stdout.split("QT_HEAD\n");
  const thread = codexSessionFrom(saved, head);
  if (!thread) return "Codex の会話 ID が記録に無いため、アーカイブしませんでした";
  return (await threadCall(caps, lease, "thread/archive", thread)) === "skipped"
    ? `Codex の会話の記録がこの台に無いため、アーカイブしませんでした (${thread})`
    : `Codex の会話をアーカイブしました (${thread})`;
}

/** 再利用で続きを送る前に、アーカイブした会話を戻す。戻せなくても続きの起動で失敗が分かるので止めない */
export async function unarchiveCodexThread(caps: Caps, lease: LeaseWithContext, thread: string) {
  await threadCall(caps, lease, "thread/unarchive", thread).catch(() => undefined);
}
