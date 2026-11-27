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
    (event: string, handler: HookHandler<never, unknown>): HookRegistration<never, unknown>;
  };

  export interface Dollar {
    state: PluginState;
    ui: {
      toast(message: string): void;
      notify(message: string): void;
      status(text: string): void;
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
      call(request: { tool: string; input?: Record<string, unknown> }): Promise<unknown>;
    };
    session: {
      append(entry: { type: string; text: string }): void;
    };
  }

  export type Register = (on: On, options: Record<string, unknown>) => void;
}
