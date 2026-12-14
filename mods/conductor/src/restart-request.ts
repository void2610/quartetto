import { type JsonSchema, validateJsonSchema } from "@quartetto/core/pure/json-schemas";
import type { Caps } from "./caps.js";
import { armFlush, enqueue, homeDir, persistWakeQueue } from "./wake-queue.js";

// 予約とターンの印は見張りが読むので、置き場所と形をここに閉じる
export const RESTART_REQUEST_FILE = ".local/state/quartetto/conductor-restart-request.json";
export const TURN_STATE_FILE = ".local/state/quartetto/conductor-turn.json";

export const RESTART_TOOLS = [
  {
    name: "qt_conductor_restart_request",
    description:
      "Conductor 自身の起動し直しを予約する。予約の印を書くだけで、その場では何も止まらない。ターンを終えた後に見張りが起動し直すので、予約したらターンを終えること。自分で launchctl kickstart しないこと。もう一度呼ぶと予約は上書きされ、cancel: true で取り消す。予約は24時間で期限切れになる",
    inputSchema: {
      type: "object",
      properties: {
        reason: { type: "string" },
        cancel: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
] as const;

export function isRestartToolName(name: string): boolean {
  return RESTART_TOOLS.some((t) => t.name === name);
}

export interface RestartRequestInput {
  reason?: string;
  cancel?: boolean;
}

/** 理由は見張りの知らせにそのまま載るので、1行・200文字までにそろえる */
export function restartReason(reason: string | undefined): string {
  const oneLine = (reason ?? "").replace(/[\r\n]+/g, " ").trim();
  return [...oneLine].slice(0, 200).join("");
}

/** 取り消しは消す口が無いので、requested_at: 0 で「予約なし」を書く */
export function restartRequestMark(
  input: RestartRequestInput,
  now: number,
): { requested_at: number; reason: string } {
  return {
    requested_at: input.cancel ? 0 : now,
    reason: restartReason(input.reason),
  };
}

export function turnRunningMark(
  turnId: string,
  startedAt: number,
): { state: "running"; turn_id: string; started_at: number; ended_at: 0 } {
  return { state: "running", turn_id: turnId, started_at: startedAt, ended_at: 0 };
}

export function turnEndedMark(
  turnId: string,
  startedAt: number,
  endedAt: number,
): { state: "ended"; turn_id: string; started_at: number; ended_at: number } {
  return { state: "ended", turn_id: turnId, started_at: startedAt, ended_at: endedAt };
}

/** 起動直後の印は turn_id を持たないので、見張りが予約の済みと数えない */
export function sessionEndedMark(endedAt: number): {
  state: "ended";
  turn_id: null;
  ended_at: number;
} {
  return { state: "ended", turn_id: null, ended_at: endedAt };
}

/** 次のターンが始まっていたら、そのターンの終わりが印を書くのでここでは書かない */
export function shouldWriteTurnEnded(input: {
  conductorWorking: boolean;
  currentTurnId: string | null;
  endedTurnId: string;
}): boolean {
  return !input.conductorWorking && input.currentTurnId === input.endedTurnId;
}

// いまのターンの開始を控える。turn.complete の印に started_at を載せるため
let currentTurn: { turnId: string; startedAt: number } | null = null;

export function clearCurrentTurnForTest(): void {
  currentTurn = null;
}

// 印の書き込みを呼び出し順に直列化し、古い印が新しい印を上書きしないようにする
let markChain: Promise<unknown> = Promise.resolve();

/** 印が書けないと予約が進まないので、失敗は起こしのお知らせに出す */
function writeMark(
  caps: Caps,
  hubUrl: string,
  file: string,
  mark: unknown,
  what: string,
): Promise<boolean> {
  const run = markChain.then(() => writeMarkNow(caps, hubUrl, file, mark, what));
  markChain = run.catch(() => undefined);
  return run;
}

async function writeMarkNow(
  caps: Caps,
  hubUrl: string,
  file: string,
  mark: unknown,
  what: string,
): Promise<boolean> {
  try {
    const home = await homeDir(caps);
    if (!home) throw new Error("HOME が読めません");
    await caps.fsWrite(`${home}/${file}`, `${JSON.stringify(mark)}\n`);
    return true;
  } catch (err) {
    enqueue(
      {
        kind: "restart",
        ref: "conductor",
        action: "mark-failed",
        category: "attention",
        text: `${what}を書けませんでした (${String(err)})。書けるまで、起動し直しの予約は見張りに進みません`,
      },
      Date.now(),
    );
    await persistWakeQueue(caps).catch(() => undefined);
    if (hubUrl) armFlush(caps, hubUrl);
    return false;
  }
}

export async function noteSessionStarted(
  caps: Caps,
  hubUrl: string,
  now: number = Date.now(),
): Promise<void> {
  currentTurn = null;
  await writeMark(caps, hubUrl, TURN_STATE_FILE, sessionEndedMark(now), "ターンの印");
}

export async function noteTurnStarted(
  caps: Caps,
  hubUrl: string,
  turnId: string,
  now: number = Date.now(),
): Promise<void> {
  currentTurn = { turnId, startedAt: now };
  await writeMark(caps, hubUrl, TURN_STATE_FILE, turnRunningMark(turnId, now), "ターンの印");
}

export async function noteTurnEnded(
  caps: Caps,
  hubUrl: string,
  turnId: string,
  conductorWorking: boolean,
  now: number = Date.now(),
): Promise<boolean> {
  const startedAt = currentTurn?.turnId === turnId ? currentTurn.startedAt : null;
  if (
    startedAt === null ||
    !shouldWriteTurnEnded({
      conductorWorking,
      currentTurnId: currentTurn?.turnId ?? null,
      endedTurnId: turnId,
    })
  ) {
    return false;
  }
  currentTurn = null;
  return writeMark(
    caps,
    hubUrl,
    TURN_STATE_FILE,
    turnEndedMark(turnId, startedAt, now),
    "ターンの印",
  );
}

const RESTART_NOTE =
  "まだ起動し直していない。ターンの終わりに見張りが起動し直す。自分で kickstart しないこと";

/** 予約の道具。印を書くだけで、予約の時点では何も止めない */
export async function runRestartTool(
  caps: Caps,
  input: Record<string, unknown>,
  now: number = Date.now(),
): Promise<unknown> {
  const errors = validateJsonSchema(RESTART_TOOLS[0].inputSchema as unknown as JsonSchema, input);
  if (errors.length > 0) {
    return { error: { code: "validation_failed", message: errors.join("; ") } };
  }
  const mark = restartRequestMark(input as RestartRequestInput, now);
  try {
    const home = await homeDir(caps);
    if (!home) throw new Error("HOME が読めません");
    await caps.fsWrite(`${home}/${RESTART_REQUEST_FILE}`, `${JSON.stringify(mark)}\n`);
  } catch (err) {
    return {
      error: {
        code: "restart_request_failed",
        message: `起動し直しの予約を書けませんでした (${String(err)})。予約はできていないので、自分で kickstart せず、原因を直してからもう一度呼ぶこと`,
      },
    };
  }
  if (input.cancel) {
    return {
      requested_at: 0,
      reason: mark.reason,
      cancelled: true,
      note: "起動し直しの予約を取り消しました。まだ起動し直していない。自分で kickstart しないこと",
    };
  }
  return { requested_at: mark.requested_at, reason: mark.reason, note: RESTART_NOTE };
}
