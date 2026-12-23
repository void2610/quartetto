import { type ConsoleStatus, routeHash } from "@quartetto/core/pure/console";
import { Pencil } from "lucide-react";
import * as React from "react";
import { AgentSettings, ProviderSettings } from "./ai.js";
import { ConnectionKeys } from "./connection-keys.js";
import { MachineIcon, hostSettingsUrl } from "./machines.js";
import { Card, Stepper } from "./parts.js";
import { SettingsMenu, SettingsSwitch, useSettingsControls } from "./resource-settings.js";
import { AddDevice } from "./runner-invite.js";
import { showToast } from "./toast.js";
import { type FolderEditor, WorkspaceEditor } from "./workspace-editor.js";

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

export function SettingsPage({ status, now }: { status: ConsoleStatus; now: Date }) {
  return (
    <div className="stack">
      <MachineSettings status={status} now={now} />
      <AgentSettings status={status} title="AI" />
      <ProviderSettings status={status} now={now} />
      <ConnectionKeys now={now} />
    </div>
  );
}
