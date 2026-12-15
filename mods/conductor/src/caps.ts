// $ の呼び出しは register.ts に閉じ、機能ファイルへはこの型の関数だけを渡す。
// 検証器は $ を import 越しに追えないため (実物の mods の caps.ts と同じ作法)。
import type { MuseRun } from "@quartetto/core/pure/muse-run";
import type { EngineInterface } from "claude-code";
import type { SelfHost } from "./host-shell.js";

export type ProcessRun = EngineInterface["process"]["run"];
/**
 * Hub への HTTP の運び手 (CM-02, FIX-13)。$.http.fetch にはプロキシのトークンが
 * 注入されないため (V-02 確定)、curl の子プロセスで運ぶ。register.ts が
 * hub-client の createCurlHubFetch で組み立てる
 */
export interface HubResponse {
  status: number;
  ok: boolean;
  text: string;
}
export type HubFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    /** CN-12 / CM-02: curl の --max-time (秒)。待ち受けでは timeout_s + 10 を渡す */
    maxTimeSeconds?: number;
    /** CM-02: $.process.run の制限時間 (ms)。--max-time より長く渡す */
    timeoutMs?: number;
  },
) => Promise<HubResponse>;
/** $.tool.call は引数を tool と同じ階層に並べ、{ result } / { deny } を返す (実物の形に合わせた狭い型) */
export type ToolCall = (
  input: { tool: string } & Record<string, unknown>,
) => Promise<{ result?: unknown; deny?: string; isError?: boolean }>;
/**
 * $.model.complete は 2.1.331 の型では ModelCompleteResult ({ text, usage, ... }) を返す。
 * 機能ファイルには本文の文字列だけを渡す形に狭める (register.ts でほどく)
 */
export type ModelComplete = (
  request: Parameters<EngineInterface["model"]["complete"]>[0],
) => Promise<string>;
/** $.vcs.detect: 作業コピーの root と remote を返す (CM-04, G-04, G-11) */
export type VcsDetect = EngineInterface["vcs"]["detect"];
/** $.fs.write: ファイルを書く (親ディレクトリも作る) */
export type FsWrite = (path: string, text: string) => Promise<void>;
/** $.fs.read: テキストとして読む */
export type FsRead = (path: string) => Promise<string>;
/** $.fs.exists */
export type FsExists = EngineInterface["fs"]["exists"];
/** $.prompt.submit は { text } の形で受ける。ここでは文字列だけに狭める */
export type PromptSubmit = (text: string) => Promise<unknown>;
export type UiLog = EngineInterface["ui"]["log"];
export type UiStatus = EngineInterface["ui"]["status"];
export type UiToast = EngineInterface["ui"]["toast"];
export type ClockEvery = EngineInterface["clock"]["every"];
/** $.clock.sleep: 待ちは $ の時計で行う (F-39)。setTimeout は使わない */
export type ClockSleep = EngineInterface["clock"]["sleep"];

/** ConsoleInbox への長命の WebSocket のうち、待ち受けで使う部分 (テストでは代役を渡す) */
export interface ConsoleSocket {
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: { data?: unknown }) => void,
  ): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** WebSocket の readyState。1 なら開いている */
  readyState?: number;
}
export type ConsoleSocketFactory = (url: string, headers: Record<string, string>) => ConsoleSocket;

/** 縮めた結果。skip は hook が止めた理由、texts は縮めた後の会話の発言 (要約を含む) */
export interface SessionCompactOutcome {
  skip?: string;
  tokensAfter?: number;
  texts: string[];
}

/** 機能ファイルが受け取る能力の束。register.ts が $ から組み立てる */
export interface Caps {
  runtime?: "monitor" | "session" | "runner" | "guard";
  monitorOwner?: string;
  /** FIX-32 (5): この Conductor が動いている Mac。無ければ自ホストは無いものとして ssh を使う */
  selfHost?: () => Promise<SelfHost>;
  fetch: HubFetch;
  /** Hub の token。curl で本文以外 (録画など) を取るときだけ使う */
  hubToken?: () => Promise<string | null>;
  hubTokenFile?: () => string | null;
  processRun: ProcessRun;
  museControl?: {
    host: string;
    run: (request: MuseRun, timeoutMs: number) => ReturnType<ProcessRun>;
  };
  toolCall: ToolCall;
  modelComplete: ModelComplete;
  /** 発言の分類に使うモデル (セッションのモデル) */
  utteranceModel?: () => string;
  vcsDetect: VcsDetect;
  fsWrite: FsWrite;
  fsRead: FsRead;
  fsExists: FsExists;
  promptSubmit: PromptSubmit;
  /** FIX-69: 人間の言葉として渡す。止められたセッションは、人間の入力が来るまで mod の通知を落とすため */
  promptSubmitAsUser?: PromptSubmit;
  /** CN-15: $.session.id()。様子の session_id に使う */
  sessionId?: () => Promise<string>;

  /** FIX-68: Conductor の作業コピーの root。あるときだけ通知に状態のブリーフを添える */
  sessionRoot?: () => string | null;
  /** FIX-63: このセッションの直近の発言。人間の発言が会話に入ったかを確かめる */
  recentMessages?: (last: number) => Promise<{ role: string; text: string }[]>;
  /** このセッションの最後の応答が伝えた使用量の窓 (アカウント全体の値が読めないときの代わり) */
  sessionRateLimits?: () => Promise<{ kind: string; percentUsed: number; resetsAt?: string }[]>;
  /** 直近の応答が読んだ入力のトークン (cache の読み書きを含む)。読めなければ null */
  sessionContextTokens?: () => Promise<number | null>;
  /** $.session.compact: 同じセッションのまま会話を縮める。ターンの途中では reject する */
  sessionCompact?: (instructions: string) => Promise<SessionCompactOutcome>;
  /** $.command.run: スラッシュコマンドを走らせる。headless では /compact をこれで走らせる (prompt.submit は / で始まる文を断る) */
  commandRun?: (command: string, args: string) => Promise<unknown>;
  uiLog: UiLog;
  uiStatus: UiStatus;
  uiToast: UiToast;
  clockEvery: ClockEvery;
  /** CN-12: 待ち受けの失敗時の待ち。register.ts が $.clock.sleep をつなぐ */
  clockSleep?: ClockSleep;
  /** CN-12: ConsoleInbox への WebSocket の作り方。省くと組み込みの WebSocket を使う */
  consoleSocket?: ConsoleSocketFactory;
}
