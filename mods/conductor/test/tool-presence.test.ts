// FIX-33: 本体に外された qt_* を見つけて登録し直すための判定
import { describe, expect, it } from "vitest";
import { missingTools, ownToolNames } from "../src/tool-presence.js";

describe("ownToolNames (FIX-33)", () => {
  it("一覧に載る名前は mcp__<plugin>__<name>", () => {
    expect(ownToolNames("quartetto-conductor", ["qt_summary", "qt_task_get"])).toEqual([
      "mcp__quartetto-conductor__qt_summary",
      "mcp__quartetto-conductor__qt_task_get",
    ]);
  });
});

describe("missingTools (FIX-33)", () => {
  const expected = ownToolNames("quartetto-conductor", ["qt_summary", "qt_task_get"]);

  it("全部載っていれば何も欠けていない", () => {
    expect(missingTools(["Bash", ...expected], expected)).toEqual([]);
  });

  it("本体が MCP サーバーを外して一覧から消えたら、全部欠けている", () => {
    expect(missingTools(["Bash", "mcp__claude-code-remote__get_session"], expected)).toEqual(
      expected,
    );
  });

  it("一部だけ消えたら、その分だけ欠けている", () => {
    expect(missingTools(["mcp__quartetto-conductor__qt_summary"], expected)).toEqual([
      "mcp__quartetto-conductor__qt_task_get",
    ]);
  });
});
