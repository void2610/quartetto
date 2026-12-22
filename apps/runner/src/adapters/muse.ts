// muse アダプター (9.4)。qt-muse は 操作ホストにあり、自ホストとしてローカルで実行する (MU-01, FIX-32 (5))。
// 別の Mac を指すときの経路は RL-07 が ~/.ssh/quartetto/config に書いた Host (中継経由) に任せる。
// ssh の引数に鍵や ProxyCommand は足さない (config が持つ)。
// MU-04 の状態変換と、done のときの EX-05 検証を行う。
// 実物の $.process.run は引数ベクタを1つの配列で受け、{ exitCode, stdout, stderr } を返す。
import {
  MuseNotSent,
  isMuseNotSentReason,
  isMuseOutgoingMessage,
} from "@quartetto/core/pure/muse-run";
import {
  type AgentAdapter,
  type ExecStatus,
  type LeaseWithContext,
  leaseConfigNullable,
  leaseConfigString,
} from "@quartetto/core/pure/worker";
import type { Caps } from "../caps.js";
import { runArgvOnHost } from "../host-shell.js";
import { resolveHubUrl } from "../hub-url.js";
import { state } from "../state.js";
import { preservesWorkspace } from "../task-waiting.js";
import { InstructionRejected } from "./instruction-error.js";
import type { ThreadControl } from "./registry.js";
import { verifyFinished } from "./verify.js";

interface QtMuseOutput {
  lease_id?: string;
  task_id?: string;
  permission_digest?: string;
  approval_evidence?: unknown;
  ok?: boolean;
  /** 明示 false は、停止ボタンを1つも押していないこと。旧版の応答では欠落する。 */
  clicked?: boolean;
  /** 一時表示まで確認したが、再読み込み後の履歴には未確認。 */
  queued?: boolean;
  state?: string;
  task_url?: string;
  last_messages?: string[];
  approval_request?: string;
  /** 許可のカードが求めている内容の文 */
  permission_request?: string;
  /** 許可の求めが出ているサイドチャットの見出し (開いている会話に無いときだけ) */
  permission_chat_title?: string;
  /** approve で別のサイドチャットのボタンを押したとき、その見出し */
  chat_title?: string;
  /** 押した許可カードの種類。古い qt-muse では来ない */
  card_kind?: string;
  /** 押したボタンの文。古い qt-muse では来ない */
  button?: string;
  /** Muse 側の応答エラーの文 */
  muse_error?: string;
  report?: Record<string, unknown> | null;
  diagnostics?: string;
  error?: string;
  /** MU-20: 右のパネルのアバターの下の表示 (このスレッドの状態) */
  panel_status?: string | null;
  /** 活動項目の候補はあるが、この lease のものと確定できないときだけ unknown */
  panel_state?: "unknown";
  /** 会話の列に停止ボタンが見えるか。古い qt-muse では来ない */
  stop_visible?: boolean;
  /** panel が作業中表示か。読めなければ null */
  busy?: boolean | null;
  /** 実行中に送った文のうち、実行が終わっても会話に入らなかったものの頭 */
  queued_reply_lost?: string[];
  /** files cat の結果 */
  content?: string;
  /** list の結果 */
  tasks?: { task_url: string; title: string }[];
  /** history の結果。role は human / muse / tool */
  messages?: { role: string; text: string }[];
  /** archive の結果。archived が false なら reason に理由 (not_in_list / main_chat) */
  archived?: boolean;
  reason?: string;
  /** WK-10 改: このスレッドのものと確定できた項目だけの最後の経過 */
  panel_active_lines?: string[];
  /** このスレッドのものと確定できた項目のうち、済みの印が付いていないものの数 */
  thread_open_items?: number | null;
  panel_active_last?: string | null;
  observation_timed_out?: boolean;
  busy_reason?: "profile_lock";
}

/** 診断の保存先は、qt-muse が実際に書けたときだけ入れる。書けなかった理由は error の文に入っている */
export function diagnosticsNote(out: QtMuseOutput): string {
  return out.diagnostics ? `診断の保存先: ${out.diagnostics} ` : "";
}

/** 停滞の検知と note に入れる、パネルの経過の行の数 */
const ACTIVE_LINES_IN_CONTENT = 3;

/** WK-10 改: 停滞の検知に使う、そのスレッド自身の中身 (最後の発言、アバターの下の表示、このスレッドのものと確定できた経過)。
 *  Muse は1つの応答のあいだ会話に何も出さずに作業するため、表示や経過の手順が進めば動いているとみなす */
/** 報告なしの done と読んだときの手がかり。作業中を取り違えたときに、どの信号が外れたかを Hub の記録から見分ける */
export function museDoneSignals(out: QtMuseOutput): string {
  if (out.panel_state === "unknown" || out.panel_status === "unknown") {
    return "（Muse のパネル: unknown）";
  }
  const parts = [
    ...(out.panel_status ? [`Muse のパネル: ${out.panel_status}`] : []),
    ...(out.thread_open_items === undefined || out.thread_open_items === null
      ? []
      : [`このスレッドの済んでいない項目: ${out.thread_open_items} 件`]),
  ];
  return parts.length > 0 ? `（${parts.join("・")}）` : "";
}

function lastMuseReply(out: QtMuseOutput): string {
  // 送信した指示書や追加指示で停滞時間をリセットしない。
  const last = [...(out.last_messages ?? [])].reverse().find((text) => {
    const line = text.trim();
    return line && !isMuseOutgoingMessage(line);
  });
  return last?.replace(/\s+/g, " ").trim() ?? "";
}

export function museThreadContent(out: QtMuseOutput): string {
  if (!out.last_messages?.length) return "";
  const message = lastMuseReply(out).slice(0, 500);
  const parts = message ? [message] : [];
  const panelUnknown = out.panel_state === "unknown" || out.panel_status === "unknown";
  const shown = panelUnknown ? "" : (out.panel_status?.trim() ?? "");
  if (shown) parts.push(message ? `表示: ${shown}` : shown);
  const steps = panelUnknown ? [] : (out.panel_active_lines ?? []).slice(-ACTIVE_LINES_IN_CONTENT);
  if (steps.length > 0) parts.push(`経過: ${steps.join(" → ")}`);
  return parts.join(" / ");
}

/** 見張りの急かしの判断と Hub の記録に使う信号。読めなかった値は null にそろえる */
export function museWatchSignals(out: QtMuseOutput): {
  stop_visible: boolean | null;
  busy: boolean | null;
  panel_status: string | null;
  panel_state?: "unknown";
  last_message_head: string | null;
  thread_open_items: number | null;
  panel_active_last: string | null;
} {
  const head = lastMuseReply(out).slice(0, 40);
  const panelUnknown = out.panel_state === "unknown" || out.panel_status === "unknown";
  return {
    stop_visible: out.stop_visible ?? null,
    busy: panelUnknown ? null : (out.busy ?? null),
    panel_status: panelUnknown ? "unknown" : (out.panel_status ?? null),
    ...(panelUnknown ? { panel_state: "unknown" as const } : {}),
    last_message_head: head || null,
    thread_open_items: panelUnknown ? null : (out.thread_open_items ?? null),
    // 経過の行は照合できた項目のものと分かるときだけ運ぶ (ほかのスレッドの行を混ぜない)
    panel_active_last:
      !panelUnknown && (out.thread_open_items ?? 0) >= 1 ? (out.panel_active_last ?? null) : null,
  };
}

/** Muse 側の応答エラーを示す文面。起床ループはこの文面を見て mod が自分で続きを頼む */
export const MUSE_ERROR_MESSAGE = "Muse 側の応答がエラーで途切れました";

/** tools/qt-muse/src/lock.ts のプロファイルのロックを待つ上限 (lock.ts の既定と同じ値) */
export const QT_MUSE_LOCK_WAIT_MS = 120_000;
/** ロックを取ってからの1回分の上限。測った実測 71〜80 秒に余裕を足した値 */
export const QT_MUSE_RUN_MS = 90_000;
/** qt-muse の1回の呼び出しに待つ時間。ロック待ちの上限＋1回分を下回ると、順番待ちの間に Runner の send・status・close が切れる */
export const QT_MUSE_TIMEOUT_MS = QT_MUSE_LOCK_WAIT_MS + QT_MUSE_RUN_MS;
/** 報告の無い応答の終わりを止まりと読むまでの猶予。Muse は受けた旨だけ返して一度終わり、続けて作業に戻ることがある */
export const MUSE_DONE_NO_REPORT_GRACE_MS = 3 * 60_000;

export function sshHost(lease: LeaseWithContext): string {
  // qt-muse を実行する Mac (Muse のエージェントの control_host のホストの config.ssh_host)
  return leaseConfigString(lease, "ssh_host");
}

function macAccessOf(lease: LeaseWithContext): string | null {
  // 台の決まった lease は、そのホストが許す使い方 (access_policy) だけを渡す
  if (lease.host) return lease.host.access_policy?.trim() || null;
  // 台の決まらない lease は、エージェントの行の config.mac_access が許可の範囲。
  // 許していなければ null を登録する (鍵が無いのは誤り。旧 executors の行は読まない)
  return leaseConfigNullable(lease, "mac_access")?.trim() || null;
}

function taskUrl(lease: LeaseWithContext): string {
  const url = lease.lease.external_ref?.task_url;
  if (typeof url !== "string" || !url) throw new Error("lease に task_url がありません");
  return url;
}

const GENERIC_BRANCHES = new Set(["main", "master", "develop", "development", "trunk"]);

/**
 * 活動項目やその詳細に出れば、この lease のものと確定できる固有文字列。
 * Muse は発言を出さずに作業することがあるため、会話側の跡の代わりの裏付けとして使う。
 * 作業場所は Muse が clone 先を選ぶことが多いので、task の短い形を含む名前も入れる
 * (例: 作業場所の末尾が task の頭4文字を含む形)。
 */
export function musePanelIdentityTokens(lease: LeaseWithContext): string[] {
  const tokens = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const token = value.trim();
    if (token.length >= 7 && !GENERIC_BRANCHES.has(token.toLowerCase())) tokens.add(token);
  };
  const addId = (id: string | null | undefined) => {
    add(id);
    const match = /^(lse|tsk)_([0-9a-z]+)$/i.exec(id ?? "");
    if (!match) return;
    const prefix = (match[1] ?? "").toLowerCase();
    const suffix = (match[2] ?? "").toLowerCase();
    add(`${prefix}_${suffix.slice(0, 8)}`);
    add(`${prefix}${suffix.slice(0, 4)}`);
  };
  addId(lease.lease.id);
  addId(lease.task?.id ?? lease.lease.task_id);
  add(lease.lease.external_ref?.brief_branch);
  add(lease.lease.external_ref?.branch);
  for (const key of ["prepared_workdir", "workdir"] as const) {
    const workdir = lease.lease.external_ref?.[key];
    add(workdir);
    if (typeof workdir === "string") {
      const base = workdir.replace(/\/+$/, "").split("/").at(-1);
      // 末尾だけではリポジトリ名のような共通名と区別できないため、固有の断片を含むときだけ使う
      if (base && [...tokens].some((token) => base.toLowerCase().includes(token.toLowerCase()))) {
        add(base);
      }
    }
  }
  return [...tokens];
}

/** MU-16: Muse は自分の安全確認で git・pnpm を止め、定期報告を自作するため、決まった前置きを付ける */
export function museBriefSection(
  repo: string | null,
  macAccess: string | null = null,
  hostId: string | null = null,
  hubUrl?: string,
): string {
  const httpsOrigin = `https://github.com/${repo ?? "<owner>/<repo>"}.git`;
  const clone = repo
    ? `\`git clone ${httpsOrigin}\` で clone する`
    : "指示書の対象の GitHub リポジトリを https の URL で clone する";
  // 人間が Mac の利用を許したときは台の access_policy (台の決まらない lease はエージェントの config.mac_access) にその範囲を書く
  const macRules = macAccess
    ? [
        hostId
          ? `- この作業で接続してよいホストは ${hostId} だけで、次の範囲で許可されている：${macAccess}。ほかのホストには入らない。接続や操作の承認が要るときは、そのまま求めてよい`
          : `- 人間の Mac への接続は、次の範囲で許可されている：${macAccess}。それ以外の Mac には入らない。接続や操作の承認が要るときは、そのまま求めてよい`,
        "- Mac へは Tailscale の ssh を使わず、qt-muse-ssh で入る。鍵は環境変数 QT_MUSE_KEY にある。鍵の値を会話・出力・ファイルに書かない",
        `- 道具は \`curl -fsSL -H "Authorization: Bearer $QT_MUSE_KEY" ${resolveHubUrl(hubUrl)}/v1/muse/tool -o ~/qt-muse-ssh.cjs\` で取る。リポジトリの clone は要らない`,
        "- 入るときは `node ~/qt-muse-ssh.cjs ssh <host> <コマンド>` (例: `node ~/qt-muse-ssh.cjs ssh <host> hostname`)。1時間で切れる証明書は道具が期限前に取り直す。ssh を直接使うときは先に `node ~/qt-muse-ssh.cjs setup <host>` を実行し、`ssh -F ~/.ssh/quartetto/config <host>` で入る",
        "- QT_MUSE_KEY や node が無いなどで入れないときは、試したコマンドと生の出力を貼って needs_input で止まる",
      ]
    : ["- 人間の Mac へ SSH しない。Mac の上の作業が要るときは needs_input で知らせる"];
  return [
    "# Muse への決まり",
    `- Muse のクラウドで新しく作業フォルダを用意するときは、${clone}。その中で git の操作 (add、commit、pull --rebase、QT-BRANCH への push) と、パッケージの install・ビルド・テスト・整形を実行してよい。これについて改めて許可を求めない`,
    `- Muse のクラウドの既存クローンでは、SSH（github.com:22）は Muse の実行先で落ちるため、push の前に \`git remote get-url --push origin\` で確かめ、対象の HTTPS URL と違えば \`git remote set-url origin ${httpsOrigin}\` で合わせ（push 専用 URL があれば \`git remote set-url --push origin ${httpsOrigin}\` でも合わせる）、origin の QT-BRANCH へ push する`,
    "- 定期報告 (cron、watchdog、heartbeat、リマインド) を作らない。報告は、終わったときと止まる必要があるときの1回ずつ",
    "- 裏で走らせたコマンドの結果が自動で届くのを待ち続けない。数分ごとに出力と終了状態を自分で見に行き、終わっていればすぐ次の手順へ進む",
    "- 1分を超えそうなコマンド (ビルド、大きなデータの計算、録画) は、出力をファイルに書かせて裏で走らせ、数分おきにそのファイルを見て、進み具合を1行書く。大きなデータを処理する前に一部で試して長さを見積もり、長すぎれば作りを直してから走らせる。",
    ...macRules,
    "- 止まるときは、試したコマンドと、その生の出力を貼る",
    "- 済んだかどうかは生の出力 (コマンド、終了コード、件数、コミットのハッシュ) で示す",
    "",
  ].join("\n");
}

/** 指示書の「# 報告」の節 (MU-09) の前に MU-16 の節を入れる。見つからなければ末尾に足す */
export function withMuseSection(
  brief: string,
  repo: string | null,
  macAccess: string | null = null,
  hostId: string | null = null,
  hubUrl?: string,
): string {
  const section = museBriefSection(repo, macAccess, hostId, hubUrl);
  const at = brief.search(/^# 報告[ \t]*$/m);
  if (at < 0) return `${brief.replace(/\n*$/, "\n\n")}${section}`;
  return `${brief.slice(0, at)}${section}\n${brief.slice(at)}`;
}

/** トークンの値を指示書に書かないため、引換コードと Muse の鍵での受け取り方だけを載せる */
export function museOrganizerRedeemBrief(hubUrl: string, redeemCode: string): string {
  const hub = resolveHubUrl(hubUrl);
  return [
    "# 整理役のトークンの引換",
    "",
    "- Hub の認証のトークンはまだ渡されていません。ほかの作業の前に、下の1回限りの引換コードを Muse の鍵で Hub に出して、整理役のトークンを受け取ります。引換コードは1回だけ使えるので、受け取り直しはしません。",
    "- Muse の鍵は環境変数 `QT_MUSE_KEY` にあります。無ければ `~/.config/quartetto/muse-key` を読みます。鍵・引換コード・トークンの値は表示・記録・報告に出しません。",
    "- 次を1つのシェルで続けて実行し、受け取ったトークンを `QT_ORGANIZER_TOKEN` に入れます:",
    "",
    "```sh",
    "QT_MUSE_KEY=${QT_MUSE_KEY:-$(cat ~/.config/quartetto/muse-key)}",
    `QT_ORGANIZER_TOKEN=$(curl -fsS -X POST -H "Authorization: Bearer $QT_MUSE_KEY" -H 'content-type: application/json' -d '{"code":"${redeemCode}"}' ${hub}/v1/organizer/token | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')`,
    "```",
    "",
    '- 以後の Hub への curl には、すべて `-H "Authorization: Bearer $QT_ORGANIZER_TOKEN"` を付けます。シェルを変えたら変数が消えるので、同じシェルで続けます。',
    "- 引換に失敗したら、引換コードを出し直さず、値を含めない生の出力を添えて status: needs_input で止まります。",
    "",
  ].join("\n");
}

export async function runQtMuse(
  caps: Caps,
  lease: LeaseWithContext,
  args: string[],
): Promise<QtMuseOutput> {
  if (
    lease.runnerPermissionDigest &&
    !caps.museControl &&
    (args[0] === "approve" || args[0] === "deny")
  ) {
    const out = await runQtMuseOnHost(caps, sshHost(lease), [
      "decision",
      "--choice",
      args[0],
      "--task",
      taskUrl(lease),
      "--card",
      lease.runnerPermissionDigest,
      "--lease-id",
      lease.lease.id,
      "--task-id",
      String(lease.lease.task_id),
    ]);
    if (!out.ok) throw new Error(out.error ?? "Muse の許可操作を確認できません");
    return out;
  }
  if (lease.lease.external_ref?.runner_request_id) {
    const control = caps.museControl;
    const task_id = lease.lease.task_id;
    if (!control || control.host !== lease.agent?.config?.control_host || !task_id)
      throw new Error("Muse の操作ホストまたは担当タスクが一致しません");
    const request = { lease_id: lease.lease.id, task_id, args };
    // 送信は順番待ち、画面での送信と確認、SSH の接続と終了の余裕をそれぞれ取る。
    // status のロックは最長2秒、画面は60秒。接続と終了を含めても通常の
    // 書き込みと同じ210秒待つ必要はない。時間切れから停止や完了を推測しない。
    const timeout =
      args[0] === "submit"
        ? QT_MUSE_LOCK_WAIT_MS + 240_000 + 20_000
        : args[0] === "status" || args[0] === "lookup"
          ? 80_000
          : QT_MUSE_TIMEOUT_MS;
    const invoke = async (operation: typeof request) => {
      try {
        return await control.run(operation, timeout);
      } catch (e) {
        if (e instanceof Error && e.name === "TimeoutError") {
          if (args[0] === "status") return null;
          throw new Error("muse_command_timeout");
        }
        throw e;
      }
    };
    let result = await invoke(request);
    if (!result) return { state: "busy", observation_timed_out: true };
    let out = parseMuseOutput(result);
    if (out.state === "not_submitted") {
      // エラー文だけで未送信とは判断しない。照合済みの会話も未送信には戻さない。
      if (
        (args[0] === "submit" || args[0] === "lookup") &&
        out.lease_id === request.lease_id &&
        out.task_id === request.task_id &&
        isMuseNotSentReason(out.reason) &&
        out.task_url === undefined &&
        out.ok !== true &&
        lease.lease.external_ref?.task_url == null
      )
        throw new MuseNotSent(out.reason, out.lease_id, out.task_id);
      throw new Error("Muse の未送信記録と担当が一致しません");
    }
    // Old controllers reject the flag before any browser operation. Only that
    // explicit answer falls back to the original read-only status request.
    if (
      args[0] === "status" &&
      args.at(-1) === "--short-profile-lock" &&
      out.state === "failed" &&
      out.error === "Runner が依頼できない Muse 操作です"
    ) {
      result = await invoke({ ...request, args: args.slice(0, -1) });
      if (!result) return { state: "busy", observation_timed_out: true };
      out = parseMuseOutput(result);
    }
    if (args[0] === "status" && out.state === "missing_launch_receipt") return out;
    if ((args[0] === "status" || args[0] === "cancel") && out.state === "busy") return out;
    // SSH の接続先によっては qt-muse が失敗しても終了コードが 0 になる。
    if (result.exitCode !== 0 || out.error != null || out.ok === false)
      throw new Error(out.error ?? "Muse の操作を確認できません");
    return out;
  }
  return runQtMuseOnHost(caps, sshHost(lease), args);
}

export async function runQtMuseOnHost(
  caps: Caps,
  host: string,
  args: string[],
  timeoutMs: number = QT_MUSE_TIMEOUT_MS,
): Promise<QtMuseOutput> {
  // qt-muse はページを開いて操作の結果 (カードが消えた・返信が入った) まで待つので、既定の30秒では切れる
  const { result } = await runArgvOnHost(caps, host, ["qt-muse", ...args], timeoutMs);
  return parseMuseOutput(result);
}
function parseMuseOutput(result: { stdout: string; exitCode: number }): QtMuseOutput {
  const line = result.stdout.trim().split("\n").pop();
  // SSH やブラウザのログには指示書などが含まれ得るため、そのまま Hub に渡さない。
  if (!line)
    throw new Error(result.exitCode === 255 ? "muse_transport_failed" : "muse_empty_output");
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("muse_invalid_output");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("muse_invalid_output");
  return value as QtMuseOutput;
}

/**
 * 使える Muse の agent の ssh_host (見回りが qt-muse を動かす Mac)。Muse の agent が無ければ null。
 * ssh_host は登録で必須なので、無ければ補わずに投げる
 */
type Rows = {
  items?: { id?: string; kind?: string; enabled?: boolean; config?: Record<string, unknown> }[];
};

/** Muse を操作するブラウザが動く台の ssh_host (Muse のエージェントの control_host のホスト)。使える Muse が無ければ null */
export function museHostOf(agentsOut: unknown, hostsOut: unknown): string | null {
  const agent = ((agentsOut as Rows).items ?? []).find(
    (a) => a.kind === "muse" && a.enabled !== false,
  );
  if (!agent) return null;
  const control = agent.config?.control_host;
  const host = ((hostsOut as Rows).items ?? []).find((h) => h.id === control);
  const sshHost = host?.config?.ssh_host;
  if (typeof sshHost !== "string" || !sshHost) {
    throw new Error(
      `agent ${String(agent.id)} の control_host のホスト ${String(control)} に config.ssh_host がありません`,
    );
  }
  return sshHost;
}

/** lease のサブチャットをアーカイブして Muse の一覧から外す。したことを1行で返す */
export async function archiveMuseThread(
  caps: Caps,
  lease: LeaseWithContext,
): Promise<string | null> {
  const url = lease.lease.external_ref?.task_url;
  if (typeof url !== "string" || !url) return null;
  // 人間がそのスレッドで直接続けている (人間が止めた・人間を待つタスク) ので一覧から外さない
  if (lease.task && preservesWorkspace(lease.task as Parameters<typeof preservesWorkspace>[0]))
    return `Muse のサブチャットは人間が使うタスクのものなので残しました (${url})`;
  let out = await runQtMuse(caps, lease, ["archive", "--task", url]);
  // 一覧の読み込みが遅いと押した後に消えたかを見届けられず落ちるが、やり直すと通る
  if (out.archived !== true && out.archived !== false)
    out = await runQtMuse(caps, lease, ["archive", "--task", url]);
  if (out.archived === true) return `Muse のサブチャットをアーカイブしました (${url})`;
  if (out.archived === false)
    return `Muse のサブチャットはアーカイブしませんでした (${out.reason ?? "理由不明"})`;
  throw new Error(
    `qt-muse archive に失敗しました: ${out.error ?? out.state ?? "不明"}${out.diagnostics ? ` (診断: ${out.diagnostics})` : ""}`,
  );
}

function forgetDoneNoReport(leaseId: string): void {
  if (!(leaseId in state.museDoneNoReport)) return;
  const { [leaseId]: _, ...rest } = state.museDoneNoReport;
  state.museDoneNoReport = rest;
}

export function museThreadControl(caps: Caps): ThreadControl | null {
  if (!caps.museControl) return null;
  return {
    host: caps.museControl.host,
    lookup: async (lease, reconnect) =>
      (await runQtMuse(caps, lease, reconnect ? ["lookup", "--refresh"] : ["lookup"])).task_url,
    // Stop 非表示でも、このスレッドの未完了項目が残ることがある。欠落は 0 件と見なさない。
    stopped: (status) =>
      status.state === "working" &&
      status.stop_visible === false &&
      status.busy === false &&
      status.thread_open_items === 0,
  };
}

export function createMuseAdapter(caps: Caps, now: () => number = Date.now): AgentAdapter {
  const qtMuse = (lease: LeaseWithContext, args: string[]) => runQtMuse(caps, lease, args);
  // 停止を受け付けた記録が付くと、Runner は同じ要求を再送しない。
  const stop = async (
    lease: LeaseWithContext,
    options?: { shortProfileLock?: boolean },
  ): Promise<"clicked" | "not_clicked" | "unconfirmed" | undefined> => {
    try {
      const args = ["cancel", "--task", taskUrl(lease)];
      if (options?.shortProfileLock) args.push("--short-profile-lock");
      const out = await qtMuse(lease, args);
      if (out.state === "busy")
        return !options?.shortProfileLock || out.busy_reason === "profile_lock"
          ? "not_clicked"
          : "unconfirmed"; // ロック待ちではまだブラウザを操作していない。
      if (out.ok !== true) return "unconfirmed";
      if (out.clicked === false) return "not_clicked";
      // Older controllers confirmed receipt without reporting whether they clicked.
      return out.clicked === true ? "clicked" : undefined;
    } catch {
      // 操作後に接続が切れた可能性がある。クリックなしの明示応答とは分ける。
      return "unconfirmed";
    }
  };

  return {
    kind: "muse",

    async start(lease, brief, options) {
      const owner = options?.beforeLaunch
        ? { muse_control_host: lease.agent?.config?.control_host }
        : {};
      const goal = withMuseSection(
        brief,
        lease.project.repo,
        macAccessOf(lease),
        lease.host?.id ?? null,
        options?.hubUrl,
      );
      await options?.beforeLaunch?.(owner);
      // MU-03 の submit は --goal-file が正。ファイルが要らない --goal で指示書を渡す
      const out = await qtMuse(lease, ["submit", "--goal", goal]);
      if (!out.task_url)
        throw new Error(`qt-muse submit が task_url を返しませんでした: ${out.error ?? ""}`);
      return { external_ref: { ...owner, task_url: out.task_url } };
    },

    async status(lease): Promise<ExecStatus> {
      const owner = lease.task ? ["--lease-id", lease.lease.id, "--task-id", lease.task.id] : [];
      const identity = musePanelIdentityTokens(lease).flatMap((token) => [
        "--identity-token",
        token,
      ]);
      const stopRecheck =
        caps.museControl &&
        lease.lease.external_ref?.runner_request_id &&
        lease.lease.external_ref?.cancel_requested === true;
      const out = await qtMuse(lease, [
        "status",
        "--task",
        taskUrl(lease),
        ...owner,
        ...identity,
        ...(stopRecheck ? ["--short-profile-lock"] : []),
      ]);
      if (out.state === "missing_launch_receipt")
        return {
          state: "working",
          observation_blocker: "muse_launch_receipt_missing",
          note: "操作先で Muse の起動記録を確認できません",
        };
      // ほかの qt-muse がプロファイルを使っていて読めなかっただけなので、Muse の状態は前のまま次の見回りで取り直す
      if (out.state === "busy") {
        return {
          state: "working",
          note: out.observation_timed_out
            ? "qt-muse の照会が時間切れで、今回は状態を読めませんでした"
            : "qt-muse のプロファイルが使用中で、今回は状態を読めませんでした",
          observation_blocker:
            out.busy_reason === "profile_lock"
              ? "muse_profile_lock"
              : "muse_observation_unconfirmed",
          stop_visible: null,
          busy: null,
          panel_status: null,
          last_message_head: null,
          thread_open_items: null,
          panel_active_last: null,
        };
      }
      if (out.state !== "done" || out.report) forgetDoneNoReport(lease.lease.id);
      if (out.queued_reply_lost?.length) {
        return {
          state: "needs_input",
          questions: out.queued_reply_lost.map(
            (head) =>
              `実行中の Muse に送った文を会話で確認できません。再送前に履歴を確認してください: ${head}`,
          ),
        };
      }
      switch (out.state) {
        case "running": {
          // WK-10 改: 停滞の検知はそのスレッドの中身 (最後の発言と確定できた経過) が変わったかで数える。
          // panel_status はアバターの下のこのスレッドの表示だが、中身の代わりにはしない
          const content = museThreadContent(out);
          return content
            ? { state: "working", note: `Muse のスレッド: ${content}`, ...museWatchSignals(out) }
            : { state: "working", ...museWatchSignals(out) };
        }
        case "needs_approval":
          // 判断に必要なカード本文を含めて返す。
          // 求めの文そのものも渡し、見張りが自動で押してよい表と照らせるようにする
          return {
            state: "needs_input",
            approval_waiting: true,
            ...(out.approval_evidence === "text_only"
              ? { approval_evidence: "text_only" as const }
              : {}),
            ...(out.permission_digest ? { permission_digest: out.permission_digest } : {}),
            ...((out.permission_request ?? out.approval_request)
              ? { permission_request: out.permission_request ?? out.approval_request }
              : {}),
            ...(out.permission_chat_title
              ? { permission_chat_title: out.permission_chat_title }
              : {}),
            questions: [
              `承認待ち：${out.permission_chat_title ? `サイドチャット「${out.permission_chat_title}」で` : ""}${
                out.permission_request ?? out.approval_request ?? "Muse が承認を求めています"
              }`,
            ],
          };
        case "muse_error":
          return {
            state: "needs_input",
            questions: [`${MUSE_ERROR_MESSAGE}: ${out.muse_error ?? "回答中に問題が発生しました"}`],
          };
        case "needs_input": {
          // FIX-51 の返事待ちは指示の直後にたいてい出るので起こさず、動かないままなら停滞の見張りに任せる。
          // 照合できた項目の経過は捨てない: 長いコマンドの実行中はこの形で来ることがあり、
          // 経過を捨てると見張りが実行中と読めずに急かす (2026-12-12)
          const content = museThreadContent(out);
          const signals = museWatchSignals(out);
          return {
            state: "working",
            note:
              content &&
              out.panel_state !== "unknown" &&
              out.panel_status !== "unknown" &&
              (out.panel_active_lines?.length ?? 0) > 0
                ? `Muse のスレッド: ${content}`
                : "Muse の返事待ち (最後の発言は Runner)",
            ...signals,
            // qt-muse distinguishes a waiting reply to the sent request from an explicit approval.
            // An idle panel for this exact thread is positive evidence; unknown isn't.
            ...(signals.panel_state !== "unknown" &&
            signals.panel_status !== null &&
            signals.busy === false &&
            signals.stop_visible === false &&
            signals.thread_open_items === 0
              ? { progress_observation: "confirmed_idle" as const }
              : {}),
          };
        }
        case "done": {
          if (!out.report) {
            const content = museThreadContent(out);
            const seen = state.museDoneNoReport[lease.lease.id];
            if (!seen || seen.content !== content) {
              state.museDoneNoReport = {
                ...state.museDoneNoReport,
                [lease.lease.id]: { content, at: now() },
              };
            }
            const since = state.museDoneNoReport[lease.lease.id]?.at ?? now();
            if (now() - since < MUSE_DONE_NO_REPORT_GRACE_MS) {
              return {
                state: "working",
                note: `Muse の応答に報告が無く、続きを待っています${content ? `: ${content}` : ""}`,
                ...museWatchSignals(out),
              };
            }
            return {
              state: "needs_input",
              // 済んでいない項目が残るうちは、裏で続いているかもしれない。
              ...(out.thread_open_items ? {} : { turn_ended: true as const }),
              questions: [
                `Muse の最後の応答に qt-report がありませんでした${museDoneSignals(out)}`,
              ],
            };
          }
          const text = `\`\`\`qt-report\n${JSON.stringify(out.report)}\n\`\`\``;
          const verified = await verifyFinished(caps.toolCall, lease, text, caps.processRun);
          return verified.state === "needs_input" ? { ...verified, turn_ended: true } : verified;
        }
        case "driver_error":
          return {
            state: "failed",
            reason: `qt-muse の画面操作に失敗しました。${diagnosticsNote(out)}(${out.error ?? ""})`,
          };
        default:
          return { state: "failed", reason: out.error ?? `qt-muse status: ${out.state ?? "不明"}` };
      }
    },

    async send(lease, text) {
      let out: QtMuseOutput;
      try {
        out = await qtMuse(lease, ["reply", "--task", taskUrl(lease), "--text", text]);
      } catch (cause) {
        // 作業スレッドに同文の古い発言があり得るので、送信前の基準がない履歴では照合しない。
        throw new Error("qt-muse の返信が会話に保存されたことを確認できませんでした", { cause });
      }
      // busy (プロファイルのロック待ちの時間切れ) と failed (引数の誤り) は画面に触る前に止まるので、送っていないと確定できる。
      // driver_error は入力の途中で止まったかもしれないので、届いたかは分からないものとして扱う
      if (out.state === "busy" || out.state === "failed")
        throw new InstructionRejected(
          `qt-muse の返信が Muse に届きませんでした: ${out.error ?? out.state}`,
        );
      if (out.state === "driver_error") {
        throw new Error(`qt-muse の返信が Muse に届きませんでした: ${out.error ?? out.state}`);
      }
      // 画面には現れてもサーバーに残っていない可能性がある。失敗と断定せず、
      // 配送済みにも自動再送にもせず、後で会話を確認する。
      if (out.queued)
        throw new Error("qt-muse の返信が会話の履歴に残ったことを確認できませんでした");
    },

    async approve(lease) {
      const out = await qtMuse(lease, ["approve", "--task", taskUrl(lease)]);
      if (out.state === "driver_error") {
        throw new Error(
          `qt-muse の承認操作に失敗しました。${diagnosticsNote(out)}(${out.error ?? ""})`,
        );
      }
      return { chat_title: out.chat_title ?? null, card_kind: out.card_kind, button: out.button };
    },

    async approveAuto(lease) {
      // 担当スレッドへの承認を処理する。
      // qt-muse が押す直前に実際のカードの文を表と照らし直すので、
      // 表に無い求めでは押さずに driver_error になる
      const out = await qtMuse(lease, [
        "approve",
        "--task",
        taskUrl(lease),
        "--auto-approve",
        "true",
      ]);
      if (out.state === "driver_error" || out.error) {
        throw new Error(
          `qt-muse の自動承認に失敗しました。${diagnosticsNote(out)}(${out.error ?? out.state ?? ""})`,
        );
      }
      return { chat_title: out.chat_title ?? null, card_kind: out.card_kind, button: out.button };
    },

    async deny(lease) {
      const out = await qtMuse(lease, ["deny", "--task", taskUrl(lease)]);
      if (out.state === "driver_error") {
        throw new Error(
          `qt-muse の拒否操作に失敗しました。${diagnosticsNote(out)}(${out.error ?? ""})`,
        );
      }
    },

    // lease を閉じずに今の動きだけを止める。qt-muse の cancel は会話の停止ボタンを押すだけで、
    // スレッドは閉じないので、同じスレッドへ send で続きを送れる
    async interrupt(lease) {
      const result = await stop(lease);
      return result === "clicked" ? undefined : result;
    },
    cancel: stop,

    async close() {
      // サブチャットのアーカイブは後片付けの段 (registry.ts の muse-thread) が行う
    },
  };
}
