import {
  type ConsoleApiShape,
  type ConsoleProjectItem,
  type ConsoleStatus,
  routeHash,
} from "@quartetto/core/pure/console";
import { workspaceFor } from "@quartetto/core/pure/workspace-path";
import { Pencil } from "lucide-react";
import * as React from "react";
import { AgentSettings, ProviderSettings } from "./ai.js";
import { ConnectionKeys } from "./connection-keys.js";
import { projectDisplayName } from "./format.js";
import { MachineIcon, hostSettingsUrl } from "./machines.js";
import { Card, Stepper } from "./parts.js";
import { ProjectLabelDialog } from "./project-label.js";
import { ProjectMark } from "./project-mark.js";
import { SettingsMenu, SettingsSwitch, useSettingsControls } from "./resource-settings.js";
import { AddDevice } from "./runner-invite.js";
import { machinesOf } from "./status-view.js";
import { showToast } from "./toast.js";
import { type FolderEditor, WorkspaceEditor } from "./workspace-editor.js";

export type SaveProjectLabel = ConsoleApiShape["updateProjectLabel"];

function MachineSettings({ status, now }: { status: ConsoleStatus; now: Date }) {
  const { view, controlsFor } = useSettingsControls(status.machines, hostSettingsUrl, {
    reorderUrl: "/api/hosts/reorder",
  });
  // 閉じるアニメーションの間も、編集中のマシンを保つ
  const [editing, setEditing] = React.useState<{ host: string; folder: FolderEditor | null }>({
    host: "",
    folder: null,
  });
  const closeEditor = () => setEditing((e) => ({ ...e, folder: null }));
  return (
    <Card title="マシン" right={<AddDevice hosts={status.machines} now={now} />}>
      <div className="setting-row is-machine is-head" aria-hidden="true">
        <span />
        <span>有効</span>
        <span>同時実行数</span>
        <span>リポジトリの親フォルダ</span>
        <span />
      </div>
      {view.map((machine) => {
        const controls = controlsFor(machine);
        const root = typeof machine.config.repo_root === "string" ? machine.config.repo_root : null;
        return (
          <div className="setting-row is-machine" key={machine.id} data-machine={machine.id}>
            <a className="row-name" href={routeHash({ kind: "machines", hostId: machine.id })}>
              <MachineIcon machine={machine} />
              {machine.name}
            </a>
            <SettingsSwitch
              label={`${machine.name} を有効にする`}
              checked={machine.enabled}
              onToggle={controls.onToggle}
            />
            <Stepper name={machine.name} value={machine.max_concurrency} onStep={controls.onStep} />
            {machine.start === "container" ? (
              <span className="setting-note">—</span>
            ) : (
              <button
                type="button"
                className="setting-note is-path is-editable"
                aria-label={`${machine.name} のリポジトリの親フォルダを変更（${root ?? "未設定"}）`}
                onClick={() =>
                  setEditing({
                    host: machine.id,
                    folder: {
                      name: machine.name,
                      project: null,
                      current: root,
                      fallback: root ?? "",
                    },
                  })
                }
              >
                <span>{root ?? "未設定"}</span>
                <Pencil size={14} aria-hidden="true" />
              </button>
            )}
            <SettingsMenu
              name={machine.name}
              enabled={machine.enabled}
              max={machine.max_concurrency}
              controls={controls}
              orderOnly
            />
          </div>
        );
      })}
      <WorkspaceEditor
        host={editing.host}
        folder={editing.folder}
        close={closeEditor}
        saved={() => {
          closeEditor();
          showToast("作業フォルダを保存しました。マシンでフォルダを確認します");
        }}
      />
    </Card>
  );
}

/** フォルダのあるマシンのうち、使えるものと使えないものを名前で書く */
function whereUsable(project: ConsoleProjectItem, status: ConsoleStatus): string {
  const machines = machinesOf(status).filter((m) => workspaceFor(m, project));
  if (!machines.length) return "利用可能なマシンがありません";
  const missing = machines.filter((m) => m.missing_projects.includes(project.id));
  const usable = machines.filter((m) => !missing.includes(m)).map((m) => m.name);
  if (!missing.length) return usable.length > 1 ? `全 ${usable.length} 台` : `${usable[0]} のみ`;
  return `${usable.length ? `${usable.join("・")}　` : ""}フォルダなし：${missing.map((m) => m.name).join("・")}`;
}

function ProjectSettings({ status, onSave }: { status: ConsoleStatus; onSave: SaveProjectLabel }) {
  const [editing, setEditing] = React.useState<{ id: string; open: boolean; session: number }>({
    id: "",
    open: false,
    session: 0,
  });
  const project = status.projects.find((p) => p.id === editing.id);
  return (
    <Card title="プロジェクト" note={status.projects.length}>
      <div className="setting-row is-project is-head" aria-hidden="true">
        <span />
        <span>リポジトリ</span>
        <span>利用可能なマシン</span>
        <span />
      </div>
      {status.projects.map((p) => (
        <div className="setting-row is-project" key={p.id} data-project={p.id}>
          <span className="row-name">
            <ProjectMark project={p} />
            {projectDisplayName(p)}
          </span>
          <span className="setting-note is-path">{p.repo ?? "リポジトリなし"}</span>
          <span className="setting-note">{whereUsable(p, status)}</span>
          <button
            type="button"
            className="icon-button"
            aria-label={`${projectDisplayName(p)} の表示名とアイコンを変更`}
            onClick={() => setEditing((e) => ({ id: p.id, open: true, session: e.session + 1 }))}
          >
            <Pencil size={16} />
          </button>
        </div>
      ))}
      {project ? (
        <ProjectLabelDialog
          key={editing.session}
          open={editing.open}
          project={project}
          onSave={onSave}
          onClose={() => setEditing((e) => ({ ...e, open: false }))}
        />
      ) : null}
    </Card>
  );
}

export function SettingsPage({
  status,
  now,
  onSaveProjectLabel,
}: { status: ConsoleStatus; now: Date; onSaveProjectLabel: SaveProjectLabel }) {
  return (
    <div className="stack">
      <MachineSettings status={status} now={now} />
      <AgentSettings status={status} title="AI" />
      <ProviderSettings status={status} now={now} />
      <ProjectSettings status={status} onSave={onSaveProjectLabel} />
      <ConnectionKeys now={now} />
    </div>
  );
}
