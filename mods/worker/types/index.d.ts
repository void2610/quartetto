// Quartetto Worker mod の型 (F-30, 8節)。PluginState は $.state の形。
export interface WorkerState {
  /** W-03: 最初のプロンプトの QT-LEASE 行。無ければ Worker でない通常セッション */
  leaseId: string | null;
  taskId: string | null;
  briefRead: boolean;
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

  export interface ClassicStopEvent {
    last_response?: string;
    response?: string;
    text?: string;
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
      event: "tool.call",
      handler: HookHandler<ToolEvent, unknown>,
    ): HookRegistration<ToolEvent, unknown>;
    (
      event: "prompt.submit",
      handler: HookHandler<PromptSubmitEvent, unknown>,
    ): HookRegistration<PromptSubmitEvent, unknown>;
    (
      event: "classic.Stop",
      handler: HookHandler<ClassicStopEvent, unknown>,
    ): HookRegistration<ClassicStopEvent, unknown>;
    (event: string, handler: HookHandler<never, unknown>): HookRegistration<never, unknown>;
  };

  export interface Dollar {
    state: WorkerState;
    process: {
      run(
        command: string,
        args: string[],
      ): Promise<{ code: number; stdout: string; stderr: string }>;
    };
  }

  export type Register = (on: On, options: Record<string, unknown>) => void;
}
