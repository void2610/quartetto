// Console の画面 (CN-24)。Muse の Web 画面に倣った3列: 左サイドバー・中央の会話・右の作業パネル。
// 描画は React と shadcn/ui (CN-09)。判定と文言は core と view.ts の純粋関数を使う。
import {
  type ConsoleConversationItem,
  type ConsoleEventItem,
  type ConsoleExecutorDetail,
  type ConsoleRoute,
  type ConsoleSnapshot,
  type ConsoleTaskDetail,
  type ConsoleTaskItem,
  activeLeaseForTask,
  filterConsoleEvents,
  formatEventPayload,
  isTaskStalled,
  parseRoute,
  routeHash,
  taskStatusLabel,
  truncateLines,
  workerStatusLabel,
} from "@quartetto/core/pure/console";
import { Menu, PanelRight } from "lucide-react";
import * as React from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Badge } from "./components/ui/badge.js";
import { Button } from "./components/ui/button.js";
import { Card } from "./components/ui/card.js";
import { Input } from "./components/ui/input.js";
import { ScrollArea } from "./components/ui/scroll-area.js";
import { Sheet, SheetContent, SheetTitle } from "./components/ui/sheet.js";
import { Textarea } from "./components/ui/textarea.js";
import {
  type LocalSendState,
  buildViewModel,
  elapsedText,
  formatHm,
  formatJst,
  prUrl,
} from "./view.js";

/** 開いたときと発言が増えたときに最新の発言までスクロールする (CN-24) */
export function scrollToLatest(container: { scrollTop: number; scrollHeight: number }): void {
  container.scrollTop = container.scrollHeight;
}

export interface AppProps {
  snapshot: ConsoleSnapshot;
  now: Date;
  local?: LocalSendState;
  route?: ConsoleRoute | string;
  taskDetail?: ConsoleTaskDetail | null;
  executorDetail?: ConsoleExecutorDetail | null;
  sidebarOpen?: boolean;
  panelOpen?: boolean;
  onSidebarOpenChange?: (open: boolean) => void;
  onPanelOpenChange?: (open: boolean) => void;
}

function resolveRoute(route: AppProps["route"]): ConsoleRoute {
  return typeof route === "string" ? parseRoute(route) : (route ?? { kind: "conductor" });
}

/** CN-06 のボタン。CN-21: active な lease を持つタスクにだけ付ける */
function TaskButtons({ task, snapshot }: { task: ConsoleTaskItem; snapshot: ConsoleSnapshot }) {
  if (!activeLeaseForTask(task, snapshot.leases)) return null;
  return (
    <span className="actions">
      <Button type="button" variant="outline" size="sm" data-action="go" data-ref={task.id}>
        進めて
      </Button>
      <Button type="button" variant="outline" size="sm" data-action="stop" data-ref={task.id}>
        止めて
      </Button>
      <Button type="button" variant="outline" size="sm" data-action="retry" data-ref={task.id}>
        やり直して
      </Button>
    </span>
  );
}

/** CN-21: 判断待ちタスクのボタン。「済んだ」(go) と「返事を書く」(その場の入力欄から note) */
function WaitingTaskActions({ task }: { task: ConsoleTaskItem }) {
  return (
    <div>
      <p className="notes-full">{task.notes}</p>
      <span className="actions">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-action="go"
          data-ref={task.id}
          data-text="済んだ"
        >
          済んだ
        </Button>
      </span>
      <span className="reply-box">
        <Input
          type="text"
          data-task-note-input={task.id}
          placeholder="返事を書く"
          aria-label="返事を書く"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-action="task-note"
          data-ref={task.id}
        >
          返事を書く
        </Button>
      </span>
    </div>
  );
}

function MessageBubble({ item }: { item: ConsoleConversationItem }) {
  const status = item.picked_at ? `受け取り済み ${formatHm(item.picked_at)}` : "未読";
  const from = item.source === "chat" ? " アプリから" : "";
  const head = [item.action ?? "", item.ref ?? ""].filter((p) => p.length > 0).join(" ");
  return (
    <div className="bubble-row is-message flex justify-end px-3 py-1">
      <div className="bubble bubble-message max-w-[80%] rounded-2xl bg-primary px-3 py-2 text-primary-foreground">
        <p className="meta">
          {formatJst(item.created_at)} {status}
          {from}
          {head ? ` ・ ${head}` : ""}
        </p>
        <p className="reply-text">{item.text ?? ""}</p>
      </div>
    </div>
  );
}

/** GFM の表は枠だけ横スクロールにして画面からはみ出させない (CN-24) */
function MarkdownTable({ children }: { children?: React.ReactNode }) {
  return (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  );
}

/** Conductor の返事の Markdown (CN-09)。GFM (表・取り消し線・自動リンク) を描き、生の HTML は描かない */
function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ table: MarkdownTable }}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

function ReplyBubble({ item }: { item: ConsoleConversationItem }) {
  const full = item.text ?? "";
  const { text: head, truncated } = truncateLines(full, 20);
  return (
    <div className="bubble-row is-reply flex justify-start px-3 py-1">
      <div className="bubble bubble-reply max-w-[85%] rounded-2xl px-3 py-2">
        <p className="meta">Conductor {formatJst(item.created_at)}</p>
        <Markdown>{head}</Markdown>
        {truncated ? (
          <details>
            <summary>全文を見る</summary>
            <Markdown>{full}</Markdown>
          </details>
        ) : null}
      </div>
    </div>
  );
}

function Conversation({
  snapshot,
  local,
  waitingCount,
}: {
  snapshot: ConsoleSnapshot;
  local?: LocalSendState;
  waitingCount: number;
}) {
  const vm = buildViewModel(snapshot, new Date());
  const items = [...vm.conversation, ...(local?.items ?? [])].slice(-50);
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const count = items.length;
  // CN-24: 開いたときと発言が増えたときに最新の発言までスクロールする
  // biome-ignore lint/correctness/useExhaustiveDependencies: スクロールは発言の件数が変わったときだけ行う
  React.useEffect(() => {
    if (viewportRef.current) scrollToLatest(viewportRef.current);
  }, [count]);
  return (
    <section className="chat">
      {waitingCount > 0 ? (
        <Button type="button" variant="ghost" size="sm" className="waiting-strip" data-open-panel>
          判断待ち {waitingCount} 件
        </Button>
      ) : null}
      <ScrollArea className="chat-list" data-chat-list viewportRef={viewportRef}>
        {items.length === 0 ? <p className="empty px-3">会話はまだありません</p> : null}
        {items.map((item) =>
          item.kind === "reply" ? (
            <ReplyBubble key={item.id} item={item} />
          ) : (
            <MessageBubble key={item.id} item={item} />
          ),
        )}
        {local?.error ? <p className="send-error px-3">送信に失敗しました：{local.error}</p> : null}
      </ScrollArea>
      <div className="composer border-t bg-background p-3">
        <Textarea className="flex-1" data-note-text rows={2} placeholder="Conductor への一言" />
        <Button type="button" data-send-note>
          送信
        </Button>
      </div>
    </section>
  );
}

function EventList({ events }: { events: ConsoleEventItem[] }) {
  const filtered = filterConsoleEvents(events);
  if (filtered.length === 0) return <p className="empty">出来事はありません</p>;
  return (
    <div>
      {filtered.map((ev) => {
        const short = formatEventPayload(ev.payload);
        const full = JSON.stringify(ev.payload);
        return (
          <div className="event" key={ev.seq}>
            <p>
              {formatJst(ev.created_at)} {ev.type} {short}
            </p>
            {full !== short ? (
              <details>
                <summary>全文を見る</summary>
                <p className="event-full">{full}</p>
              </details>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function TaskCard({
  snapshot,
  task,
  now,
}: { snapshot: ConsoleSnapshot; task: ConsoleTaskItem; now: Date }) {
  const stalled = isTaskStalled(task, snapshot.leases, now);
  const lease = snapshot.leases.find((l) => l.task_id === task.id);
  const meta = lease
    ? `実行先: ${lease.executor_id}${lease.latest_worker_status ? ` / Worker: ${workerStatusLabel(lease.latest_worker_status)}` : ""} ・ `
    : "";
  return (
    <Card className={`task p-3${stalled ? " is-stalled" : ""}`}>
      <p>
        <a className="underline" href={routeHash({ kind: "task", taskId: task.id })}>
          {task.title}
        </a>{" "}
        ({taskStatusLabel(task.status)})
        {stalled ? <span className="stalled"> 止まっている</span> : null}
      </p>
      <p className="meta">
        {meta}最終更新 {elapsedText(task.updated_at, now)} ({formatJst(task.updated_at)})
      </p>
      <TaskButtons task={task} snapshot={snapshot} />
    </Card>
  );
}

function ProjectView({
  snapshot,
  now,
  projectId,
}: { snapshot: ConsoleSnapshot; now: Date; projectId: string | null }) {
  const project =
    projectId === null ? null : (snapshot.projects ?? []).find((p) => p.id === projectId);
  const name = projectId === null ? "プロジェクト無し" : (project?.name ?? projectId);
  const tasks = snapshot.tasks.filter(
    (t) => t.project_id === projectId && t.status !== "done" && t.status !== "cancelled",
  );
  return (
    <section className="p-3">
      <h2 className="text-sm font-bold">{name}</h2>
      {tasks.length === 0 ? <p className="empty">タスクはありません</p> : null}
      {tasks.map((task) => (
        <TaskCard key={task.id} snapshot={snapshot} task={task} now={now} />
      ))}
    </section>
  );
}

export function TaskDetailView({ detail }: { detail: ConsoleTaskDetail }) {
  const { task } = detail;
  return (
    <section className="p-3">
      <h2 className="text-sm font-bold">{task.title}</h2>
      <p className="meta">
        状態: {taskStatusLabel(task.status)} ・ 最終更新 {formatJst(task.updated_at)}
      </p>
      <p className="notes-full">{task.notes}</p>
      <h3 className="text-sm font-bold">lease と実行先</h3>
      {detail.leases.length === 0 ? <p className="empty">lease はありません</p> : null}
      {detail.leases.map((lease) => (
        <Card className="lease p-3" key={lease.id}>
          <p>
            {lease.id} ・ 実行先: {lease.executor_id}
            {lease.latest_worker_status
              ? ` ・ Worker: ${workerStatusLabel(lease.latest_worker_status)}`
              : ""}
          </p>
        </Card>
      ))}
      <h3 className="text-sm font-bold">artifact</h3>
      {detail.artifacts.length === 0 ? <p className="empty">artifact はありません</p> : null}
      {detail.artifacts.map((a) => (
        <Card className="artifact p-3" key={a.id}>
          <p>
            {a.kind} {a.ref}
            {a.state ? ` (${a.state})` : ""}
          </p>
        </Card>
      ))}
      <h3 className="text-sm font-bold">直近のイベント</h3>
      <EventList events={detail.events} />
    </section>
  );
}

function connectionText(executor: ConsoleSnapshot["executors"][number]): string {
  if (!executor.ssh_host) return "";
  return executor.agent_connected ? "接続中" : "切断";
}

function ResourcesView({ snapshot }: { snapshot: ConsoleSnapshot }) {
  return (
    <section className="p-3">
      <h2 className="text-sm font-bold">リソース</h2>
      <h3 className="text-sm font-bold">実行先</h3>
      {(snapshot.executors ?? []).length === 0 ? <p className="empty">実行先はありません</p> : null}
      {(snapshot.executors ?? []).map((executor) => {
        const conn = connectionText(executor);
        const activeLeases = snapshot.leases.filter(
          (l) => l.executor_id === executor.id && l.status === "active",
        );
        const leaseText =
          activeLeases.length > 0
            ? activeLeases
                .map((l) => `${l.id}${l.task_id ? ` (タスク ${l.task_id})` : ""}`)
                .join("、")
            : "なし";
        return (
          <Card className="executor p-3" key={executor.id}>
            <p>
              <a
                className="underline"
                href={routeHash({ kind: "resource", executorId: executor.id })}
              >
                {executor.name}
              </a>{" "}
              ({executor.kind}){conn ? ` ・ ${conn}` : ""}
            </p>
            <p className="meta">
              active な lease: {leaseText} ・ 上限: {executor.max_concurrency ?? "なし"} ・{" "}
              {executor.enabled ? "有効" : "無効"}
            </p>
          </Card>
        );
      })}
      <h3 className="text-sm font-bold">pool</h3>
      {(snapshot.pools ?? []).length === 0 ? <p className="empty">pool はありません</p> : null}
      {(snapshot.pools ?? []).map((pool) => (
        <Card className="pool p-3" key={pool.id}>
          <p>{pool.id}</p>
          <p className="meta">
            上限: {pool.capacity ?? "なし"} ・ 使用数: {pool.active} ・{" "}
            {pool.paused_until
              ? `一時停止中（${formatJst(pool.paused_until)} まで）`
              : "一時停止なし"}
          </p>
        </Card>
      ))}
    </section>
  );
}

export function ExecutorDetailView({ detail }: { detail: ConsoleExecutorDetail }) {
  const { executor } = detail;
  const conn = connectionText(executor);
  return (
    <section className="p-3">
      <h2 className="text-sm font-bold">{executor.name}</h2>
      <p className="meta">
        種類: {executor.kind}
        {conn ? ` ・ つながり: ${conn}` : ""} ・ 上限: {executor.max_concurrency ?? "なし"} ・{" "}
        {executor.enabled ? "有効" : "無効"}
      </p>
      <h3 className="text-sm font-bold">active な lease</h3>
      {detail.leases.length === 0 ? <p className="empty">active な lease はありません</p> : null}
      {detail.leases.map((lease) => (
        <Card className="lease p-3" key={lease.id}>
          <p>
            {lease.id}
            {lease.task_id ? ` ・ タスク ${lease.task_id}` : ""}
          </p>
        </Card>
      ))}
      <h3 className="text-sm font-bold">直近の出来事</h3>
      <EventList events={detail.events} />
    </section>
  );
}

/** 右の作業パネルの中身 (CN-24 (4))。様子・active な lease ごとのタスク・判断待ち (CN-21 のボタンつき) */
function RightPanelContent({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const vm = buildViewModel(snapshot, now);
  return (
    <div>
      <section>
        <h3 className="text-sm font-bold">Conductor の様子</h3>
        {vm.conductorText ? (
          <p className={vm.conductorStale ? "conductor conductor-stale" : "conductor"}>
            {vm.conductorText}
          </p>
        ) : (
          <p className="empty">様子はまだありません</p>
        )}
      </section>
      <section>
        <h3 className="text-sm font-bold">稼働中</h3>
        {snapshot.leases.length === 0 ? <p className="empty">稼働中の lease はありません</p> : null}
        {snapshot.leases.map((lease) => {
          const task = snapshot.tasks.find((t) => t.id === lease.task_id);
          return (
            <Card className="lease p-3" key={lease.id}>
              <p>{task ? task.title : (lease.task_id ?? lease.id)}</p>
              <p className="meta">
                実行先: {lease.executor_id}
                {lease.latest_worker_status
                  ? ` ・ Worker: ${workerStatusLabel(lease.latest_worker_status)}`
                  : ""}
              </p>
              {task ? <TaskButtons task={task} snapshot={snapshot} /> : null}
            </Card>
          );
        })}
      </section>
      <section>
        <h3 className="text-sm font-bold">判断待ち</h3>
        {vm.questions.length === 0 &&
        vm.approvedPrs.length === 0 &&
        vm.waitingTasks.length === 0 ? (
          <p className="empty">判断待ちはありません</p>
        ) : null}
        {vm.questions.map((q) => (
          <Card className="question p-3" key={q.id}>
            <p>{q.content}</p>
            {q.options.length > 0 ? (
              q.options.map((opt) => (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  key={opt}
                  data-action="answer"
                  data-ref={q.id}
                  data-text={opt}
                >
                  {opt}
                </Button>
              ))
            ) : (
              <span>
                <Input
                  type="text"
                  data-answer-input={q.id}
                  placeholder="回答を入力"
                  aria-label="回答を入力"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-action="answer-input"
                  data-ref={q.id}
                >
                  送る
                </Button>
              </span>
            )}
          </Card>
        ))}
        {vm.approvedPrs.map((pr) => {
          const url = prUrl(pr.ref);
          return (
            <Card className="pr p-3" key={pr.id}>
              PR {pr.ref} はマージ可です
              {url ? (
                <a className="underline" href={url}>
                  {" "}
                  GitHub
                </a>
              ) : null}
            </Card>
          );
        })}
        {vm.waitingTasks.map((task) => (
          <Card className="waiting p-3" key={task.id}>
            <p>タスク「{task.title}」が人間の判断を待っています</p>
            <WaitingTaskActions task={task} />
          </Card>
        ))}
      </section>
    </div>
  );
}

/** サイドバーの中身 (CN-23)。最上部に Conductor、その下にプロジェクトとリソース */
function SidebarContent({
  snapshot,
  now,
  route,
}: { snapshot: ConsoleSnapshot; now: Date; route: ConsoleRoute }) {
  const vm = buildViewModel(snapshot, now);
  return (
    <div>
      {vm.conductorText ? (
        <p className={vm.conductorStale ? "conductor conductor-stale" : "conductor"}>
          {vm.conductorText}
        </p>
      ) : null}
      <nav className="flex flex-col gap-1">
        <a
          className={`nav-item rounded-xl px-2 py-1.5${route.kind === "conductor" ? " is-active font-bold" : ""}`}
          data-nav="conductor"
          href="#/conductor"
        >
          Conductor <Badge variant="outline">判断待ち {vm.counts.waiting}</Badge>
        </a>
        <p className="nav-label">プロジェクト</p>
        {vm.sidebarProjects.map((p) => {
          const active =
            (route.kind === "project" && route.projectId === p.id) ||
            (route.kind === "project-none" && p.id === null);
          return (
            <a
              key={p.href}
              className={`nav-item rounded-xl px-2 py-1.5${active ? " is-active font-bold" : ""}`}
              data-nav="project"
              href={p.href}
            >
              {p.name} <Badge variant="outline">タスク {p.taskCount}</Badge>{" "}
              <Badge variant="outline">止まっている {p.stalledCount}</Badge>
            </a>
          );
        })}
        <a
          className={`nav-item rounded-xl px-2 py-1.5${route.kind === "resources" || route.kind === "resource" ? " is-active font-bold" : ""}`}
          data-nav="resources"
          href="#/resources"
        >
          リソース
        </a>
      </nav>
    </div>
  );
}

/** 画面全体 (CN-24)。帯は最上部に1本だけ、題名の見出しは置かない */
export function AppView(props: AppProps) {
  const { snapshot, now } = props;
  const vm = buildViewModel(snapshot, now);
  const route = resolveRoute(props.route);
  return (
    <div className="app-shell bg-background text-foreground">
      <header className="band bg-secondary px-3 py-2">
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="hamburger"
          data-hamburger
          aria-label="メニュー"
        >
          <Menu />
        </Button>
        <span className="band-counts whitespace-nowrap text-xs sm:text-sm">
          判断待ち {vm.counts.waiting} ・ 稼働中 {vm.counts.running} ・ 止まっている{" "}
          {vm.counts.stalled}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="panel-toggle"
          data-panel-toggle
        >
          <PanelRight /> <span className="panel-toggle-label">作業パネル</span>
        </Button>
      </header>
      <div className="columns">
        <aside className="sidebar border-r bg-secondary/50 p-3" data-sidebar>
          <SidebarContent snapshot={snapshot} now={now} route={route} />
        </aside>
        <Sheet open={props.sidebarOpen ?? false} onOpenChange={props.onSidebarOpenChange}>
          <SheetContent side="left" className="sidebar-sheet overflow-y-auto">
            <SheetTitle>メニュー</SheetTitle>
            <SidebarContent snapshot={snapshot} now={now} route={route} />
          </SheetContent>
        </Sheet>
        <main className="center">
          {route.kind === "conductor" ? (
            <Conversation
              snapshot={snapshot}
              local={props.local}
              waitingCount={vm.counts.waiting}
            />
          ) : route.kind === "project" ? (
            <ProjectView snapshot={snapshot} now={now} projectId={route.projectId} />
          ) : route.kind === "project-none" ? (
            <ProjectView snapshot={snapshot} now={now} projectId={null} />
          ) : route.kind === "task" ? (
            props.taskDetail ? (
              <TaskDetailView detail={props.taskDetail} />
            ) : (
              (() => {
                const task = snapshot.tasks.find((t) => t.id === route.taskId);
                return task ? (
                  <TaskDetailView
                    detail={{
                      task,
                      leases: snapshot.leases.filter((l) => l.task_id === task.id),
                      artifacts: [],
                      events: snapshot.events.filter((e) => e.task_id === task.id),
                    }}
                  />
                ) : (
                  <section className="p-3">
                    <h2 className="text-sm font-bold">タスク</h2>
                    <p className="empty">タスクが見つかりません</p>
                  </section>
                );
              })()
            )
          ) : route.kind === "resources" ? (
            <ResourcesView snapshot={snapshot} />
          ) : props.executorDetail ? (
            <ExecutorDetailView detail={props.executorDetail} />
          ) : (
            (() => {
              const executor = (snapshot.executors ?? []).find((e) => e.id === route.executorId);
              return executor ? (
                <ExecutorDetailView
                  detail={{
                    executor,
                    leases: snapshot.leases.filter((l) => l.executor_id === executor.id),
                    events: snapshot.events.filter((e) =>
                      snapshot.leases.some((l) => l.id === e.lease_id),
                    ),
                  }}
                />
              ) : (
                <section className="p-3">
                  <h2 className="text-sm font-bold">リソース</h2>
                  <p className="empty">実行先が見つかりません</p>
                </section>
              );
            })()
          )}
        </main>
        <aside className="right-panel border-l bg-secondary/50 p-3" data-panel>
          <RightPanelContent snapshot={snapshot} now={now} />
        </aside>
        <Sheet open={props.panelOpen ?? false} onOpenChange={props.onPanelOpenChange}>
          <SheetContent side="right" className="panel-sheet overflow-y-auto">
            <SheetTitle>作業パネル</SheetTitle>
            <RightPanelContent snapshot={snapshot} now={now} />
          </SheetContent>
        </Sheet>
      </div>
    </div>
  );
}
