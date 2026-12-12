import type {
  ConsoleAgendaChange,
  ConsoleAgendaListItem,
  ConsoleAgendaListStatus,
} from "@quartetto/core/pure/console";
import { Bell, MoreHorizontal, Trash2 } from "lucide-react";
import * as React from "react";
import { showToast } from "./context-menu.js";
import { formatJst } from "./view-format.js";

export function AgendaActions({
  item,
  status,
  change,
  reload,
}: {
  item: ConsoleAgendaListItem;
  status: ConsoleAgendaListStatus;
  change: (command: ConsoleAgendaChange) => Promise<void>;
  reload: () => void;
}) {
  const [mode, setMode] = React.useState<"closed" | "options" | "delete">("closed");
  const [date, setDate] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const trigger = React.useRef<HTMLButtonElement>(null);
  const open = mode !== "closed";
  const version = { id: item.id, updated_at: item.updated_at };
  const close = () => {
    setMode("closed");
    setError("");
    trigger.current?.focus();
  };
  const run = async (command: ConsoleAgendaChange, message: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await change(command);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      return;
    }
    setBusy(false);
    setMode("closed");
    setDate("");
    showToast(message);
    reload();
  };
  const remind = (at: string) =>
    run(
      { ...version, action: "remind", at },
      at === "now"
        ? "次の定期確認で Conductor に通知します"
        : `${formatJst(at)} にリマインドを設定しました`,
    );
  const schedule = () => {
    const at = Date.parse(`${date}:00+09:00`);
    if (!Number.isFinite(at) || at <= Date.now()) {
      setError("現在より後の日時を指定してください。");
      return;
    }
    void remind(new Date(at).toISOString());
  };
  return (
    <>
      <button
        className="icon-button agenda-more"
        type="button"
        ref={trigger}
        aria-label={`${item.content.slice(0, 40)} の操作`}
        aria-expanded={open}
        disabled={busy}
        onClick={() => (open ? close() : setMode("options"))}
      >
        <MoreHorizontal size={18} />
      </button>
      {open && (
        <fieldset
          className="agenda-actions"
          disabled={busy}
          aria-label="確認事項の操作"
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) close();
          }}
        >
          {mode === "delete" ? (
            <>
              <p>この確認事項を削除しますか？</p>
              <div className="agenda-buttons">
                <button type="button" className="btn-secondary" onClick={close}>
                  キャンセル
                </button>
                <button
                  type="button"
                  className="btn-primary agenda-confirm"
                  onClick={() =>
                    void run({ ...version, action: "delete", status }, "確認事項を削除しました")
                  }
                >
                  削除する
                </button>
              </div>
            </>
          ) : (
            <>
              {status === "open" && (
                <>
                  <div className="agenda-action-title">
                    <Bell size={15} />
                    Conductor にリマインド
                  </div>
                  <p>期限を変更し、期限後の定期確認で通知します。</p>
                  <div className="agenda-buttons">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void remind("now")}
                    >
                      今すぐ
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => void remind(new Date(Date.now() + 3600000).toISOString())}
                    >
                      1時間後
                    </button>
                    {item.due_at && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() =>
                          void run({ ...version, action: "clear" }, "期限を解除しました")
                        }
                      >
                        期限を解除
                      </button>
                    )}
                  </div>
                  <form
                    className="agenda-schedule"
                    onSubmit={(event) => {
                      event.preventDefault();
                      schedule();
                    }}
                  >
                    <label>
                      日時指定（日本時間）
                      <input
                        type="datetime-local"
                        required
                        value={date}
                        onChange={(event) => {
                          setDate(event.target.value);
                          setError("");
                        }}
                      />
                    </label>
                    <button className="btn-primary" type="submit" disabled={!date}>
                      設定
                    </button>
                  </form>
                </>
              )}
              <button
                type="button"
                className="agenda-delete"
                onClick={() => {
                  setError("");
                  setMode("delete");
                }}
              >
                <Trash2 size={15} />
                削除
              </button>
            </>
          )}
          {error && (
            <div role="alert">
              {error}{" "}
              <button className="btn-secondary" type="button" onClick={reload}>
                再読み込み
              </button>
            </div>
          )}
        </fieldset>
      )}
    </>
  );
}
