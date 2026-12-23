// Console の画面に出す、マシン・AI・Quartetto の今の状態。タスクの表は読まない
import type {
  ConsoleArchivedProject,
  ConsoleMachine,
  ConsoleOccupant,
  ConsoleRefusals,
  ConsoleService,
  ConsoleStatus,
} from "@quartetto/core/pure/console";
import type { RunnerDevice } from "@quartetto/core/pure/runner-setup";
import type { resourceQueries } from "./console-resources.js";
import { parseJson } from "./db/helpers.js";

const REFUSAL_DAYS = 7;

export function statusQueries(
  db: D1Database,
  resources: Pick<
    ReturnType<typeof resourceQueries>,
    "projects" | "pools" | "hosts" | "agents" | "providers"
  >,
  options: { version?: string; runnerDevices?: () => Promise<RunnerDevice[]> } = {},
) {
  const occupants = async (): Promise<ConsoleOccupant[]> => {
    const { results } = await db
      .prepare(
        "SELECT host_id,agent_id,provider_id,project_id,acquired_at FROM leases WHERE status='active' ORDER BY acquired_at",
      )
      .all<ConsoleOccupant>();
    return results;
  };

  // どれも最後に入った1行だけを rowid の逆順で読む。時刻の最大値を求めると全行を読む
  const service = async (): Promise<ConsoleService> => {
    const [request, github, monitor, platform] = await db.batch<Record<string, unknown>>([
      db.prepare("SELECT created_at AS at FROM worker_starts ORDER BY rowid DESC LIMIT 1"),
      db.prepare("SELECT received_at AS at FROM github_deliveries ORDER BY rowid DESC LIMIT 1"),
      db.prepare("SELECT expires_at > unixepoch() AS alive FROM usage_monitor"),
      db.prepare("SELECT days, measured_at FROM platform_usage"),
    ]);
    const at = (rows?: D1Result<Record<string, unknown>>) =>
      (rows?.results[0]?.at as string | undefined) ?? null;
    const usage = platform?.results[0];
    return {
      version: options.version ?? "開発版",
      last_request_at: at(request),
      last_github_at: at(github),
      monitor: monitor?.results[0]?.alive === 1,
      platform: usage
        ? { measured_at: String(usage.measured_at), days: parseJson(String(usage.days), []) }
        : null,
    };
  };

  const machines = async (): Promise<ConsoleMachine[]> => {
    const [hosts, devices] = await Promise.all([
      resources.hosts(),
      options.runnerDevices?.() ?? Promise.resolve([]),
    ]);
    const byHost = new Map(devices.map((d) => [d.host, d]));
    return hosts.map((host) => {
      const device = byHost.get(host.id);
      return {
        ...host,
        report: device?.state === "offline" ? null : (device?.health?.machine ?? null),
        runner: device
          ? { state: device.state, enabled: device.enabled, checked_at: device.checked_at }
          : null,
        missing_projects: Object.entries(device?.health?.projects ?? {}).flatMap(([id, state]) =>
          state === "ok" ? [] : [id],
        ),
        folders: Object.fromEntries(
          Object.entries(device?.health?.projects ?? {}).map(([id, state]) => [
            id,
            { state, work: device?.health?.work?.[id] ?? null },
          ]),
        ),
      };
    });
  };

  // リポジトリの無いものは、戻しても Worker を始められないので出さない
  const archived = async (): Promise<ConsoleArchivedProject[]> => {
    const { results } = await db
      .prepare(
        "SELECT id,name,repo,emoji,display_name,updated_at FROM projects WHERE status='archived' AND repo IS NOT NULL ORDER BY updated_at DESC",
      )
      .all<ConsoleArchivedProject>();
    return results;
  };

  const status = async (): Promise<ConsoleStatus> => {
    const [m, o, agents, providers, pools, projects, archived_projects, s] = await Promise.all([
      machines(),
      occupants(),
      resources.agents(),
      resources.providers(),
      resources.pools(),
      resources.projects(),
      archived(),
      service(),
    ]);
    return {
      machines: m,
      occupants: o,
      agents,
      providers,
      pools,
      projects,
      archived_projects,
      service: s,
    };
  };

  // 取り消しは断ったのではないので数えない。理由の「:」より後ろは端末ごとの詳しい説明
  const refusals = async (): Promise<ConsoleRefusals> => {
    const since = new Date(Date.now() - REFUSAL_DAYS * 86_400_000).toISOString();
    const { results } = await db
      .prepare(
        `SELECT CASE WHEN status='failed' THEN CASE WHEN instr(reason,':')>0
             THEN substr(reason,1,instr(reason,':')-1) ELSE reason END END AS reason,
           COUNT(*) AS count, MAX(created_at) AS last_at
         FROM worker_starts WHERE created_at >= ? GROUP BY 1 ORDER BY 2 DESC`,
      )
      .bind(since)
      .all<{ reason: string | null; count: number; last_at: string }>();
    return {
      since,
      requests: results.reduce((sum, r) => sum + r.count, 0),
      reasons: results.flatMap(({ reason, count, last_at }) =>
        reason === null || reason === "cancelled" || reason === "task_cancelled"
          ? []
          : [{ reason, count, last_at }],
      ),
    };
  };

  return { status, refusals };
}
