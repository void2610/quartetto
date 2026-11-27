// Quartetto Conductor mod の型 (F-30, CM-03)。
// PluginState は $.state の形。$ の API は "claude-code" の型として宣言する (MR-02)。

export type Mode = "think" | "build";

export interface Grant {
  id: string;
  pattern: string;
  expires_at: string;
  once: boolean;
  created_at: string;
}

export interface WakeLogEntry {
  at: string;
  note: string;
}

export interface PluginState {
  mode: Mode;
  grants: Grant[];
  eventCursor: string | null;
  wakeLog: WakeLogEntry[];
  contextCache: { text: string; fetched_at: string } | null;
  execStatusCache: Record<string, unknown>;
  /** Hub に届かず積んだ発言 (UT-02)。起床ループで再送する */
  pendingUtterances: { session_id: string; text: string }[];
  /** 画面表示用に保持する直近の /v1/summary (7.8) */
  summaryCache: Record<string, unknown> | null;
  /** PR ごとの差し戻し回数 (PR-05) */
  prRework: Record<string, number>;
  /** 通知済みの question_to_human の件数 (WK-06) */
  questionNotified: number;
}

declare module "claude-code" {
  export interface ToolEvent {
    tool: string;
    input: Record<string, unknown>;
    origin: { kind: string; name?: string };
  }

  export interface ToolListEvent {
    tools: string[];
    origin: { kind: string; name?: string };
  }

  export interface PromptSubmitEvent {
    text: string;
    session_id?: string;
    origin: { kind: string; name?: string };
  }

  export interface PromptComposeEvent {
    sections: { name: string; text: string }[];
    origin: { kind: string; name?: string };
  }

  export interface CommandEvent {
    command: string;
    args: string[];
    origin: { kind: string; name?: string };
  }

  export type Next<E, R> = ((e?: E) => R) & { called?: boolean };

  export type HookHandler<E, R> = ($: Dollar, e: E, next: Next<E, R>) => R | Promise<R>;

  export interface HookRegistration<E, R> {
    catch(handler: HookHandler<E, R>): void;
  }

  export type On = {
    (
      event: "tool.list",
      handler: HookHandler<ToolListEvent, unknown>,
    ): HookRegistration<ToolListEvent, unknown>;
    (
      event: "tool.check",
      handler: HookHandler<ToolEvent, unknown>,
    ): HookRegistration<ToolEvent, unknown>;
    (
      event: "tool.call",
      handler: HookHandler<ToolEvent, unknown>,
    ): HookRegistration<ToolEvent, unknown>;
    (
      event: "session.start",
      handler: HookHandler<Record<string, unknown>, unknown>,
    ): HookRegistration<Record<string, unknown>, unknown>;
    (
      event: "command.run",
      handler: HookHandler<CommandEvent, unknown>,
    ): HookRegistration<CommandEvent, unknown>;
    (
      event: "prompt.submit",
      handler: HookHandler<PromptSubmitEvent, unknown>,
    ): HookRegistration<PromptSubmitEvent, unknown>;
    (
      event: "prompt.compose",
      handler: HookHandler<PromptComposeEvent, unknown>,
    ): HookRegistration<PromptComposeEvent, unknown>;
    (
      event: "ui.render",
      handler: HookHandler<UiRenderEvent, unknown>,
    ): HookRegistration<UiRenderEvent, unknown>;
    (event: string, handler: HookHandler<never, unknown>): HookRegistration<never, unknown>;
  };

  export interface HttpResponse {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
  }

  export interface ToolDefinition {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    isDeferred?: boolean;
  }

  export type ToolHandler = (
    input: Record<string, unknown>,
    ctx?: { toolUseId?: string },
  ) => Promise<unknown>;

  export interface UiRenderEvent {
    surface: string;
    origin: { kind: string; name?: string };
  }

  export interface Dollar {
    state: PluginState;
    http: {
      fetch(
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ): Promise<HttpResponse>;
    };
    ui: {
      toast(message: string): void;
      notify(message: string): void;
      status(text: string): void;
      open(pane: { title: string; model: unknown }): void;
    };
    fs: {
      stat(path: string, options?: { resolve?: boolean }): Promise<{ realPath: string }>;
    };
    process: {
      run(
        command: string,
        args?: string[],
      ): Promise<{ code: number; stdout: string; stderr: string }>;
    };
    tool: {
      register(def: ToolDefinition, handler: ToolHandler): void;
      call(request: { tool: string; input?: Record<string, unknown> }): Promise<unknown>;
    };
    session: {
      append(entry: { type: string; text: string }): void;
    };
    model: {
      complete(request: { prompt: string; effort?: string }): Promise<string>;
    };
    clock: {
      every(ms: number, fn: ($: Dollar) => void | Promise<void>): void;
      after(ms: number, fn: ($: Dollar) => void | Promise<void>): void;
      sleep(ms: number): Promise<void>;
    };
    prompt: {
      submit(text: string): void;
    };
  }

  export type Register = (on: On, options: Record<string, unknown>) => void;
}
