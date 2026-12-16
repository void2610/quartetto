import type { ConsoleAgentItem } from "@quartetto/core/pure/console";
import { ChevronDown, ChevronUp, Minus, Plus, Star } from "lucide-react";
import * as React from "react";
import { showToast, showUndoToast } from "./context-menu.js";
import { RowMenu } from "./row-menu.js";
import { apiFetch } from "./session.js";

/** リソース画面の「…」から変えられる設定 (有効／無効・同時実行数)。
 * 優先順位 (上から N 番目・上げる／下げる) も付く */
interface SettingsControls {
  primary?: { selected: boolean; pending: boolean; select: () => void };
  onToggle: () => void;
  onStep: (dir: -1 | 1) => void;
  order?: {
    /** 有効ものの中での位置 (1 始まり)。無効ものは null */
    position: number | null;
    canUp: boolean;
    canDown: boolean;
    onMove: (dir: -1 | 1) => void;
  };
}

const SETTINGS_MAX_CONCURRENCY = 99;

export function SettingsSwitch({
  label,
  checked,
  disabled,
  onToggle,
}: { label: string; checked: boolean; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="exec-sw"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="exec-track">
        <span className="exec-knob" />
      </span>
    </button>
  );
}

export function SettingsMenu({
  name,
  enabled,
  max,
  controls,
  hideUnlimitedCount,
  hideCount,
}: {
  name: string;
  enabled: boolean;
  max: number | null;
  controls: SettingsControls;
  /** 詳細画面では上限なしのとき数を出す項目自体を置かない (ResourceDetail.dc.html) */
  hideUnlimitedCount?: boolean;
  /** 提供先の「…」は使う／使わないと優先の順だけ (Resources.dc.html) */
  hideCount?: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const dis = !enabled;
  return (
    <RowMenu label={`${name} の設定`} open={open} onOpenChange={setOpen}>
      <div className="exec-menu-head">{name}</div>
      <div className="exec-mrw">
        <span className="exec-ml">有効</span>
        <SettingsSwitch
          label={`${name} を有効にする`}
          checked={enabled}
          onToggle={controls.onToggle}
        />
      </div>
      {controls.primary &&
        (controls.primary.selected ? (
          <div className="exec-mrw">
            <span className="exec-ml">プライマリ</span>
            <Star size={16} fill="currentColor" className="exec-primary-star" />
          </div>
        ) : (
          <button
            type="button"
            className="exec-mrw exec-primary"
            disabled={dis || controls.primary.pending}
            onClick={() => {
              controls.primary?.select();
              setOpen(false);
            }}
          >
            <span className="exec-ml">プライマリにする</span>
            <Star size={16} />
          </button>
        ))}
      {controls.order ? (
        <div className={dis ? "exec-mrw exec-mdis" : "exec-mrw"}>
          <span className="exec-ml">
            {controls.primary ? "セカンダリの優先順位" : "優先順位"}
            <span className="exec-ms">
              {controls.order.position === null ? "無効" : `上から ${controls.order.position} 番目`}
            </span>
          </span>
          <span className="exec-step">
            <button
              type="button"
              className="exec-rb"
              aria-label="優先順位を上げる"
              disabled={dis || !controls.order.canUp}
              onClick={() => controls.order?.onMove(-1)}
            >
              <ChevronUp size={18} />
            </button>
            <button
              type="button"
              className="exec-rb"
              aria-label="優先順位を下げる"
              disabled={dis || !controls.order.canDown}
              onClick={() => controls.order?.onMove(1)}
            >
              <ChevronDown size={18} />
            </button>
          </span>
        </div>
      ) : null}
      {hideCount || (hideUnlimitedCount && max === null) ? null : (
        <div className={dis ? "exec-mrw exec-mdis" : "exec-mrw"}>
          <span className="exec-ml">
            同時実行数
            <span className="exec-ms">{max === null ? "上限なし" : max}</span>
          </span>
          <span className="exec-step">
            <button
              type="button"
              className="exec-rb"
              aria-label="減らす"
              disabled={dis || max === null || max <= 1}
              onClick={() => controls.onStep(-1)}
            >
              <Minus size={18} />
            </button>
            <button
              type="button"
              className="exec-rb"
              aria-label="増やす"
              disabled={dis || max === null || max >= SETTINGS_MAX_CONCURRENCY}
              onClick={() => controls.onStep(1)}
            >
              <Plus size={18} />
            </button>
          </span>
        </div>
      )}
    </RowMenu>
  );
}

type SettingsItem = {
  id: string;
  name: string;
  enabled: boolean;
  max_concurrency: number | null;
  sort_order: number;
};

/** 優先順位 (sort_order、同点は id) に並べる */
export function inPriorityOrder<T extends { id: string; sort_order: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
}

/** エージェントとホストの有効／無効・同時実行数・優先順位の変更。
 * すぐ画面に出し、保存できなければ戻す。並びは sort_order の順。
 * reorderUrl を渡すと優先順位の行を出す。
 * excludeFromOrder のもの (Conductor) は位置の数え方と隣の選び方から外すが、
 * 保存する並び全体にはそのまま入れる */
export function useSettingsControls<T extends SettingsItem>(
  items: T[],
  urlFor: (id: string) => string,
  order?: { reorderUrl: string; excludeFromOrder?: (item: T) => boolean },
) {
  type Patch = { enabled?: boolean; max_concurrency?: number | null };
  const [overrides, setOverrides] = React.useState<Record<string, Patch>>({});
  const [localIds, setLocalIds] = React.useState<string[] | null>(null);
  const serverIds = inPriorityOrder(items).map((e) => e.id);
  const orderedIds =
    localIds !== null &&
    localIds.length === serverIds.length &&
    localIds.every((id) => serverIds.includes(id))
      ? localIds
      : serverIds;
  const byId = new Map(items.map((e) => [e.id, e] as const));
  const view = orderedIds.flatMap((id) => {
    const found = byId.get(id);
    return found ? [{ ...found, ...overrides[id] }] : [];
  });
  const viewRef = React.useRef(view);
  viewRef.current = view;
  const orderRef = React.useRef(orderedIds);
  orderRef.current = orderedIds;
  // Hub の値が追いついたら手元の上書きは外す
  React.useEffect(() => {
    setOverrides((cur) => {
      let changed = false;
      const next: Record<string, Patch> = {};
      for (const [id, patch] of Object.entries(cur)) {
        const server = items.find((e) => e.id === id);
        const stale =
          !server ||
          ((patch.enabled === undefined || patch.enabled === server.enabled) &&
            (patch.max_concurrency === undefined ||
              patch.max_concurrency === server.max_concurrency));
        if (stale) changed = true;
        else next[id] = patch;
      }
      return changed ? next : cur;
    });
    const ids = inPriorityOrder(items).map((e) => e.id);
    setLocalIds((cur) =>
      cur !== null && cur.length === ids.length && cur.every((id, i) => id === ids[i]) ? null : cur,
    );
  }, [items]);
  const changeSettings = async (id: string, patch: Patch, message: string | null) => {
    const current = viewRef.current.find((e) => e.id === id);
    if (!current) return;
    const prev: Patch = {};
    if (patch.enabled !== undefined) prev.enabled = current.enabled;
    if (patch.max_concurrency !== undefined) prev.max_concurrency = current.max_concurrency;
    setOverrides((cur) => ({ ...cur, [id]: { ...cur[id], ...patch } }));
    let ok = false;
    try {
      const res = await apiFetch(urlFor(id), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
          max_concurrency:
            patch.max_concurrency !== undefined ? patch.max_concurrency : current.max_concurrency,
        }),
      });
      if (res.ok) {
        const out = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        ok = out?.ok !== false;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      setOverrides((cur) => ({ ...cur, [id]: { ...cur[id], ...prev } }));
      showToast("設定を保存できませんでした", "error");
      return;
    }
    if (message) showUndoToast(message, () => void changeSettings(id, prev, null));
  };
  const applyOrder = async (next: string[], message: string | null) => {
    if (!order) return;
    const prev = orderRef.current;
    setLocalIds(next);
    let ok = false;
    try {
      const res = await apiFetch(order.reorderUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: next }),
      });
      if (res.ok) {
        const out = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        ok = out?.ok !== false;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      setLocalIds(prev);
      showToast("優先順位を保存できませんでした", "error");
      return;
    }
    if (message) showUndoToast(message, () => void applyOrder(prev, null));
  };
  const orderedIdsFor = () =>
    viewRef.current
      .filter((e) => e.enabled && !(order?.excludeFromOrder?.(e as T) ?? false))
      .map((e) => e.id);
  const controlsFor = (item: T): SettingsControls => ({
    ...(order
      ? {
          order: (() => {
            const ids = orderedIdsFor();
            const idx = ids.indexOf(item.id);
            return {
              position: idx >= 0 ? idx + 1 : null,
              canUp: idx > 0,
              canDown: idx >= 0 && idx < ids.length - 1,
              onMove: (dir: -1 | 1) => {
                const curIds = orderedIdsFor();
                const curIdx = curIds.indexOf(item.id);
                const neighbor = curIds[curIdx + dir];
                if (curIdx < 0 || neighbor === undefined) return;
                const next = [...orderRef.current];
                const a = next.indexOf(item.id);
                const b = next.indexOf(neighbor);
                next[a] = neighbor;
                next[b] = item.id;
                void applyOrder(next, `${item.name} を上から ${curIdx + dir + 1} 番目にしました`);
              },
            };
          })(),
        }
      : {}),
    onToggle: () =>
      void changeSettings(
        item.id,
        { enabled: !item.enabled },
        `${item.name} を${item.enabled ? "無効" : "有効"}にしました`,
      ),
    onStep: (dir) => {
      const cur = item.max_concurrency;
      if (cur === null) return;
      const to = Math.min(SETTINGS_MAX_CONCURRENCY, Math.max(1, cur + dir));
      if (to === cur) return;
      void changeSettings(
        item.id,
        { max_concurrency: to },
        `${item.name} の同時実行数を ${to} にしました`,
      );
    },
  });
  return { view, controlsFor };
}

const agentSettingsUrl = (id: string) => `/api/agents/${encodeURIComponent(id)}/settings`;

export function PrimaryBadge() {
  return <span className="chip chip-blue">プライマリ</span>;
}

export function useAgentSettings(agents: ConsoleAgentItem[]) {
  const saved = agents.find((a) => a.is_primary)?.id;
  const [selected, setSelected] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);
  const current = selected ?? saved;
  React.useEffect(() => {
    if (saved === selected) setSelected(null);
  }, [saved, selected]);
  const settings = useSettingsControls(agents, agentSettingsUrl, {
    reorderUrl: "/api/agents/reorder",
    excludeFromOrder: (a) => a.kind === "conductor" || a.id === current,
  });
  const select = async (agent: ConsoleAgentItem, undo: boolean) => {
    if (pending) return;
    const prev = agents.find((a) => a.id === current);
    setPending(true);
    try {
      const res = await apiFetch(agentSettingsUrl(agent.id), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ is_primary: true }),
      });
      if (!res.ok || !((await res.json()) as { ok?: boolean }).ok) throw new Error();
      setSelected(agent.id);
      const message = `${agent.name} をプライマリにしました`;
      if (!undo && prev?.enabled) showUndoToast(message, () => void select(prev, true));
      else showToast(message);
    } catch {
      showToast("プライマリを変更できませんでした", "error");
    } finally {
      setPending(false);
    }
  };
  const view = settings.view
    .map((a) => ({ ...a, is_primary: a.id === current }))
    .sort((a, b) => Number(b.is_primary) - Number(a.is_primary));
  const controlsFor = (agent: ConsoleAgentItem): SettingsControls => {
    const controls = settings.controlsFor(agent);
    if (agent.kind === "conductor") return controls;
    return {
      ...controls,
      order: agent.is_primary ? undefined : controls.order,
      primary: { selected: !!agent.is_primary, pending, select: () => void select(agent, false) },
    };
  };
  return { view, controlsFor };
}
