import {
  type ConsoleAgentItem,
  type ConsoleHostDetail,
  type ConsoleHostItem,
  type ConsoleSnapshot,
  routeHash,
} from "@quartetto/core/pure/console";
import { Cloud, Laptop, Server, Tag } from "lucide-react";
import { AgentAvatar } from "./agent-logo.js";
import {
  RdEmpty,
  RdKvRow,
  RdMonoChips,
  RdPlainChip,
  RdSection,
  RdTimeline,
  RdUnfitBundle,
  RdWorkList,
  missingFor,
} from "./resource-parts.js";
import { SettingsMenu, inPriorityOrder, useSettingsControls } from "./resource-settings.js";
import { RunnerSettings } from "./runner-settings.js";
import { relativeText } from "./view.js";
import { WorkloadRules } from "./workload.js";

export function HostDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleHostDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allHosts = snapshot.hosts ?? [];
  const controls = useSettingsControls(
    allHosts.some((h) => h.id === detail.host.id) ? allHosts : [...allHosts, detail.host],
    (id) => `/api/hosts/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/hosts/reorder" },
  );
  const host = (controls.view.find((h) => h.id === detail.host.id) ??
    detail.host) as ConsoleHostItem;
  const agents = inPriorityOrder(snapshot.agents ?? []);
  const fitAgents = agents.filter((a) => a.fit_host_ids.includes(host.id));
  const unfitAgents = agents.filter((a) => !a.fit_host_ids.includes(host.id));
  const labelGroups: { head: string; labels: string[] }[] = [];
  for (const head of ["os", "tool", "key", "reach"]) {
    const labels = (host.labels ?? []).filter((l) => l.split(":")[0] === head);
    if (labels.length > 0) labelGroups.push({ head, labels });
  }
  for (const label of host.labels ?? []) {
    const head = label.split(":")[0] as string;
    if (["os", "tool", "key", "reach"].includes(head)) continue;
    const group = labelGroups.find((g) => g.head === head);
    if (group) group.labels.push(label);
    else labelGroups.push({ head, labels: [label] });
  }
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <span className="res-avatar res-av-k res-avatar-lg" aria-hidden="true">
            {host.start === "container" ? <Cloud size={22} /> : <Laptop size={22} />}
          </span>
          <div className="rd-head-main">
            <h2 className="rd-head-name">{host.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{host.start === "container" ? "コンテナ" : "SSH リレー"}</RdPlainChip>
              {!host.enabled ? (
                <span className="chip chip-gray">
                  <span className="dot" />
                  無効
                </span>
              ) : host.connected === true ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  接続中
                </span>
              ) : host.connected === false ? (
                <span className="chip chip-red">
                  <span className="dot" />
                  切断
                </span>
              ) : null}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {detail.leases.length}
                {host.max_concurrency === null ? "" : ` / ${host.max_concurrency}`}
              </span>
            </div>
          </div>
          <SettingsMenu
            name={host.name}
            enabled={host.enabled}
            max={host.max_concurrency}
            controls={controls.controlsFor(host)}
            hideUnlimitedCount
          />
        </div>

        <div className="detail-grid">
          <div className="detail-left">
            <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="host" />
            {host.start === "relay" && (
              <RunnerSettings
                key={host.id}
                host={host}
                projects={snapshot.projects ?? []}
                now={now}
              />
            )}
            <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="host" />
          </div>
          <div className="detail-right">
            <RdSection title="設定">
              <RdKvRow label="同時実行数">
                {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
              </RdKvRow>
              <RdKvRow label="同一プロジェクトの同時実行を禁止">
                {host.one_lease_per_project ? "はい" : "いいえ"}
              </RdKvRow>
            </RdSection>
            <RdSection title="対応 AI">
              {fitAgents.length === 0 ? (
                <RdEmpty icon={<Server size={16} />}>対応 AIはありません</RdEmpty>
              ) : (
                fitAgents.map((agent) => {
                  const count = detail.leases.filter((l) => l.agent_id === agent.id).length;
                  return (
                    <div key={agent.id} className="rd-row">
                      <AgentAvatar
                        kind={agent.kind}
                        name={agent.name}
                        className="res-avatar"
                        size={20}
                      />
                      <a
                        className="rd-row-name"
                        href={routeHash({ kind: "agent", agentId: agent.id })}
                      >
                        {agent.name}
                      </a>
                      {count > 0 ? <span className="rd-row-count">作業中 {count}</span> : null}
                    </div>
                  );
                })
              )}
              {unfitAgents.length > 0 ? (
                <RdUnfitBundle label={`要件を満たさない AI ${unfitAgents.length}`}>
                  {unfitAgents.map((agent) => (
                    <div key={agent.id} className="rd-row rd-row-unfit">
                      <AgentAvatar
                        kind={agent.kind}
                        name={agent.name}
                        className="res-avatar"
                        size={20}
                      />
                      <a
                        className="rd-row-name"
                        href={routeHash({ kind: "agent", agentId: agent.id })}
                      >
                        {agent.name}
                      </a>
                      <RdMonoChips items={missingFor(agent, host)} />
                    </div>
                  ))}
                </RdUnfitBundle>
              ) : null}
            </RdSection>
            <RdSection
              title="ラベル"
              right={
                labelGroups.length > 0 && host.labels_reported_at ? (
                  <span className="rd-card-note">
                    報告 {relativeText(host.labels_reported_at, now)}
                  </span>
                ) : null
              }
            >
              {labelGroups.length === 0 ? (
                <RdEmpty icon={<Tag size={16} />}>マシンからの報告はまだありません</RdEmpty>
              ) : (
                labelGroups.map((group) => (
                  <RdKvRow key={group.head} label={group.head}>
                    <RdMonoChips items={group.labels} />
                  </RdKvRow>
                ))
              )}
            </RdSection>
            {host.config.platform === "darwin" && (
              <RdSection
                title="メモリの判定基準"
                right={<span className="rd-card-note">Worker 起動時</span>}
              >
                <WorkloadRules />
              </RdSection>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
