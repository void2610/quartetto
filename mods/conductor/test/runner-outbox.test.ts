import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type Outcome, openOutbox } from "../runner/outbox.js";

it("同じホストでの見回りは重ならず、未送信の結果は再起動後に同じ依頼だけが引き継ぐ", () => {
  const root = mkdtempSync(join(tmpdir(), "qt-runner-outbox-"));
  const open = (host = "mac-a", hub = "https://hub.example.org") => openOutbox(hub, host, root);
  const row = { lease_id: "lease", task_id: "task", request_id: "request" };
  const value: Outcome = { status: "failed", details: { reason: "準備を中止" } };
  let box = open();
  try {
    expect(() => open()).toThrow(/locked/);
    box.save(row, value);
    box.close();
    box = open("mac-b");
    expect(box.pending(row)).toBeNull();
    box.close();
    box = open("mac-a", "https://other.example.org");
    expect(box.pending(row)).toBeNull();
    box.close();
    box = open();
    expect(() => box.pending({ ...row, task_id: "other" })).toThrow(/一致/);
    box.reconcile([row]);
    expect(box.pending(row)).toEqual(value);
    box.reconcile([]);
    expect(box.pending(row)).toBeNull();
    box.save(row, value);
    box.acknowledge(row.lease_id);
    expect(box.pending(row)).toBeNull();
  } finally {
    box.close();
    rmSync(root, { recursive: true, force: true });
  }
});
