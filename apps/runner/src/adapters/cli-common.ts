// ヘッドレス CLI エージェントの共通基盤。codex exec / agy -p のような「1回走って
// 終わる」CLI を、ホスト (Mac) 上で nohup 起動し、イベントログのファイルで
// 状態を読む形に写す。CLI ごとの違いは HeadlessCliSpec (コマンドの組み立てと
// イベントの解釈) だけに寄せる。
// 公開ドキュメント準拠:
// - Codex: https://learn.chatgpt.com/docs/non-interactive-mode (codex exec --json)
// - Antigravity CLI: https://antigravity.google/docs/cli/headless/ (agy -p --output-format stream-json)
import {
  type AgentAdapter,
  type LeaseWithContext,
  leaseConfigNullable,
  leaseConfigString,
  workerHostConfigOf,
} from "@quartetto/core/pure/worker";
import { WORKER_PROFILES, type WorkerKind } from "@quartetto/core/pure/worker-profile";
import { encodeBase64Utf8 } from "../base64.js";
import type { Caps } from "../caps.js";
import {
  connectionFileShell,
  runShellOnHost,
  shellQuote,
  shellQuoteHomePath,
} from "../host-shell.js";
import {
  CHANNEL_PROGRAM,
  type CliInputProtocol,
  channelInput,
  sendOnChannel,
} from "./cli-channel.js";
import { RPC_CLIENT } from "./cli-rpc.js";
import { GUI_PATH, GUI_RUN, hostPlatformOf, residentStopShell } from "./host-platform.js";
import { InstructionRejected } from "./instruction-error.js";
import { verifyFinished } from "./verify.js";
import { projectLocalOf, workDirArgument } from "./workspace.js";

/** CLI のイベントログから取り出した状態の材料 */
export interface CliEvents {
  sessionId: string | null;
  /** 最後のエージェントの文 (完了の報告の元) */
  finalText: string | null;
  /** 終端の失敗の文 (CLI 自身のエラー) */
  errorText: string | null;
  /** 入力待ちで終わったか */
  waiting: boolean;
  /** 進み具合の短い注記 */
  note: string | null;
}

/** 実行中の末尾は書きかけのことがあるので、読めた行だけを順に渡す */
export function parseCliEvents(
  text: string,
  apply: (out: CliEvents, event: Record<string, unknown>) => void,
): CliEvents {
  const out: CliEvents = {
    sessionId: null,
    finalText: null,
    errorText: null,
    waiting: false,
    note: null,
  };
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "qt.session" && typeof event.id === "string") out.sessionId = event.id;
    else if (event.type === "qt.progress" && typeof event.note === "string") out.note = event.note;
    else if (event.type === "qt.result") {
      out.finalText = str(event.text);
      out.errorText = str(event.error);
      out.waiting = event.waiting === true;
    } else apply(out, event);
  }
  return out;
}

export interface CliRunOptions {
  binary: string;
  /** CLI の本体を指すシェルの断片 (引用済み)。台で解決した本体か、Mac の台で動く写しを指す */
  binaryShell: string;
  model: string | null;
  /** run.sh や出力ファイルの置き場所 (絶対パス) */
  dir: string;
  resumeSessionId: string | null;
  /** 実行コマンドに足す引数のシェルの断片 (引用済み)。spec の extraRunArgs が返したもの、無ければ空 */
  extraArgs: string;
}

export interface HeadlessCliSpec {
  kind: WorkerKind;
  binary?: string;
  /** 文面に出す名前 */
  label: string;
  /** 前置きの節に足す CLI 固有の決まり */
  extraRules: readonly string[];
  /** 実行コマンドのシェル断片。作業フォルダへ cd 済みの場所で走る */
  runCommand(lease: LeaseWithContext, opts: CliRunOptions): string;
  /** 起動前にホストで確かめて runCommand へ渡す追加引数のシェルの断片。作業フォルダの実物で決まる引数 (codex の --add-dir) に使う */
  extraRunArgs?(
    caps: Caps,
    lease: LeaseWithContext,
    host: string,
    resumeSessionId: string | null,
  ): Promise<string>;
  /** Mac の台では GUI のセッションで動かす。ssh のセッションからはログインキーチェーンのサインインが見えない CLI (agy) に付ける */
  macGuiSession?: boolean;
  /** Mac の台で優先する、版の番号を含まない本体の写し ($HOME から)。書類フォルダの許可は実行パスに付くため */
  macFixedPath?: string;
  input?: CliInputProtocol;
  parseEvents(text: string, lease?: LeaseWithContext): CliEvents;
}

/** 写しの起動を試す回数 (0.5 秒ごと、計 10 秒) */
const FIXED_PATH_PROBE_TICKS = 20;

// 実行パスの lease ID やリクエスト番号に含まれる 429 で作業枠を保留しない。
const USAGE_LIMIT_RE =
  /usage limit|rate.?limit|quota|(?<![\w/])429(?![\w/])|too many requests|credit balance/i;

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function hostOf(lease: LeaseWithContext): string {
  const agentHost = leaseConfigString(lease, "ssh_host");
  return projectLocalOf(lease.project.config, agentHost)?.host ?? agentHost;
}

/** 前置きの節 (対話できない CLI への決まり)。指示書の「# 報告」の前に差し込む */
export function cliBriefSection(spec: HeadlessCliSpec): string {
  return [
    `# CLI エージェントへの決まり (${spec.label})`,
    spec.input
      ? "- 作業中に 追加指示が届いたら同じ作業に反映する。指示待ちで止まらず、判断しかねた点は報告に書く"
      : "- 対話はできない。承認も質問も返ってこないので、質問せず自分の判断で最後まで進める。判断しかねた点は報告に書く",
    "- 定期報告 (cron、watchdog、リマインド類) を作らない",
    "- 詰まったら、試したコマンドとその生の出力を報告に残す",
    "- 済んだかどうかは生の出力 (コマンド、終了コード、件数、コミットのハッシュ) で示す",
    ...spec.extraRules,
  ].join("\n");
}

export function withCliSection(brief: string, spec: HeadlessCliSpec): string {
  const section = cliBriefSection(spec);
  const marker = "\n# 報告";
  const at = brief.indexOf(marker);
  if (at < 0) return `${brief}\n\n${section}\n`;
  return `${brief.slice(0, at)}\n\n${section}${brief.slice(at)}`;
}

interface RunSnapshot {
  inputIdentity: string | null;
  alive: boolean;
  exitCode: number | null;
  mtimeMs: number | null;
  eventsText: string;
  firstEvents: string;
  lastText: string;
  stderrTail: string;
  savedSessionId: string;
}

function section(text: string, begin: string, end: string): string {
  const a = text.indexOf(begin);
  if (a < 0) return "";
  const b = text.indexOf(end, a + begin.length);
  return text
    .slice(a + begin.length, b < 0 ? undefined : b)
    .replace(/^\n|\n$/g, "")
    .trim();
}

export function createHeadlessCliAdapter(caps: Caps, spec: HeadlessCliSpec): AgentAdapter {
  const policy = WORKER_PROFILES[spec.kind].model;
  const acceptsModel = policy === "api" || policy === "work_kind";
  const binaryOf = (lease: LeaseWithContext) => spec.binary ?? leaseConfigString(lease, "cli_path");
  const modelOf = (lease: LeaseWithContext) =>
    policy === "work_kind" ? null : leaseConfigNullable(lease, "model");
  const refOf = (lease: LeaseWithContext) => {
    const dir = str(lease.lease.external_ref?.run_dir);
    if (!dir) throw new Error(`lease に run_dir がありません (${spec.kind})`);
    return dir;
  };

  const onMac = (lease: LeaseWithContext): boolean =>
    hostPlatformOf(workerHostConfigOf(lease)) === "darwin";
  const onMacGui = (lease: LeaseWithContext): boolean =>
    spec.macGuiSession === true && onMac(lease);

  /** cli_path を qt_bin に入れる run.sh の行。エージェントの行は台をまたいで1つなので、その場所に本体が無い台では PATH の同じ名前を使う */
  const binaryResolve = (lease: LeaseWithContext): string[] => {
    const binary = binaryOf(lease);
    const name = binary.split("/").pop() || binary;
    return [
      `qt_bin=${shellQuoteHomePath(binary)}`,
      `[ -x "$qt_bin" ] || qt_bin=$(command -v ${shellQuote(name)} || printf %s "$qt_bin")`,
    ];
  };

  /** 写しを短く起動してみて、終われば写しを qt_bin に入れ、止まれば解決した本体のままにする run.sh の行 */
  const fixedPathProbe = (fixed: string): string[] => [
    // 写しにダウンロードの印が残ると、GUI のセッションでの初回の起動が確認の画面で起動の手前に止まる
    `xattr -d com.apple.quarantine ${fixed} 2>/dev/null`,
    // 印を外しても、その場所の写しだけが起動の手前 (_dyld_start) に止まり続けることがあるので、止まれば本体で動かす
    `if [ -x ${fixed} ]; then`,
    `  ${fixed} --help </dev/null >/dev/null 2>&1 &`,
    "  qt_probe=$!",
    "  qt_i=0",
    `  while kill -0 "$qt_probe" 2>/dev/null && [ "$qt_i" -lt ${FIXED_PATH_PROBE_TICKS} ]; do sleep 0.5; qt_i=$((qt_i + 1)); done`,
    `  if kill -0 "$qt_probe" 2>/dev/null; then kill -9 "$qt_probe"; echo "写しが起動しないので cli_path で動かす: ${fixed.replaceAll('"', "")}" >&2; else qt_bin=${fixed}; fi`,
    "fi",
  ];

  const guiLabelOf = (lease: LeaseWithContext): string =>
    `org.quartetto.${spec.kind}-${lease.lease.id}`;

  /** run.sh を裏で起こす1行。pid は起こしたプロセス (GUI のセッションなら終わるまで待つ qt-gui-run) */
  const startLine = (lease: LeaseWithContext, dir: string): string => {
    const consoleLog = `> ${shellQuote(`${dir}/console.log`)} 2>&1 &`;
    if (!onMacGui(lease)) return `nohup sh ${shellQuote(`${dir}/run.sh`)} ${consoleLog}`;
    return [
      `nohup ${GUI_RUN}`,
      `--label ${shellQuote(guiLabelOf(lease))}`,
      `--stdout ${shellQuote(`${dir}/gui.log`)}`,
      `--stderr ${shellQuote(`${dir}/gui.log`)}`,
      GUI_PATH,
      `--env "QT_CONNECTION_FILE=${connectionFileShell}"`,
      `-- /bin/sh ${shellQuote(`${dir}/run.sh`)}`,
      consoleLog,
    ].join(" ");
  };

  /** ファイルを base64 で渡してホストに書く (引用符の事故を避ける) */
  const writeFileB64 = (path: string, content: string): string => {
    const b64 = encodeBase64Utf8(content);
    return `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(path)}`;
  };

  /** start と同じく、Claude の別名を受け付ける CLI だけが lease に控えた model を使う */
  const leaseModel = (lease: LeaseWithContext): string | null =>
    (acceptsModel ? str(lease.lease.external_ref?.model) : null) ?? modelOf(lease);

  const runScript = async (
    lease: LeaseWithContext,
    dir: string,
    resumeSessionId: string | null,
    model: string | null,
    identity: string | null,
  ): Promise<string> => {
    const extraArgs = spec.extraRunArgs
      ? await spec.extraRunArgs(caps, lease, hostOf(lease), resumeSessionId)
      : "";
    const opts: CliRunOptions = {
      binary: binaryOf(lease),
      binaryShell: identity
        ? `python3 -I -u ${shellQuote(`${dir}/input.py`)} ${shellQuote(identity)} "$qt_bin"`
        : '"$qt_bin"',
      model,
      dir,
      resumeSessionId,
      extraArgs,
    };
    const rpc = identity && spec.input?.rpc;
    const command = rpc
      ? [
          opts.binaryShell,
          extraArgs,
          "<",
          shellQuote(`${dir}/${resumeSessionId ? "followup" : "brief"}.txt.json`),
        ]
          .filter(Boolean)
          .join(" ")
      : spec.runCommand(lease, opts);
    const fixedPath = spec.macFixedPath && onMac(lease) ? `"$HOME/${spec.macFixedPath}"` : null;
    return [
      "#!/bin/sh",
      // GUI 経由では呼び出し元の PID と実行中のシェルの PID が異なる。
      ...(onMacGui(lease) ? [`echo "$$" > ${shellQuote(`${dir}/run.pid`)}`] : []),
      `cd ${workDirArgument(lease)} || { echo 97 > ${shellQuote(`${dir}/exit_code`)}; exit 97; }`,
      ...binaryResolve(lease),
      ...(fixedPath ? fixedPathProbe(fixedPath) : []),
      `${command} >${shellQuote(`${dir}/events.jsonl`)} 2> ${shellQuote(`${dir}/stderr.log`)}`,
      `echo $? > ${shellQuote(`${dir}/exit_code.tmp`)}`,
      `mv ${shellQuote(`${dir}/exit_code.tmp`)} ${shellQuote(`${dir}/exit_code`)}`,
      "",
    ].join("\n");
  };

  const launch = async (
    lease: LeaseWithContext,
    dir: string,
    promptFile: string,
    prompt: string,
    resumeSessionId: string | null,
    model: string | null,
    beforeLaunch?: (ref: Record<string, unknown>) => Promise<void>,
    input = spec.input?.rpc && lease.lease.external_ref?.live_input !== true ? null : spec.input,
  ) => {
    const host = hostOf(lease);
    // 同じ会話を再開しても、前の実行に向けた入力は受け付けない。
    const identity = input
      ? `${lease.lease.id}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      : null;
    const script = [
      "set -e",
      "umask 077",
      `mkdir -p ${shellQuote(dir)}`,
      // 同じターンの終了記録を消費できる送信元は一つだけ。
      ...(resumeSessionId && promptFile === "followup.txt"
        ? [`mv ${shellQuote(`${dir}/exit_code`)} ${shellQuote(`${dir}/previous_exit`)} || exit 75`]
        : []),
      writeFileB64(`${dir}/${promptFile}`, prompt),
      // 次のタスクの照合には brief.txt を残し、会話の再開には followup.txt を使う。
      ...(resumeSessionId && promptFile === "brief.txt"
        ? [writeFileB64(`${dir}/followup.txt`, prompt)]
        : []),
      ...(input && identity
        ? [
            `chmod 700 ${shellQuote(dir)}`,
            writeFileB64(
              `${dir}/${resumeSessionId ? "followup.txt" : promptFile}.json`,
              channelInput(input, prompt, model, resumeSessionId),
            ),
            writeFileB64(
              `${dir}/input.py`,
              input.rpc ? `${RPC_CLIENT}${input.rpc.program}\n${CHANNEL_PROGRAM}` : CHANNEL_PROGRAM,
            ),
            writeFileB64(`${dir}/input.id`, identity),
          ]
        : []),
      writeFileB64(`${dir}/run.sh`, await runScript(lease, dir, resumeSessionId, model, identity)),
      // 続きの実行は events.jsonl を上書きするので、続きが失敗しても会話を見失わないよう控える
      ...(resumeSessionId ? [writeFileB64(`${dir}/session_id`, resumeSessionId)] : []),
      `chmod +x ${shellQuote(`${dir}/run.sh`)}`,
      // 再開時に古い報告やエラーを次のターンの結果として読ませない。
      `rm -f ${["exit_code", "last.txt", "events.jsonl", "stderr.log", "run.pid"].map((name) => shellQuote(`${dir}/${name}`)).join(" ")}`,
      startLine(lease, dir),
      `echo $! > ${shellQuote(`${dir}/pid`)}`,
      `cat ${shellQuote(`${dir}/pid`)}`,
    ].join("\n");
    const ref = {
      run_dir: dir,
      ...(model ? { model } : {}),
      ...(identity ? { live_input: true } : {}),
      ...(onMacGui(lease) ? { gui_session: true } : {}),
    };
    await beforeLaunch?.(ref);
    const { result } = await runShellOnHost(caps, host, script, { timeoutMs: 60_000 });
    if (result.exitCode === 75 && resumeSessionId)
      throw new InstructionRejected("別の送信元がこのターンを再開しています");
    if (result.exitCode !== 0) {
      throw new Error(
        `${spec.label} を起動できませんでした: ${result.stderr.trim().slice(0, 300)}`,
      );
    }
    return ref;
  };

  const readRun = async (lease: LeaseWithContext, sending = false): Promise<RunSnapshot> => {
    const dir = refOf(lease);
    const script = [
      `DIR=${shellQuote(dir)}`,
      `PID=$(cat "$DIR/pid" 2>/dev/null || echo "")`,
      `if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then echo QT_ALIVE; else echo QT_DEAD; fi`,
      `if [ -f "$DIR/exit_code" ]; then echo "QT_EXIT:$(cat "$DIR/exit_code")"; fi`,
      // GNU の stat は -f をファイルシステムの表示と取り、数でない行を出すので、GNU の書き方を先に試す
      `MT=$(stat -c %Y "$DIR/events.jsonl" 2>/dev/null || stat -f %m "$DIR/events.jsonl" 2>/dev/null || echo 0)`,
      `echo "QT_MTIME:$MT"`,
      ...(spec.input && sending ? [`echo "QT_INPUT:$(cat "$DIR/input.id" 2>/dev/null)"`] : []),
      // 長いログでは末尾だけを読んでも会話 ID が含まれない。
      ...(sending || spec.input
        ? [
            "echo QT_HEAD_BEGIN",
            `${sending ? "" : '[ -f "$DIR/exit_code" ] && '}head -c 65536 "$DIR/events.jsonl" 2>/dev/null`,
            "echo QT_HEAD_END",
          ]
        : []),
      "echo QT_EVENTS_BEGIN",
      `tail -c 262144 "$DIR/events.jsonl" 2>/dev/null`,
      "echo QT_EVENTS_END",
      "echo QT_LAST_BEGIN",
      `cat "$DIR/last.txt" 2>/dev/null`,
      "echo QT_LAST_END",
      "echo QT_ERR_BEGIN",
      `tail -c 4096 "$DIR/stderr.log" 2>/dev/null`,
      "echo QT_ERR_END",
      "echo QT_SID_BEGIN",
      `cat "$DIR/session_id" 2>/dev/null`,
      "echo QT_SID_END",
    ].join("\n");
    const { result } = await runShellOnHost(caps, hostOf(lease), script, { timeoutMs: 60_000 });
    const out = result.stdout;
    const exitMatch = out.match(/^QT_EXIT:(\d+)$/m);
    const mtimeMatch = out.match(/^QT_MTIME:(\d+)$/m);
    const mtimeSec = mtimeMatch ? Number(mtimeMatch[1]) : 0;
    return {
      // 終了記録があれば、回収待ちの PID や再利用された PID を監視し続ける必要はない。
      alive: /^QT_ALIVE$/m.test(out) && !exitMatch,
      inputIdentity: out.match(/^QT_INPUT:([a-zA-Z0-9_:-]+)$/m)?.[1] ?? null,
      exitCode: exitMatch ? Number(exitMatch[1]) : null,
      mtimeMs: mtimeSec > 0 ? mtimeSec * 1000 : null,
      eventsText: section(out, "QT_EVENTS_BEGIN", "QT_EVENTS_END"),
      firstEvents: section(out, "QT_HEAD_BEGIN", "QT_HEAD_END"),
      lastText: section(out, "QT_LAST_BEGIN", "QT_LAST_END"),
      stderrTail: section(out, "QT_ERR_BEGIN", "QT_ERR_END"),
      savedSessionId: section(out, "QT_SID_BEGIN", "QT_SID_END"),
    };
  };

  const sessionFor = (run: RunSnapshot, lease: LeaseWithContext) => {
    if (run.alive || run.exitCode === null)
      throw new InstructionRejected("終了記録が見つからないため、会話を再開できません");
    const sessionId =
      spec.parseEvents(run.eventsText, lease).sessionId ||
      spec.parseEvents(run.firstEvents, lease).sessionId ||
      run.savedSessionId;
    if (!sessionId)
      throw new InstructionRejected(`${spec.label} のセッション ID が分からず、続きを送れません`);
    return sessionId;
  };
  const send = async (
    lease: LeaseWithContext,
    text: string,
    deliveryId?: string,
  ): Promise<"delivered" | "delivered_after_turn" | "sending"> => {
    let run = await readRun(lease, true);
    if (run.alive && spec.input && run.inputIdentity) {
      const identity = run.inputIdentity;
      if (!identity.startsWith(`${lease.lease.id}:`))
        throw new InstructionRejected("実行中の入力先がこの作業と一致しません");
      const { result } = await runShellOnHost(caps, hostOf(lease), sendOnChannel(refOf(lease)), {
        stdin: JSON.stringify({
          identity,
          message: spec.input.message(text),
          delivery: deliveryId,
        }),
        timeoutMs: 25_000,
      });
      if (result.exitCode === 0) return "delivered";
      if (result.exitCode === 78 && deliveryId) return "sending";
      if (result.exitCode === 77)
        throw new InstructionRejected("CLI がこの会話への追加指示を拒否しました");
      // 受け付ける前に閉じた場合だけ、同じ実行の終了を確認してから再開する。
      if (result.exitCode !== 75) throw new Error("実行中の CLI から受領確認がありません");
      run = await readRun(lease, true);
      if (run.inputIdentity !== identity || run.alive)
        throw new InstructionRejected("作業の終了処理中か、別の実行に切り替わっています");
    }
    if (run.alive) {
      throw new InstructionRejected(
        `${spec.label} の実行中は送れません (終わってから送ってください)`,
      );
    }
    const sessionId = sessionFor(run, lease);
    await launch(lease, refOf(lease), "followup.txt", text, sessionId, leaseModel(lease));
    return "delivered_after_turn";
  };
  const receipt: NonNullable<AgentAdapter["delivery"]>["receipt"] = async (lease, deliveryId) => {
    if (!/^[a-f0-9-]{36}$/.test(deliveryId)) throw new Error("配送 ID が不正です");
    const script = [
      `cd ${shellQuote(refOf(lease))} || exit 1`,
      `if [ -f receipt-${deliveryId} ]; then cat receipt-${deliveryId}; fi`,
      "echo",
      "[ -f exit_code ] || cat input.id",
    ].join("\n");
    const { result } = await runShellOnHost(caps, hostOf(lease), script, {
      timeoutMs: 30000,
    });
    if (result.exitCode !== 0) throw new Error("受領記録を読み取れません");
    const [receipt, current] = result.stdout.trim().split("\n");
    const [state, identity] = (receipt ?? "").split(" ");
    if (!identity?.startsWith(`${lease.lease.id}:`)) return "unknown";
    if (state === "delivered" || state === "failed") return state;
    return state === "sending" && identity === current ? "sending" : "unknown";
  };

  return {
    kind: spec.kind,

    async start(lease, brief, options) {
      const host = hostOf(lease);
      const rpc = spec.input?.rpc;
      const probe = rpc
        ? [
            ...binaryResolve(lease),
            `if command -v python3 >/dev/null && "$qt_bin" --help </dev/null 2>&1 | grep -Eq ${shellQuote(`^[[:space:]]*${rpc.command}[[:space:]]`)}; then echo QT_RPC; fi`,
          ]
        : [];
      const { result } = await runShellOnHost(
        caps,
        host,
        [...probe, 'printf %s "$HOME"'].join("\n"),
        {
          timeoutMs: 30_000,
        },
      );
      const home = result.stdout.trim().split("\n").at(-1);
      const input = rpc && !/^QT_RPC$/m.test(result.stdout) ? null : spec.input;
      if (!home) throw new Error(`${spec.label}: ホスト ${host} の $HOME が分かりません`);
      const dir = `${home}/.local/share/quartetto/${spec.kind}/${lease.lease.id}`;
      const model = (acceptsModel ? options?.model : null) || modelOf(lease);
      const previous = options?.previousRun && {
        ...lease,
        lease: { ...lease.lease, external_ref: options.previousRun },
      };
      const resume = previous ? sessionFor(await readRun(previous, true), previous) : null;
      const external_ref = await launch(
        lease,
        dir,
        "brief.txt",
        withCliSection(brief, input ? spec : { ...spec, input: undefined }),
        resume,
        model,
        options?.beforeLaunch,
        input,
      );
      return { external_ref };
    },

    async status(lease) {
      const run = await readRun(lease);
      const events = spec.parseEvents(run.eventsText, lease);
      if (run.alive) {
        return {
          state: "working",
          ...(events.note ? { note: events.note } : {}),
          ...(run.mtimeMs ? { last_activity_at: new Date(run.mtimeMs).toISOString() } : {}),
        };
      }
      // 認証元など起動時だけの情報は、長いログの末尾には残らない。
      if (run.firstEvents && !run.eventsText.startsWith(run.firstEvents))
        events.errorText ??= spec.parseEvents(run.firstEvents, lease).errorText;
      if (events.errorText) {
        if (USAGE_LIMIT_RE.test(events.errorText)) return { state: "usage_limited" };
        return {
          state: "failed",
          reason: `${spec.label}: ${events.errorText.slice(0, 500)}`,
        };
      }
      if (events.waiting) {
        return {
          state: "needs_input",
          questions: [events.finalText ?? `${spec.label} が入力待ちで終わりました`],
        };
      }
      const finalText = run.lastText || events.finalText;
      if (finalText) {
        return verifyFinished(caps.processRun, lease, finalText);
      }
      // イベントを出さずに上限 (429 など) で止まったときも、失敗でなく上限として出す
      if (run.exitCode !== 126 && run.exitCode !== 127 && USAGE_LIMIT_RE.test(run.stderrTail))
        return { state: "usage_limited" };
      if (run.exitCode !== null && run.exitCode !== 0) {
        return {
          state: "failed",
          reason: `${spec.label} が終了コード ${run.exitCode} で終わりました${run.stderrTail ? `: ${run.stderrTail.slice(0, 300)}` : ""}`,
        };
      }
      return { state: "failed", reason: `${spec.label} の出力がありませんでした` };
    },

    ...(spec.input?.rpc?.deferredReceipt ? { delivery: { send, receipt } } : {}),
    async send(lease, text) {
      await send(lease, text);
    },

    async cancel(lease) {
      const dir = refOf(lease);
      const script = [
        `PID=$(cat ${shellQuote(`${dir}/pid`)} 2>/dev/null || echo "")`,
        `case "$PID" in ""|*[!0-9]*|0|1) exit 0;; esac`,
        `if [ ! -f ${shellQuote(`${dir}/exit_code`)} ]; then pkill -TERM -P "$PID" 2>/dev/null; kill -TERM "$PID" 2>/dev/null; fi`,
        ...(onMacGui(lease) ? residentStopShell("darwin", guiLabelOf(lease)) : []),
        "true",
      ].join("\n");
      await runShellOnHost(caps, hostOf(lease), script, { timeoutMs: 30_000 }).catch(() => null);
    },

    async close() {},
  };
}
