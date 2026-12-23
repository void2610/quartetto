// プロジェクトの登録と設定。左の一覧で選び、右の 1 枚のシートで上から順に変えて、まとめて保存する
import {
  type ConsoleArchivedProject,
  type ConsoleMachine,
  type ConsoleProjectItem,
  type ConsoleStatus,
  NEW_PROJECT,
  routeHash,
} from "@quartetto/core/pure/console";
import {
  type BranchPolicyInput,
  type ProjectCreateInput,
  type ProjectSettingsInput,
  type SharedRule,
  briefRules,
  requiredLabels,
} from "@quartetto/core/pure/project-setup";
import { workspaceFor, workspaceOverride } from "@quartetto/core/pure/workspace-path";
import {
  Archive,
  Check,
  ChevronLeft,
  ExternalLink,
  Pencil,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import * as React from "react";
import { postJson } from "./console-actions.js";
import { EditorActions, EditorDialog } from "./editor-controls.js";
import { projectDisplayName, toolLabel } from "./format.js";
import { MachineIcon, osName } from "./machines.js";
import { Card, Disclosure } from "./parts.js";
import { IconDialog } from "./project-icon.js";
import { ProjectMark, ProjectTileMark } from "./project-mark.js";
import { RuleDialog, RuleList, ruleTargets } from "./project-rules.js";
import { folderView, machinesOf, readyMachines } from "./status-view.js";
import { showToast } from "./toast.js";
import { type FolderEditor, WorkspaceEditor } from "./workspace-editor.js";

type Refresh = () => Promise<void>;

interface Settings {
  display_name: string;
  emoji: string;
  mode: BranchPolicyInput["mode"];
  base: string;
  requires: string[];
  rules: string[];
  shared: SharedRule[];
}

const TOOLS = ["tool:unity", "tool:unreal", "tool:xcode"];
const BASE_BRANCH = /^[\w./-]+$/;

function savedSettings(project: ConsoleProjectItem): Settings {
  const policy = (project.config.branch_policy ?? {}) as Partial<BranchPolicyInput>;
  return {
    display_name: project.display_name ?? "",
    emoji: project.emoji ?? "",
    mode: policy.mode === "direct" ? "direct" : "pr",
    base: policy.base ?? "main",
    requires: requiredLabels(project.config),
    rules: briefRules(project.config),
    shared: [],
  };
}

function changedParts(from: Settings, to: Settings): string[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  return [
    same([from.display_name, from.emoji], [to.display_name, to.emoji]) ? "" : "名前とアイコン",
    same([from.mode, from.base], [to.mode, to.base]) ? "" : "ブランチ運用",
    same(from.requires, to.requires) ? "" : "必要なツール",
    same([from.rules, from.shared], [to.rules, to.shared]) ? "" : "Worker への規則",
  ].filter(Boolean);
}

/** 保存していない変更と、変え始めたときの保存済みの値。別のプロジェクトや画面に移っても残す */
const drafts = new Map<string, { from: Settings; settings: Settings }>();

function useDraft(project: ConsoleProjectItem, redraw: () => void) {
  const saved = savedSettings(project);
  const entry = drafts.get(project.id);
  const settings = entry?.settings ?? saved;
  return {
    settings,
    changed: changedParts(saved, settings),
    /** 変え始めた後に、別の画面や対話エージェントが変えた項目 */
    overwritten: entry ? changedParts(entry.from, saved) : [],
    change: (patch: Partial<Settings>) => {
      const next = { ...settings, ...patch };
      if (changedParts(saved, next).length)
        drafts.set(project.id, { from: entry?.from ?? saved, settings: next });
      else drafts.delete(project.id);
      redraw();
    },
    discard: () => {
      drafts.delete(project.id);
      redraw();
    },
  };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : "通信に失敗しました");

function Section({
  title,
  hint,
  wide = false,
  children,
}: { title: string; hint?: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <section className={wide ? "sheet-part is-wide" : "sheet-part"} aria-label={title}>
      <header>
        <h3>{title}</h3>
        {hint ? <p>{hint}</p> : null}
      </header>
      <div className="sheet-value">{children}</div>
    </section>
  );
}

function NameFields({
  projectId,
  name,
  placeholder,
  emoji,
  onChange,
}: {
  projectId: string;
  name: string;
  placeholder: string;
  emoji: string;
  onChange: (patch: { display_name?: string; emoji?: string }) => void;
}) {
  const [picking, setPicking] = React.useState(false);
  return (
    <div className="name-fields">
      <button
        type="button"
        className="icon-pick"
        aria-label="アイコンを変更"
        onClick={() => setPicking(true)}
      >
        <ProjectTileMark projectId={projectId} emoji={emoji} />
        <Pencil size={12} aria-hidden="true" />
      </button>
      <input
        className="pl-input"
        aria-label="表示名"
        maxLength={40}
        placeholder={placeholder}
        value={name}
        onChange={(e) => onChange({ display_name: e.target.value })}
      />
      <IconDialog
        open={picking}
        projectId={projectId}
        emoji={emoji}
        onPick={(next) => onChange({ emoji: next })}
        onClose={() => setPicking(false)}
      />
    </div>
  );
}

function BranchFields({
  mode,
  base,
  onChange,
}: BranchPolicyInput & { onChange: (patch: Partial<BranchPolicyInput>) => void }) {
  return (
    <div className="branch-fields">
      <fieldset className="seg" aria-label="ブランチ運用">
        {(
          [
            ["pr", "PR を作成"],
            ["direct", `${base || "main"} に直接 push`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => onChange({ mode: value })}
          >
            {label}
          </button>
        ))}
      </fieldset>
      <label>
        base ブランチ
        <input
          className="pl-input"
          value={base}
          maxLength={240}
          autoCapitalize="none"
          spellCheck={false}
          aria-invalid={!BASE_BRANCH.test(base)}
          onChange={(e) => onChange({ base: e.target.value.trim() })}
        />
      </label>
    </div>
  );
}

function ToolFields({
  requires,
  onChange,
}: { requires: string[]; onChange: (requires: string[]) => void }) {
  // 画面に無い条件も、外せるように並べる
  const options = [...new Set([...TOOLS, ...requires])];
  return (
    <div className="tool-fields">
      {options.map((label) => {
        const on = requires.includes(label);
        return (
          <button
            key={label}
            type="button"
            className="tag-button"
            aria-pressed={on}
            onClick={() =>
              onChange(on ? requires.filter((x) => x !== label) : [...requires, label])
            }
          >
            {on ? <Check size={14} aria-hidden="true" /> : null}
            {toolLabel(label)}
          </button>
        );
      })}
    </div>
  );
}

function FolderRow({
  machine,
  project,
  onEdit,
}: {
  machine: ConsoleMachine;
  project: ConsoleProjectItem;
  onEdit: (folder: FolderEditor) => void;
}) {
  const path = workspaceFor(machine, project);
  const { tone, label, note } = folderView(machine, project);
  const standard = workspaceFor(machine, { repo: project.repo, config: {} });
  return (
    <div className="folder-row" data-machine={machine.id} data-tone={tone}>
      <MachineIcon machine={machine} />
      <div className="folder-main">
        <h4>
          {machine.name}
          <small>{osName(machine)}</small>
          <span className="state" data-tone={tone}>
            <i />
            {label}
          </span>
        </h4>
        {path ? (
          <p>
            <code>{path}</code>
            <small>{path === standard ? "標準の場所" : "個別に指定"}</small>
          </p>
        ) : null}
      </div>
      {path ? (
        <button
          type="button"
          className="btn-secondary"
          aria-label={`${machine.name} の作業フォルダの場所を変更`}
          onClick={() =>
            onEdit({
              name: projectDisplayName(project),
              project: project.id,
              current: workspaceOverride(project.config, machine.id),
              fallback:
                workspaceFor(machine, {
                  repo: project.repo,
                  config: { ...project.config, repo_paths: {} },
                }) ?? path,
            })
          }
        >
          場所を変更
        </button>
      ) : null}
      {note ? (
        <p className="folder-note" data-tone={tone}>
          {tone === "warn" ? <TriangleAlert size={16} aria-hidden="true" /> : null}
          {note}
        </p>
      ) : null}
    </div>
  );
}

function FolderRows({
  status,
  project,
  onSaved,
}: { status: ConsoleStatus; project: ConsoleProjectItem; onSaved: Refresh }) {
  const [editing, setEditing] = React.useState<{ host: string; folder: FolderEditor | null }>({
    host: "",
    folder: null,
  });
  const close = () => setEditing((e) => ({ ...e, folder: null }));
  return (
    <>
      {machinesOf(status).map((machine) => (
        <FolderRow
          key={machine.id}
          machine={machine}
          project={project}
          onEdit={(folder) => setEditing({ host: machine.id, folder })}
        />
      ))}
      <WorkspaceEditor
        host={editing.host}
        folder={editing.folder}
        close={close}
        saved={() => {
          close();
          void onSaved();
          showToast("作業フォルダを保存しました。マシンでフォルダを確認します");
        }}
      />
    </>
  );
}

function ArchiveButton({
  project,
  onArchived,
}: { project: ConsoleProjectItem; onArchived: () => void }) {
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const input = React.useRef<HTMLInputElement>(null);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await postJson("/api/projects/archive", { id: project.id, archived: true });
      setOpen(false);
      onArchived();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn-secondary" onClick={() => setOpen(true)}>
        <Archive size={15} />
        アーカイブ
      </button>
      <EditorDialog
        className="runner-dialog"
        open={open}
        busy={busy}
        onClose={() => setOpen(false)}
        input={input}
        icon={<ProjectTileMark projectId={project.id} emoji={project.emoji ?? ""} />}
        title={`${projectDisplayName(project)} をアーカイブ`}
        description="新しい作業を開始できなくなります。リポジトリと作業フォルダは変わらず、一覧からいつでも戻せます。"
      >
        {error ? (
          <p role="alert" className="pl-sub runner-error">
            {error}
          </p>
        ) : null}
        <EditorActions
          type="button"
          busy={busy}
          onCancel={() => setOpen(false)}
          onClick={() => void submit()}
        >
          アーカイブ
        </EditorActions>
      </EditorDialog>
    </>
  );
}

function BackLink() {
  return (
    <a className="sheet-back" href={routeHash({ kind: "projects" })}>
      <ChevronLeft size={17} aria-hidden="true" />
      プロジェクトの一覧
    </a>
  );
}

function ProjectSheet({
  status,
  project,
  redraw,
  onRefresh,
}: {
  status: ConsoleStatus;
  project: ConsoleProjectItem;
  redraw: () => void;
  onRefresh: Refresh;
}) {
  const { settings, changed, overwritten, change, discard } = useDraft(project, redraw);
  const [rule, setRule] = React.useState<{ open: boolean; text: string | null }>({
    open: false,
    text: null,
  });
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const others = status.projects.filter((p) => p.id !== project.id);
  const invalid = !BASE_BRANCH.test(settings.base);

  const pending = settings.shared.find((s) => s.to === rule.text);
  const saveRule = (text: string, projects: string[]) => {
    const { rules, shared } = settings;
    // 保存前に何度直しても、ほかのプロジェクトでは保存済みの文を置き換える
    const next = { from: pending ? pending.from : rule.text, to: text, projects };
    change({
      rules: rule.text === null ? [...rules, text] : rules.map((r) => (r === rule.text ? text : r)),
      shared: [
        ...shared.filter((s) => s !== pending),
        ...(next.from !== text || ruleTargets(next, others).length ? [next] : []),
      ],
    });
  };
  const save = async () => {
    if (busy || invalid) return;
    setBusy(true);
    setError("");
    const body: ProjectSettingsInput = {
      id: project.id,
      expected_updated_at: project.updated_at,
      display_name: settings.display_name.trim() || null,
      emoji: settings.emoji || null,
      branch_policy: { mode: settings.mode, base: settings.base },
      default_requires: settings.requires,
      brief_rules: settings.rules,
      shared_rules: settings.shared.filter(
        (s) => s.projects.length && settings.rules.includes(s.to),
      ),
    };
    try {
      const { skipped } = (await (await postJson("/api/projects/settings", body)).json()) as {
        skipped: string[];
      };
      await onRefresh();
      discard();
      if (skipped.length) {
        const names = others.filter((p) => skipped.includes(p.id)).map(projectDisplayName);
        showToast(`${names.join("・")} には規則を反映できませんでした`, "error");
      } else showToast("保存しました");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack project-sheet" data-project={project.id}>
      <BackLink />
      <header className="sheet-head">
        <ProjectTileMark projectId={project.id} emoji={project.emoji ?? ""} />
        <div>
          <h2>{projectDisplayName(project)}</h2>
          {project.repo ? (
            <a href={`https://github.com/${project.repo}`} target="_blank" rel="noreferrer">
              {project.repo}
              <ExternalLink size={13} aria-hidden="true" />
            </a>
          ) : (
            <span>リポジトリなし</span>
          )}
        </div>
        <ArchiveButton
          project={project}
          onArchived={() => {
            drafts.delete(project.id);
            window.location.hash = routeHash({ kind: "projects" });
            void onRefresh();
            showToast(`${projectDisplayName(project)} をアーカイブしました`);
          }}
        />
      </header>
      <section className="card sheet" aria-label={`${projectDisplayName(project)} の設定`}>
        <Section title="名前とアイコン">
          <NameFields
            projectId={project.id}
            name={settings.display_name}
            placeholder={project.name}
            emoji={settings.emoji}
            onChange={change}
          />
        </Section>
        <Section title="ブランチ運用" hint="Worker の変更をリポジトリに入れる方法">
          <BranchFields mode={settings.mode} base={settings.base} onChange={change} />
        </Section>
        <Section title="必要なツール" hint="このツールがあるマシンだけで実行します">
          <ToolFields requires={settings.requires} onChange={(requires) => change({ requires })} />
        </Section>
        <Section title="作業フォルダ" hint="各マシンにある既存のクローンの場所" wide>
          <FolderRows status={status} project={project} onSaved={onRefresh} />
        </Section>
        <Section title="Worker への規則" hint="指示書の末尾に、この順で追加されます" wide>
          <RuleList
            rules={settings.rules}
            shared={settings.shared}
            others={others}
            onMove={(from, to) => {
              const rules = [...settings.rules];
              rules.splice(to, 0, ...rules.splice(from, 1));
              change({ rules });
            }}
            onEdit={(text) => setRule({ open: true, text })}
            onDelete={(text) =>
              change({
                rules: settings.rules.filter((r) => r !== text),
                shared: settings.shared.filter((s) => s.to !== text),
              })
            }
          />
        </Section>
      </section>
      {changed.length ? (
        <section className="save-bar" aria-label="保存していない変更">
          <span>
            保存していない変更：{changed.join("・")}
            {/* 保存中に届く新しい値は、この画面の変更そのもの */}
            {overwritten.length && !busy ? (
              <span className="save-note">
                {overwritten.join("・")}
                は、別の画面で変更されています。保存すると、この画面の内容で上書きします
              </span>
            ) : null}
            {error ? (
              <span role="alert" className="save-note">
                {error}
              </span>
            ) : null}
          </span>
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => {
              setError("");
              discard();
            }}
          >
            <Undo2 size={15} />
            元に戻す
          </button>
          <button
            type="button"
            className="pl-save"
            disabled={busy || invalid}
            aria-busy={busy}
            onClick={() => void save()}
          >
            {busy ? "保存中" : "保存"}
          </button>
        </section>
      ) : null}
      <RuleDialog
        open={rule.open}
        rule={rule.text}
        initial={
          pending?.projects ??
          others
            .filter((p) => rule.text !== null && briefRules(p.config).includes(rule.text))
            .map((p) => p.id)
        }
        project={project}
        others={others}
        taken={settings.rules}
        onSave={saveRule}
        onClose={() => setRule((r) => ({ ...r, open: false }))}
      />
    </div>
  );
}

function NewProject({ status, onRefresh }: { status: ConsoleStatus; onRefresh: Refresh }) {
  const [input, setInput] = React.useState<ProjectCreateInput>({
    repo: "",
    display_name: "",
    emoji: "",
    branch_policy: { mode: "pr", base: "main" },
    default_requires: [],
    rules_from: null,
  });
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const change = (patch: Partial<ProjectCreateInput>) => {
    setInput((now) => ({ ...now, ...patch }));
    setError("");
  };
  // GitHub の URL を貼っても登録できるようにする
  const repo = input.repo
    .trim()
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/(\.git)?\/?$/, "");
  const valid = /^[\w.-]+\/[\w.-]+$/.test(repo) && BASE_BRANCH.test(input.branch_policy.base);
  const sources = status.projects.filter((p) => briefRules(p.config).length);
  const submit = async () => {
    if (busy || !valid) return;
    setBusy(true);
    try {
      const body: ProjectCreateInput = {
        ...input,
        repo,
        display_name: input.display_name?.trim() || null,
        emoji: input.emoji || null,
      };
      const { id } = (await (await postJson("/api/projects/create", body)).json()) as {
        id: string;
      };
      await onRefresh();
      window.location.hash = routeHash({ kind: "projects", projectId: id });
      showToast("プロジェクトを追加しました。各マシンでフォルダを確認します");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="stack project-sheet"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <BackLink />
      <Card title="プロジェクトを追加" className="sheet">
        <Section title="リポジトリ" hint="GitHub の owner/name、または URL">
          <input
            className="pl-input"
            aria-label="リポジトリ"
            placeholder="owner/name"
            autoCapitalize="none"
            spellCheck={false}
            value={input.repo}
            onChange={(e) => change({ repo: e.target.value })}
          />
        </Section>
        <Section title="名前とアイコン">
          <NameFields
            projectId={repo}
            name={input.display_name ?? ""}
            placeholder={repo.split("/")[1] || "リポジトリ名"}
            emoji={input.emoji ?? ""}
            onChange={change}
          />
        </Section>
        <Section title="ブランチ運用" hint="Worker の変更をリポジトリに入れる方法">
          <BranchFields
            {...input.branch_policy}
            onChange={(patch) => change({ branch_policy: { ...input.branch_policy, ...patch } })}
          />
        </Section>
        <Section title="必要なツール" hint="このツールがあるマシンだけで実行します">
          <ToolFields
            requires={input.default_requires}
            onChange={(default_requires) => change({ default_requires })}
          />
        </Section>
        <Section title="Worker への規則" hint="追加した後に編集できます">
          <select
            className="pl-input"
            aria-label="規則をコピーするプロジェクト"
            value={input.rules_from ?? ""}
            onChange={(e) => change({ rules_from: e.target.value || null })}
          >
            <option value="">コピーしない</option>
            {sources.map((p) => (
              <option key={p.id} value={p.id}>
                {projectDisplayName(p)} からコピー（{briefRules(p.config).length} 件）
              </option>
            ))}
          </select>
        </Section>
      </Card>
      {error ? (
        <p role="alert" className="form-error">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <a className="btn-secondary" href={routeHash({ kind: "projects" })}>
          キャンセル
        </a>
        <button type="submit" className="pl-save" disabled={busy || !valid} aria-busy={busy}>
          {busy ? "追加中" : "追加"}
        </button>
      </div>
    </form>
  );
}

function ArchivedRow({
  project,
  onRefresh,
}: { project: ConsoleArchivedProject; onRefresh: Refresh }) {
  const [busy, setBusy] = React.useState(false);
  const restore = async () => {
    setBusy(true);
    try {
      await postJson("/api/projects/archive", { id: project.id, archived: false });
      await onRefresh();
      showToast(`${projectDisplayName(project)} を戻しました`);
    } catch (e) {
      showToast(errorText(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="archived-row">
      <ProjectMark project={project} />
      <span>{projectDisplayName(project)}</span>
      <button
        type="button"
        className="link-button"
        aria-label={`${projectDisplayName(project)} をアーカイブから戻す`}
        disabled={busy}
        onClick={() => void restore()}
      >
        戻す
      </button>
    </div>
  );
}

function ProjectList({
  status,
  current,
  onRefresh,
}: { status: ConsoleStatus; current?: string; onRefresh: Refresh }) {
  return (
    <nav className="card project-list" aria-label="プロジェクトの一覧">
      {status.projects.map((project) => {
        const ready = readyMachines(status, project);
        return (
          <a
            key={project.id}
            href={routeHash({ kind: "projects", projectId: project.id })}
            aria-current={project.id === current ? "page" : undefined}
          >
            <ProjectMark project={project} />
            <b>{projectDisplayName(project)}</b>
            {drafts.has(project.id) ? (
              <span className="unsaved">未保存</span>
            ) : (
              <span
                className="state"
                data-tone={ready.length ? "ok" : "warn"}
                title={`作業を開始できるマシン：${ready.map((m) => m.name).join("・") || "なし"}`}
              >
                <i />
                {ready.length} 台
              </span>
            )}
            <small>{project.repo ?? "リポジトリなし"}</small>
          </a>
        );
      })}
      {status.archived_projects.length ? (
        <Disclosure
          label={`アーカイブ済み（${status.archived_projects.length}）`}
          icon={<Archive size={15} />}
        >
          {status.archived_projects.map((project) => (
            <ArchivedRow key={project.id} project={project} onRefresh={onRefresh} />
          ))}
        </Disclosure>
      ) : null}
    </nav>
  );
}

export function ProjectsPage({
  status,
  projectId,
  onRefresh,
}: { status: ConsoleStatus; projectId?: string; onRefresh: Refresh }) {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  const creating = projectId === NEW_PROJECT;
  const project = creating
    ? undefined
    : (status.projects.find((p) => p.id === projectId) ?? status.projects[0]);
  return (
    // 狭い画面では、選ぶまでは一覧だけを、選んだ後は設定だけを表示する
    <div className="projects" data-open={projectId !== undefined}>
      <ProjectList status={status} current={project?.id} onRefresh={onRefresh} />
      {creating ? (
        <NewProject status={status} onRefresh={onRefresh} />
      ) : project ? (
        <ProjectSheet
          key={project.id}
          status={status}
          project={project}
          redraw={redraw}
          onRefresh={onRefresh}
        />
      ) : (
        <Card title="プロジェクト">
          <p className="rd-empty">
            プロジェクトはまだ登録されていません。「プロジェクトを追加」から登録できます
          </p>
        </Card>
      )}
    </div>
  );
}
