import type { ConsoleHostItem, ConsoleProjectItem } from "@quartetto/core/pure/console";
import {
  type RunnerChange,
  type RunnerConsole,
  type RunnerDevice,
  type WorkspaceCheck,
  workspaceProblem,
} from "@quartetto/core/pure/runner-setup";
import { workspaceFor, workspaceOverride } from "@quartetto/core/pure/workspace-path";
import { Folder, Pencil, RefreshCw } from "lucide-react";
import * as React from "react";
import { postJson } from "./console-actions.js";
import { projectDisplayName, relativeText } from "./format.js";
import { Card, Disclosure } from "./parts.js";
import { ProjectMark } from "./project-mark.js";
import { SettingsSwitch } from "./resource-settings.js";
import { InstallCommand } from "./runner-invite.js";
import { apiFetch } from "./session.js";
import { showToast } from "./toast.js";
import { type FolderEditor, WorkspaceEditor } from "./workspace-editor.js";

const states: Record<RunnerDevice["state"], string> = {
  uninstalled: "未導入",
  legacy: "登録済み",
  pending: "実行許可待ち",
  disabled: "実行停止中",
  checking: "確認中",
  offline: "応答なし",
  revoked: "キー失効",
  ready: "実行可能",
  blocked: "作業フォルダ要確認",
};
type State = Awaited<ReturnType<RunnerConsole["runnerDevices"]>>;

function useRunnerInfo(host: string) {
  const [data, setData] = React.useState<State | null>(null);
  const [error, setError] = React.useState(false);
  const refresh = React.useRef<() => void>(() => {});
  const reload = () => refresh.current();
  React.useEffect(() => {
    let guard = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      clearTimeout(timer);
      guard.abort();
      guard = new AbortController();
      const { signal } = guard;
      let wait = 30_000;
      try {
        const result = await apiFetch("/api/runners", { cache: "no-store", signal });
        if (!result.ok) throw Error();
        const next = (await result.json()) as State;
        const status = next.devices.find((info) => info.host === host);
        if (!status) throw Error();
        if (!signal.aborted) {
          setData(next);
          setError(false);
        }
        if (["checking", "pending", "uninstalled"].includes(status.state)) wait = 5000;
      } catch {
        if (!signal.aborted) setError(true);
      }
      if (!signal.aborted) timer = setTimeout(load, wait);
    }
    refresh.current = () => void load();
    void load();
    return () => {
      refresh.current = () => {};
      guard.abort();
      clearTimeout(timer);
    };
  }, [host]);
  return { device: data?.devices.find((d) => d.host === host), url: data?.hub_url, reload, error };
}

function FolderRow({
  name,
  path,
  project,
  status,
  edit,
}: {
  name: string;
  path: string;
  project?: ConsoleProjectItem;
  status?: WorkspaceCheck;
  edit: () => void;
}) {
  return (
    <div className="rd-row rd-key">
      {project ? <ProjectMark project={project} /> : <Folder size={16} />}
      <div className="rd-key-info">
        <span className="rd-row-name">{name}</span>
        <span className="rd-key-meta runner-path">{path}</span>
        {status && status !== "ok" && (
          <span className="pl-sub runner-error">{workspaceProblem(status)}</span>
        )}
      </div>
      {status === "ok" && (
        <span className="chip chip-green">
          <span className="dot" />
          利用可
        </span>
      )}
      <button
        type="button"
        className="icon-button"
        aria-label={project ? `${name} の作業フォルダを変更` : `${name}を変更`}
        onClick={edit}
      >
        <Pencil size={16} />
      </button>
    </div>
  );
}

export function RunnerSettings({
  host,
  projects,
  now,
}: { host: ConsoleHostItem; projects: ConsoleProjectItem[]; now: Date }) {
  const { device, url, reload, error } = useRunnerInfo(host.id);
  const [folder, setFolder] = React.useState<FolderEditor | null>(null);
  const [busy, setBusy] = React.useState(false);
  const root = typeof host.config.repo_root === "string" ? host.config.repo_root : null;
  const visible = projects.flatMap((project) => {
    const path = workspaceFor(host, project);
    if (!path) return [];
    const current = workspaceOverride(project.config, host.id);
    const fallback = current
      ? (workspaceFor(host, {
          repo: project.repo,
          config: { ...project.config, repo_paths: {} },
        }) ?? path)
      : path;
    return [{ project, path, current, fallback, name: projectDisplayName(project) }];
  });
  const toggle = async () => {
    if (!device?.key_id || busy) return;
    setBusy(true);
    const change: RunnerChange = { host: host.id, key_id: device.key_id, enabled: !device.enabled };
    try {
      await postJson("/api/runners/change", change);
      reload();
      showToast(
        change.enabled ? "このマシンでの実行を許可しました" : "このマシンでの実行を停止しました",
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : "実行設定を保存できませんでした", "error");
    } finally {
      setBusy(false);
    }
  };
  const status = device?.state;
  const notes = !host.enabled
    ? "先にマシンを有効にしてください。"
    : status === "pending"
      ? "許可すると、このマシンで AI がファイルを変更し、コマンドを実行できます。"
      : status === "offline"
        ? "マシンからの応答を待っています。"
        : status === "legacy"
          ? "Runner の更新後にフォルダを確認できます。"
          : device?.checked_at && device.enabled
            ? `最終確認 ${relativeText(device.checked_at, now)}`
            : null;
  // 動いている端末を止めるのは「作業を受ける」の設定で足りるので、許可が要るときだけ出す
  const settled = !!device?.enabled && ["ready", "blocked", "offline"].includes(device.state);
  const stages = device?.health?.projects;
  const available = visible.filter(({ project }) => stages?.[project.id] === "ok").length;
  const stateColor =
    status === "ready" ? "green" : status === "pending" || status === "checking" ? "blue" : "gray";
  return (
    <Card
      title="Runner と作業フォルダ"
      right={
        status &&
        !error && (
          <span className={`chip chip-${stateColor}`}>
            <span className="dot" />
            {states[status]}
          </span>
        )
      }
    >
      {error ? (
        <div className="rd-empty" role="alert">
          実行設定を読み込めませんでした
          <button type="button" className="icon-button" aria-label="再読み込み" onClick={reload}>
            <RefreshCw size={16} />
          </button>
        </div>
      ) : !device ? (
        <output className="rd-empty">読み込み中…</output>
      ) : status === "uninstalled" && url ? (
        <div className="runner-install">
          <span className="pl-sub">
            このマシンで Runner
            をセットアップすると、ここから実行を許可できます。登録済みの接続設定を使います。
          </span>
          <InstallCommand url={url} />
        </div>
      ) : settled ? null : (
        <div className="rd-row rd-key">
          <div className="rd-key-info">
            <span className="rd-row-name">このマシンでの実行を許可</span>
            {notes && <span className="rd-key-meta">{notes}</span>}
          </div>
          <SettingsSwitch
            label="このマシンでの実行を許可"
            checked={device.enabled}
            disabled={
              busy ||
              !device.key_id ||
              status === "revoked" ||
              (!device.enabled && (!host.enabled || status === "offline"))
            }
            onToggle={() => void toggle()}
          />
        </div>
      )}
      <FolderRow
        name="リポジトリの親フォルダ"
        path={root ?? "未設定"}
        status={device?.health?.root}
        edit={() =>
          setFolder({ name: host.name, project: null, current: root, fallback: root ?? "" })
        }
      />
      {visible.length > 0 && (
        <div className="rd-bundle">
          <Disclosure
            label={`プロジェクト別の作業フォルダ${stages ? `（利用可 ${available} / ${visible.length}）` : ""}`}
            icon={<Folder size={16} />}
          >
            {visible.map(({ project, path, current, fallback, name }) => (
              <FolderRow
                key={project.id}
                name={name}
                path={path}
                project={project}
                status={stages?.[project.id]}
                edit={() => setFolder({ project: project.id, current, fallback, name })}
              />
            ))}
          </Disclosure>
        </div>
      )}
      <WorkspaceEditor
        folder={folder}
        host={host.id}
        close={() => setFolder(null)}
        saved={() => {
          setFolder(null);
          reload();
          showToast("作業フォルダを保存しました。マシンでフォルダを確認します");
        }}
      />
    </Card>
  );
}
