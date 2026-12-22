import { type Cwd, UNKNOWN_DIR, joinDir } from "./guard-context.js";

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
