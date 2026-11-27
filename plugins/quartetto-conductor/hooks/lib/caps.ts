// $ の呼び出しは register.ts に閉じ、機能ファイルへはこの型の関数だけを渡す。
// 検証器は $ を import 越しに追えないため (実物の mods の caps.ts と同じ作法)。
import type { EngineInterface } from "claude-code";

export type HttpFetch = EngineInterface["http"]["fetch"];
export type ProcessRun = EngineInterface["process"]["run"];
/** $.tool.call は引数を tool と同じ階層に並べ、{ result } / { deny } を返す (実物の形に合わせた狭い型) */
export type ToolCall = (
  input: { tool: string } & Record<string, unknown>,
) => Promise<{ result?: unknown; deny?: string; isError?: boolean }>;
export type ModelComplete = EngineInterface["model"]["complete"];
/** $.prompt.submit は { text } の形で受ける。ここでは文字列だけに狭める */
export type PromptSubmit = (text: string) => Promise<unknown>;
export type UiLog = EngineInterface["ui"]["log"];
export type UiStatus = EngineInterface["ui"]["status"];
export type UiToast = EngineInterface["ui"]["toast"];
export type ClockEvery = EngineInterface["clock"]["every"];

/** 機能ファイルが受け取る能力の束。register.ts が $ から組み立てる */
export interface Caps {
  fetch: HttpFetch;
  processRun: ProcessRun;
  toolCall: ToolCall;
  modelComplete: ModelComplete;
  promptSubmit: PromptSubmit;
  uiLog: UiLog;
  uiStatus: UiStatus;
  uiToast: UiToast;
  clockEvery: ClockEvery;
}
