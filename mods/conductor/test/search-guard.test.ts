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
      "調査は自動割り当てで Worker に任せる。人間の言葉を写した指示書で qt_exec_start（続きなら qt_exec_assign・qt_exec_send）を呼んでから続ける",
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

  it("ssh の引用の中の awk と、パイプの後ろの head・tail は数えない", () => {
    expect(
      checkSearchGuard("Bash", {
        command: "ssh example-host 'ioreg -c IOHIDSystem | awk \"{print $1}\"'",
      }),
    ).toBeNull();
    expect(
      checkSearchGuard("Bash", { command: "qt-muse panel example | jq . | head -c 1500" }),
    ).toBeNull();
    expect(
      checkSearchGuard("Bash", { command: "curl -s https://example.invalid/ | jq . | head -5" }),
    ).toBeNull();
    expect(
      checkSearchGuard("Bash", {
        command:
          "git merge --ff-only origin/main | tail -2 && curl -s https://example.invalid/ | jq . | head -5",
      }),
    ).toBeNull();
    // 引用の中の && や ; でも分けず、パイプの後ろの grep も出力の絞りとして数えない
    expect(
      checkSearchGuard("Bash", { command: "echo 'a && cat /tmp/example.txt; grep x'" }),
    ).toBeNull();
    expect(checkSearchGuard("Bash", { command: 'echo "a | head -5"' })).toBeNull();
    expect(
      checkSearchGuard("Bash", { command: "ls /tmp/example | grep foo | tail -3" }),
    ).toBeNull();
    // git の書き込みの操作の出力を切るだけの tail・head も数えない
    expect(
      checkSearchGuard("Bash", {
        command: "git push origin work/example 2>&1 | tail -5 && git fetch origin | head -5",
      }),
    ).toBeNull();
    expect(state.searchCalls).toBe(0);
  });

  it("cherry-pick の後ろの tail と status の後ろの head は数えず、間の git log だけ数える", () => {
    expect(
      checkSearchGuard("Bash", {
        command:
          "git cherry-pick abc1234 def5678 2>&1 | tail -5 && git log --oneline -3 && git status --short | head",
      }),
    ).toBeNull();
    // tail・head では数えず、探しの git log の分だけ1回数える
    expect(state.searchCalls).toBe(1);
  });

  it("パイプの最初のコマンドが探しなら今までどおり数える", () => {
    expect(checkSearchGuard("Bash", { command: "cat /tmp/example.txt" })).toBeNull();
    expect(state.searchCalls).toBe(1);
    expect(checkSearchGuard("Bash", { command: "grep -r foo /tmp/example" })).toBeNull();
    expect(state.searchCalls).toBe(2);
    expect(checkSearchGuard("Bash", { command: "rg foo /tmp/example | head -5" })).toBeNull();
    expect(state.searchCalls).toBe(3);
    // 引用の中の | で分けず、grep 自体は数える
    expect(checkSearchGuard("Bash", { command: "grep 'a|b' /tmp/example.txt" })).not.toBeNull();
    expect(state.searchCalls).toBe(4);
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
