import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivate } from "@quartetto/connection/profile";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  type Execute,
  clientJob,
  controller,
  installed,
  job,
  jobEnvironment,
  runsClient,
} from "../src/jobs.js";

import * as config from "../src/config.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "qt サービス % $ & "));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

function setup(platform: "darwin" | "linux") {
  const def = job(
    {
      HOME: home,
      PATH: "/bin:/opt/b & c",
      QT_HUB_TOKEN: "secret-value",
      CLOUDFLARE_API_TOKEN: "secret-value",
    },
    platform,
    "runner",
    "desk",
  );
  const calls: string[][] = [];
  let active = false;
  const run: Execute = (binary, args) => {
    calls.push([binary, ...args]);
    if (args.includes("print") || args.includes("show"))
      return { ok: active, output: active ? (platform === "darwin" ? "pid = 32" : "32") : "" };
    active = args.includes("enable") || args.includes("bootstrap");
    return { ok: true, output: "" };
  };
  return { def, calls, api: controller(def, run) };
}

it.each(["darwin", "linux"] as const)(
  "記号を含む配布先でも、登録済みの同じ実行ファイルだけを更新・停止できる %s",
  (platform) => {
    const dir = join(home, '配布先 "100%" & <個人>');
    for (const role of ["runner", "relay"] as const) {
      const path = join(dir, `${role}.mjs`);
      const env = { HOME: home, PATH: path };
      const def = job(env, platform, role, "desk", dir);
      expect(runsClient(def.text, def.mac, path)).toBe(true);
      expect(runsClient(def.text, def.mac, path.slice(0, -1))).toBe(false);
      const other = job(env, platform, role, "desk", join(home, "別の場所"));
      expect(runsClient(other.text, other.mac, path)).toBe(false);
      const source = job(env, platform, role, "desk");
      expect(runsClient(source.text, source.mac, path)).toBe(false);
    }
  },
);

it.each(["darwin", "linux"] as const)(
  "端末の更新では同じ Runner の操作先を引き継ぎ、再指定と解除を優先する %s",
  (platform) => {
    const env = { HOME: home };
    const dir = join(home, "client");
    const remote = { QT_MUSE_CONTROL_HOST: "desk", QT_MUSE_SSH_HOST: "desk.example" };
    const previous = job(
      { ...env, ...remote, QT_CLIENT_VERSION: "old" },
      platform,
      "runner",
      "work",
      dir,
    );
    writePrivate(previous.file, previous.text);
    const update = (options: NodeJS.ProcessEnv) =>
      clientJob({ ...env, QT_CLIENT_VERSION: "new", ...options }, platform, "runner", "work", dir);
    const kept = update({});
    expect(kept.current).toBe(previous.text);
    expect(kept.def.text).toBe(update(remote).def.text);
    expect(kept.def.text).not.toBe(previous.text);
    const local = update({ QT_MUSE_CONTROL_HOST: "work" });
    expect(local.def.text).toContain("QT_MUSE_CONTROL_HOST");
    expect(local.def.text).not.toContain("QT_MUSE_SSH_HOST");
    writePrivate(previous.file, local.def.text, true);
    expect(update({}).def.text).toBe(local.def.text);
    expect(update({ QT_MUSE_CONTROL_HOST: "" }).def.text).not.toContain("QT_MUSE");
    expect(clientJob(env, platform, "relay", "work", dir).def.text).not.toContain("QT_MUSE");
    expect(() => clientJob(env, platform, "runner", "work", home)).toThrow("別の場所");
    writeFileSync(previous.file, local.def.text.replace("work", "other"));
    expect(() => update({})).toThrow("手動");
  },
);

it("Runner にだけ Muse の操作先を渡し、鍵の値は常駐定義に出さない", () => {
  const env = {
    HOME: home,
    QT_MUSE_CONTROL_HOST: "desk",
    QT_MUSE_SSH_HOST: "muse-desk",
    QT_MUSE_KEY: "secret-value",
  };
  const runner = job(env, "darwin", "runner", "work").text;
  expect(runner).toContain("QT_MUSE_CONTROL_HOST");
  expect(runner).toContain("muse-desk");
  expect(runner).not.toContain("secret-value");
  expect(job(env, "darwin", "relay", "work").text).not.toContain("QT_MUSE");
});

it("起動元のリポジトリを識別できるときだけ正規化した取得元を渡す", () => {
  const origin = vi.spyOn(config, "origin").mockReturnValue("example-team/fork");
  expect(jobEnvironment({ HOME: home }, "desk")).toMatchObject({
    QT_WORKER_CHECKOUT: config.root,
    QT_WORKER_ORIGIN: "https://github.com/example-team/fork.git",
  });
  origin.mockReturnValue(null);
  expect(jobEnvironment({ HOME: home }, "desk")).not.toHaveProperty("QT_WORKER_CHECKOUT");
});

it.each(["darwin", "linux"] as const)("同じ設定で起動と停止を繰り返せる %s", async (platform) => {
  const { def, calls, api } = setup(platform);
  expect(def.text).not.toContain("secret-value");
  expect(def.text).toContain("QT_CONNECTION_FILE");
  expect(def.text).toContain("QT_SERVICE_MANAGER");
  expect(api.start()).toBe("起動しました");
  expect(statSync(def.file).mode & 0o777).toBe(0o600);
  expect(readFileSync(def.file, "utf8")).toBe(def.text);
  expect(api.inspect().active).toBe(true);
  writePrivate(def.readyFile, "31");
  expect(api.inspect().ready).toBe(false);
  writePrivate(def.readyFile, "32", true);
  expect(api.inspect().ready).toBe(true);
  expect(api.start()).toBe("起動済み");
  await api.stop();
  expect(existsSync(def.file)).toBe(false);
  expect(await api.stop()).toBe("未登録");
  if (platform === "darwin") {
    expect(def.text).toContain("&amp;");
    expect(calls.filter((c) => c.includes("bootstrap"))).toHaveLength(1);
    expect(calls.filter((c) => c.includes("bootout"))).toHaveLength(1);
  } else {
    expect(def.text).toContain("サービス %% $ &");
    expect(calls.filter((c) => c.includes("enable"))).toHaveLength(1);
    expect(calls.filter((c) => c.includes("disable"))).toHaveLength(1);
  }
});

it("Nix や手編集の登録を起動・解除しない", async () => {
  const { def, api } = setup("darwin");
  if (!def.nix) throw new Error("nix");
  writePrivate(def.nix, "existing");
  expect(() => api.start()).toThrow("Nix");
  expect(await api.stop()).toBe("未登録");
  expect(readFileSync(def.nix, "utf8")).toBe("existing");
  writePrivate(def.file, def.text);
  writeFileSync(def.file, def.text.replace("desk", "other"));
  await expect(api.stop()).rejects.toThrow("手動");
  expect(existsSync(def.file)).toBe(true);
});
it("停止が失敗しても定義を残し、別の設定に干渉しない", async () => {
  const { def, api } = setup("linux");
  api.start();
  const other = job(
    { HOME: home, QT_CONNECTION_FILE: join(home, "other.json") },
    "linux",
    "runner",
    "desk",
  );
  expect(other.label).not.toBe(def.label);
  expect(installed(other)).toBe(false);
  await expect(controller(def, () => ({ ok: false, output: "" })).stop()).rejects.toThrow(
    "disable",
  );
  expect(installed(def)).toBe(true);
});

it("Mac が登録を外すまで定義を残し、終了直後に同じ識別子を再登録できる", async () => {
  const { def } = setup("darwin");
  writePrivate(def.file, def.text);
  let pending = -1;
  const api = controller(def, (_, args) => {
    if (args.includes("bootout")) pending = 2;
    if (args.includes("print")) {
      const loaded = pending !== 0;
      if (pending > 0) {
        expect(installed(def)).toBe(true);
        pending--;
      }
      return { ok: loaded, output: loaded ? "pid = 128" : "" };
    }
    return { ok: true, output: "" };
  });
  await api.stop();
  expect(pending).toBe(0);
  expect(api.start()).toBe("起動しました");
});
