import { beforeEach, describe, expect, it } from "vitest";
import { checkSearchGuard, resetSearchCount } from "../src/search-guard.js";
import { state } from "../src/state.js";

const EXEC_START = "mcp__quartetto-conductor__qt_exec_start";
const SCRATCH = "/private/tmp/claude-501/-Users-someone-Documents-GitHub-quartetto/abc/scratchpad";

beforeEach(() => {
  resetSearchCount();
});

describe("Conductor の探しを止めるガード", () => {
  it("同じターンで Read・Grep・Bash(grep) を3回通し、4回目を止める", () => {
    expect(
      checkSearchGuard("Read", { file_path: "/repo/mods/conductor/src/register.ts" }),
    ).toBeNull();
    expect(checkSearchGuard("Grep", { pattern: "tool.call", path: "/repo/mods" })).toBeNull();
    expect(
      checkSearchGuard("Bash", { command: "grep -rn register mods/conductor/src" }),
    ).toBeNull();
    const denied = checkSearchGuard("Glob", { pattern: "mods/**/*.ts" });
    expect(denied?.deny).toBe(
      "探しは Muse に渡す。人間の言葉を写した指示書で qt_exec_start（続きなら qt_exec_assign・qt_exec_send）を呼んでから続ける",
    );
    // Worker に渡すまで止め続ける
    expect(checkSearchGuard("Read", { file_path: "/repo/CLAUDE.md" })).not.toBeNull();
  });

  it("qt_exec_start の後はまた3回通る。assign・send でも数え直す", () => {
    for (let i = 0; i < 3; i++) checkSearchGuard("Read", { file_path: "/repo/a.ts" });
    expect(checkSearchGuard("Read", { file_path: "/repo/a.ts" })).not.toBeNull();
    expect(checkSearchGuard(EXEC_START, {})).toBeNull();
    expect(state.searchCalls).toBe(0);
    for (let i = 0; i < 3; i++) {
      expect(checkSearchGuard("Grep", { pattern: "x" })).toBeNull();
    }
    expect(checkSearchGuard("Grep", { pattern: "x" })).not.toBeNull();
    expect(checkSearchGuard("mcp__quartetto-conductor__qt_exec_assign", {})).toBeNull();
    expect(state.searchCalls).toBe(0);
    checkSearchGuard("Read", { file_path: "/repo/a.ts" });
    expect(checkSearchGuard("mcp__quartetto-conductor__qt_exec_send", {})).toBeNull();
    expect(state.searchCalls).toBe(0);
  });

  it("ターンの終わり (resetSearchCount) で数が0に戻る", () => {
    for (let i = 0; i < 4; i++) checkSearchGuard("Read", { file_path: "/repo/a.ts" });
    resetSearchCount();
    expect(state.searchCalls).toBe(0);
    expect(checkSearchGuard("Read", { file_path: "/repo/a.ts" })).toBeNull();
  });

  it("png の Read、scratchpad の cat、mcp__ の道具は数えない", () => {
    expect(checkSearchGuard("Read", { file_path: "/repo/shot.png" })).toBeNull();
    expect(checkSearchGuard("Read", { file_path: "/repo/shot.JPG" })).toBeNull();
    expect(checkSearchGuard("Bash", { command: `cat ${SCRATCH}/notes.txt` })).toBeNull();
    expect(checkSearchGuard("Read", { file_path: `${SCRATCH}/notes.txt` })).toBeNull();
    expect(
      checkSearchGuard("Read", { file_path: "/Users/someone/Documents/claude-artifacts/a/b.md" }),
    ).toBeNull();
    expect(
      checkSearchGuard("Bash", { command: "cat ~/Documents/claude-artifacts/a/b.md" }),
    ).toBeNull();
    expect(checkSearchGuard("mcp__quartetto-conductor__qt_console_reply", {})).toBeNull();
    expect(checkSearchGuard("mcp__github__search_code", { query: "x" })).toBeNull();
    expect(state.searchCalls).toBe(0);
  });

  it("Bash はパイプ・セミコロンで区切った各コマンドの頭を見て、1回と数える", () => {
    expect(
      checkSearchGuard("Bash", { command: "git status; git diff | head -20; ls mods" }),
    ).toBeNull();
    expect(state.searchCalls).toBe(1);
    expect(checkSearchGuard("Bash", { command: "pnpm test" })).toBeNull();
    expect(checkSearchGuard("Bash", { command: "git -C /repo log --oneline -3" })).toBeNull();
    expect(state.searchCalls).toBe(2);
    expect(
      checkSearchGuard("Bash", { command: "find mods -name '*.ts' | xargs wc -l" }),
    ).toBeNull();
    expect(state.searchCalls).toBe(3);
    expect(checkSearchGuard("Bash", { command: "sed -n '1,20p' CLAUDE.md" })).not.toBeNull();
  });

  it("免除先とリポジトリを混ぜた読み取りは数える", () => {
    expect(
      checkSearchGuard("Bash", { command: `cat ${SCRATCH}/notes.txt mods/conductor/src/state.ts` }),
    ).toBeNull();
    expect(state.searchCalls).toBe(1);
    expect(checkSearchGuard("Grep", { pattern: "x", path: SCRATCH })).toBeNull();
    expect(state.searchCalls).toBe(1);
  });
});
