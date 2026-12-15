import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { captureGuiCommand, realDeps } from "../src/system.js";

it.each([0, 1, "unavailable"])("ログインセッションでの診断結果を残さない (%s)", async (code) => {
  const deps = realDeps();
  let work = "";
  deps.exec = async ([, action, , plist]) => {
    if (action === "bootstrap" && plist) {
      const job = dirname(plist);
      work = join(job, "../../../..");
      expect((await stat(work)).mode & 0o077).toBe(0);
      expect(await readFile(plist, "utf8")).toContain("<string>/dev/null</string>");
      await writeFile(join(job, "out.log"), "private-output");
      if (code === "unavailable") return { exitCode: 1, stdout: "", stderr: "no session" };
      await writeFile(join(job, "exit"), String(code));
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const result = captureGuiCommand({ command: ["/bin/echo"], timeoutMs: 1000 }, deps);
  if (code === "unavailable")
    await expect(result).rejects.toMatchObject({ code: "bootstrap_failed" });
  else expect(await result).toBe(code === 0 ? "private-output" : undefined);
  expect(work).toContain("quartetto-probe-");
  expect(existsSync(work)).toBe(false);
});
