import {
  type ConsoleMachine,
  type ConsoleProjectItem,
  type ConsoleStatus,
  routeHash,
} from "@quartetto/core/pure/console";
import {
  HEAVY_ORIGIN_LABELS,
  type HeavyOrigin,
  type HeavyProcessReport,
  type MachineReport,
  type MachineView,
  machineView,
} from "@quartetto/core/pure/machine";
import { RESERVED_MB, WORKLOADS } from "@quartetto/core/pure/workloads";
import { Cloud, Laptop, Server } from "lucide-react";
import {
  durationText,
  formatWhen,
  gbText,
  heavyName,
  projectDisplayName,
  projectOfFolder,
} from "./format.js";
import { Card, KeyValue, StatePill, Stepper } from "./parts.js";
import { ProjectMark } from "./project-mark.js";
import { SettingsSwitch, useSettingsControls } from "./resource-settings.js";
import { RunnerSettings } from "./runner-settings.js";
import { machineState, machinesOf } from "./status-view.js";

export const hostSettingsUrl = (id: string) => `/api/hosts/${encodeURIComponent(id)}/settings`;

export function MachineIcon({ machine }: { machine: ConsoleMachine }) {
  const Icon =
    machine.start === "container" ? Cloud : machine.labels.includes("os:macos") ? Laptop : Server;
  return (
    <span className="tile" aria-hidden="true">
      <Icon size={17} />
    </span>
  );
}

function osName({ labels, start }: ConsoleMachine): string {
  if (start === "container") return "作業ごとに作る環境";
  if (labels.includes("os:macos")) return "macOS";
  return labels.includes("os:windows") ? "Windows（WSL）" : "Linux";
}

/** 使っている枠。上限なしのマシンでは、使っている数だけを言葉で出す */
function Slots({ active, max }: { active: number; max: number | null }) {
  if (max === null) return <span>{active} 件 作業中</span>;
  return (
    <span className="slots" title={`${max} 枠のうち ${active} 枠を使用中`}>
      <span className="sr-only">
        {max} 枠のうち {active} 枠を使用中
      </span>
      {Array.from({ length: Math.max(max, active) }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 並びの位置だけが意味を持つ
        <i key={i} data-on={i < active} />
      ))}
    </span>
  );
}

/** いま使えるメモリの言い方。物理メモリを超えると、スワップに頼って動きが遅くなる */
function roomText(view: MachineView): string {
  return view.overflow_mb > 0
    ? `メモリが ${gbText(view.overflow_mb)} GB 足りません`
    : `メモリの残り ${gbText(view.free_mb)} GB`;
}

/** 箱がメモリ、中の荷物が動いている重いもの。物理メモリに収まらない分は、箱の下に赤い線で示す */
export function MemoryBox({
  report,
  projects,
  large = false,
}: { report: MachineReport; projects: ConsoleProjectItem[]; large?: boolean }) {
  const view = machineView(report);
  const scale = Math.max(report.memory.total_mb, view.demand_mb);
  const width = (mb: number) => `${(mb / scale) * 100}%`;
  const box = (
    <div className={large ? "box is-large" : "box"}>
      <div className="cargo" data-kind="os" style={{ width: width(view.other_mb) }}>
        <b>OS とアプリ</b>
        <span>{gbText(view.other_mb)} GB</span>
      </div>
      {report.heavy.map((p, i) => {
        const { kind, name } = heavyName(p.workload, p.folder, projectOfFolder(p.folder, projects));
        return (
          <div
            key={`${p.workload}:${p.folder}:${i}`}
            className="cargo"
            data-kind={p.origin}
            style={{ width: width(p.memory_mb) }}
            title={`${kind} ${name}（${HEAVY_ORIGIN_LABELS[p.origin]}）${gbText(p.memory_mb)} GB`}
          >
            <b>
              <span className="cargo-kind">{kind} </span>
              {name || kind}
            </b>
            <span>
              {HEAVY_ORIGIN_LABELS[p.origin]}・{gbText(p.memory_mb)} GB
            </span>
          </div>
        );
      })}
      {view.free_mb > 0 ? (
        <div className="cargo is-free" style={{ width: width(view.free_mb) }}>
          <b>空き</b>
          <span>{gbText(view.free_mb)} GB</span>
        </div>
      ) : null}
    </div>
  );
  if (view.overflow_mb <= 0) return box;
  return (
    <div className="box-over">
      {box}
      <span className="box-scale" title={`物理メモリは ${gbText(report.memory.total_mb)} GB`}>
        <i style={{ width: width(report.memory.total_mb) }} />
      </span>
    </div>
  );
}

/** 測れていないときに、箱の代わりに理由を出す */
function NoReport({ machine, now }: { machine: ConsoleMachine; now: Date }) {
  const { tone } = machineState(machine);
  const at = machine.runner?.checked_at;
  return (
    <p className="box is-empty">
      {tone === "bad" && at
        ? `今の状態を読めません。最後の応答は ${formatWhen(at, now)} です`
        : machine.start === "container"
          ? "作業ごとに環境を作るので、測るものがありません"
          : "まだ測っていません。この端末の Runner を更新すると表示されます"}
    </p>
  );
}

function MachineRow({
  machine,
  projects,
  now,
}: { machine: ConsoleMachine; projects: ConsoleProjectItem[]; now: Date }) {
  const { report } = machine;
  const view = report ? machineView(report) : null;
  const state = machineState(machine);
  return (
    <a
      className="machine-row"
      href={routeHash({ kind: "machines", hostId: machine.id })}
      data-machine={machine.id}
    >
      <span className="machine-line">
        <MachineIcon machine={machine} />
        <b>{machine.name}</b>
        <small>
          {osName(machine)}
          {report ? `・${gbText(report.memory.total_mb)} GB` : ""}
        </small>
        <span className="machine-facts">
          {state.tone !== "ok" ? <span data-tone={state.tone}>{state.label}</span> : null}
          {report && view ? (
            <>
              <span data-tone={view.memory}>{roomText(view)}</span>
              {report.swap && view.swap !== "ok" ? (
                <span>
                  スワップ <b data-tone={view.swap}>{gbText(report.swap.used_mb)} GB</b>
                </span>
              ) : null}
              <span>
                CPU <b data-tone={view.cpu}>{Math.round(view.load_ratio * 100)}%</b>
              </span>
              {report.disk ? (
                <span>
                  ディスク <b data-tone={view.disk}>空き {gbText(report.disk.free_mb)} GB</b>
                </span>
              ) : null}
            </>
          ) : null}
        </span>
        <Slots active={machine.active} max={machine.max_concurrency} />
      </span>
      {report ? (
        <MemoryBox report={report} projects={projects} />
      ) : (
        <NoReport machine={machine} now={now} />
      )}
    </a>
  );
}

export function MachinesCard({ status, now }: { status: ConsoleStatus; now: Date }) {
  const machines = machinesOf(status);
  return (
    <Card
      title="マシン"
      note="箱はメモリ、中身は動いている重いもの"
      right={<a href={routeHash({ kind: "machines" })}>開く</a>}
    >
      {machines.length ? (
        machines.map((m) => (
          <MachineRow key={m.id} machine={m} projects={status.projects} now={now} />
        ))
      ) : (
        <p className="rd-empty">マシンはまだありません。設定の「端末を追加」から参加できます</p>
      )}
    </Card>
  );
}

/** コアの数までは青、超えて順番を待っている分は赤で並べる */
function LoadCells({ report }: { report: MachineReport }) {
  const cells = Math.max(report.cores, Math.ceil(report.load));
  const shown = Math.min(cells, report.cores * 3);
  return (
    <span className="load" aria-hidden="true">
      {Array.from({ length: shown }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 並びの位置だけが意味を持つ
        <i key={i} data-state={i >= report.load ? "idle" : i < report.cores ? "run" : "wait"} />
      ))}
    </span>
  );
}

const LEGEND: HeavyOrigin[] = ["ci", "ai", "local"];

function MachineNow({
  machine,
  projects,
  now,
}: { machine: ConsoleMachine; projects: ConsoleProjectItem[]; now: Date }) {
  const { report } = machine;
  const view = report ? machineView(report) : null;
  const state = machineState(machine);
  return (
    <section className="card machine-now" aria-label={`${machine.name} の今の状態`}>
      <div className="machine-line is-title">
        <MachineIcon machine={machine} />
        <b>{machine.name}</b>
        <small>
          {osName(machine)}
          {report ? `・${report.cores} コア・${gbText(report.memory.total_mb)} GB` : ""}
        </small>
        <StatePill tone={state.tone}>{state.label}</StatePill>
      </div>
      {report && view ? (
        <>
          <MemoryBox report={report} projects={projects} large />
          <div className="legend">
            {LEGEND.map((origin) => (
              <span key={origin}>
                <i data-kind={origin} />
                {HEAVY_ORIGIN_LABELS[origin]}
              </span>
            ))}
            <span>
              <i data-kind="os" />
              OS とアプリ
            </span>
            <strong data-tone={view.memory}>{roomText(view)}</strong>
          </div>
          {report.swap ? (
            <p className="hint">
              {view.overflow_mb > 0 ? "箱の下の赤い線が、物理メモリに収まらない分です。" : ""}
              ほかに <b data-tone={view.swap}>{gbText(report.swap.used_mb)} GB</b>{" "}
              がスワップに出ています
            </p>
          ) : null}
          {report.disk ? (
            <div className="gauge">
              <div className="gauge-head">
                <b>ディスク</b>
                <strong data-tone={view.disk}>
                  空き {gbText(report.disk.free_mb)} GB / {gbText(report.disk.total_mb)} GB
                </strong>
              </div>
              <div className="box is-thin">
                <div
                  className="cargo"
                  data-kind="os"
                  style={{
                    width: `${(1 - report.disk.free_mb / report.disk.total_mb) * 100}%`,
                  }}
                >
                  <b>使用中 {gbText(report.disk.total_mb - report.disk.free_mb)} GB</b>
                </div>
                <div className="cargo is-free" />
              </div>
            </div>
          ) : null}
          <div className="gauge">
            <div className="gauge-head">
              <b>CPU の負荷</b>
              <strong data-tone={view.cpu}>
                {report.load} / {report.cores} コア
              </strong>
            </div>
            <LoadCells report={report} />
            <p className="hint">青はコアの数まで、赤は順番待ち</p>
          </div>
        </>
      ) : (
        <NoReport machine={machine} now={now} />
      )}
    </section>
  );
}

function HeavyList({
  heavy,
  projects,
}: { heavy: HeavyProcessReport[]; projects: ConsoleProjectItem[] }) {
  return (
    <Card title="動いている重いもの" note={heavy.length || null}>
      {heavy.length === 0 ? <p className="rd-empty">Unity などは動いていません</p> : null}
      {heavy.map((p, i) => {
        const project = projectOfFolder(p.folder, projects);
        const { kind, name } = heavyName(p.workload, p.folder, project);
        return (
          <div className="heavy-row" key={`${p.workload}:${p.folder}:${i}`}>
            <ProjectMark project={project} seed={p.folder ?? kind} />
            <span className="heavy-name">
              {kind} {name}
            </span>
            <span className="origin" data-kind={p.origin}>
              {HEAVY_ORIGIN_LABELS[p.origin]}
            </span>
            <span className="heavy-size">{gbText(p.memory_mb)} GB</span>
            <span className="heavy-time">{p.minutes === null ? "" : durationText(p.minutes)}</span>
          </div>
        );
      })}
    </Card>
  );
}

const unity = WORKLOADS.find((w) => w.id === "unity");
const estimateOf = (p: HeavyProcessReport) =>
  WORKLOADS.find((w) => w.id === p.workload)?.estimateMb ?? p.memory_mb;

/** 新しい Unity を受けるかを決めるときの見積もり。実際の使用量とは違うので、並べて見せる */
function Estimate({ report }: { report: MachineReport }) {
  if (report.unity_room === null || !unity) return null;
  const total = report.memory.total_mb;
  const real = report.heavy.filter((p) => p.workload === "unity").map((p) => p.memory_mb);
  const width = (mb: number) => ({ width: `${(mb / total) * 100}%` });
  const [min, max] = [Math.min(...real), Math.max(...real)].map(gbText);
  return (
    <Card title="Quartetto の見込み">
      <div className="card-body">
        <div className="box is-thin">
          <div className="cargo" data-kind="os" style={width(RESERVED_MB)}>
            <b>OS</b>
          </div>
          {report.heavy.map((p, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 見積もりの荷物は並びだけが意味を持つ
              key={i}
              className="cargo"
              data-kind={p.origin}
              style={width(estimateOf(p))}
            >
              <b>{gbText(estimateOf(p))}</b>
            </div>
          ))}
          <div className="cargo is-free">
            <b>{report.unity_room > 0 ? `あと ${report.unity_room} つ` : "満杯"}</b>
          </div>
        </div>
        <p className="hint">
          Unity 1 つを {gbText(unity.estimateMb)} GB と見込んで、
          {report.unity_room > 0
            ? `あと ${report.unity_room} つ受けます。`
            : "新しくは受けません。"}
          {real.length
            ? `いま動いている Unity は ${min === max ? min : `${min}〜${max}`} GB です。`
            : ""}
        </p>
      </div>
    </Card>
  );
}

const TOOL_LABELS: Record<string, string> = {
  unity: "Unity",
  unreal: "Unreal Engine",
  xcode: "Xcode",
  claude: "Claude",
  agy: "Antigravity",
  codex: "Codex",
};

function Tools({ machine, status }: { machine: ConsoleMachine; status: ConsoleStatus }) {
  const tools = machine.labels.flatMap((label) => {
    const id = /^tool:(.+)$/.exec(label)?.[1];
    return id ? [TOOL_LABELS[id] ?? id] : [];
  });
  const agents = status.agents.filter((a) => a.enabled && a.fit_host_ids.includes(machine.id));
  return (
    <Card title="道具">
      <div className="card-body">
        <KeyValue label="入っている道具">{tools.join("・") || "なし"}</KeyValue>
        <KeyValue label="動かせる AI">{agents.map((a) => a.name).join("・") || "なし"}</KeyValue>
      </div>
    </Card>
  );
}

export function MachinePage({
  status,
  hostId,
  now,
}: { status: ConsoleStatus; hostId?: string; now: Date }) {
  const { view, controlsFor } = useSettingsControls(status.machines, hostSettingsUrl, {
    reorderUrl: "/api/hosts/reorder",
  });
  const machine = view.find((m) => m.id === hostId) ?? view[0];
  if (!machine)
    return (
      <Card title="マシン">
        <p className="rd-empty">マシンはまだありません。設定の「端末を追加」から参加できます</p>
      </Card>
    );
  const controls = controlsFor(machine);
  const { report } = machine;
  const using = status.occupants
    .filter((o) => o.host_id === machine.id)
    .map((o) => {
      const agent = status.agents.find((a) => a.id === o.agent_id)?.name ?? "AI";
      const project = status.projects.find((p) => p.id === o.project_id);
      return `${agent}（${project ? projectDisplayName(project) : o.project_id}）`;
    });
  return (
    <div className="split">
      <div className="stack">
        <MachineNow machine={machine} projects={status.projects} now={now} />
        {report ? <HeavyList heavy={report.heavy} projects={status.projects} /> : null}
        {machine.start === "relay" ? (
          <RunnerSettings key={machine.id} host={machine} projects={status.projects} now={now} />
        ) : null}
      </div>
      <div className="stack">
        {report ? <Estimate report={report} /> : null}
        <Card title="設定">
          <div className="card-body">
            <KeyValue label="作業を受ける">
              <SettingsSwitch
                label={`${machine.name} で作業を受ける`}
                checked={machine.enabled}
                onToggle={controls.onToggle}
              />
            </KeyValue>
            <KeyValue label="同時に">
              <Stepper
                name={machine.name}
                value={machine.max_concurrency}
                onStep={controls.onStep}
              />
            </KeyValue>
            <KeyValue label="いま使っている枠">
              {machine.active}
              {machine.max_concurrency === null ? "" : ` / ${machine.max_concurrency}`}
            </KeyValue>
            {using.length ? <p className="hint">{using.join("、")}</p> : null}
          </div>
        </Card>
        <Tools machine={machine} status={status} />
      </div>
    </div>
  );
}

/** 見出しの横の、マシンの切り替え */
export function MachineTabs({ status, hostId }: { status: ConsoleStatus; hostId?: string }) {
  const current = status.machines.find((m) => m.id === hostId) ?? status.machines[0];
  return (
    <nav className="seg" aria-label="マシンの切り替え">
      {status.machines.map((m) => (
        <a
          key={m.id}
          href={routeHash({ kind: "machines", hostId: m.id })}
          aria-current={m === current ? "page" : undefined}
        >
          {m.name}
        </a>
      ))}
    </nav>
  );
}
