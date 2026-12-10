import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { runBrief } from "../src/lifecycle.js";
import { formatHumanWords, museThreadWords } from "../src/muse-thread-words.js";

const URL = "https://muse.ai/thread/abc";

/** runBrief の文のうち、Muse のスレッドの人間の発言の節だけ */
const wordsOf = (brief: readonly string[]) => brief.filter((b) => b.includes(URL));

function ctx(data: Record<string, unknown> | null, kind = "claude-local"): LeaseWithContext {
  return {
    lease: {
      id: "lse_0123456789abcdef",
      executor_id: "win-a",
      task_id: "tsk_0123456789abcdef",
      external_ref: {},
    },
    executor: { id: "win-a", kind, capabilities: [], config: {} },
    project: { id: "demo", repo: null, config: {} },
    ...(data ? { task: { id: "tsk_0123456789abcdef", title: "t", data } } : {}),
  } as unknown as LeaseWithContext;
}

/** Hub の executors と qt-muse history を返す Caps。呼んだ argv と待ち時間を控える */
function fakeCaps(
  history: unknown,
  seen: { argv: readonly string[]; timeoutMs?: number }[] = [],
): Caps {
  return {
    fetch: async (url: string) => {
      if (String(url).includes("/v1/agents")) {
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({
            items: [{ id: "muse", kind: "muse", enabled: true, config: { control_host: "mac-a" } }],
          }),
        };
      }
      if (String(url).includes("/v1/hosts")) {
        return {
          ok: true,
          status: 200,
          text: JSON.stringify({ items: [{ id: "mac-a", config: { ssh_host: "mac-a" } }] }),
        };
      }
      throw new Error(`unexpected ${url}`);
    },
    selfHost: async () => ({ hostname: "mac-a", tailscaleNames: [] }),
    processRun: async (argv: readonly string[], init?: { timeoutMs?: number }) => {
      seen.push({ argv, ...(init?.timeoutMs !== undefined ? { timeoutMs: init.timeoutMs } : {}) });
      return { exitCode: 0, stdout: JSON.stringify(history), stderr: "" };
    },
  } as unknown as Caps;
}

describe("Muse のスレッドの人間の発言を指示書に載せる", () => {
  it("人間の発言だけを古い順に原文のまま並べ、Muse とツールの発言は載せない", () => {
    const out = formatHumanWords(URL, [
      { role: "human", text: "自分:\n\n色収差は赤と青で\n外側だけ大きく出る" },
      { role: "muse", text: "黄色の色収差を足しました" },
      { role: "tool", text: "ok" },
      { role: "human", text: "" },
      { role: "human", text: "自分\n粒子下げろ" },
    ]);
    expect(out?.count).toBe(3);
    expect(out?.omitted).toBe(0);
    expect(out?.brief).toContain(URL);
    const body = out?.brief.split("\n").slice(2).join("\n");
    expect(body).toBe(
      "- 色収差は赤と青で\n  外側だけ大きく出る\n- ［文字の無い発言（画像など）］\n- 粒子下げろ",
    );
    expect(out?.brief).not.toContain("黄色");
  });

  it("上限を超えたら古い発言から省き、省いた件数を書く。最後の要求は必ず残す", () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({ role: "human", text: `要求${i}` }));
    const out = formatHumanWords(URL, messages, 20);
    expect(out?.brief).toContain("要求9");
    expect(out?.brief).not.toContain("要求0");
    expect(out?.omitted).toBe(10 - (out?.count ?? 0));
    expect(out?.brief).toContain(`古い ${out?.omitted} 件は長さの上限で省いた`);
    // 1件で上限を超えても、最後の要求は省かない
    expect(formatHumanWords(URL, [{ role: "human", text: "x".repeat(50) }], 10)?.count).toBe(1);
  });

  it("人間の発言が無ければ節を作らない", () => {
    expect(formatHumanWords(URL, [{ role: "muse", text: "やりました" }])).toBeNull();
  });

  it("タスクに from_muse_thread があるときだけ、実行先の種類によらず history を全件読んで指示書に足す", async () => {
    const seen: { argv: readonly string[]; timeoutMs?: number }[] = [];
    const caps = fakeCaps({ messages: [{ role: "human", text: "画面端の円形の色収差" }] }, seen);
    const out = await runBrief(LIFECYCLE_STEPS, caps, ctx({ from_muse_thread: URL }), {
      hubUrl: "https://hub.example",
    });
    expect(wordsOf(out.brief)).toHaveLength(1);
    expect(wordsOf(out.brief)[0]).toContain("- 画面端の円形の色収差");
    expect(out.notes[0]?.note).toContain("1 件");
    expect(seen[0]?.argv).toEqual(["qt-muse", "history", "--task", URL]);
    // 長いスレッドを遡る間に切らない (既定の qt-muse の待ち時間より長い)
    expect(seen[0]?.timeoutMs).toBeGreaterThan(300_000);

    const none = await runBrief(LIFECYCLE_STEPS, fakeCaps({ messages: [] }), ctx({}), {
      hubUrl: "https://hub.example",
    });
    expect(none.notes).toEqual([]);
    expect(wordsOf(none.brief)).toEqual([]);
    const muse = await runBrief(LIFECYCLE_STEPS, caps, ctx({ from_muse_thread: URL }, "muse"), {
      hubUrl: "https://hub.example",
    });
    expect(wordsOf(muse.brief)).toHaveLength(1);
  });

  it("スレッドを読めなくても断らず、載せられなかったことを note に書く", async () => {
    const lease = ctx({ from_muse_thread: URL });
    const env = { hubUrl: "https://hub.example" };
    const failed = await museThreadWords(fakeCaps({ error: "ログインが切れています" }), lease, env);
    expect(failed?.brief).toBeUndefined();
    expect(failed?.note).toContain("ログインが切れています");

    const broken = {
      ...fakeCaps({}),
      processRun: async () => {
        throw new Error("timeout");
      },
    } as unknown as Caps;
    const out = await runBrief(LIFECYCLE_STEPS, broken, lease, env);
    expect(wordsOf(out.brief)).toEqual([]);
    expect(out.notes[0]?.note).toContain("timeout");
  });
});
