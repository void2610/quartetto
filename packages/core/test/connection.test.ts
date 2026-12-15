import { expect, it } from "vitest";
import { runtimeDirectory } from "../src/pure/connection.js";

it("標準の保存先を保ち、別の接続設定には独立した実行ディレクトリを使う", () => {
  const HOME = "/home/user";
  expect(runtimeDirectory({ HOME })).toBe("/home/user/.local/share/quartetto");
  expect(
    runtimeDirectory({ HOME, QT_CONNECTION_FILE: "~/.config/quartetto/connection.json" }),
  ).toBe("/home/user/.local/share/quartetto");
  expect(runtimeDirectory({ HOME, XDG_CONFIG_HOME: "~/dev" })).toBe(
    "/home/user/dev/quartetto/runtime",
  );
  expect(runtimeDirectory({ HOME, QT_CONNECTION_FILE: "/opt/test folder/profile.json" })).toBe(
    "/opt/test folder/runtime",
  );
  expect(runtimeDirectory({ QT_CONNECTION_FILE: "file.json" })).toBe("runtime");
  expect(runtimeDirectory({})).toBeNull();
});
