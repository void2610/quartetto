import { type ConsoleSnapshot, routeHash } from "@quartetto/core/pure/console";
import {
  ChevronRight,
  CircleCheck,
  Cloud,
  Cpu,
  Layers,
  Monitor,
  Server,
  Settings2,
} from "lucide-react";
import { AgentAvatar } from "./agent-logo.js";
import type { AppProps } from "./app-props.js";
import { ListCard, ListEmpty, Page } from "./cards.js";
import { PrItem } from "./pull-requests.js";
import { agentPools, hostStateOf } from "./resource-status.js";
import { AgentUsage } from "./usage-meters.js";
import { reviewRows, reviewTasksWithoutPr, workGroups } from "./view.js";
import { WorkItem } from "./work-row.js";
import { WorkerQuestion } from "./worker-question.js";

const REVIEW_LIMIT = 6;
const STOPPED_LIMIT = 3;

function More({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href}>
      {children}
      <ChevronRight size={14} />
    </a>
  );
}

function Machines({ snapshot }: { snapshot: ConsoleSnapshot }) {
  const hosts = snapshot.hosts ?? [];
  return (
    <ListCard
      title="マシン"
      action={
        <a href="#/resources">
          <Settings2 size={14} />
          管理
        </a>
      }
    >
      {hosts.map((host) => {
        const state = hostStateOf(host);
        const Icon =
          host.connected === null ? Cloud : host.labels.includes("os:linux") ? Server : Monitor;
        const max = host.max_concurrency;
        return (
          <a
            className="ov-row"
            key={host.id}
            href={routeHash({ kind: "host", hostId: host.id })}
            data-host-row={host.id}
          >
            <Icon size={17} />
            <b>{host.name}</b>
            <span className="ov-host-state">
              <i style={{ background: state.color }} />
              {state.label}
            </span>
            {/* 枠の数だけ印を並べ、数字を読まなくても空きが分かるようにする */}
            {max !== null && max <= 8 ? (
              <span className="ov-slots" aria-hidden="true">
                {Array.from({ length: max }, (_, i) => (
                  <i key={`${host.id}-${i + 1}`} data-on={i < host.active} />
                ))}
              </span>
            ) : null}
            <span className="ov-num">
              {host.active}
              {max === null ? " 件" : ` / ${max}`}
            </span>
          </a>
        );
      })}
      {hosts.length ? null : (
        <div className="ov-empty">
          <Monitor size={24} />
          <b>マシンは未登録です</b>
          <a href="#/resources">
            Runner の接続を設定する
            <ChevronRight size={14} />
          </a>
        </div>
      )}
    </ListCard>
  );
}

function Agents({ snapshot, now }: { snapshot: ConsoleSnapshot; now: Date }) {
  const agents = snapshot.agents ?? [];
  return (
    <ListCard
      title="AI"
      action={
        <a href="#/resources">
          <Settings2 size={14} />
          管理
        </a>
      }
    >
      {agents.map((agent) => (
        <a
          key={agent.id}
          className="ov-row ov-agent"
          href={routeHash({ kind: "agent", agentId: agent.id })}
        >
          <AgentAvatar kind={agent.kind} name={agent.name} className="ov-device" size={16} />
          <b>
            {agent.name}
            {agent.is_primary ? <small>優先して使用</small> : null}
          </b>
          <span className="ov-num">
            {agent.enabled
              ? `稼働中 ${agent.active}${agent.max_concurrency === null ? "" : ` / ${agent.max_concurrency}`}`
              : "無効"}
          </span>
          {agentPools(agents, snapshot.providers ?? [], snapshot.pools, agent.id)
            .filter((pool) => pool.usage || pool.usage_failed_at)
            .map((pool) => (
              <AgentUsage key={pool.id} pool={pool} now={now} />
            ))}
        </a>
      ))}
      {agents.length ? null : (
        <div className="ov-empty">
          <Cpu size={24} />
          <b>AI は未登録です</b>
          <p>Runner に登録した AI がここに表示されます。</p>
        </div>
      )}
    </ListCard>
  );
}

/** ホーム。人が動くもの、動いている作業、受け取る結果の順に並べる */
export function Home({ app }: { app: AppProps }) {
  const { snapshot, now } = app;
  const groups = workGroups(snapshot);
  const moving = [...groups.running, ...groups.queued];
  const prs = reviewRows(snapshot);
  const waiting = reviewTasksWithoutPr(snapshot);
  const reviews = prs.length + waiting.length;
  const finished = snapshot.finished ?? [];
  const item = { snapshot, now };
  return (
    <Page name="home">
      <div className="ov-layout">
        <div className="ov-column">
          {groups.asking.length ? (
            <ListCard
              title="あなたの返事を待っています"
              count={groups.asking.length}
              tone="amber"
              data-group="asking"
            >
              {groups.asking.map(({ lease }) =>
                lease ? (
                  <WorkerQuestion
                    key={lease.id}
                    lease={lease}
                    snapshot={snapshot}
                    onSubmit={app.onSubmitInstruction}
                  />
                ) : null,
              )}
            </ListCard>
          ) : null}
          <ListCard
            title="実行中"
            count={groups.running.length}
            action={<More href="#/tasks">すべてのタスク</More>}
            data-group="running"
          >
            {moving.map((row) => (
              <WorkItem key={row.lease?.id ?? row.task?.id} row={row} {...item} />
            ))}
            {moving.length ? null : (
              <ListEmpty icon={<Layers size={16} />}>
                動いている作業はありません。Dot・Duet・Muse から依頼すると、ここに出ます。
              </ListEmpty>
            )}
          </ListCard>
          {groups.stopped.length ? (
            <ListCard
              title="止まっている作業"
              count={groups.stopped.length}
              action={
                groups.stopped.length > STOPPED_LIMIT ? (
                  <More href="#/tasks">すべて見る</More>
                ) : null
              }
              data-group="stopped"
            >
              {groups.stopped.slice(0, STOPPED_LIMIT).map((row) => (
                <WorkItem key={row.task?.id} row={row} {...item} grouped />
              ))}
            </ListCard>
          ) : null}
          <ListCard
            title="レビュー待ち"
            count={reviews}
            action={reviews ? <More href="#/reviews">すべて見る</More> : null}
            data-group="review"
          >
            {prs.slice(0, REVIEW_LIMIT).map(({ pr, status }) => (
              <PrItem key={pr.id} pr={pr} status={status} {...item} />
            ))}
            {waiting.slice(0, Math.max(0, REVIEW_LIMIT - prs.length)).map((row) => (
              <WorkItem key={row.task?.id} row={row} {...item} />
            ))}
            {reviews ? null : (
              <ListEmpty icon={<CircleCheck size={16} />}>レビュー待ちはありません</ListEmpty>
            )}
          </ListCard>
          <ListCard
            title="最近終わった作業"
            action={finished.length ? <More href="#/tasks?finished">すべて見る</More> : null}
            data-group="finished"
          >
            {finished.map((task) => (
              <WorkItem key={task.id} row={{ task }} {...item} grouped />
            ))}
            {finished.length ? null : <ListEmpty>終わった作業はまだありません</ListEmpty>}
          </ListCard>
        </div>
        <div className="ov-column">
          <Machines snapshot={snapshot} />
          <Agents {...item} />
        </div>
      </div>
    </Page>
  );
}
