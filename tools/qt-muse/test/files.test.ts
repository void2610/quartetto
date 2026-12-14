import { describe, expect, it } from "vitest";
import {
  type FileRow,
  childScope,
  decideFileRowWait,
  findChildRow,
  findRowBySegments,
  waitForFileRow,
} from "../src/files.js";

function row(partial: Partial<FileRow> & Pick<FileRow, "name" | "depth">): FileRow {
  return { index: 0, is_dir: false, loading: false, ...partial };
}

describe("decideFileRowWait (読み込み中の待ち直しの判定)", () => {
  const base = { found: false, loading: false, sawLoading: false, elapsedMs: 0, timeoutMs: 15_000 };

  it("名前が出ていれば見つかったことにする", () => {
    expect(decideFileRowWait({ ...base, found: true, loading: true })).toBe("found");
  });

  it("読み込み中の印が出ている間は待つ", () => {
    expect(decideFileRowWait({ ...base, loading: true, sawLoading: true, elapsedMs: 14_999 })).toBe(
      "wait",
    );
  });

  it("印が消えて名前が出ていなければ見つからないと決める", () => {
    expect(decideFileRowWait({ ...base, sawLoading: true, elapsedMs: 3_000 })).toBe("missing");
  });

  it("印がまだ出ていない間は時間切れまで待つ", () => {
    expect(decideFileRowWait({ ...base, elapsedMs: 3_000 })).toBe("wait");
    expect(decideFileRowWait({ ...base, elapsedMs: 15_000 })).toBe("missing");
  });

  it("読み込み中でも時間切れで見つからないと決める", () => {
    expect(decideFileRowWait({ ...base, loading: true, sawLoading: true, elapsedMs: 15_000 })).toBe(
      "missing",
    );
  });
});

describe("waitForFileRow (一覧を読み直しながら待つ)", () => {
  // workspace の中身 (your_files) を探す場面。読み込み中は workspace の行だけが印を持つ
  const loadingRows: FileRow[] = [
    row({ index: 0, name: "workspace", is_dir: true, depth: 0, loading: true }),
    row({ index: 1, name: "MEMORY.md", depth: 0 }),
  ];
  const loadedRows: FileRow[] = [
    row({ index: 0, name: "workspace", is_dir: true, depth: 0 }),
    row({ index: 1, name: "your_files", is_dir: true, depth: 1 }),
    row({ index: 2, name: "MEMORY.md", depth: 0 }),
  ];
  const emptyRows: FileRow[] = [
    row({ index: 0, name: "workspace", is_dir: true, depth: 0 }),
    row({ index: 1, name: "MEMORY.md", depth: 0 }),
  ];

  function waiter(snapshots: FileRow[][]) {
    let clock = 0;
    let reads = 0;
    return {
      reads: () => reads,
      elapsed: () => clock,
      run: () =>
        waitForFileRow({
          readRows: async () => snapshots[Math.min(reads++, snapshots.length - 1)] as FileRow[],
          sleep: async (ms) => {
            clock += ms;
          },
          now: () => clock,
          find: (rows) => {
            const scope = childScope(rows, ["workspace"]);
            return scope ? findChildRow(rows, "your_files", 1, scope.start, scope.end) : null;
          },
          isLoading: (rows) => {
            const scope = childScope(rows, ["workspace"]);
            if (!scope) return true;
            return (
              scope.parent.loading || rows.slice(scope.start, scope.end).some((r) => r.loading)
            );
          },
          timeoutMs: 15_000,
          pollMs: 1_000,
        }),
    };
  }

  it("読み込み中の後に名前が出れば見つかる", async () => {
    const w = waiter([loadingRows, loadingRows, loadingRows, loadedRows]);
    const { row: found } = await w.run();
    expect(found?.name).toBe("your_files");
    expect(w.reads()).toBe(4);
  });

  it("時間切れまで名前が出なければ見つからない", async () => {
    const w = waiter([loadingRows]);
    const { row: found } = await w.run();
    expect(found).toBeNull();
    expect(w.elapsed()).toBe(15_000);
  });

  it("印が消えて名前が出なければ時間切れを待たずに見つからない", async () => {
    const w = waiter([loadingRows, emptyRows]);
    const { row: found } = await w.run();
    expect(found).toBeNull();
    expect(w.elapsed()).toBe(1_000);
  });
});

describe("findRowBySegments / childScope", () => {
  const rows: FileRow[] = [
    row({ index: 0, name: "workspace", is_dir: true, depth: 0 }),
    row({ index: 1, name: "your_files", is_dir: true, depth: 1 }),
    row({ index: 2, name: "a.png", depth: 2 }),
    row({ index: 3, name: "MEMORY.md", depth: 0 }),
  ];

  it("節をたどって行と子の範囲を返す", () => {
    expect(findRowBySegments(rows, ["workspace", "your_files", "a.png"])?.index).toBe(2);
    expect(findRowBySegments(rows, ["workspace", "missing"])).toBeNull();
    const scope = childScope(rows, ["workspace"]);
    expect(scope?.parent.name).toBe("workspace");
    expect(rows.slice(scope?.start, scope?.end).map((r) => r.name)).toEqual([
      "your_files",
      "a.png",
    ]);
    expect(childScope(rows, ["missing"])).toBeNull();
  });
});
