// Mac の GUI セッションでコマンドを動かす共通の仕組み (FIX-27, 9.3, RL-08)。
// SSH のセッションではログインキーチェーンが使えず、xcodebuild の署名と
// claude CLI の認証が失敗する。launchctl bootstrap gui/<uid> で一度だけ動く
// LaunchAgent として動かすと通る (2026-11-28 の実測)。
//
// 動き:
// - plist を作り、launchctl bootstrap gui/<uid> で起動する
// - one-shot (既定): 終わるまで待ち、終了コードと出力をファイルに残し、
//   最後に bootout と plist の後片付けをする。結果のファイルは残す
// - keep (--keep): 登録と起動だけを行い、待ちも後片付けもしない。
//   claude-local の常駐ホスト (remote-control) のように、起動した側が
//   終了まで責任を持つ場合に使う
// - one-shot で同じラベルの plist が残っている場合は二重に起動しない

export class GuiRunError extends Error {
  constructor(
    readonly code: "already_running" | "bootstrap_failed" | "timeout" | "no_exit_code",
    message: string,
  ) {
    super(message);
    this.name = "GuiRunError";
  }
}

export interface GuiRunDeps {
  exec: (argv: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  writeFile: (path: string, content: string) => Promise<void>;
  readFile: (path: string) => Promise<string>;
  exists: (path: string) => Promise<boolean>;
  remove: (path: string) => Promise<void>;
  mkdirp: (path: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  uid: () => Promise<number>;
  home: string;
  randomSuffix: () => string;
}

export interface GuiRunOptions {
  command: string[];
  label?: string;
  workdir?: string;
  stdoutPath?: string;
  stderrPath?: string;
  env?: Record<string, string>;
  keep?: boolean;
  /** one-shot の待ち上限 (ミリ秒)。0 または未指定なら無制限 */
  timeoutMs?: number;
  pollMs?: number;
}

export interface GuiRunResult {
  label: string;
  /** one-shot のときはコマンドの終了コード。keep のときは null */
  exitCode: number | null;
  stdoutPath: string;
  stderrPath: string;
  exitPath: string;
  resultsDir: string;
  plistPath: string;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sanitizeLabelPart(value: string): string {
  return value.replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "cmd";
}

export function defaultLabel(command: string[], randomSuffix: string): string {
  const head = sanitizeLabelPart(command[0]?.split("/").pop() ?? "cmd");
  return `io.quartetto.gui-run-${head}-${randomSuffix}`;
}

export interface PlistSpec {
  label: string;
  /** 実際に起動する引数列。one-shot では終了コードを残すラッパーを含む */
  programArguments: string[];
  workdir?: string;
  stdoutPath: string;
  stderrPath: string;
  env?: Record<string, string>;
  runAtLoad: boolean;
  restartOnFailure?: boolean;
}

export function plistArgument(value: string) {
  return `    <string>${escapeXml(value)}</string>`;
}

/** LaunchAgent の plist を作る。1つのテンプレートリテラルで組み立てる */
export function buildPlist(spec: PlistSpec): string {
  const args = spec.programArguments.map(plistArgument).join("\n");
  const envEntries = Object.entries(spec.env ?? {})
    .map(([k, v]) => `    <key>${escapeXml(k)}</key><string>${escapeXml(v)}</string>`)
    .join("\n");
  const envBlock = envEntries
    ? `\n  <key>EnvironmentVariables</key><dict>\n${envEntries}\n  </dict>`
    : "";
  const workdirBlock = spec.workdir
    ? `\n  <key>WorkingDirectory</key><string>${escapeXml(spec.workdir)}</string>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(spec.label)}</string>
  <key>ProgramArguments</key><array>
${args}
  </array>${workdirBlock}${envBlock}
  <key>StandardOutPath</key><string>${escapeXml(spec.stdoutPath)}</string>
  <key>StandardErrorPath</key><string>${escapeXml(spec.stderrPath)}</string>
  <key>RunAtLoad</key><${spec.runAtLoad ? "true" : "false"}/>${spec.restartOnFailure ? "\n  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>" : ""}
</dict>
</plist>`;
}

/** one-shot のラッパー: コマンドを実行し、終了コードをファイルに残す */
export function wrappedArguments(command: string[], exitPath: string): string[] {
  return ["/bin/sh", "-c", `"$@"; echo $? > "${exitPath}"`, "qt-gui-run", ...command];
}

export async function runGuiCommand(
  deps: GuiRunDeps,
  options: GuiRunOptions,
): Promise<GuiRunResult> {
  if (options.command.length === 0) throw new Error("コマンドが指定されていません");
  const label = options.label ?? defaultLabel(options.command, deps.randomSuffix());
  const resultsDir = `${deps.home}/.local/share/qt-gui-run/${label}`;
  const keep = options.keep === true;
  // one-shot を LaunchAgents に置くと、待つ側が後片付けの前に落ちたとき次のログインで走り直す
  const plistPath = keep
    ? `${deps.home}/Library/LaunchAgents/${label}.plist`
    : `${resultsDir}/job.plist`;
  const exitPath = `${resultsDir}/exit`;
  const stdoutPath = options.stdoutPath ?? `${resultsDir}/out.log`;
  const stderrPath = options.stderrPath ?? `${resultsDir}/err.log`;

  // 二重起動の防止: one-shot は同じラベルの plist が残っていたら起動しない。
  // keep は常駐エージェントの登録し直しのため、先に bootout して置き換える
  if (!keep && (await deps.exists(plistPath))) {
    throw new GuiRunError(
      "already_running",
      `ラベル ${label} の plist が残っています (二重起動の防止)。実行中か、前回の後片付けが終わっていません`,
    );
  }

  const uid = await deps.uid();
  const domain = `gui/${uid}`;
  await deps.mkdirp(resultsDir);
  if (keep) await deps.mkdirp(`${deps.home}/Library/LaunchAgents`);
  if (!keep) await deps.remove(exitPath).catch(() => {});

  const plist = buildPlist({
    label,
    programArguments: keep ? options.command : wrappedArguments(options.command, exitPath),
    workdir: options.workdir,
    stdoutPath,
    stderrPath,
    env: options.env,
    runAtLoad: !keep,
  });
  await deps.writeFile(plistPath, plist);

  if (keep) {
    await deps.exec(["/bin/launchctl", "bootout", `${domain}/${label}`]).catch(() => ({
      exitCode: -1,
      stdout: "",
      stderr: "",
    }));
  }
  const boot = await deps.exec(["/bin/launchctl", "bootstrap", domain, plistPath]);
  if (boot.exitCode !== 0) {
    await deps.remove(plistPath).catch(() => {});
    throw new GuiRunError(
      "bootstrap_failed",
      `launchctl bootstrap が失敗しました (exit ${boot.exitCode}): ${boot.stderr.trim()}`,
    );
  }

  if (keep) {
    await deps.exec(["/bin/launchctl", "kickstart", `${domain}/${label}`]);
    return { label, exitCode: null, stdoutPath, stderrPath, exitPath, resultsDir, plistPath };
  }

  // one-shot: 終了コードのファイルが現れるまで待つ
  const pollMs = options.pollMs ?? 200;
  const timeoutMs = options.timeoutMs ?? 0;
  const started = Date.now();
  try {
    for (;;) {
      if (await deps.exists(exitPath)) break;
      if (timeoutMs > 0 && Date.now() - started > timeoutMs) {
        throw new GuiRunError(
          "timeout",
          `コマンドが ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした (ラベル ${label})`,
        );
      }
      await deps.sleep(pollMs);
    }
    const raw = (await deps.readFile(exitPath)).trim();
    const exitCode = Number.parseInt(raw, 10);
    if (Number.isNaN(exitCode)) {
      throw new GuiRunError("no_exit_code", `終了コードを読めませんでした: ${raw}`);
    }
    return { label, exitCode, stdoutPath, stderrPath, exitPath, resultsDir, plistPath };
  } finally {
    // 後片付け: LaunchAgent を外し、plist を消す。結果のファイルは残す
    await deps
      .exec(["/bin/launchctl", "bootout", `${domain}/${label}`])
      .catch(() => ({ exitCode: -1, stdout: "", stderr: "" }));
    await deps.remove(plistPath).catch(() => {});
  }
}
