import type { LeaseWithContext } from "@quartetto/core/pure/executor";
import { describe, expect, it } from "vitest";
import type { Caps, HubFetch } from "../src/caps.js";
import { CLAUDE_SESSION_STEP, LIFECYCLE_STEPS } from "../src/lifecycle-steps.js";
import { runCleanup } from "../src/lifecycle.js";
import {
  SWEEP_MIN_AGE_MS,
  pickStaleSessions,
  sessionRows,
  sweepStaleSessions,
} from "../src/session-archive.js";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const OLD = new Date(NOW - SWEEP_MIN_AGE_MS * 3).toISOString();
const FRESH = new Date(NOW - 60_000).toISOString();

const leaseOf = (kind: string, ref: Record<string, unknown>) =>
  ({
    lease: { id: "lse_aaaaaaaaaaaaaaaa", external_ref: ref },
    executor: { kind, config: {} },
    project: { id: "p" },
  }) as unknown as LeaseWithContext;

function toolCaps(): { caps: Caps; archived: string[] } {
  const archived: string[] = [];
  const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
    if (input.tool.endsWith("archive_session")) archived.push(String(input.session_id));
    return { result: [{ type: "text", text: "{}" }] };
  };
  return { caps: { toolCall } as unknown as Caps, archived };
}

describe("claude-session の段", () => {
  it("claude-local と claude-cloud の lease を当て先にし、Muse には当てない", () => {
    expect(CLAUDE_SESSION_STEP.appliesTo(leaseOf("claude-local", {}))).toBe(true);
    expect(CLAUDE_SESSION_STEP.appliesTo(leaseOf("claude-cloud", {}))).toBe(true);
    expect(CLAUDE_SESSION_STEP.appliesTo(leaseOf("muse", {}))).toBe(false);
    expect(LIFECYCLE_STEPS).toContain(CLAUDE_SESSION_STEP);
  });

  it.each(["closed", "cancelled", "start_failed"] as const)(
    "%s でセッションをアーカイブし、結果の cleanup に出す",
    async (reason) => {
      const { caps, archived } = toolCaps();
      const out = await runCleanup(
        [CLAUDE_SESSION_STEP],
        caps,
        leaseOf("claude-cloud", { session_id: "session_c" }),
        reason,
      );
      expect(archived).toEqual(["session_c"]);
      expect(out).toEqual([
        { step: "claude-session", ok: true, note: "セッションをアーカイブしました (session_c)" },
      ]);
    },
  );

  it("起動に失敗してセッションの無い lease は何もしない。アーカイブが失敗したら ok: false で残す", async () => {
    const { caps, archived } = toolCaps();
    const out = await runCleanup(
      [CLAUDE_SESSION_STEP],
      caps,
      leaseOf("claude-local", {}),
      "start_failed",
    );
    expect(archived).toEqual([]);
    expect(out).toEqual([{ step: "claude-session", ok: true, note: null }]);
    const failing = {
      toolCall: async () => ({ deny: "no" }),
    } as unknown as Caps;
    const failed = await runCleanup(
      [CLAUDE_SESSION_STEP],
      failing,
      leaseOf("claude-local", { session_id: "s" }),
      "closed",
    );
    expect(failed[0]).toMatchObject({ ok: false });
  });
});

describe("見回りの片付け", () => {
  const rows = sessionRows({
    ccr: undefined,
    sessions: [
      {
        session_id: "s_human",
        title: "人間が開いた",
        tags: [],
        status_bucket: "completed",
        updated_at: OLD,
      },
      {
        session_id: "s_qt_old",
        title: "[qt] 古い",
        tags: ["quartetto"],
        status_bucket: "completed",
        updated_at: OLD,
      },
      {
        session_id: "s_qt_active",
        title: "[qt] 動いている lease",
        tags: ["quartetto", "lease:lse_aaaaaaaaaaaaaaaa"],
        status_bucket: "completed",
        updated_at: OLD,
      },
      {
        session_id: "s_qt_fresh",
        title: "[qt] できたて",
        tags: ["quartetto"],
        status_bucket: "completed",
        updated_at: FRESH,
      },
      {
        session_id: "s_qt_working",
        title: "[qt] 作業中",
        tags: ["quartetto"],
        status_bucket: "SESSION_STATUS_BUCKET_WORKING",
        updated_at: OLD,
      },
      {
        session_id: "s_local",
        title: "local の Worker",
        tags: [],
        status_bucket: "completed",
        updated_at: OLD,
      },
    ],
  });
  const active = [{ id: "lse_aaaaaaaaaaaaaaaa", external_ref: { session_id: "s_other" } }];

  it("[qt] の古いセッションと閉じた lease のセッションだけを選ぶ。人間のもの・lease のあるもの・動作中・できたては触らない", () => {
    const picked = pickStaleSessions(
      rows,
      active,
      [{ id: "lse_old", external_ref: { session_id: "s_local" } }],
      NOW,
    );
    expect(picked.map((r) => r.id).sort()).toEqual(["s_local", "s_qt_old"]);
  });

  it("動いている lease のセッションは、閉じた lease に同じ id があっても触らない", () => {
    const picked = pickStaleSessions(
      rows,
      [{ id: "lse_aaaaaaaaaaaaaaaa", external_ref: { session_id: "s_local" } }],
      [{ id: "lse_old", external_ref: { session_id: "s_local" } }],
      NOW,
    );
    expect(picked.map((r) => r.id)).toEqual(["s_qt_old"]);
  });

  it("sweepStaleSessions はセッションと Muse のサブチャットを片付け、人間の開いたサブチャットと lease のあるサブチャットには触れない", async () => {
    const archivedSessions: string[] = [];
    const museCalls: string[] = [];
    const fetch = (async (url: string) => {
      const body = url.includes("status=released")
        ? {
            items: [
              { id: "lse_old", external_ref: { task_url: "https://muse/t-old" } },
              { id: "lse_old2", external_ref: { task_url: "https://muse/t-active" } },
            ],
          }
        : {};
      return { ok: true, status: 200, text: JSON.stringify(body) };
    }) as unknown as HubFetch;
    const toolCall = async (input: { tool: string } & Record<string, unknown>) => {
      if (input.tool.endsWith("list_sessions"))
        return {
          result: [
            {
              type: "text",
              text: JSON.stringify({
                ccr: {
                  sessions: [
                    {
                      session_id: "s_human",
                      title: "人間",
                      tags: [],
                      status_bucket: "completed",
                      updated_at: OLD,
                    },
                    {
                      session_id: "s_qt_old",
                      title: "[qt] 古い",
                      tags: [],
                      status_bucket: "completed",
                      updated_at: OLD,
                    },
                  ],
                },
              }),
            },
          ],
        };
      if (input.tool.endsWith("archive_session")) archivedSessions.push(String(input.session_id));
      return { result: [{ type: "text", text: "{}" }] };
    };
    const processRun = async (argv: readonly string[]) => {
      const line = argv.join(" ").replace(/'/g, "");
      museCalls.push(line);
      if (line.includes("qt-muse list"))
        return {
          exitCode: 0,
          stdout: `${JSON.stringify({
            tasks: [
              { task_url: "https://muse/t-old", title: "古い" },
              { task_url: "https://muse/t-human", title: "人間のサブチャット" },
              { task_url: "https://muse/t-active", title: "動いている" },
            ],
          })}\n`,
          stderr: "",
        };
      return { exitCode: 0, stdout: '{"ok":true,"archived":true}\n', stderr: "" };
    };
    const caps = {
      fetch,
      toolCall,
      processRun,
      selfHost: async () => ({ relayHost: "mac01", hostname: "mac01" }),
    } as unknown as Caps;
    const out = await sweepStaleSessions(
      caps,
      "https://hub",
      { items: [{ kind: "muse", enabled: true, config: { ssh_host: "mac01" } }] },
      [{ id: "lse_active", external_ref: { task_url: "https://muse/t-active" } }],
      NOW,
    );
    expect(archivedSessions).toEqual(["s_qt_old"]);
    // lse_old2 の t-active は動いている lease のサブチャットでもあるので触れない
    expect(museCalls.filter((c) => c.includes("qt-muse archive"))).toEqual([
      "qt-muse archive --task https://muse/t-old",
    ]);
    expect(out.museThreads).toHaveLength(1);
    expect(out.sessions).toHaveLength(1);
  });
});
