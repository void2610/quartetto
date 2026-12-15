// --- G-01: tool.list から取り除く ---
export const G01_REMOVED_TOOLS = [
  "mcp__claude-code-remote__request_computer_folder",
  // G-13 (FIX-22, R-31): PR は webhook で受けるため購読は取り除く
  "mcp__claude-code-remote__subscribe_pr_activity",
];

export function applyG01(tools: string[]): string[] {
  return tools.filter((t) => !G01_REMOVED_TOOLS.includes(t));
}
