import { expect, it } from "vitest";
import { profileProcesses } from "../src/profile-reset.js";

it("同じプロファイルを開いたブラウザのプロセスだけを選ぶ", () => {
  const ps = [
    "  101 /Applications/Chrome --user-data-dir=/Users/a/.local/share/qt-muse/profile --headless",
    "  102 /Applications/Chrome --type=renderer --user-data-dir=/Users/a/.local/share/qt-muse/profile",
    "  103 /Applications/Chrome --user-data-dir=/Users/a/.local/share/qt-muse/profile-old",
    "  104 /usr/bin/node qt-muse usage",
  ].join("\n");
  expect(profileProcesses(ps, "/Users/a/.local/share/qt-muse/profile")).toEqual([101, 102]);
});
