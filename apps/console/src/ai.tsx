import { agentDefinition } from "@quartetto/core/pure/agent-catalog";
import { type ConsoleAgentItem, type ConsoleStatus, routeHash } from "@quartetto/core/pure/console";
import { AgentAvatar } from "./agent-logo.js";
import { relativeText } from "./format.js";
import { Bar, Card, Stepper } from "./parts.js";
import {
  SettingsMenu,
  SettingsSwitch,
  useAgentSettings,
  useSettingsControls,
} from "./resource-settings.js";
import { type QuotaCell, type QuotaRow, quotaRows } from "./status-view.js";

function AgentName({
  agent,
  problem = null,
}: { agent: ConsoleAgentItem; problem?: QuotaRow["problem"] }) {
  return (
    <span className="row-name">
      <AgentAvatar kind={agent.kind} name={agent.name} className="tile" size={20} />
      <span>
        {agent.name}
        {problem ? (
          <small data-tone={problem.tone}>{problem.text}</small>
        ) : agent.is_primary ? (
          <small>プライマリ</small>
        ) : null}
      </span>
    </span>
  );
}

function Quota({ label, cell }: { label: string; cell: QuotaCell | null }) {
  if (!cell)
    return (
      <span className="quota is-none">
        <span className="quota-label">{label}</span>—
      </span>
    );
  return (
    <span className="quota" data-tone={cell.tone}>
      <span className="quota-label">{label}</span>
      <span>
        <b>残り {cell.remaining}%</b> <small>{cell.note}</small>
      </span>
      <Bar percent={cell.remaining} tone={cell.tone} />
    </span>
  );
}

const COLUMNS = [
  ["fiveHour", "5 時間"],
  ["week", "7 日"],
  ["extra", "追加枠"],
] as const;

function QuotaLine({ row, providers }: { row: QuotaRow; providers: string }) {
  return (
    <div className="quota-row" data-agent={row.agent.id} data-off={!row.agent.enabled || undefined}>
      <AgentName agent={row.agent} problem={row.problem} />
      {row.metered ? (
        <span className="quota-metered">
          従量課金<small>{providers}</small>
        </span>
      ) : (
        COLUMNS.map(([key, label]) => <Quota key={key} label={label} cell={row[key]} />)
      )}
    </div>
  );
}

/** AI ごとの利用枠。割合とバーの長さは、使用量ではなく残量 */
export function QuotaCard({
  status,
  now,
  full = false,
}: { status: ConsoleStatus; now: Date; full?: boolean }) {
  // 概況では、使わない設定の AI と、残りの割合が無い契約を省く
  const rows = quotaRows(status, now).filter((r) => full || (r.agent.enabled && !r.metered));
  const measured = rows.flatMap((r) => (r.measuredAt ? [r.measuredAt] : [])).sort();
  const latest = measured.at(-1);
  const providers = [...status.providers]
    .filter((p) => p.enabled)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(providerName)
    .join("・");
  return (
    <Card
      title="AI の利用枠"
      note={full && latest ? `${relativeText(latest, now)}に取得` : null}
      right={full ? null : <a href={routeHash({ kind: "ai" })}>開く</a>}
    >
      {rows.length ? (
        <>
          <div className="quota-row is-head" aria-hidden="true">
            <span />
            {COLUMNS.map(([key, label]) => (
              <span key={key}>{label}</span>
            ))}
          </div>
          {rows.map((row) => (
            <QuotaLine key={row.agent.id} row={row} providers={providers} />
          ))}
        </>
      ) : (
        <p className="rd-empty">AI はまだ登録されていません</p>
      )}
    </Card>
  );
}

function howItRuns(agent: ConsoleAgentItem, status: ConsoleStatus): string {
  const def = agentDefinition(agent.kind);
  if (def?.profile?.session === "browser") {
    const host = status.machines.find((m) => m.id === agent.config?.control_host);
    return host ? `${host.name} のブラウザから操作` : "ブラウザから操作";
  }
  const cli = typeof agent.config?.cli_path === "string" ? agent.config.cli_path : null;
  const command = def?.command ?? cli?.split("/").pop() ?? agent.name;
  return `${command} で起動`;
}

/** AI を使うかどうかと、使い方 */
export function AgentSettings({ status, title }: { status: ConsoleStatus; title: string }) {
  const { view, controlsFor } = useAgentSettings(status.agents);
  return (
    <Card title={title}>
      <div className="setting-row is-ai is-head" aria-hidden="true">
        <span />
        <span>有効</span>
        <span>同時実行数</span>
        <span>実行方法</span>
        <span />
      </div>
      {view.map((agent) => {
        const controls = controlsFor(agent);
        return (
          <div className="setting-row is-ai" key={agent.id} data-agent={agent.id}>
            <AgentName agent={agent} />
            <SettingsSwitch
              label={`${agent.name} を有効にする`}
              checked={agent.enabled}
              onToggle={controls.onToggle}
            />
            <Stepper name={agent.name} value={agent.max_concurrency} onStep={controls.onStep} />
            <span className="setting-note">{howItRuns(agent, status)}</span>
            <SettingsMenu
              name={agent.name}
              enabled={agent.enabled}
              max={agent.max_concurrency}
              controls={controls}
              orderOnly
            />
          </div>
        );
      })}
    </Card>
  );
}

/** 登録名が「AI の名前（提供先）」なら、提供先だけを出す */
const providerName = ({ name }: { name: string }) => /（(.+)）$/u.exec(name)?.[1] ?? name;

/** Claude API の提供先。上から順に、使えるものを使う */
export function ProviderSettings({ status, now }: { status: ConsoleStatus; now: Date }) {
  const { view, controlsFor } = useSettingsControls(
    status.providers,
    (id) => `/api/providers/${encodeURIComponent(id)}/settings`,
    { reorderUrl: "/api/providers/reorder" },
  );
  if (!view.length) return null;
  return (
    <Card title="Claude API プロバイダ" note="上から順に使用">
      {view.map((provider) => (
        <div className="setting-row is-provider" key={provider.id} data-provider={provider.id}>
          <span className="row-name">{providerName(provider)}</span>
          <SettingsSwitch
            label={`${provider.name} を有効にする`}
            checked={provider.enabled}
            onToggle={controlsFor(provider).onToggle}
          />
          <span className="setting-note">
            {provider.last_used_at
              ? `最終使用: ${relativeText(provider.last_used_at, now)}`
              : "未使用"}
            {provider.key_host_count
              ? `・API キー設定済み: ${provider.key_host_count} 台`
              : "・API キーなし"}
          </span>
          <SettingsMenu
            name={provider.name}
            enabled={provider.enabled}
            max={null}
            controls={controlsFor(provider)}
            orderOnly
          />
        </div>
      ))}
    </Card>
  );
}

export function AiPage({ status, now }: { status: ConsoleStatus; now: Date }) {
  return (
    <div className="stack">
      <QuotaCard status={status} now={now} full />
      <AgentSettings status={status} title="実行設定" />
      <ProviderSettings status={status} now={now} />
    </div>
  );
}
