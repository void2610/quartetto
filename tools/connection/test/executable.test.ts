import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { executableDirectories, findExecutable, isExecutable } from "../src/executable.js";

it("PATH の優先順を守り、相対指定・ディレクトリ・実行権限の無いファイルを除く", () => {
  const dir = mkdtempSync(join(tmpdir(), "exec paths-"));
  try {
    const env = { PATH: `.::${dir}:/usr/bin:${dir}`, HOME: "/Users/me" };
    expect(executableDirectories(env).slice(0, 3)).toEqual([
      dir,
      "/usr/bin",
      "/Users/me/.local/bin",
    ]);
    const file = join(dir, "qt-example");
    writeFileSync(file, "test", { mode: 0o600 });
    expect(findExecutable("qt-example", env)).toBeUndefined();
    expect(isExecutable(dir)).toBe(false);
    chmodSync(file, 0o700);
    expect(findExecutable("qt-example", env)).toBe(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
