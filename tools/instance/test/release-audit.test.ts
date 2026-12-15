import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { audit, auditReport, packageSource } from "../src/release-audit.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "qt audit-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: { HOME: dir, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
    });
  git("init", "-q", "-b", "main");
  const save = (message: string) => {
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", message);
  };
  return { dir, save };
}

it("現在のファイルと削除済みのファイル、過去のコミットを区別し、検出した値を出力しない", () => {
  const { dir, save } = fixture();
  const token = `qtd_${"a".repeat(64)}`;
  const word = "private-label";
  const key = join(dir, `${word}.invite`);
  writeFileSync(key, token);
  save(`admin ${word}`);
  const first = audit(dir, false, [word]);
  expect(first.findings.map((f) => f.rule)).toEqual(
    expect.arrayContaining(["指定語", "端末の設定ファイル", "接続鍵"]),
  );
  rmSync(key);
  writeFileSync(join(dir, "README.md"), "public");
  save("public");
  expect(audit(dir, false, [word]).findings).toEqual([]);
  const history = audit(dir, true, [word]);
  expect(history.commits).toBe(2);
  expect(history.findings).toContainEqual(
    expect.objectContaining({ rule: "接続鍵", type: "blob" }),
  );
  expect(history.findings).toContainEqual(
    expect.objectContaining({ rule: "指定語", type: "commit" }),
  );
  expect(history.findings).toContainEqual(
    expect.objectContaining({ rule: "指定語", type: "tree" }),
  );
  expect(auditReport(history)).not.toContain(token);
  expect(auditReport(history)).not.toContain(word);
});

it("実データと Git の接続先や公開鍵の形式を区別する", () => {
  const { dir, save } = fixture();
  const write = (...lines: string[]) => writeFileSync(join(dir, "config.txt"), lines.join("\n"));
  write(
    "git@github.com:owner/name.git",
    "ssh-ed25519-cert-v01@openssh.com",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
  );
  save("format");
  expect(audit(dir, false, []).findings).toEqual([]);
  write(
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "a".repeat(40),
    `HUB_TOKEN="${"x".repeat(36)}"`,
    "https://api." + "tenant.workers.dev",
    "person@" + "private.org",
    "/Users/" + "private/src",
  );
  writeFileSync(join(dir, "sample.png"), Buffer.from([255, 0, 1]));
  save("data");
  const result = audit(dir, false, []);
  expect(result.findings.map((f) => f.rule)).toEqual(
    expect.arrayContaining([
      "秘密鍵",
      "認証情報",
      "配信設定",
      "メールアドレス",
      "個人のパス",
      "バイナリ",
    ]),
  );
  expect(auditReport(result)).not.toContain("private");
});

it("検査に通ったツリーだけを履歴、未追跡ファイル、作業中の編集を含めずに保存する", () => {
  const { dir, save } = fixture();
  const file = join(dir, "README.md");
  const tar = join(dir, "source.tar.gz");
  writeFileSync(file, "public");
  save("public");
  writeFileSync(file, "local");
  writeFileSync(join(dir, "local.invite"), "hidden");
  expect(() => packageSource(dir, tar, ["public"])).toThrow("指定語");
  expect(existsSync(tar)).toBe(false);
  packageSource(dir, tar, []);
  expect(execFileSync("tar", ["-tzf", tar], { encoding: "utf8" }).trim().split("\n")).toEqual([
    "quartetto/",
    "quartetto/README.md",
  ]);
  expect(execFileSync("tar", ["-xOzf", tar, "quartetto/README.md"], { encoding: "utf8" })).toBe(
    "public",
  );
  expect(() => packageSource(dir, tar, [])).toThrow("保存");
});
