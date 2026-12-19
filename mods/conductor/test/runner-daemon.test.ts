import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const main = fileURLToPath(new URL("../runner/main.ts", import.meta.url));

it.each(["照会中", "待機中"])(
  "%sの終了要求で新しい依頼を引き受けずに終了する",
  async (phase) => {
    const home = mkdtempSync(join(tmpdir(), "qt-runner-daemon-"));
    const token = join(home, "runner.key");
    writeFileSync(token, "runner-test", { mode: 0o600 });
    const calls: string[] = [];
    const hub = createServer((req, res) => {
      calls.push(req.url ?? "");
      if (phase === "照会中" && calls.length === 1) {
        child.kill("SIGTERM");
        // 終了要求を処理してから照会の応答を返す。
        setTimeout(() => res.end(JSON.stringify({ owned: [], queued: ["job"] })), 100);
      } else res.end(JSON.stringify({ owned: [], queued: [], start: null }));
    });
    hub.listen(0, "127.0.0.1");
    await once(hub, "listening");
    const addr = hub.address();
    if (!addr || typeof addr === "string") throw new Error("ポートを取得できません");
    const child = spawn(process.execPath, ["--import", "tsx", main], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        QT_RELAY_HOST: "mac-a",
        QT_HUB_URL: `http://127.0.0.1:${addr.port}`,
        QT_RUNNER_TOKEN_FILE: token,
        QT_REPOSITORY: "sample-team/quartetto",
      },
    });
    let errors = "";
    child.stderr.on("data", (s) => {
      errors += s;
    });
    child.stdout.on("data", (s) => {
      if (phase === "待機中" && String(s).includes("Hub に接続しました")) child.kill("SIGTERM");
    });
    try {
      const result = await once(child, "exit", { signal: AbortSignal.timeout(8000) });
      expect(result, errors).toEqual([0, null]);
      expect(calls).toEqual([expect.stringMatching(/^\/v1\/runner\/mac-a\/poll\?/u)]);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      hub.close();
      hub.closeAllConnections();
      rmSync(home, { recursive: true, force: true });
    }
  },
  10000,
);

it("運用リポジトリがない場合は依頼を引き受ける前に終了する", async () => {
  const home = mkdtempSync(join(tmpdir(), "qt-runner-config-"));
  try {
    const child = spawn(process.execPath, ["--import", "tsx", main, "--once"], {
      env: {
        HOME: home,
        PATH: process.env.PATH,
        QT_RELAY_HOST: "desk",
        QT_HUB_URL: "http://127.0.0.1:1",
        QT_RUNNER_TOKEN_FILE: join(home, "key"),
      },
    });
    let error = "";
    child.stderr.on("data", (s) => {
      error += s;
    });
    expect((await once(child, "close"))[0]).toBe(1);
    expect(error).toContain("operations.repository");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it("作業先の照会に失敗しても担当済みの依頼を確認し、新しい依頼を取らない", async () => {
  const home = mkdtempSync(join(tmpdir(), "qt-runner-active-"));
  const calls: string[] = [];
  const hub = createServer((req, res) => {
    calls.push(req.url ?? "");
    if (req.url === "/v1/connections/runner") {
      res.writeHead(503);
      res.end("{}");
      return;
    }
    res.end(JSON.stringify({ owned: [], queued: ["extra"], start: null }), () => {
      if (req.url?.includes("/poll?")) child.kill("SIGTERM");
    });
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  const address = hub.address();
  if (!address || typeof address === "string") throw Error("ポートを取得できません");
  const file = join(home, "connection.json");
  writeFileSync(
    file,
    JSON.stringify({
      hub_url: `http://127.0.0.1:${address.port}`,
      host: "desk",
      token_files: { runner: "key" },
      operations: { repository: "owner/repo" },
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(home, "key"), "test", { mode: 0o600 });
  const child = spawn(process.execPath, ["--import", "tsx", main, "--managed"], {
    env: { HOME: home, PATH: process.env.PATH, QT_CONNECTION_FILE: file },
  });
  child.stderr.resume();
  try {
    expect(await once(child, "exit", { signal: AbortSignal.timeout(8000) })).toEqual([0, null]);
    expect(calls).toEqual([
      "/v1/connections/runner",
      expect.stringMatching(/^\/v1\/runner\/desk\/poll\?.*assigned=all/),
    ]);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    hub.close();
    hub.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  }
}, 10000);
