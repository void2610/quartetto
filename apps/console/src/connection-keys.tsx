import {
  type ConnectionKeyInfo,
  type ConnectionRole,
  connectionKeyState,
} from "@quartetto/core/pure/connection";
import { Copy, KeyRound, RefreshCw } from "lucide-react";
import * as React from "react";
import { copyWithToast } from "./context-menu.js";
import { ResourceDisclosure } from "./resource-parts.js";
import { apiFetch } from "./session.js";
import { formatJst } from "./view.js";

const purposes: Record<ConnectionRole, string> = {
  request: "依頼の登録",
  runner: "Worker の実行",
  relay: "中継",
  hub: "Hub の操作",
};

function DeviceKey({ item, now }: { item: ConnectionKeyInfo; now: Date }) {
  const state = connectionKeyState(item, now.getTime());
  const tone = state === "有効" ? "green" : state === "招待中" ? "blue" : "gray";
  const date = item.revoked_at ?? item.redeemed_at ?? item.invitation_expires_at;
  const label = item.revoked_at ? "失効" : item.redeemed_at ? "登録" : "招待期限";
  const purpose = purposes[item.role];
  return (
    <div className="rd-row rd-key">
      <div className="rd-key-info">
        <span className="rd-row-name">{item.device}</span>
        <span className="rd-key-meta">
          <span>{purpose}</span>
          <time dateTime={date}>
            {label} {formatJst(date)}
          </time>
        </span>
      </div>
      <span className={`chip chip-${tone}`}>
        <span className="dot" />
        {state}
      </span>
      <button
        type="button"
        className="icon-button"
        title={`鍵 ID をコピー（${item.id}）`}
        aria-label={`${item.device}（${purpose}）の鍵 ID をコピー`}
        onClick={() => void copyWithToast(item.id)}
      >
        <Copy size={16} />
      </button>
    </div>
  );
}

function Keys({ open, now, retry }: { open: boolean; now: Date; retry: () => void }) {
  const [keys, setKeys] = React.useState<ConnectionKeyInfo[] | "error" | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    setKeys(null);
    async function load() {
      try {
        const response = await apiFetch("/api/connections", { signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error();
        if (!signal.aborted) setKeys(rows);
      } catch {
        if (!signal.aborted) setKeys("error");
      }
    }
    void load();
    return () => controller.abort();
  }, [open]);
  if (!keys) return <output className="rd-empty">読み込み中…</output>;
  if (keys === "error")
    return (
      <div className="rd-empty" role="alert">
        接続用の鍵を読み込めませんでした
        <button type="button" className="icon-button" onClick={retry} aria-label="再読み込み">
          <RefreshCw size={16} />
        </button>
      </div>
    );
  if (!keys.length) return <div className="rd-empty">端末ごとに発行した鍵はありません</div>;
  return keys.map((item) => <DeviceKey key={item.id} item={item} now={now} />);
}

export function ConnectionKeys({ now }: { now: Date }) {
  const [version, retry] = React.useReducer((v) => v + 1, 0);
  return (
    <section className="rd-card rd-keys" aria-label="接続用の鍵">
      <ResourceDisclosure label="接続用の鍵" icon={<KeyRound size={16} />}>
        {(open) => <Keys key={version} open={open} now={now} retry={retry} />}
      </ResourceDisclosure>
    </section>
  );
}
