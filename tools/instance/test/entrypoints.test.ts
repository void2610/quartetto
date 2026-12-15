import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("作業コピーの CLI はビルド前に pnpm のリンクからも起動できる", () => {
  const run = (name: string, ...args: string[]) =>
    spawnSync(fileURLToPath(new URL(`../node_modules/.bin/${name}`, import.meta.url)), args, {
      cwd: tmpdir(),
      encoding: "utf8",
    });
  const connection = run("qt-connection", "--help");
  expect(connection.status, connection.stderr).toBe(0);
  expect(connection.stdout).toContain("qt-connection init");
  const gui = run("qt-gui-run");
  expect(gui.status, gui.stderr).toBe(2);
  expect(gui.stderr).toContain("使い方: qt-gui-run");
});

test.each(["connection", "qt-gui-run", "qt-relay", "relay-agent"])(
  "%s の実行ファイルが共通の起動スクリプトを参照する",
  (tool) => {
    const name = tool === "connection" ? "qt-connection" : tool;
    expect(realpathSync(new URL(`../../${tool}/bin/${name}`, import.meta.url))).toBe(
      realpathSync(new URL(`../bin/${name}`, import.meta.url)),
    );
  },
);
