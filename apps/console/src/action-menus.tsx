import {
  type ConsoleExecutorItem,
  type ConsoleSnapshot,
  type ConsoleTaskItem,
  activeLeaseForTask,
  askAboutText,
  routeHash,
  taskHumanAction,
  taskSummary,
} from "@quartetto/core/pure/console";
import {
  Activity,
  ArrowRight,
  Bot,
  Check,
  CircleHelp,
  CircleX,
  Code,
  Copy,
  Eye,
  GitBranch,
  Image as ImageIcon,
  Link as LinkIcon,
  MoreHorizontal,
  Pencil,
  Reply,
  RotateCcw,
  Square,
  Trash2,
} from "lucide-react";
import { type CtxMenuItem, copyWithToast, isCoarsePointer, useCtxMenu } from "./context-menu.js";
import { type LocalConversationItem, canInterruptLease } from "./view.js";

/** タスクを消した知らせの文。題名はプロジェクト名を除いて短くする (ProjectTasks.dc.html) */
export function deletedTaskMessage(title: string): string {
  const base = title.includes("：") ? title.split("：").slice(1).join("：") : title;
  const short = base.length > 11 ? `${base.slice(0, 11)}…` : base;
  return `「${short}」を消しました`;
}

/** プロジェクトを左の一覧から隠した知らせの文 (ProjectHide.dc.html) */
export function hiddenProjectMessage(name: string): string {
  const short = name.length > 16 ? `${name.slice(0, 16)}…` : name;
  return `「${short}」を一覧から隠しました`;
}

/** FIX-58: プロジェクトの「名前と目印を変える」画面を開く (AppView が受けて出す) */
export function openProjectLabelEditor(projectId: string): void {
  window.dispatchEvent(new CustomEvent<string>("qt-project-label", { detail: projectId }));
}

/** 発言のメニューの項目 (CN-27 (1)) */
export function messageMenuItems(item: LocalConversationItem): CtxMenuItem[] {
  const text = item.text ?? "";
  const items: CtxMenuItem[] = [
    {
      label: "コピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(text),
    },
  ];
  if (item.kind === "reply") {
    items.push({
      label: "Markdown でコピー",
      icon: <Code size={18} />,
      onSelect: () => copyWithToast(text),
    });
  }
  items.push({
    label: "引用して返信",
    icon: <Reply size={18} />,
    onSelect: () => {
      window.dispatchEvent(new CustomEvent<string>("qt-quote", { detail: text }));
    },
  });
  const attachment = (item.attachments ?? [])[0];
  if (attachment) {
    items.push({
      label: "画像を開く",
      icon: <ImageIcon size={18} />,
      onSelect: () => {
        // 同じタブで開くと会話と入力中の文が消えるため、新しいタブで開く
        window.open(`/api/attachments/${attachment.id}`, "_blank", "noopener");
      },
    });
  }
  items.push({
    label: "この発言へのリンク",
    icon: <LinkIcon size={18} />,
    separatorBefore: true,
    onSelect: () =>
      copyWithToast(
        `${window.location.origin}${window.location.pathname}#/conductor?message=${item.id}`,
      ),
  });
  return items;
}

/** 発言にマウスを載せたとき吹き出しの下に出る操作の列 (CN-27 (1)) */
export function MessageActions({ item }: { item: LocalConversationItem }) {
  const api = useCtxMenu();
  const items = messageMenuItems(item);
  return (
    <div className="msg-actions" role="toolbar" aria-label="発言の操作">
      <button
        type="button"
        className="msg-action-btn"
        aria-label="コピー"
        onClick={() => copyWithToast(item.text ?? "")}
      >
        <Copy size={16} />
      </button>
      <button
        type="button"
        className="msg-action-btn"
        aria-label="引用して返信"
        onClick={() =>
          window.dispatchEvent(new CustomEvent<string>("qt-quote", { detail: item.text ?? "" }))
        }
      >
        <Reply size={16} />
      </button>
      <button
        type="button"
        className="msg-action-btn"
        aria-label="その他"
        onClick={(e) => {
          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
          api.open({
            items,
            label: "発言のメニュー",
            excerpt: item.text ?? undefined,
            x: rect.left,
            y: rect.bottom,
            sheet: isCoarsePointer(),
          });
        }}
      >
        <MoreHorizontal size={16} />
      </button>
    </div>
  );
}

/** タスクのメニューの項目 (CN-27 (4)) */
export function taskMenuItems(
  snapshot: ConsoleSnapshot,
  task: ConsoleTaskItem,
  waiting: boolean,
  opts?: { onDelete?: () => void },
): CtxMenuItem[] {
  const href = routeHash({ kind: "task", taskId: task.id });
  const items: CtxMenuItem[] = [
    {
      label: "開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = href;
      },
    },
    {
      label: "題名をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(task.title),
    },
  ];
  const lease = activeLeaseForTask(task, snapshot.leases);
  const taskUrl =
    typeof lease?.external_ref?.task_url === "string" ? lease.external_ref.task_url : null;
  if (taskUrl) {
    items.push({
      label: "Muse で開く",
      icon: <Bot size={18} />,
      onSelect: () => {
        window.location.href = taskUrl;
      },
    });
  }
  // 現状確認は status を引くだけなので、active な lease があれば実行先を問わずに出す
  if (lease) {
    items.push({
      label: "現状確認",
      icon: <Activity size={18} />,
      separatorBefore: true,
      onSelect: () => {
        window.dispatchEvent(
          new CustomEvent("qt-menu-action", { detail: { action: "check", ref: task.id } }),
        );
      },
    });
  }
  // 止め方 (アダプターの interrupt) の無い実行先の lease には出さない
  if (lease && !waiting && canInterruptLease(lease, snapshot.executors)) {
    items.push({
      label: "止めて",
      icon: <Square size={18} />,
      onSelect: () => {
        window.dispatchEvent(
          new CustomEvent("qt-menu-action", { detail: { action: "stop", ref: task.id } }),
        );
      },
    });
  }
  if (!lease && task.status === "interrupted") {
    const send = (action: "retry" | "note", text?: string) => () => {
      window.dispatchEvent(
        new CustomEvent("qt-menu-action", { detail: { action, ref: task.id, text } }),
      );
    };
    items.push(
      {
        label: "やり直して",
        icon: <RotateCcw size={18} />,
        separatorBefore: true,
        onSelect: send("retry"),
      },
      // 取り消しは Conductor が行うので、頼む言葉として届ける
      {
        label: "取り消す",
        icon: <CircleX size={18} />,
        danger: true,
        onSelect: send("note", "取り消して"),
      },
    );
  }
  if (waiting) {
    items.push(
      {
        label: "詳しく聞く",
        icon: <CircleHelp size={18} />,
        separatorBefore: true,
        onSelect: () => {
          window.dispatchEvent(
            new CustomEvent("qt-menu-action", {
              detail: {
                action: "note",
                ref: task.id,
                text: askAboutText(
                  taskHumanAction(task.data) ?? taskSummary(task.data) ?? task.title,
                ),
              },
            }),
          );
        },
      },
      {
        label: "済んだ",
        icon: <Check size={18} />,
        onSelect: () => {
          window.dispatchEvent(
            new CustomEvent("qt-menu-action", {
              detail: { action: "go", ref: task.id, text: "済んだ" },
            }),
          );
        },
      },
      {
        label: "返事を書く",
        icon: <Reply size={18} />,
        onSelect: () => {
          window.dispatchEvent(new CustomEvent<string>("qt-task-reply", { detail: task.id }));
        },
      },
    );
  }
  // プロジェクト画面の行だけが渡す。終わった・取り消したタスクには出さない
  if (opts?.onDelete && task.status !== "done" && task.status !== "cancelled") {
    items.push({
      label: "タスクを消す",
      icon: <Trash2 size={18} />,
      danger: true,
      separatorBefore: true,
      onSelect: opts.onDelete,
    });
  }
  return items;
}

/** プロジェクトのメニューの項目 (CN-27 (2)) */
export function projectMenuItems(input: {
  id?: string | null;
  name: string;
  href: string;
  repo?: string | null;
}): CtxMenuItem[] {
  const items: CtxMenuItem[] = [];
  // FIX-58: 先頭に「名前と目印を変える」、その下に区切り線
  if (input.id) {
    items.push({
      label: "名前と目印を変える",
      icon: <Pencil size={18} />,
      onSelect: () => openProjectLabelEditor(input.id as string),
    });
  }
  if (input.repo) {
    items.push({
      label: "GitHub で開く",
      icon: <GitBranch size={18} />,
      onSelect: () => {
        window.location.href = `https://github.com/${input.repo}`;
      },
    });
  }
  items.push(
    {
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(input.name),
    },
    {
      label: "リンクをコピー",
      icon: <LinkIcon size={18} />,
      onSelect: () =>
        copyWithToast(`${window.location.origin}${window.location.pathname}${input.href}`),
    },
  );
  return items;
}

/** 実行先のメニューの項目 (CN-27 (3)) */
export function executorMenuItems(
  snapshot: ConsoleSnapshot,
  executor: ConsoleExecutorItem,
): CtxMenuItem[] {
  const items: CtxMenuItem[] = [
    {
      label: "詳細を開く",
      icon: <Eye size={18} />,
      onSelect: () => {
        window.location.hash = routeHash({ kind: "resource", executorId: executor.id });
      },
    },
    {
      label: "名前をコピー",
      icon: <Copy size={18} />,
      onSelect: () => copyWithToast(executor.name),
    },
  ];
  const active = snapshot.leases.find(
    (l) => l.executor_id === executor.id && l.status === "active" && l.task_id,
  );
  if (active?.task_id) {
    items.push({
      label: "作業中のタスクを開く",
      icon: <ArrowRight size={18} />,
      onSelect: () => {
        window.location.hash = routeHash({ kind: "task", taskId: active.task_id as string });
      },
    });
  }
  return items;
}
