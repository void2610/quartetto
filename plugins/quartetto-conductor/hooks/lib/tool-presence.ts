// FIX-33: $.tool.register のツールは、本体が MCP サーバーを組み直すと外れ、mod が登録し直すまで戻らない

/** 一覧に載るツールの名前 (mcp__<plugin>__<name>) */
export function ownToolNames(pluginName: string, specNames: readonly string[]): string[] {
  return specNames.map((name) => `mcp__${pluginName}__${name}`);
}

/** 登録したはずなのに一覧に無いツールの名前 */
export function missingTools(listed: readonly string[], expected: readonly string[]): string[] {
  const have = new Set(listed);
  return expected.filter((name) => !have.has(name));
}
