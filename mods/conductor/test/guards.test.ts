import { describe, expect, it } from "vitest";
import { applyG01 } from "../src/guards.js";

describe("G-01 / G-13", () => {
  it("request_computer_folder と subscribe_pr_activity を一覧から取り除く", () => {
    expect(
      applyG01([
        "Bash",
        "mcp__claude-code-remote__request_computer_folder",
        "mcp__claude-code-remote__subscribe_pr_activity",
        "Read",
      ]),
    ).toEqual(["Bash", "Read"]);
  });
});
