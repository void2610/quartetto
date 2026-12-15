import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { loadWords } from "../../../scripts/private-words.js";

const checks: Record<string, RegExp> = {
  秘密鍵: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32,}/,
  接続鍵: /\bqt[dim]_[a-f0-9]{64}\b/,
  アクセストークン:
    /(?:\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{45,}|\bsk-(?:ant-|or-|proj-)?[\w-]{25,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]{20,}\.[\w-]{10,}\.[\w-]{16,})/,
  認証情報:
    /(?:\b(?:[A-Z_]*(?:API_KEY|API_TOKEN|AUTH_TOKEN|HUB_TOKEN|PRIVATE_KEY|CLIENT_SECRET|RUNNER_TOKEN)|authorization)\b["']?\s*[:=]\s*["']?(?:Bearer )?[a-z0-9._+/-]{30,}|https?:\/\/[^/\s"'<>]+:(?!\$\{)[^/\s"'<>]+@)/i,
  配信設定:
    /(?:\b(?:account_id|access_aud|database_id)\b["']?\s*[:=]\s*["'](?!00000000-0000-4000-8000-00000000000\d)[a-f0-9-]{32,}["']|https:\/\/[a-z0-9-]+\.(?!team\.|cloud\.|example\.|test\.)[a-z0-9-]+\.workers\.dev\b|https:\/\/(?!team\.|example-team\.|example\.|e2e\.|test\.)[a-z0-9-]+\.cloudflareaccess\.com\b)/i,
  個人のパス:
    /\/(?:Users|home)\/(?!(?:test|user|example|someone|me|muse|[a-z])(?:\/|\b))[a-z0-9][\w.-]+(?:\/|\b)/i,
  メールアドレス:
    /(?<![A-Z0-9_.+-])(?!(?:git@github\.com|ssh-ed25519-cert-v01@openssh\.com)\b)[A-Z0-9_.+-]+@(?!(?:users\.noreply\.github\.com|example\.(?:com|org|net)|[A-Z0-9.-]+\.(?:invalid|local|test))\b)[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
};
const fileCheck =
  /(?:^|\/)(?:\.env(?:\.(?!example$)[^/]*)?|\.dev\.vars(?:\..*)?|instance\.json|connection\.json|private-words|id_(?:rsa|ed25519)|[^/]+\.(?:invite|key|pem|p12)|wrangler\.instance\..+\.toml)$/i;

function readGit(cwd: string, args: string[], input?: string) {
  try {
    return execFileSync("git", ["--no-replace-objects", ...args], {
      cwd,
      input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
  } catch {
    throw new Error(
      "Git のオブジェクトを読み取れません。履歴を含むローカルの作業コピーを確認してください",
    );
  }
}

interface ObjectEntry {
  id: string;
  type: string;
  size: number;
}
interface Finding {
  rule: string;
  id: string;
  type: string;
}
const limit = 8 * 1024 * 1024;

export function audit(cwd: string, history: boolean, words = loadWords()) {
  const git = (...args: string[]) => readGit(cwd, args).toString("utf8").trim();
  if (history && git("rev-parse", "--is-shallow-repository") !== "false")
    throw new Error("全履歴の検査には浅いクローンを使えません");
  const tree = git("rev-parse", "--verify", "HEAD^{tree}");
  const ids = history
    ? git("rev-list", "--objects", "--all", "--no-object-names")
    : git("rev-list", "--objects", "--no-object-names", tree);
  const objects = readGit(cwd, ["cat-file", "--batch-check"], `${ids}\n`)
    .toString()
    .trim()
    .split("\n")
    .map((line) => {
      const [id, type, raw] = line.split(" ");
      const size = Number(raw);
      if (!id || !type || !Number.isSafeInteger(size) || size < 0)
        throw new Error("Git のオブジェクト情報が不正です");
      return { id, type, size };
    });
  const privateWords = words.map((word) => word.toLowerCase());
  const findings: Finding[] = [];
  const record = ({ id, type }: ObjectEntry, rule: string) => findings.push({ id, type, rule });
  const inspect = (obj: ObjectEntry, bytes: Buffer) => {
    let text: string;
    if (obj.type === "tree") {
      const names = [];
      let i = 0;
      while (i < bytes.length) {
        const start = bytes.indexOf(32, i);
        const end = bytes.indexOf(0, start + 1);
        if (start < 0 || end < 0) throw new Error("Git のツリーが不正です");
        const name = bytes.toString("utf8", start + 1, end);
        if (bytes.toString("ascii", i, start) === "160000") record(obj, "サブモジュール");
        names.push(name);
        i = end + 1 + tree.length / 2;
      }
      if (names.some((n) => fileCheck.test(n))) record(obj, "端末の設定ファイル");
      text = names.join("\n");
    } else {
      if (bytes.includes(0)) record(obj, "バイナリ");
      text = bytes.toString("utf8");
    }
    for (const [rule, pattern] of Object.entries(checks)) if (pattern.test(text)) record(obj, rule);
    if (privateWords.length) {
      const lower = text.toLowerCase();
      if (privateWords.some((word) => lower.includes(word))) record(obj, "指定語");
    }
  };
  let batch: ObjectEntry[] = [];
  let size = 0;
  function flush() {
    if (!batch.length) return;
    const data = readGit(
      cwd,
      ["cat-file", "--batch"],
      `${batch.map((obj) => obj.id).join("\n")}\n`,
    );
    let cursor = 0;
    for (const obj of batch) {
      const end = data.indexOf(10, cursor);
      if (
        end < 0 ||
        data.toString("ascii", cursor, end) !== `${obj.id} ${obj.type} ${obj.size}` ||
        data[end + 1 + obj.size] !== 10
      )
        throw new Error("Git の応答を検証できません");
      inspect(obj, data.subarray(end + 1, end + 1 + obj.size));
      cursor = end + 2 + obj.size;
    }
    batch = [];
    size = 0;
  }
  for (const obj of objects) {
    if (obj.size > limit) {
      record(obj, "容量超過");
      continue;
    }
    if (size + obj.size > limit || batch.length >= 1024) flush();
    batch.push(obj);
    size += obj.size;
  }
  flush();
  return {
    tree,
    history,
    files: objects.filter((o) => o.type === "blob").length,
    commits: objects.filter((o) => o.type === "commit").length,
    wordCount: words.length,
    findings,
  };
}

export function auditReport(result: ReturnType<typeof audit>) {
  const lines = [
    `${result.history ? "手元の全履歴" : "HEAD"}  コミット ${result.commits} 件、ファイル内容 ${result.files} 件、指定語 ${result.wordCount} 件`,
  ];
  if (!result.wordCount)
    lines.push("個別の指定語は未設定です。必要に応じて QT_PRIVATE_WORDS を設定してください。");
  const rules = new Set(result.findings.map((f) => f.rule));
  for (const rule of rules) {
    const hits = result.findings.filter((f) => f.rule === rule);
    lines.push(
      `${rule} ${hits.length} 件  ${hits
        .slice(0, 5)
        .map((h) => `${h.type} ${h.id.slice(0, 12)}`)
        .join(" / ")}`,
    );
  }
  lines.push(`要確認 ${result.findings.length} 件`);
  return lines.join("\n");
}

export function packageSource(cwd: string, destination: string, words = loadWords()) {
  if (!destination.endsWith(".tar.gz")) throw new Error("保存先を .tar.gz で指定してください");
  const result = audit(cwd, false, words);
  if (result.findings.length) throw new Error(auditReport(result));
  // 検査したツリーを直接指定すると、直後にブランチが動いても内容やコミット情報が混ざらない。
  const data = readGit(cwd, ["archive", "--format=tar.gz", "--prefix=quartetto/", result.tree]);
  try {
    writeFileSync(destination, data, { mode: 0o600, flag: "wx", flush: true });
  } catch {
    throw new Error(
      "アーカイブを保存できません。空いているファイル名と書き込み権限を確認してください",
    );
  }
  return result;
}
