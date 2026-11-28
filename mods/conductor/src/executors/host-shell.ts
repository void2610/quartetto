// ssh は引数を空白でつないで相手のシェルに解釈させるため、引数ごとに単一引用符で包む。
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellQuote).join(" ");
}
