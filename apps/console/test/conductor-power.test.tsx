import type {
  ConductorState,
  ConsoleEventItem,
  ConsoleSnapshot,
} from "@quartetto/core/pure/console";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppView } from "../src/ui.js";
import {
  conductorPowerFailureText,
  conductorPowerView,
  settleConductorPower,
} from "../src/view.js";

const now = new Date("2026-12-09T06:40:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

const conductor = (over: Partial<ConductorState> = {}): ConductorState => ({
  id: "conductor",
  state: "idle",
  session_id: "s1",
  turn_started_at: null,
  turn_completed_at: null,
  heartbeat_at: ago(30_000),
  updated_at: ago(30_000),
  ...over,
});

const event = (type: string, created_at: string, payload: Record<string, unknown>) =>
  ({ seq: 1, task_id: null, lease_id: null, type, payload, created_at }) as ConsoleEventItem;

describe("conductorPowerView", () => {
  it("heartbeat が 5 分以内なら動いている (上限で止まっているときも含む)", () => {
    expect(conductorPowerView(conductor(), null, now)).toEqual({ kind: "running" });
    expect(
      conductorPowerView(conductor({ usage_limit_until: ago(-3_600_000) }), null, now),
    ).toEqual({ kind: "running" });
  });
  it("stopped_by_human_at があればあなたが終了した", () => {
    const at = ago(600_000);
    expect(
      conductorPowerView(
        conductor({ stopped_by_human_at: at, heartbeat_at: ago(700_000) }),
        null,
        now,
      ),
    ).toEqual({ kind: "stopped", at });
  });
  it("heartbeat が 5 分より古く stopped_by_human_at が無ければ止まっている", () => {
    const hb = ago(6 * 60_000);
    expect(conductorPowerView(conductor({ heartbeat_at: hb }), null, now)).toEqual({
      kind: "stale",
      since: hb,
    });
  });
  it("押した後は結果が出るまで終了しています / 起動しています", () => {
    expect(conductorPowerView(conductor(), { action: "stop", at: ago(1000) }, now)).toEqual({
      kind: "stopping",
    });
    expect(
      conductorPowerView(
        conductor({ heartbeat_at: ago(600_000) }),
        { action: "start", at: ago(1000) },
        now,
      ),
    ).toEqual({ kind: "starting" });
  });
});

describe("settleConductorPower", () => {
  const pressed = ago(10_000);
  it("終了は押した後の stop_result が来るまで待ち、来たら終わる", () => {
    const pending = { action: "stop" as const, at: pressed };
    const old = event("conductor.stop_result", ago(20_000), { host: "mac01", ok: true, lines: [] });
    expect(settleConductorPower(pending, conductor(), [old], now)).toBeNull();
    const fresh = event("conductor.stop_result", ago(1000), { host: "mac01", ok: true, lines: [] });
    expect(settleConductorPower(pending, conductor(), [fresh, old], now)).toEqual({
      failure: null,
    });
  });
  it("終了の結果が ok:false なら理由の 1 行を返す", () => {
    const pending = { action: "stop" as const, at: pressed };
    const failed = event("conductor.stop_result", ago(1000), {
      host: "mac01",
      ok: false,
      lines: ["launchctl が失敗しました"],
    });
    expect(settleConductorPower(pending, conductor(), [failed], now)).toEqual({
      failure: "終了できませんでした（launchctl が失敗しました）。もう一度押してください",
    });
  });
  it("終了は 60 秒、起動は 3 分で打ち切る", () => {
    expect(settleConductorPower({ action: "stop", at: ago(61_000) }, conductor(), [], now)).toEqual(
      { failure: null },
    );
    const stale = conductor({ heartbeat_at: ago(600_000) });
    expect(settleConductorPower({ action: "start", at: ago(170_000) }, stale, [], now)).toBeNull();
    expect(settleConductorPower({ action: "start", at: ago(181_000) }, stale, [], now)).toEqual({
      failure: null,
    });
  });
  it("起動は heartbeat が押した時刻より新しくなったら終わる", () => {
    const pending = { action: "start" as const, at: pressed };
    expect(
      settleConductorPower(pending, conductor({ heartbeat_at: ago(600_000) }), [], now),
    ).toBeNull();
    expect(settleConductorPower(pending, conductor({ heartbeat_at: ago(1000) }), [], now)).toEqual({
      failure: null,
    });
  });
  it("起動の結果が ok:false なら理由の 1 行を返す", () => {
    const pending = { action: "start" as const, at: pressed };
    const failed = event("conductor.revive_result", ago(1000), {
      host: "mac01",
      ok: false,
      lines: ["plist がありません"],
    });
    expect(
      settleConductorPower(pending, conductor({ heartbeat_at: ago(600_000) }), [failed], now),
    ).toEqual({ failure: "起動できませんでした（plist がありません）。もう一度押してください" });
  });
});

describe("conductorPowerFailureText", () => {
  it("Hub の error が既に「〜できませんでした」ならそのまま使う", () => {
    expect(
      conductorPowerFailureText(
        "start",
        "起動できませんでした（mac01 の中継エージェントにつながっていません）",
      ),
    ).toBe(
      "起動できませんでした（mac01 の中継エージェントにつながっていません）。もう一度押してください",
    );
    expect(conductorPowerFailureText("stop", "503")).toBe(
      "終了できませんでした（503）。もう一度押してください",
    );
  });
});

const snap = (c: ConductorState): ConsoleSnapshot => ({
  summary: {
    tasks_by_status: {},
    active_leases: [],
    pools: [],
    prs_needing_attention: [],
    agenda: { open_questions: 0, due: [] },
  },
  agenda: [],
  tasks: [],
  leases: [],
  prs: [],
  events: [],
  conversation: [],
  projects: [],
  executors: [],
  pools: [],
  conductor: c,
});

describe("見出し行の起動・終了のボタン", () => {
  it("動いている間は終了を出し、押すと stop を頼む", () => {
    const onPower = vi.fn();
    render(<AppView snapshot={snap(conductor())} now={now} onConductorPower={onPower} />);
    fireEvent.click(screen.getByRole("button", { name: "終了" }));
    expect(onPower).toHaveBeenCalledWith("stop");
    expect(screen.getByRole("button", { name: "Conductor を終了" })).not.toBeNull();
  });
  it("あなたが終了した後はチップに時刻を出し、起動を押すと start を頼む", () => {
    const onPower = vi.fn();
    const { container } = render(
      <AppView
        snapshot={snap(conductor({ stopped_by_human_at: ago(0), heartbeat_at: ago(600_000) }))}
        now={now}
        onConductorPower={onPower}
      />,
    );
    expect(container.querySelector(".center-header .chip")?.textContent).toBe(
      "終了中 · 15:40 にあなたが終了",
    );
    fireEvent.click(screen.getByRole("button", { name: "Conductor を起動" }));
    expect(onPower).toHaveBeenCalledWith("start");
  });
  it("終了しています の間は押せず、頼めなかった理由を見出しの下に出す", () => {
    const onPower = vi.fn();
    const { container } = render(
      <AppView
        snapshot={snap(conductor())}
        now={now}
        powerPending={{ action: "stop", at: ago(1000) }}
        powerFailure="起動できませんでした（503）。もう一度押してください"
        onConductorPower={onPower}
      />,
    );
    const button = container.querySelector(".power-button") as HTMLButtonElement;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(onPower).not.toHaveBeenCalled();
    expect(container.querySelector(".power-failed.is-failed")?.textContent).toContain(
      "もう一度押してください",
    );
  });
});
