import { GUARD_ORDER, GUARD_RULES } from "@quartetto/core/pure/guard-rules";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { GuardRules } from "../src/guard-rules.js";

it("実行順に条件と例外を並べ、該当するルールにだけ件数と日時を出す", () => {
  const { container, rerender } = render(<GuardRules history={undefined} />);
  expect(container.textContent).toContain("未取得");
  rerender(<GuardRules history={[{ rule: "G-17", created_at: "2026-02-03T12:10:00Z" }]} />);
  const rows = Array.from(container.querySelectorAll("details"));
  expect(rows.map((r) => r.querySelector("summary span")?.textContent)).toEqual(GUARD_ORDER);
  GUARD_ORDER.forEach((id, i) => {
    const text = rows[i]?.textContent;
    expect(text).toContain(GUARD_RULES[id].alternative);
    expect(text?.includes("拒否日時")).toBe(id === "G-17");
  });
});
