import { describe, expect, it } from "vitest";
import {
  type MuseMemoryDeps,
  checkMuseMemory,
  diffLines,
  museMemoryAgendaContent,
} from "../src/muse-memory.js";

function deps(over: Partial<MuseMemoryDeps> & { current?: string; baseline?: string | null }) {
  const posted: { kind: string; content: string; ref: string }[] = [];
  const written: string[] = [];
  const d: MuseMemoryDeps = {
    fetchCurrent: over.fetchCurrent ?? (async () => over.current ?? "a\nb\n"),
    readBaseline:
      over.readBaseline ?? (async () => (over.baseline === undefined ? "a\nb\n" : over.baseline)),
    writeBaseline:
      over.writeBaseline ??
      (async (c) => {
        written.push(c);
      }),
    listOpenAgenda: over.listOpenAgenda ?? (async () => []),
    postAgenda:
      over.postAgenda ??
      (async (b) => {
        posted.push(b);
      }),
  };
  return { d, posted, written };
}

describe("checkMuseMemory", () => {
  it("控えが無い: 今の中身を控えにして終わり、agenda は作らない", async () => {
    const { d, posted, written } = deps({ baseline: null, current: "x\ny\n" });
    const note = await checkMuseMemory(d);
    expect(written).toEqual(["x\ny\n"]);
    expect(posted).toEqual([]);
    expect(note).toContain("控えが無かった");
  });

  it("同じ: 何もしない", async () => {
    const { d, posted, written } = deps({ baseline: "a\nb\n", current: "a\nb\n" });
    expect(await checkMuseMemory(d)).toBeNull();
    expect(posted).toEqual([]);
    expect(written).toEqual([]);
  });

  it("違う: agenda が1件だけ足され、content の1行目と差分が付く", async () => {
    const { d, posted } = deps({ baseline: "a\nb\nc\n", current: "a\nx\nc\nd\n" });
    const note = await checkMuseMemory(d);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.kind).toBe("followup");
    expect(posted[0]?.ref).toBe("muse-memory");
    const lines = (posted[0]?.content ?? "").split("\n");
    expect(lines[0]).toBe(
      "Muse の MEMORY.md に、控えから 2 行の追加・1 行の削除があります。記憶の整え方で整えて qt-muse files put で置いてください",
    );
    expect(lines.slice(1)).toEqual(["-b", "+x", "+d"]);
    expect(note).toContain("agenda を作りました");
  });

  it("agenda が開いている間は増えない", async () => {
    const { d, posted } = deps({
      baseline: "a\n",
      current: "a\nb\n",
      listOpenAgenda: async () => [{ kind: "followup", ref: "muse-memory" }],
    });
    const note = await checkMuseMemory(d);
    expect(posted).toEqual([]);
    expect(note).toContain("新しく作りませんでした");
  });

  it("qt-muse が busy のときは段を失敗にせず note に理由を書いて終わる", async () => {
    const { d, posted } = deps({
      fetchCurrent: async () => {
        throw new Error("qt-muse が busy です");
      },
    });
    const note = await checkMuseMemory(d);
    expect(posted).toEqual([]);
    expect(note).toContain("busy");
    expect(note).toContain("延ばしました");
  });
});

describe("diffLines / museMemoryAgendaContent", () => {
  it("追加と削除を数え、差分は4000字までに収める", () => {
    const diff = diffLines(
      "a\n",
      `a\n${Array.from({ length: 500 }, (_, i) => `行${i}${"x".repeat(20)}`).join("\n")}\n`,
    );
    expect(diff.added).toBe(500);
    expect(diff.removed).toBe(0);
    const content = museMemoryAgendaContent(diff);
    const body = content.split("\n").slice(1).join("\n");
    expect(body.length).toBeLessThanOrEqual(4000);
    expect(body.split("\n").every((l) => l.startsWith("+"))).toBe(true);
  });
});
