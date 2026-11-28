// muse アダプター (9.4)。mac02 の qt-muse を SSH で実行する (R-08, FIX-04)。
// 経路は RL-07 が ~/.ssh/config に書いた Host (中継経由) に任せる。
// ssh の引数に鍵や ProxyCommand は足さない (config が持つ)。
// MU-04 の状態変換と、done のときの EX-05 検証を行う。
// 実物の $.process.run は引数ベクタを1つの配列で受け、{ exitCode, stdout, stderr } を返す。
import type { ExecStatus, ExecutorAdapter, LeaseWithContext } from "@quartetto/core/pure/executor";
import type { Caps } from "../caps.js";
import { runArgvOnHost } from "../host-shell.js";
import { verifyFinished } from "./verify.js";

interface QtMuseOutput {
  state?: string;
  task_url?: string;
  last_messages?: string[];
  approval_request?: string;
  report?: Record<string, unknown> | null;
  diagnostics?: string;
  error?: string;
}

function sshHost(lease: LeaseWithContext): string {
  // ~/.ssh/config の Host 名 (= executor の config.ssh_host)。既定は mac02 (6.10)
  const host = lease.executor.config.ssh_host;
  return typeof host === "string" && host ? host : "mac02";
}

function taskUrl(lease: LeaseWithContext): string {
  const url = lease.lease.external_ref?.task_url;
  if (typeof url !== "string" || !url) throw new Error("lease に task_url がありません");
  return url;
}

export function createMuseAdapter(caps: Caps): ExecutorAdapter {
  async function qtMuse(lease: LeaseWithContext, args: string[]): Promise<QtMuseOutput> {
    const { result } = await runArgvOnHost(caps, sshHost(lease), ["qt-muse", ...args]);
    const line = result.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
    try {
      return JSON.parse(line) as QtMuseOutput;
    } catch {
      throw new Error(`qt-muse の出力を解釈できません: ${result.stderr || line}`);
    }
  }

  return {
    kind: "muse",

    async start(lease, brief) {
      // MU-03 の submit は --goal-file が正。ファイルが要らない --goal で指示書を渡す
      const out = await qtMuse(lease, ["submit", "--goal", brief]);
      if (!out.task_url)
        throw new Error(`qt-muse submit が task_url を返しませんでした: ${out.error ?? ""}`);
      return { external_ref: { task_url: out.task_url } };
    },

    async status(lease): Promise<ExecStatus> {
      const out = await qtMuse(lease, ["status", "--task", taskUrl(lease)]);
      switch (out.state) {
        case "running":
          return { state: "working" };
        case "needs_approval":
          return {
            state: "needs_input",
            questions: [out.approval_request ?? "Muse が承認を求めています"],
          };
        case "done": {
          if (!out.report) {
            return {
              state: "needs_input",
              questions: ["Muse の最後の応答に qt-report がありませんでした"],
            };
          }
          const text = `\`\`\`qt-report\n${JSON.stringify(out.report)}\n\`\`\``;
          return verifyFinished(caps.toolCall, lease, text, caps.processRun);
        }
        case "driver_error":
          return {
            state: "failed",
            reason: `qt-muse の画面操作に失敗しました。診断の保存先: ${out.diagnostics ?? "不明"} (${out.error ?? ""})`,
          };
        default:
          return { state: "failed", reason: out.error ?? `qt-muse status: ${out.state ?? "不明"}` };
      }
    },

    async send(lease, text) {
      // MU-07: 承認への返信は G-02 / G-03 の許可を経た qt_exec_send からのみ呼ばれる
      await qtMuse(lease, ["reply", "--task", taskUrl(lease), "--text", text]);
    },

    async approve(lease) {
      // MU-07: 承認ボタンを押すのも、許可を経た qt_exec_send (approve) からのみ
      const out = await qtMuse(lease, ["approve", "--task", taskUrl(lease)]);
      if (out.state === "driver_error") {
        throw new Error(
          `qt-muse の承認操作に失敗しました。診断の保存先: ${out.diagnostics ?? "不明"} (${out.error ?? ""})`,
        );
      }
    },

    async cancel(lease) {
      await qtMuse(lease, ["cancel", "--task", taskUrl(lease)]);
    },

    async close() {
      // Muse 側の後片付けは無い (タスクは Muse に残る)
    },
  };
}
