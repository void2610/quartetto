import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import {
  type ConsoleAgentDetail,
  type ConsoleAgentItem,
  type ConsoleSnapshot,
  isConductorStale,
  routeHash,
} from "@quartetto/core/pure/console";
import { resolveAdapterKind, workerOperations } from "@quartetto/core/pure/worker-profile";
import { Server } from "lucide-react";
import { AgentAvatar } from "./agent-logo.js";
import { GuardRules } from "./guard-rules.js";
import {
  RdEmpty,
  RdKvRow,
  RdMonoChips,
  RdPlainChip,
  RdProjectChip,
  RdSection,
  RdTimeline,
  RdUnfitBundle,
  RdWorkList,
  leaseTaskTitle,
  missingFor,
} from "./resource-parts.js";
import { SettingsMenu, inPriorityOrder, useSettingsControls } from "./resource-settings.js";
import { displayedPoolId, poolStatusChip } from "./resource-status.js";
import { PoolUsageMeters } from "./usage-meters.js";

export function AgentDetailView({
  detail,
  snapshot,
  now,
}: { detail: ConsoleAgentDetail; snapshot: ConsoleSnapshot; now: Date }) {
  const allAgents = snapshot.agents ?? [];
  const controls = useSettingsControls(
    allAgents.some((a) => a.id === detail.agent.id) ? allAgents : [...allAgents, detail.agent],
    (id) => `/api/agents/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/agents/reorder", excludeFromOrder: (a) => a.kind === "conductor" },
  );
  const agent = (controls.view.find((a) => a.id === detail.agent.id) ??
    detail.agent) as ConsoleAgentItem;
  const hosts = inPriorityOrder(snapshot.hosts ?? []);
  const fitHosts = hosts.filter((h) => agent.fit_host_ids.includes(h.id));
  const unfitHosts = hosts.filter((h) => !agent.fit_host_ids.includes(h.id));
  const poolId = displayedPoolId(agent);
  const pool = (snapshot.pools ?? []).find((p) => p.id === poolId) ?? null;
  const poolWindows = (pool?.usage?.windows ?? []).filter(
    (w) => w.kind !== "extra_tokens" && w.kind !== "spend_limit",
  );
  const conductorRunning =
    snapshot.conductor !== null &&
    snapshot.conductor !== undefined &&
    !snapshot.conductor.stopped_by_human_at &&
    !isConductorStale(snapshot.conductor, now);
  const usesBrowser = agentDefinition(agent.kind)?.profile?.session === "muse";
  const controlHostId = usesBrowser
    ? typeof agent.config?.control_host === "string"
      ? agent.config.control_host
      : null
    : agent.kind === "conductor"
      ? (agent.fit_host_ids[0] ?? null)
      : null;
  const controlHost = hosts.find((h) => h.id === controlHostId) ?? null;
  const operations = workerOperations(
    resolveAdapterKind(agent.kind, agent.kind),
    agent.config ?? {},
  );
  const providerModels =
    agent.kind === "claude-api"
      ? (snapshot.providers ?? [])
          .filter((p) => p.enabled)
          .map((p) => `${p.name}: ${p.model ?? "タスク種別に応じて選択"}`)
          .join(" / ")
      : "";
  const model =
    providerModels ||
    operations?.model ||
    (operations?.model_source === "config" ? "CLI の既定" : "タスク種別に応じて選択");
  return (
    <div className="page-wrap">
      <div className="page-inner rd-inner">
        <div className="rd-head">
          <AgentAvatar
            kind={agent.kind}
            name={agent.name}
            className="res-avatar res-avatar-lg"
            size={24}
          />
          <div className="rd-head-main">
            <h2 className="rd-head-name">{agent.name}</h2>
            <div className="rd-head-chips">
              <RdPlainChip>{agentDefinition(agent.kind)?.label ?? agent.kind}</RdPlainChip>
              {agent.kind === "conductor" ? (
                conductorRunning ? (
                  <span className="chip chip-green">
                    <span className="dot" />
                    動作中
                  </span>
                ) : snapshot.conductor?.stopped_by_human_at ? (
                  <span className="chip chip-gray">
                    <span className="dot" />
                    終了中
                  </span>
                ) : (
                  <span className="chip chip-amber">
                    <span className="dot" />
                    停止中
                  </span>
                )
              ) : agent.enabled ? (
                <span className="chip chip-green">
                  <span className="dot" />
                  有効
                </span>
              ) : (
                <span className="chip chip-gray">
                  <span className="dot" />
                  無効
                </span>
              )}
              <span className="chip chip-blue">
                <span className="dot" />
                作業中 {agent.active} /{" "}
                {agent.max_concurrency === null ? "上限なし" : agent.max_concurrency}
              </span>
            </div>
          </div>
          {agent.kind === "conductor" ? null : (
            <SettingsMenu
              name={agent.name}
              enabled={agent.enabled}
              max={agent.max_concurrency}
              controls={controls.controlsFor(agent)}
              hideUnlimitedCount
            />
          )}
        </div>

        {pool ? (
          <section className="rd-card rd-pool" aria-label="枠">
            <div
              className={
                poolWindows.length > 0 ? "res-pool-head" : "res-pool-head rd-pool-head-flat"
              }
            >
              <span className="res-pool-name">{pool.description || pool.id}</span>
              {poolStatusChip(pool, now)}
            </div>
            {poolWindows.length > 0 && pool.usage ? (
              <PoolUsageMeters
                usage={{ ...pool.usage, windows: poolWindows }}
                now={now}
                paused={null}
              />
            ) : null}
          </section>
        ) : null}

        <RdSection title="対応ホスト">
          {fitHosts.length === 0 ? (
            <RdEmpty icon={<Server size={16} />}>対応ホストはありません</RdEmpty>
          ) : (
            fitHosts.map((host) => {
              const leases = detail.leases.filter((l) => l.host_id === host.id);
              return (
                <div key={host.id} className="rd-fit">
                  <div className="rd-row">
                    <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                      {host.name}
                    </a>
                    {host.connected === true ? (
                      <span className="chip chip-green">
                        <span className="dot" />
                        接続中
                      </span>
                    ) : host.connected === false ? (
                      <span className="chip chip-red">
                        <span className="dot" />
                        切断
                      </span>
                    ) : (
                      <span className="chip chip-gray">
                        <span className="dot" />
                        未接続
                      </span>
                    )}
                    <span className="rd-row-count">
                      {host.active} /{" "}
                      {host.max_concurrency === null ? "上限なし" : host.max_concurrency}
                    </span>
                  </div>
                  {leases.map((lease) => (
                    <div key={lease.id} className="rd-subrow">
                      {lease.task_id ? (
                        <a href={routeHash({ kind: "task", taskId: lease.task_id })}>
                          {leaseTaskTitle(snapshot, lease)}
                        </a>
                      ) : (
                        <span>{leaseTaskTitle(snapshot, lease)}</span>
                      )}
                      <RdProjectChip snapshot={snapshot} projectId={lease.project_id} />
                    </div>
                  ))}
                </div>
              );
            })
          )}
          {unfitHosts.length > 0 ? (
            <RdUnfitBundle label={`要件を満たさないホスト ${unfitHosts.length}`}>
              {unfitHosts.map((host) => (
                <div key={host.id} className="rd-row rd-row-unfit">
                  <a className="rd-row-name" href={routeHash({ kind: "host", hostId: host.id })}>
                    {host.name}
                  </a>
                  <RdMonoChips items={missingFor(agent, host)} />
                </div>
              ))}
            </RdUnfitBundle>
          ) : null}
        </RdSection>

        {agent.needs.length > 0 || agent.abilities.length > 0 ? (
          <RdSection title="条件">
            {agent.needs.length > 0 ? (
              <RdKvRow label="必須ラベル">
                <RdMonoChips items={agent.needs} />
              </RdKvRow>
            ) : null}
            {agent.abilities.length > 0 ? (
              <RdKvRow label="対応機能">
                <RdMonoChips items={agent.abilities} />
              </RdKvRow>
            ) : null}
          </RdSection>
        ) : null}

        <RdSection title="設定">
          {usesBrowser || agent.kind === "conductor" ? (
            <RdKvRow label={usesBrowser ? "ブラウザのホスト" : "稼働ホスト"}>
              {controlHost ? (
                <a
                  className="rd-kv-link"
                  href={routeHash({ kind: "host", hostId: controlHost.id })}
                >
                  {controlHost.name}
                </a>
              ) : (
                (controlHostId ?? "—")
              )}
            </RdKvRow>
          ) : (
            <RdKvRow label="モデル">{model}</RdKvRow>
          )}
        </RdSection>

        <RdWorkList snapshot={snapshot} leases={detail.leases} now={now} side="agent" />
        {agent.kind === "conductor" && (
          <RdSection title="操作の判定ルール">
            <GuardRules history={detail.guard_history} />
          </RdSection>
        )}
        <RdTimeline snapshot={snapshot} events={detail.events} now={now} side="agent" />
      </div>
    </div>
  );
}
