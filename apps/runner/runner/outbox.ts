import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

interface Identity {
  lease_id: string;
  request_id: string;
  task_id: string;
}
export interface Outcome {
  status: "finished" | "failed";
  details: Record<string, unknown>;
}

export function openOutbox(hub: string, host: string, home = homedir()) {
  const dir = join(home, ".local/state/quartetto/runner");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = createHash("sha256")
    .update(JSON.stringify([hub, host]))
    .digest("hex");
  const db = new DatabaseSync(join(dir, `${name}.sqlite`));
  try {
    // 同じ Mac の別プロセスによる二重の後片付けを防ぐ。異常終了時は OS がロックを解放する。
    db.exec(`PRAGMA locking_mode=EXCLUSIVE;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS outcomes (
        lease_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, task_id TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const remove = db.prepare("DELETE FROM outcomes WHERE lease_id=?");
  const read = db.prepare("SELECT request_id,task_id,payload FROM outcomes WHERE lease_id=?");
  const write = db.prepare(
    "INSERT INTO outcomes VALUES (?,?,?,?) ON CONFLICT(lease_id) DO NOTHING",
  );
  return {
    close: () => db.close(),
    save(row: Identity, value: Outcome) {
      write.run(row.lease_id, row.request_id, row.task_id, JSON.stringify(value));
    },
    has(leaseId: string) {
      return !!read.get(leaseId);
    },
    pending(row: Identity): Outcome | null {
      const saved = read.get(row.lease_id);
      if (!saved) return null;
      if (row.request_id !== saved.request_id || row.task_id !== saved.task_id)
        throw new Error("保存した結果の依頼またはタスクが一致しません");
      return JSON.parse(String(saved.payload)) as Outcome;
    },
    acknowledge(leaseId: string) {
      remove.run(leaseId);
    },
    // Hub が受理した直後の通信断では、次の全件照会から消えている。
    reconcile(owned: Identity[]) {
      const active = new Set(owned.map((row) => row.lease_id));
      for (const row of db.prepare("SELECT lease_id FROM outcomes").all()) {
        const id = String(row.lease_id);
        if (!active.has(id)) remove.run(id);
      }
    },
  };
}
