import type { Caps } from "../src/caps.js";
import { hubPost } from "../src/hub-client.js";

export interface RestartOrder {
  id: string;
  target: "runner" | "muse";
}

// プロファイルの順番待ち (最長 2 分) とブラウザの起動を合わせて待つ
const MUSE_RESTART_TIMEOUT_MS = 200_000;

function lastJson(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Hub から受けた再起動を行う。Muse は裏で進め、Runner は自分を止めて常駐の仕組みに起こし直させる */
export function createRestarts(
  caps: Caps,
  hubUrl: string,
  host: string,
  restartRunner: (() => void) | undefined,
) {
  const active = new Set<string>();
  const report = (id: string, body: Record<string, unknown>) =>
    hubPost(caps.fetch, hubUrl, `/v1/runner/${host}/restarts/${id}`, body);
  return async function handle(order: RestartOrder | null | undefined) {
    if (!order || active.has(order.id)) return;
    if (order.target === "runner" && !restartRunner) {
      await report(order.id, { status: "failed", reason: "runner_not_supervised" });
      return;
    }
    const muse = caps.museControl;
    if (order.target === "muse" && !muse) {
      await report(order.id, { status: "failed", reason: "muse_not_controlled" });
      return;
    }
    await report(order.id, { status: "running" });
    if (order.target === "runner") {
      restartRunner?.();
      return;
    }
    active.add(order.id);
    void (async () => {
      try {
        const result = await muse?.run({ op: "restart" }, MUSE_RESTART_TIMEOUT_MS);
        const out = lastJson(result?.stdout ?? "");
        if (result?.exitCode === 0 && out?.state === "restarted")
          await report(order.id, {
            status: "succeeded",
            result: { stopped: out.stopped, sign_in: out.sign_in },
          });
        else
          await report(order.id, {
            status: "failed",
            reason: String(
              out?.state === "busy"
                ? "muse_busy"
                : (out?.error ?? `exit ${result?.exitCode ?? "unknown"}`),
            ).slice(0, 500),
          });
      } catch (error) {
        await report(order.id, { status: "failed", reason: String(error).slice(0, 500) }).catch(
          () => undefined,
        );
      } finally {
        active.delete(order.id);
      }
    })();
  };
}
