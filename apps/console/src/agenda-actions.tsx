import type {
  ConsoleAgendaChange,
  ConsoleAgendaListItem,
  ConsoleAgendaListStatus,
} from "@quartetto/core/pure/console";
import { Bell, BellOff, Trash2 } from "lucide-react";
import * as React from "react";
import { showToast } from "./context-menu.js";
import { RowMenu } from "./row-menu.js";
import { formatJst } from "./view-format.js";

function focusCancel(button: HTMLButtonElement | null) {
  button?.focus();
}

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
  const [open, setOpen] = React.useState(false);
  const [confirm, setConfirm] = React.useState(false);
  const afterExit = React.useRef<(() => void) | null>(null);
  const [date, setDate] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const version = { id: item.id, updated_at: item.updated_at };
  const close = () => setOpen(false);
  const afterClose = () => {
    afterExit.current?.();
    afterExit.current = null;
  };
  const closeAndReload = (message?: string) => {
    afterExit.current = () => {
      if (message) showToast(message);
      setDate("");
      reload();
    };
    close();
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
    closeAndReload(message);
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
    <RowMenu
      label={`${item.content.slice(0, 40)} の操作`}
      triggerClassName="agenda-more"
      open={open}
      busy={busy}
      onOpenChange={(next) => {
        if (next) {
          setConfirm(false);
          setError("");
        }
        setOpen(next);
      }}
      onClosed={afterClose}
    >
      <fieldset className="agenda-actions" disabled={busy} aria-label="確認事項の操作">
        {confirm ? (
          <div className="agenda-options agenda-confirmation">
            <div className="agenda-action-title">この確認事項を削除しますか？</div>
            <p className="agenda-subject">{item.content}</p>
            <div className="agenda-buttons">
              <button type="button" className="btn-secondary" onClick={close} ref={focusCancel}>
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
          </div>
        ) : (
          <>
            {status === "open" && (
              <div className="agenda-options">
                <div className="agenda-action-title">
                  <Bell size={15} />
                  Conductor にリマインド
                </div>
                <p>指定時刻を過ぎた後の定期確認で通知します。</p>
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
              </div>
            )}
            {status === "open" && <div className="ctx-sep" />}
            {status === "open" && item.due_at && (
              <button
                type="button"
                className="ctx-item"
                onClick={() => void run({ ...version, action: "clear" }, "期限を解除しました")}
              >
                <BellOff size={16} />
                期限を解除
              </button>
            )}
            <button
              type="button"
              className="ctx-item danger"
              onClick={() => {
                setError("");
                setConfirm(true);
              }}
            >
              <Trash2 size={16} />
              削除
            </button>
          </>
        )}
        {error && (
          <div role="alert">
            {error}{" "}
            <button className="btn-secondary" type="button" onClick={() => closeAndReload()}>
              再読み込み
            </button>
          </div>
        )}
      </fieldset>
    </RowMenu>
  );
}
