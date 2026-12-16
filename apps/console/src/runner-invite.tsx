import { SLUG_RE } from "@quartetto/core/pure/ids";
import type { RunnerInvitation } from "@quartetto/core/pure/runner-setup";
import { Copy, Eye, EyeOff, Laptop, Plus } from "lucide-react";
import * as React from "react";
import { postJson } from "./console-actions.js";
import { copyWithToast } from "./context-menu.js";
import { EditorActions, EditorDialog } from "./editor-controls.js";

export function InstallCommand({ url }: { url: string }) {
  const command = `curl -fsS ${url}/install | sh`;
  return (
    <div className="pl-field">
      <span className="pl-label">端末のターミナルで実行</span>
      <div className="runner-copy">
        <code>{command}</code>
        <button
          type="button"
          className="icon-button"
          aria-label="コマンドをコピー"
          onClick={() => void copyWithToast(command)}
        >
          <Copy size={16} />
        </button>
      </div>
    </div>
  );
}

export function AddDevice({ now, hosts }: { now: Date; hosts: { id: string }[] }) {
  const [open, setOpen] = React.useState(false);
  const [host, setHost] = React.useState("");
  const [ticket, setTicket] = React.useState<RunnerInvitation | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [visible, setVisible] = React.useState(false);
  const [error, setError] = React.useState("");
  const trigger = React.useRef<HTMLButtonElement>(null);
  const input = React.useRef<HTMLInputElement>(null);
  const duplicate = hosts.some((h) => h.id === host);
  const valid = SLUG_RE.test(host) && !duplicate;
  const expired = ticket && Date.parse(ticket.expires_at) <= now.getTime();
  const start = () => {
    setTicket(null);
    setHost("");
    setVisible(false);
    setError("");
    setOpen(true);
  };
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError("");
    setVisible(false);
    try {
      const response = await postJson("/api/runners/invite", { host });
      setTicket(await response.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : "参加コードを発行できませんでした");
    } finally {
      setBusy(false);
    }
  };
  const done = ticket && duplicate;
  return (
    <>
      <button ref={trigger} type="button" className="btn-secondary" onClick={start}>
        <Plus size={16} />
        端末を追加
      </button>
      <EditorDialog
        open={open}
        busy={busy}
        trigger={trigger}
        input={input}
        onClose={() => setOpen(false)}
        className="runner-dialog"
        title={done ? "端末を登録しました" : ticket ? `${host} を接続` : "端末を追加"}
        description={
          done
            ? "ホストの詳細で、作業フォルダの確認結果を見られます。"
            : ticket
              ? "コマンドを実行し、参加コードとリポジトリの親フォルダを入力します。"
              : "AI に作業を任せる端末の名前を決めてください。"
        }
        icon={
          <span className="pl-tile">
            <Laptop size={23} />
          </span>
        }
      >
        {!ticket ? (
          <label className="pl-field">
            <span className="pl-label">端末名</span>
            <input
              ref={input}
              className="pl-input"
              aria-label="端末名"
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                setError("");
              }}
              placeholder="例　macbook"
              maxLength={63}
              autoCapitalize="none"
              spellCheck={false}
              readOnly={busy}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) void submit();
              }}
            />
            <span className="pl-hint">
              {duplicate
                ? "この名前は登録済みです"
                : "先頭は英小文字か数字。2文字目からはハイフンも使えます"}
            </span>
          </label>
        ) : done ? null : (
          <>
            <InstallCommand url={ticket.hub_url} />
            <div className="pl-field">
              <div className="pl-label-row">
                <span className="pl-label">参加コード</span>
                <span className="pl-hint">
                  {expired
                    ? "期限切れ"
                    : `${new Date(ticket.expires_at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })} まで · 1回限り`}
                </span>
              </div>
              {expired ? (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy}
                  onClick={() => void submit()}
                >
                  コードを再発行
                </button>
              ) : (
                <div className="runner-copy">
                  <code>{visible ? ticket.code : "•••• •••• •••• ••••"}</code>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={visible ? "参加コードを隠す" : "参加コードを表示"}
                    onClick={() => setVisible(!visible)}
                  >
                    {visible ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="参加コードをコピー"
                    onClick={() => void copyWithToast(ticket.code)}
                  >
                    <Copy size={16} />
                  </button>
                </div>
              )}
            </div>
            <div className="pl-sub">
              macOS または Linux（systemd、WSL 対応）で Node.js 22.16 以上と curl
              が必要です。参加コードは本人だけが使ってください。
            </div>
          </>
        )}
        {error && (
          <div className="pl-sub runner-error" role="alert">
            {error}
          </div>
        )}
        {ticket ? (
          <div className="pl-actions">
            <span className="spacer" />
            <button
              type="button"
              className="pl-save"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              閉じる
            </button>
          </div>
        ) : (
          <EditorActions
            onCancel={() => setOpen(false)}
            type="button"
            busy={busy}
            disabled={!valid}
            onClick={() => void submit()}
          >
            参加コードを発行
          </EditorActions>
        )}
      </EditorDialog>
    </>
  );
}
