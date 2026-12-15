import { type Cwd, UNKNOWN_DIR, joinDir } from "./guard-context.js";
// Bash の書き込み先を見るための簡単な字句解析。引用符で囲まれた中身は1つの語として扱い、
// シェルの完全な構文解析はしない
type ShellToken = { kind: "word" | "op" | "redirect"; value: string };

const SHELL_OPERATORS = [
  ";;&",
  ";;",
  ";&",
  "&&",
  "||",
  "|&",
  "&>>",
  "&>",
  "<<<",
  "<<-",
  ">>",
  ">|",
  ">&",
  "<<",
  "<&",
  "<>",
  ";",
  "|",
  "&",
  ">",
  "<",
  "(",
  ")",
];
const SHELL_REDIRECTS = new Set([
  ">",
  ">>",
  ">|",
  ">&",
  "&>",
  "&>>",
  "<",
  "<<",
  "<<-",
  "<<<",
  "<&",
  "<>",
]);

function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  let pendingHeredoc: { stripTabs: boolean } | null = null;
  let i = 0;

  const pushWord = (value: string) => {
    tokens.push({ kind: "word", value });
    if (pendingHeredoc) {
      heredocs.push({ delimiter: value, stripTabs: pendingHeredoc.stripTabs });
      pendingHeredoc = null;
    }
  };
  // $(...) や ${...} は中身を分けず、1つの語の一部として取り込む
  const captureBalanced = (open: string, close: string): string => {
    const start = i;
    let depth = 0;
    while (i < command.length) {
      const c = command[i] ?? "";
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "'" || c === '"') {
        i++;
        while (i < command.length && command[i] !== c)
          i += command[i] === "\\" && c === '"' ? 2 : 1;
        i++;
        continue;
      }
      if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          i++;
          break;
        }
      }
      i++;
    }
    return command.slice(start, i);
  };

  while (i < command.length) {
    const c = command[i] ?? "";
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "#") {
      while (i < command.length && command[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      tokens.push({ kind: "op", value: "\n" });
      i++;
      // ヒアドキュメントの本文はコマンドではないので、終端の行まで読み飛ばす
      for (const heredoc of heredocs) {
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const line = command.slice(i, end === -1 ? command.length : end);
          i = end === -1 ? command.length : end + 1;
          const stripped = (heredoc.stripTabs ? line.replace(/^\t+/, "") : line).replace(/\r$/, "");
          if (stripped === heredoc.delimiter) break;
        }
      }
      heredocs.length = 0;
      continue;
    }
    const rest = command.slice(i);
    const fdRedirect = /^\d+(>>|>\||>&|>|<<-|<<<|<<|<&|<>|<)/.exec(rest);
    const operator = fdRedirect?.[1] ?? SHELL_OPERATORS.find((op) => rest.startsWith(op));
    if (operator) {
      const isRedirect = SHELL_REDIRECTS.has(operator);
      tokens.push({ kind: isRedirect ? "redirect" : "op", value: operator });
      pendingHeredoc =
        operator === "<<" || operator === "<<-" ? { stripTabs: operator === "<<-" } : null;
      i += fdRedirect ? fdRedirect[0].length : operator.length;
      continue;
    }
    if ((c === "{" || c === "}") && /[\s;]/.test(command[i + 1] ?? "\n")) {
      tokens.push({ kind: "op", value: c });
      pendingHeredoc = null;
      i++;
      continue;
    }
    // 語。引用符・置換・バックスラッシュの逃がしを解いて1つの値にする
    let value = "";
    while (i < command.length) {
      const ch = command[i] ?? "";
      if (/[\s;|&<>()]/.test(ch)) break;
      if (ch === "'") {
        const end = command.indexOf("'", i + 1);
        value += command.slice(i + 1, end === -1 ? command.length : end);
        i = end === -1 ? command.length : end + 1;
        continue;
      }
      if (ch === '"' || (ch === "$" && command[i + 1] === '"')) {
        i += ch === "$" ? 2 : 1;
        while (i < command.length && command[i] !== '"') {
          const inner = command[i] ?? "";
          if (inner === "\\" && /[$`"\\\n]/.test(command[i + 1] ?? "")) {
            if (command[i + 1] !== "\n") value += command[i + 1] ?? "";
            i += 2;
          } else if (inner === "$" && command[i + 1] === "(") {
            value += captureBalanced("(", ")");
          } else if (inner === "$" && command[i + 1] === "{") {
            value += captureBalanced("{", "}");
          } else {
            value += inner;
            i++;
          }
        }
        i++;
        continue;
      }
      if (ch === "$" && command[i + 1] === "'") {
        i += 2;
        while (i < command.length && command[i] !== "'") {
          if (command[i] === "\\" && i + 1 < command.length) {
            const escaped = command[i + 1] ?? "";
            value += { n: "\n", t: "\t", r: "\r" }[escaped] ?? escaped;
            i += 2;
          } else {
            value += command[i] ?? "";
            i++;
          }
        }
        i++;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        value += captureBalanced("(", ")");
        continue;
      }
      if (ch === "$" && command[i + 1] === "{") {
        value += captureBalanced("{", "}");
        continue;
      }
      if (ch === "`") {
        const start = i;
        i++;
        while (i < command.length && command[i] !== "`") i += command[i] === "\\" ? 2 : 1;
        i++;
        value += command.slice(start, i);
        continue;
      }
      if (ch === "\\") {
        if (command[i + 1] === "\n") i += 2;
        else if (i + 1 < command.length) {
          value += command[i + 1] ?? "";
          i += 2;
        } else i++;
        continue;
      }
      value += ch;
      i++;
    }
    pushWord(value);
  }
  return tokens;
}

interface ParsedArgs {
  operands: string[];
  values: Map<string, string[]>;
}

/** 値を取る旗の値を除いた引数 (対象のファイル) と、その旗の値 */
function parseArgs(args: string[], valueShort: string, valueLong: string[]): ParsedArgs {
  const operands: string[] = [];
  const values = new Map<string, string[]>();
  const record = (key: string, value: string) => {
    const list = values.get(key) ?? [];
    list.push(value);
    values.set(key, list);
  };
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (afterDashDash || arg === "" || arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (valueLong.includes(name)) {
        if (eq !== -1) record(name, arg.slice(eq + 1));
        else if (i + 1 < args.length) record(name, args[++i] ?? "");
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j] ?? "";
      if (!valueShort.includes(flag)) continue;
      const rest = arg.slice(j + 1);
      if (rest) record(flag, rest.startsWith("=") ? rest.slice(1) : rest);
      else if (i + 1 < args.length) record(flag, args[++i] ?? "");
      break;
    }
  }
  return { operands, values };
}

/** sed -i・perl -i の対象のファイル。-i が無ければ null (読むだけ) */
function inPlaceTargets(name: string, args: string[]): string[] | null {
  let inPlace = false;
  let hasScript = false;
  const operands: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (afterDashDash || arg === "" || arg === "-" || !arg.startsWith("-")) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      afterDashDash = true;
      continue;
    }
    if (arg.startsWith("--")) {
      if (name === "sed") {
        const eq = arg.indexOf("=");
        const flag = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
        if (flag === "in-place") inPlace = true;
        else if (flag === "expression" || flag === "file") {
          hasScript = true;
          if (eq === -1) i++;
        } else if (flag === "line-length" && eq === -1) i++;
      }
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const flag = arg[j] ?? "";
      if (flag === "i") {
        inPlace = true;
        break; // 残りは接尾辞 (-i.bak)
      }
      const scriptFlag =
        name === "sed" ? flag === "e" || flag === "f" : flag === "e" || flag === "E";
      const valueFlag = name === "sed" ? flag === "l" : "MmIxF".includes(flag);
      if (scriptFlag || valueFlag) {
        if (scriptFlag) hasScript = true;
        if (j === arg.length - 1) i++; // 値は次の引数
        break;
      }
      // perl の -0・-l・-d・-D・-V は残りがその旗の値
      if (name === "perl" && "0ldDV".includes(flag)) break;
    }
  }
  if (!inPlace) return null;
  // -e・-f が無ければ最初の引数がスクリプトで、残りが対象
  return hasScript ? operands : operands.slice(1);
}

/** Bash のコマンドが書く先のパス (cd をたどって、相対パスはそのフォルダからの相対として解く) */
export function bashWriteTargets(
  command: string,
  sessionRoot: string | null | undefined,
): string[] {
  const targets: string[] = [];
  let cwd: Cwd = sessionRoot ?? null;
  const resolve = (target: string): string => {
    if (
      !target ||
      target.startsWith("/") ||
      target.startsWith("~") ||
      target.startsWith("$") ||
      cwd === null ||
      cwd === UNKNOWN_DIR
    ) {
      return target;
    }
    return joinDir(cwd, target);
  };

  let segment: ShellToken[] = [];
  const flush = () => {
    if (segment.length === 0) return;
    const words: string[] = [];
    for (let i = 0; i < segment.length; i++) {
      const token = segment[i];
      if (!token) continue;
      if (token.kind === "redirect") {
        const next = segment[i + 1];
        const target = next?.kind === "word" ? next.value : null;
        if (target !== null) i++;
        // > と >> の書き込み先。2>&1 のような数字の向け先と /dev/null は除く
        const writes =
          [">", ">>", ">|", "&>", "&>>"].includes(token.value) ||
          (token.value === ">&" && target !== null && !/^(\d+|-)$/.test(target));
        if (target && writes && target !== "/dev/null") targets.push(resolve(target));
        continue;
      }
      if (token.kind === "word") words.push(token.value);
    }
    // コマンドの位置 (環境変数の代入・sudo・then などを除く)
    let at = 0;
    while (at < words.length) {
      const word = words[at] ?? "";
      const base = word.split("/").pop() ?? "";
      if (["then", "do", "else", "elif", "if", "while", "until", "!", "time"].includes(word)) {
        at++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
        at++;
        continue;
      }
      if (["sudo", "command", "builtin", "exec"].includes(base)) {
        at++;
        while (at < words.length && (words[at] ?? "").startsWith("-") && words[at] !== "-") {
          const flag = words[at] ?? "";
          at++;
          if (flag === "--") break;
          if (base === "sudo" && /^-[ugphCTt]$/.test(flag)) at++;
          else if (base === "exec" && flag === "-a") at++;
        }
        continue;
      }
      break;
    }
    const name = (words[at] ?? "").split("/").pop() ?? "";
    const args = words.slice(at + 1);
    if (name === "cd") {
      const dir = parseArgs(args, "", []).operands[0];
      if (dir === undefined || dir === "~" || dir.startsWith("~/")) cwd = dir ?? "~";
      else if (dir === "-" || /[$`*?[]/.test(dir)) cwd = UNKNOWN_DIR;
      else if (cwd === UNKNOWN_DIR) cwd = dir.startsWith("/") ? dir : UNKNOWN_DIR;
      else cwd = joinDir(cwd, dir);
    } else if (name === "tee") {
      for (const target of parseArgs(args, "", []).operands) {
        if (target !== "-") targets.push(resolve(target));
      }
    } else if (name === "sed" || name === "perl") {
      for (const target of inPlaceTargets(name, args) ?? []) targets.push(resolve(target));
    } else if (["cp", "mv", "rsync", "install"].includes(name)) {
      const parsed =
        name === "install"
          ? parseArgs(args, "mogtS", [
              "mode",
              "owner",
              "group",
              "target-directory",
              "suffix",
              "strip-program",
            ])
          : name === "rsync"
            ? parseArgs(args, "efTBM", [
                "rsh",
                "rsync-path",
                "exclude",
                "include",
                "filter",
                "exclude-from",
                "include-from",
                "files-from",
                "bwlimit",
                "timeout",
                "contimeout",
                "port",
                "log-file",
                "out-format",
                "password-file",
                "max-size",
                "min-size",
                "chmod",
                "chown",
                "copy-dest",
                "link-dest",
                "compare-dest",
                "backup-dir",
                "suffix",
                "temp-dir",
                "partial-dir",
                "block-size",
                "remote-option",
              ])
            : parseArgs(args, "tS", ["target-directory", "suffix"]);
      const targetDir = [
        ...(parsed.values.get("t") ?? []),
        ...(parsed.values.get("target-directory") ?? []),
      ];
      if (targetDir.length > 0 && name !== "rsync") {
        targets.push(resolve(targetDir[targetDir.length - 1] ?? ""));
      } else if (parsed.operands.length >= (name === "install" ? 1 : 2)) {
        // cp・mv・rsync・install の最後の引数が書き込み先
        targets.push(resolve(parsed.operands[parsed.operands.length - 1] ?? ""));
      }
    } else if (["rm", "touch", "truncate", "patch"].includes(name)) {
      const parsed =
        name === "touch"
          ? parseArgs(args, "drtA", ["date", "reference", "time"])
          : name === "truncate"
            ? parseArgs(args, "sr", ["size", "reference"])
            : name === "patch"
              ? parseArgs(args, "pidorBVYzFgxD", [
                  "strip",
                  "input",
                  "directory",
                  "output",
                  "reject-file",
                  "prefix",
                  "version-control",
                  "suffix",
                  "fuzz",
                  "get",
                  "debug",
                  "define",
                ])
              : parseArgs(args, "", []);
      for (const target of parsed.operands) targets.push(resolve(target));
      if (name === "patch") {
        for (const key of ["o", "output", "r", "reject-file"]) {
          for (const target of parsed.values.get(key) ?? []) targets.push(resolve(target));
        }
      }
    }
    segment = [];
  };

  for (const token of tokenizeShell(command)) {
    if (token.kind === "op") flush();
    else segment.push(token);
  }
  flush();
  return targets;
}
