import type { ConsoleRoute, ConsoleSnapshot } from "@quartetto/core/pure/console";
import {
  mergeVisibleProjectOrder,
  moveVisibleProject,
  visibleProjectIds,
} from "@quartetto/core/pure/project-order";
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Eye,
  EyeOff,
  Inbox,
  MessageSquare,
  Package,
  Search,
  Server,
} from "lucide-react";
import * as React from "react";
import { hiddenProjectMessage, projectMenuItems } from "./action-menus.js";
import { type CtxMenuItem, CtxTarget, NavMoreButton, showUndoToast } from "./context-menu.js";
import { ProjectMark } from "./project-mark.js";
import { hostStateOf, workingLeaseCount } from "./resource-status.js";
import { apiFetch } from "./session.js";
import { SidebarClaudeUsage } from "./usage-meters.js";
import { buildViewModel } from "./view.js";

const HIDDEN_PROJECTS_OPEN_KEY = "qt-console:hidden-projects-open";

/** 「隠したプロジェクト」の束を開いているか (端末ごと。読めなければ閉じた形) */
function readHiddenProjectsOpen(): boolean {
  try {
    return window.localStorage.getItem(HIDDEN_PROJECTS_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeHiddenProjectsOpen(open: boolean): void {
  try {
    window.localStorage.setItem(HIDDEN_PROJECTS_OPEN_KEY, open ? "1" : "0");
  } catch {
    // 保存できない端末では、開き直すたびに閉じた形から始める
  }
}

export function SidebarContent({
  snapshot,
  now,
  route,
}: { snapshot: ConsoleSnapshot; now: Date; route: ConsoleRoute }) {
  const vm = buildViewModel(snapshot, now);
  const activeLeaseCount = workingLeaseCount(snapshot);
  const hosts = snapshot.hosts ?? [];
  // FIX-66: プロジェクトの並び替え。表示の順はまず Hub の sort_order (vm の順) で、
  // 並び替えた直後は保存の成否が分かるまで手元の順 (localIds) で出す。
  // 「プロジェクト無し」は常に対象外で末尾に置く
  const realProjects = vm.sidebarProjects.filter((p) => p.id !== null);
  const noneProject = vm.sidebarProjects.find((p) => p.id === null) ?? null;
  const serverIds = realProjects.map((p) => p.id as string);
  const [localIds, setLocalIds] = React.useState<string[] | null>(null);
  const [dragId, setDragId] = React.useState<string | null>(null);
  const [dropIndex, setDropIndex] = React.useState<number | null>(null);
  const [saveError, setSaveError] = React.useState(false);
  const orderedIds =
    localIds !== null &&
    localIds.length === serverIds.length &&
    localIds.every((id) => serverIds.includes(id))
      ? localIds
      : serverIds;
  const projectById = new Map(realProjects.map((p) => [p.id as string, p] as const));
  // 隠す・戻すは押したその場で手元に出し、Hub の値が追いつくまで手元の値を優先する
  const [hiddenLocal, setHiddenLocal] = React.useState<Record<string, boolean>>({});
  const serverHiddenKey = JSON.stringify(realProjects.map((p) => [p.id, p.hidden]));
  React.useEffect(() => {
    const server = new Map(JSON.parse(serverHiddenKey) as [string, boolean][]);
    setHiddenLocal((prev) => {
      const next = Object.fromEntries(
        Object.entries(prev).filter(([id, hidden]) => server.get(id) !== hidden),
      );
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [serverHiddenKey]);
  const isHidden = (id: string) => hiddenLocal[id] ?? projectById.get(id)?.hidden ?? false;
  const hiddenSet = new Set(orderedIds.filter(isHidden));
  const visibleIds = visibleProjectIds(orderedIds, hiddenSet);
  const orderedProjects = orderedIds.flatMap((id) => {
    const found = projectById.get(id);
    return found ? [found] : [];
  });
  const visibleProjects = orderedProjects.filter((p) => !hiddenSet.has(p.id as string));
  const hiddenProjects = orderedProjects.filter((p) => hiddenSet.has(p.id as string));
  const displayProjects = noneProject ? [...visibleProjects, noneProject] : visibleProjects;
  const [hiddenOpen, setHiddenOpen] = React.useState(readHiddenProjectsOpen);
  const applyOrder = (next: string[]) => {
    const prev = orderedIds;
    setLocalIds(next);
    setSaveError(false);
    void (async () => {
      try {
        const res = await apiFetch("/api/projects/reorder", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids: next }),
        });
        if (!res.ok) throw new Error("並びを保存できませんでした");
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (body?.ok === false) throw new Error("並びを保存できませんでした");
      } catch {
        // 保存できなければ元の順へ戻して知らせる
        setLocalIds(prev);
        setSaveError(true);
      }
    })();
  };
  // 上へ・下へと引きずりは見えている行どうしで動かし、Hub へは隠したものも含めた全件の並びを送る
  const moveProject = (id: string, dir: -1 | 1) => {
    const next = moveVisibleProject(orderedIds, hiddenSet, id, dir);
    if (next) applyOrder(next);
  };
  const commitDrop = () => {
    if (dragId === null || dropIndex === null) return;
    const from = visibleIds.indexOf(dragId);
    setDragId(null);
    setDropIndex(null);
    if (from < 0) return;
    const nextVisible = [...visibleIds];
    nextVisible.splice(from, 1);
    nextVisible.splice(dropIndex > from ? dropIndex - 1 : dropIndex, 0, dragId);
    const next = mergeVisibleProjectOrder(orderedIds, hiddenSet, nextVisible);
    if (next.some((v, i) => v !== orderedIds[i])) applyOrder(next);
  };
  const setProjectHidden = (id: string, hidden: boolean) => {
    setHiddenLocal((prev) => ({ ...prev, [id]: hidden }));
    setSaveError(false);
    void (async () => {
      try {
        const res = await apiFetch(`/api/projects/${encodeURIComponent(id)}/hidden`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ hidden }),
        });
        if (!res.ok) throw new Error("保存できませんでした");
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
        if (body?.ok === false) throw new Error("保存できませんでした");
      } catch {
        // 送れなければ手元の値を捨てて Hub の値へ戻し、並びと同じ1行で知らせる
        setHiddenLocal((prev) => {
          const { [id]: _dropped, ...rest } = prev;
          return rest;
        });
        setSaveError(true);
      }
    })();
  };
  const hideProject = (id: string, name: string) => {
    setProjectHidden(id, true);
    showUndoToast(hiddenProjectMessage(name), () => setProjectHidden(id, false));
  };
  const toggleHiddenOpen = () => {
    const next = !hiddenOpen;
    setHiddenOpen(next);
    writeHiddenProjectsOpen(next);
  };
  const dragFrom = dragId !== null ? visibleIds.indexOf(dragId) : -1;
  const showLineAt = (k: number) =>
    dragId !== null && dropIndex === k && k !== dragFrom && k !== dragFrom + 1;
  // CN-28: 入れ替わりの動きは 200ms。reduced-motion では動かさない
  const rowEls = React.useRef(new Map<string, HTMLElement>());
  const prevTops = React.useRef(new Map<string, number>());
  React.useLayoutEffect(() => {
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    for (const id of orderedIds) {
      const el = rowEls.current.get(id);
      if (!el) continue;
      const top = el.getBoundingClientRect().top;
      const prev = prevTops.current.get(id);
      if (!reduced && prev !== undefined && prev !== top && typeof el.animate === "function") {
        el.animate(
          [{ transform: `translateY(${prev - top}px)` }, { transform: "translateY(0px)" }],
          { duration: 200, easing: "ease" },
        );
      }
      prevTops.current.set(id, top);
    }
  }, [orderedIds]);
  return (
    <nav aria-label="メイン">
      <div className="brand">
        <div className="logo-mark" aria-hidden="true">
          <span />
          <span />
          <span />
          <span />
        </div>
        <span className="brand-name">Quartetto</span>
        <button
          type="button"
          className="icon-button"
          aria-label="検索"
          data-search-open
          style={{ width: 32, height: 32, color: "var(--muted)" }}
        >
          <Search size={18} />
        </button>
      </div>
      <a
        className={`nav-item${route.kind === "conductor" ? " is-active" : ""}`}
        data-nav="conductor"
        href="#/conductor"
        aria-current={route.kind === "conductor" ? "page" : undefined}
      >
        <MessageSquare size={18} />
        <span style={{ flex: 1 }}>Conductor</span>
        {vm.counts.waiting > 0 ? (
          <span className="count-badge" aria-label={`あなた待ち ${vm.counts.waiting} 件`}>
            {vm.counts.waiting}
          </span>
        ) : null}
      </a>
      <a
        className={`nav-item${route.kind === "artifacts" ? " is-active" : ""}`}
        data-nav="artifacts"
        href="#/artifacts"
        aria-current={route.kind === "artifacts" ? "page" : undefined}
      >
        <Package size={18} />
        <span style={{ flex: 1 }}>成果物</span>
      </a>
      <p className="nav-label">プロジェクト</p>
      {displayProjects.map((p) => {
        const active =
          (route.kind === "project" && route.projectId === p.id) ||
          (route.kind === "project-none" && p.id === null);
        const name = p.id === null ? "未分類" : p.name;
        const repo =
          p.id === null
            ? null
            : ((snapshot.projects ?? []).find((pr) => pr.id === p.id)?.repo ?? null);
        const items = projectMenuItems({ id: p.id, name, href: p.href, repo });
        // FIX-66: 先頭と末尾では出さない「上へ」「下へ」をメニューへ足す
        const orderIndex = p.id === null ? -1 : visibleIds.indexOf(p.id);
        if (p.id !== null && orderIndex >= 0) {
          const reorderItems: CtxMenuItem[] = [];
          if (orderIndex > 0) {
            reorderItems.push({
              label: "上へ",
              icon: <ArrowUp size={18} />,
              onSelect: () => moveProject(p.id as string, -1),
            });
          }
          if (orderIndex < visibleIds.length - 1) {
            reorderItems.push({
              label: "下へ",
              icon: <ArrowDown size={18} />,
              onSelect: () => moveProject(p.id as string, 1),
            });
          }
          if (reorderItems.length > 0) items.splice(1, 0, ...reorderItems);
          items.push({
            label: "一覧から隠す",
            icon: <EyeOff size={18} />,
            separatorBefore: true,
            onSelect: () => hideProject(p.id as string, name),
          });
        }
        return (
          <React.Fragment key={p.href}>
            {p.id !== null && showLineAt(orderIndex) ? (
              <div className="nav-drop-line" aria-hidden="true" />
            ) : null}
            <CtxTarget label="プロジェクトのメニュー" excerpt={name} items={items}>
              <a
                className={`nav-item thin${active ? " is-active" : ""}${dragId === p.id && p.id !== null ? " is-dragging" : ""}`}
                data-nav="project"
                data-project-row={p.id ?? undefined}
                href={p.href}
                draggable={p.id !== null}
                ref={(el) => {
                  if (el && p.id !== null) rowEls.current.set(p.id, el);
                }}
                onDragStart={(e) => {
                  if (p.id === null) return;
                  setDragId(p.id);
                  setDropIndex(null);
                  e.dataTransfer?.setData("text/plain", p.id);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropIndex(null);
                }}
                onDragOver={(e) => {
                  if (dragId === null || p.id === null || orderIndex < 0) return;
                  e.preventDefault();
                  const rect = e.currentTarget.getBoundingClientRect();
                  const after = e.clientY > rect.top + rect.height / 2;
                  setDropIndex(after ? orderIndex + 1 : orderIndex);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  commitDrop();
                }}
              >
                {p.id === null ? (
                  <span className="lead">
                    <Inbox size={18} />
                  </span>
                ) : (
                  <ProjectMark project={{ id: p.id, emoji: p.emoji }} />
                )}
                <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {name}
                </span>
                {p.taskCount > 0 ? <span className="count-num">{p.taskCount}</span> : null}
                <NavMoreButton items={items} label="プロジェクトのメニュー" />
              </a>
            </CtxTarget>
          </React.Fragment>
        );
      })}
      {showLineAt(visibleIds.length) ? <div className="nav-drop-line" aria-hidden="true" /> : null}
      {hiddenProjects.length > 0 ? (
        <button
          type="button"
          className="nav-item thin nav-hidden-toggle"
          aria-expanded={hiddenOpen}
          onClick={toggleHiddenOpen}
        >
          <span className="lead">
            <EyeOff size={18} />
          </span>
          <span style={{ flex: 1 }}>隠したプロジェクト {hiddenProjects.length}</span>
          {hiddenOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
      ) : null}
      {hiddenOpen
        ? hiddenProjects.map((p) => {
            const id = p.id as string;
            const active = route.kind === "project" && route.projectId === id;
            const repo = (snapshot.projects ?? []).find((pr) => pr.id === id)?.repo ?? null;
            const items = projectMenuItems({ id, name: p.name, href: p.href, repo });
            items.push({
              label: "一覧に戻す",
              icon: <Eye size={18} />,
              separatorBefore: true,
              onSelect: () => setProjectHidden(id, false),
            });
            return (
              <CtxTarget key={p.href} label="プロジェクトのメニュー" excerpt={p.name} items={items}>
                <a
                  className={`nav-item thin is-hidden-project${active ? " is-active" : ""}`}
                  data-nav="project"
                  data-project-row={id}
                  data-hidden-project="true"
                  href={p.href}
                >
                  <ProjectMark project={{ id, emoji: p.emoji }} />
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {p.name}
                  </span>
                  {p.taskCount > 0 ? <span className="count-num">{p.taskCount}</span> : null}
                  <NavMoreButton items={items} label="プロジェクトのメニュー" />
                </a>
              </CtxTarget>
            );
          })
        : null}
      {saveError ? <output className="nav-save-error">保存できませんでした</output> : null}
      <div style={{ height: 12 }} />
      <a
        className={`nav-item nav-item-resources${
          route.kind === "resources" ||
          route.kind === "resource" ||
          route.kind === "agent" ||
          route.kind === "host"
            ? " is-active"
            : ""
        }`}
        data-nav="resources"
        href="#/resources"
        style={{ fontWeight: 500 }}
      >
        <span className="nav-item-row">
          <Server size={18} />
          <span style={{ flex: 1 }}>リソース</span>
          {activeLeaseCount > 0 ? (
            <span style={{ fontSize: 12, fontWeight: 400, color: "var(--muted)" }}>
              {activeLeaseCount} 件作業中
            </span>
          ) : null}
        </span>
        <output
          className="exec-chips"
          aria-label={hosts.map((h) => `${h.name} ${hostStateOf(h).label}`).join("、")}
        >
          {hosts.map((host) => {
            const chipState = hostStateOf(host);
            return (
              <span
                key={host.id}
                className="exec-state-chip"
                data-host-chip={host.id}
                title={`${host.name}：${chipState.label}`}
              >
                <span
                  className="status-dot"
                  style={{ width: 6, height: 6, background: chipState.color }}
                />
                {host.name}
              </span>
            );
          })}
        </output>
      </a>
      <a
        className={`nav-item${route.kind === "memory" ? " is-active" : ""}`}
        data-nav="memory"
        href="#/memory"
        aria-current={route.kind === "memory" ? "page" : undefined}
      >
        <BookOpen size={18} strokeWidth={1.8} />
        <span style={{ flex: 1 }}>記憶</span>
        {(snapshot.memory_review_count ?? 0) > 0 ? (
          <span className="nav-memory-count">{snapshot.memory_review_count}</span>
        ) : null}
      </a>
      <a
        className={`nav-item${route.kind === "agenda" ? " is-active" : ""}`}
        data-nav="agenda"
        href="#/agenda"
        aria-current={route.kind === "agenda" ? "page" : undefined}
      >
        <ClipboardList size={18} strokeWidth={1.8} />
        <span style={{ flex: 1 }}>控え</span>
        {(snapshot.agenda_open_count ?? 0) > 0 ? (
          <span className="count-num">{snapshot.agenda_open_count}</span>
        ) : null}
      </a>
      <SidebarClaudeUsage snapshot={snapshot} now={now} />
    </nav>
  );
}
