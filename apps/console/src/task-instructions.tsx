import type { ConsoleTaskDetail } from "@quartetto/core/pure/console";
import {
  INSTRUCTION_HISTORY_LIMIT,
  INSTRUCTION_MAX_CHARS,
  type InstructionInput,
  type InstructionTiming,
  type WorkerInstruction,
} from "@quartetto/core/pure/worker-instruction";
import { MessageSquarePlus } from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import type { AppProps } from "./app-props.js";
import type { CtxMenuItem } from "./context-menu.js";
import { EditorActions, EditorDialog } from "./editor-controls.js";
import type { taskOwners } from "./task-owners.js";
import { enterKeyAction } from "./view.js";

type Submit = NonNullable<AppProps["onSubmitInstruction"]>;

export function useTaskInstructions(
  detail: ConsoleTaskDetail,
  owners: ReturnType<typeof taskOwners>,
  submit?: Submit,
) {
  const [target, setTarget] = React.useState<string | null>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const returnFocus = React.useRef<HTMLButtonElement | null>(null);
  const open = (leaseId: string, button: HTMLButtonElement | null) => {
    returnFocus.current = button;
    setTarget(leaseId);
  };
  const actions = new Map<string, React.ReactNode>();
  const [local, setLocal] = React.useState<WorkerInstruction[]>([]);
  const known = React.useMemo(
    () => new Set(detail.instructions?.map((i) => i.request_id)),
    [detail.instructions],
  );
  React.useEffect(() => {
    // 履歴が次の 50 件に入れ替わっても照合済みの表示を先頭に戻さない。
    if (local.some((i) => known.has(i.request_id)))
      setLocal((items) => items.filter((i) => !known.has(i.request_id)));
  }, [known, local]);
  const history = [
    ...local.filter((i) => !known.has(i.request_id)),
    ...(detail.instructions ?? []),
  ].slice(0, INSTRUCTION_HISTORY_LIMIT);
  const items: CtxMenuItem[] = [];
  const dialogs = owners.map(({ lease, agent, name, timing }) => {
    if (!timing || !submit || !detail.instructions) return null;
    actions.set(
      lease.id,
      <button
        type="button"
        className="qt-instruct"
        aria-label={`${name} に指示を送る`}
        onClick={(event) => open(lease.id, event.currentTarget)}
      >
        <MessageSquarePlus size={15} /> 指示を送る
      </button>,
    );
    items.push({
      label: owners.length === 1 ? "担当に直接指示" : `${name} に直接指示`,
      icon: <MessageSquarePlus size={18} />,
      onSelect: () => open(lease.id, trigger.current),
    });
    return (
      <InstructionDialog
        key={lease.id}
        leaseId={lease.id}
        taskId={detail.task.id}
        name={name}
        kind={agent.kind}
        open={target === lease.id}
        setTarget={setTarget}
        trigger={returnFocus}
        timing={timing}
        instructions={detail.instructions}
        submit={submit}
        onAccepted={(item) =>
          setLocal((items) =>
            [item, ...items.filter((i) => i.request_id !== item.request_id)].slice(
              0,
              INSTRUCTION_HISTORY_LIMIT,
            ),
          )
        }
      />
    );
  });
  return { items, dialogs, trigger, history, actions };
}

/** 一覧から直接、Worker の問いかけに返事を送る */
export function ReplyButton({
  leaseId,
  taskId,
  name,
  kind,
  timing,
  submit,
}: {
  leaseId: string;
  taskId: string;
  name: string;
  kind: string;
  timing: InstructionTiming;
  submit: Submit;
}) {
  const [target, setTarget] = React.useState<string | null>(null);
  const [sent, setSent] = React.useState(false);
  const trigger = React.useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={trigger} disabled={sent} onClick={() => setTarget(leaseId)}>
        {sent ? "返事を送りました" : "返事を送る"}
      </button>
      <InstructionDialog
        leaseId={leaseId}
        taskId={taskId}
        name={name}
        kind={kind}
        open={target === leaseId}
        setTarget={setTarget}
        trigger={trigger}
        timing={timing}
        instructions={[]}
        submit={submit}
        onAccepted={() => setSent(true)}
      />
    </>
  );
}

function InstructionDialog({
  leaseId,
  taskId,
  name,
  kind,
  open,
  setTarget,
  trigger,
  timing,
  instructions,
  submit,
  onAccepted,
}: {
  leaseId: string;
  taskId: string;
  name: string;
  kind: string;
  open: boolean;
  setTarget: React.Dispatch<React.SetStateAction<string | null>>;
  trigger: React.RefObject<HTMLButtonElement | null>;
  timing: InstructionTiming;
  instructions: WorkerInstruction[];
  submit: Submit;
  onAccepted: (item: WorkerInstruction) => void;
}) {
  const input = React.useRef<HTMLTextAreaElement>(null);
  const close = React.useCallback(
    () => setTarget((target) => (target === leaseId ? null : target)),
    [leaseId, setTarget],
  );
  const attempt = React.useRef<InstructionInput | null>(null);
  const clearOnOpen = React.useRef(false);
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const text = draft.trim();
  const received =
    attempt.current?.text === text &&
    instructions.some((i) => i.request_id === attempt.current?.request_id);
  const finish = React.useCallback(() => {
    attempt.current = null;
    clearOnOpen.current = true;
    close();
  }, [close]);
  React.useEffect(() => {
    if (!busy && received) finish();
  }, [received, busy, finish]);
  React.useLayoutEffect(() => {
    // 退場中に本文を消すと、長文に合わせた入力欄が途中で縮む。
    if (!open || !clearOnOpen.current) return;
    clearOnOpen.current = false;
    setDraft("");
    setError("");
  }, [open]);

  async function send() {
    if (!open || !text || busy || received) return;
    // 通信が途切れたときは同じ ID で結果を問い合わせる。
    const request =
      attempt.current?.text === text
        ? attempt.current
        : { request_id: crypto.randomUUID(), task_id: taskId, lease_id: leaseId, text };
    attempt.current = request;
    setBusy(true);
    setError("");
    try {
      const item = await submit(request);
      onAccepted(item);
      finish();
    } catch (err) {
      setError(err instanceof Error ? err.message : "指示を送れませんでした");
    } finally {
      setBusy(false);
    }
  }

  return (
    <EditorDialog
      className="instruction-dialog"
      open={open}
      busy={busy}
      input={input}
      trigger={trigger}
      onClose={close}
      title={`${name} に指示`}
      description={
        timing === "midway" ? "作業中の会話に送ります" : "今の応答が終わったら同じ会話に送ります"
      }
      icon={<AgentAvatar kind={kind} name={name} className="owner-avatar" size={20} />}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          className="pl-input"
          ref={input}
          rows={4}
          maxLength={INSTRUCTION_MAX_CHARS}
          value={draft}
          readOnly={busy || !open}
          aria-label={`${name} への指示を書く`}
          placeholder="指示を入力"
          onChange={(e) => {
            setDraft(e.target.value);
            setError("");
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && enterKeyAction(e.nativeEvent, true) === "send") {
              e.preventDefault();
              void send();
            }
          }}
        />
        {error ? (
          <span role="alert" className="task-note-sent is-failed">
            {error}
          </span>
        ) : null}
        <EditorActions type="submit" onCancel={close} busy={busy} disabled={!text}>
          {busy ? "送信中" : "送信"}
        </EditorActions>
      </form>
    </EditorDialog>
  );
}
