import {
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  taskStatusLabel,
} from "@quartetto/core/pure/console";
import { CornerDownLeft, MessageSquare, SearchX, Server } from "lucide-react";
import * as React from "react";
import { AgentAvatar } from "./agent-logo.js";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./components/ui/command.js";
import {
  Dialog,
  DialogContentPrimitive,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
} from "./components/ui/dialog.js";
import { ProjectMark } from "./project-mark.js";
import { kindLabel } from "./resource-status.js";
import { statusIcon, statusTone, taskLabel } from "./task-status.js";
import { includesQuery, matchSegments, projectDisplayName, projectsInOrder } from "./view.js";

/** 画面全体 (手本の形)。帯は置かない */

/** 検索で一致した部分を太字にする (Search.dc.html) */
function Highlight({ text, query }: { text: string; query: string }) {
  return (
    <>
      {matchSegments(text, query).map((segment, i) =>
        segment.hit ? (
          <strong key={`${i}-${segment.text}`} style={{ fontWeight: 600 }}>
            {segment.text}
          </strong>
        ) : (
          <React.Fragment key={`${i}-${segment.text}`}>{segment.text}</React.Fragment>
        ),
      )}
    </>
  );
}

function SearchStatusChip({ status }: { status: string }) {
  const tone = statusTone(status);
  const chipClass =
    tone === "blue"
      ? "chip-blue"
      : tone === "amber"
        ? "chip-amber"
        : tone === "violet"
          ? ""
          : tone === "green"
            ? "chip-green"
            : tone === "red"
              ? "chip-red"
              : "chip-gray";
  const style =
    tone === "violet" ? { background: "var(--violet-bg)", color: "var(--violet)" } : undefined;
  return (
    <span className={`chip chip-xs ${chipClass}`} style={style}>
      {taskStatusLabel(status)}
    </span>
  );
}

/** 検索のコマンドパレット (Search.dc.html)。⌘K・Ctrl+K・検索ボタンで開く */
export function SearchPalette({
  snapshot,
  open,
  onOpenChange,
  onSearchTasks,
}: {
  snapshot: ConsoleSnapshot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSearchTasks?: (q: string) => Promise<ConsoleTaskItem[]>;
}) {
  const [query, setQuery] = React.useState("");
  const [remote, setRemote] = React.useState<ConsoleTaskItem[] | null>(null);
  React.useEffect(() => {
    if (!open) {
      setQuery("");
      setRemote(null);
    }
  }, [open]);
  // タスクは入力から 150ms 待ってから Hub に探しに行く
  React.useEffect(() => {
    const q = query.trim();
    if (!open || !q || !onSearchTasks) {
      setRemote(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      onSearchTasks(q)
        .then((items) => {
          if (!cancelled) setRemote(items);
        })
        .catch(() => {
          if (!cancelled) setRemote(null);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, open, onSearchTasks]);
  const q = query.trim();
  const tasks = (
    q === ""
      ? snapshot.tasks.slice(0, 8)
      : (remote ??
        snapshot.tasks.filter((t) => includesQuery(t.title, q) || includesQuery(taskLabel(t), q)))
  ).slice(0, 20);
  const projects = projectsInOrder(snapshot.projects ?? []).filter(
    (p) => includesQuery(p.name, q) || includesQuery(projectDisplayName(p), q),
  );
  const executors = (snapshot.executors ?? []).filter(
    (e) => includesQuery(e.name, q) || includesQuery(kindLabel(e.kind), q),
  );
  const navItems = [
    { hash: "#/conductor", label: "Conductor との会話", icon: <MessageSquare size={16} /> },
    { hash: "#/resources", label: "すべての実行先", icon: <Server size={16} /> },
  ].filter((n) => includesQuery(n.label, q));
  const go = (hash: string) => {
    window.location.hash = hash;
    onOpenChange(false);
  };
  const projectName = (id: string | null) => {
    if (!id) return "未分類";
    const found = (snapshot.projects ?? []).find((p) => p.id === id);
    return found ? projectDisplayName(found) : id;
  };
  const projectOf = (id: string | null) =>
    id ? (snapshot.projects ?? []).find((p) => p.id === id) : undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="search-overlay" />
        <DialogContentPrimitive className="search-content" aria-label="検索">
          <DialogTitle className="sr-only">検索</DialogTitle>
          <Command shouldFilter={false} className="search-command" label="検索">
            <div className="search-input-row">
              <CommandInput
                placeholder="タスク・プロジェクト・実行先を探す"
                value={query}
                onValueChange={setQuery}
                autoFocus
              />
              <span className="esc-chip" aria-hidden="true">
                esc
              </span>
            </div>
            <CommandList className="search-list">
              <CommandEmpty className="search-empty">
                <SearchX size={20} aria-hidden="true" />
                見つかりません
              </CommandEmpty>
              {tasks.length > 0 ? (
                <CommandGroup heading="タスク" className="search-group">
                  {tasks.map((task) => (
                    <CommandItem
                      key={task.id}
                      value={`task:${task.id}`}
                      className="search-item"
                      onSelect={() => go(`#/tasks/${task.id}`)}
                    >
                      <span className={`status-circle tone-${statusTone(task.status)}`}>
                        {statusIcon(task.status)}
                      </span>
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={task.title} query={q} />
                        </span>
                        <span className="search-item-sub">
                          <ProjectMark
                            project={projectOf(task.project_id)}
                            seed={task.project_id ?? ""}
                          />
                          {projectName(task.project_id)} · {taskLabel(task)}
                        </span>
                      </span>
                      <SearchStatusChip status={task.status} />
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {projects.length > 0 ? (
                <CommandGroup heading="プロジェクト" className="search-group">
                  {projects.map((project) => {
                    const count = snapshot.tasks.filter((t) => t.project_id === project.id).length;
                    return (
                      <CommandItem
                        key={project.id}
                        value={`project:${project.id}`}
                        className="search-item"
                        onSelect={() => go(`#/projects/${project.id}`)}
                      >
                        <span className="search-avatar" aria-hidden="true">
                          <ProjectMark project={project} />
                        </span>
                        <span className="search-item-main">
                          <span className="search-item-title">
                            <Highlight text={projectDisplayName(project)} query={q} />
                          </span>
                          <span className="search-item-sub">
                            {count > 0 ? `${count} 件のタスク` : "タスクはありません"}
                          </span>
                        </span>
                        <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ) : null}
              {executors.length > 0 ? (
                <CommandGroup heading="実行先" className="search-group">
                  {executors.map((executor) => (
                    <CommandItem
                      key={executor.id}
                      value={`executor:${executor.id}`}
                      className="search-item"
                      onSelect={() => go(`#/resources/${executor.id}`)}
                    >
                      <AgentAvatar
                        kind={executor.kind}
                        name={executor.name}
                        className="search-avatar"
                        size={16}
                      />
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={executor.name} query={q} />
                        </span>
                        <span className="search-item-sub">
                          {kindLabel(executor.kind)} ·{" "}
                          {executor.agent_connected === null
                            ? "待機"
                            : executor.agent_connected
                              ? "接続中"
                              : "切断"}
                        </span>
                      </span>
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
              {navItems.length > 0 ? (
                <CommandGroup heading="移動" className="search-group">
                  {navItems.map((item) => (
                    <CommandItem
                      key={item.hash}
                      value={`nav:${item.hash}`}
                      className="search-item"
                      onSelect={() => go(item.hash)}
                    >
                      <span className="search-avatar" aria-hidden="true">
                        {item.icon}
                      </span>
                      <span className="search-item-main">
                        <span className="search-item-title">
                          <Highlight text={item.label} query={q} />
                        </span>
                      </span>
                      <CornerDownLeft size={16} className="enter-hint" aria-hidden="true" />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
            </CommandList>
            <div className="search-footer" aria-hidden="true">
              <span className="search-hint">
                <span className="kbd">↑↓</span>選ぶ
              </span>
              <span className="search-hint">
                <span className="kbd">Enter</span>開く
              </span>
              <span style={{ flex: 1 }} />
              <span className="search-hint">
                <span className="kbd">⌘K</span>開閉
              </span>
            </div>
          </Command>
        </DialogContentPrimitive>
      </DialogPortal>
    </Dialog>
  );
}
