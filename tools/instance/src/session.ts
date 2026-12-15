import { setTimeout as delay } from "node:timers/promises";
import { signalReady } from "@quartetto/connection/service";
import { conductorCommand, tmux } from "./conductor.js";
import { root } from "./config.js";

async function session() {
  const cli = conductorCommand(process.env, true);
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => stop.abort());
  const command = ["new-session", "-d", "-s", "conductor", "-c", root, cli.command, ...cli.args];
  if (!tmux(cli.env, command)) throw new Error("Conductor の tmux セッションを作成できません");
  const target = ["-t", "=conductor"];
  try {
    await delay(500);
    if (!tmux(cli.env, ["has-session", ...target]))
      throw new Error("Conductor が起動直後に終了しました");
    signalReady(cli.env, "conductor", true);
    while (!stop.signal.aborted) {
      await delay(3000, undefined, { signal: stop.signal }).catch(() => {});
      if (!tmux(cli.env, ["has-session", ...target])) return;
    }
  } finally {
    signalReady(cli.env, "conductor", false);
    if (stop.signal.aborted) tmux(cli.env, ["kill-session", ...target]);
  }
}

session().catch((error) => {
  console.error(error instanceof Error ? error.message : "Conductor の起動に失敗しました");
  process.exitCode = 1;
});
