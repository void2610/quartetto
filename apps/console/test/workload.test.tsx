import type { ConsoleLeaseItem, ConsoleSnapshot } from "@quartetto/core/pure/console";
import { WORKLOADS, assessWorkload } from "@quartetto/core/pure/workloads";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { WorkloadHistory, WorkloadRules } from "../src/workload.js";

it("判定の定義をすべてホストの画面に載せる", () => {
  const { container } = render(<WorkloadRules />);
  for (const rule of WORKLOADS) {
    expect(container.textContent).toContain(rule.projectMarker ?? `workload = ${rule.id}`);
    expect(container.textContent).toContain(rule.binary);
  }
});

it("このタスクが拒否された当時の値を表示し、他のタスクや壊れた記録を混ぜない", () => {
  const result = assessWorkload({ memory_mb: 15360 }, { detected: null, memMb: 16384, procs: [] });
  const lease = {
    id: "l",
    task_id: "t",
    acquired_at: "2026-01-01T00:00:00Z",
    external_ref: { workload_check: result },
  } as unknown as ConsoleLeaseItem;
  const { container } = render(
    <WorkloadHistory
      leases={[
        lease,
        { ...lease, task_id: "other" },
        { ...lease, external_ref: { workload_check: { outcome: "allow" } } },
      ]}
      snapshot={{ hosts: [] } as unknown as ConsoleSnapshot}
      taskId="t"
    />,
  );
  expect(container.querySelectorAll(".memory-result")).toHaveLength(1);
  expect(container.textContent).toContain("予算不足で見送り");
  expect(container.textContent).toContain("今回 15 GiB");
});
