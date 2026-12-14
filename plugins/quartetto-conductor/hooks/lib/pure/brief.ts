// 指示書の生成と解析 (9.1)。外部依存なし (MR-02)。

export interface BriefInput {
  lease_id: string;
  task_id: string;
  /** Conductor が決めた作業ブランチ名 (9.1 の QT-BRANCH) */
  branch: string;
  /** PR の扱い (9.1 の QT-PR)。PJ-05: branch_policy が pr なら open、direct なら none */
  pr?: "open" | "none";
  goal: string;
  acceptance: string[];
  /** 追加の制約。既定の制約 (9.1) の後ろに足される */
  constraints?: string[];
  /** 指示書の末尾に足す任意の追記 (qt_exec_start の brief_extra) */
  extra?: string;
  /** コード作業向けの既定の制約を足さず、constraints だけにする */
  replaceDefaultConstraints?: boolean;
  /** done の報告に成果物の URL を求めない */
  deliverableOptional?: boolean;
}

export const DEFAULT_BRIEF_CONSTRAINTS = [
  "作業ブランチは QT-BRANCH のもの。ほかのブランチには push しない。QT-PR が open なら PR を作る (下書きにしない。作業中かどうかは Quartetto が持つ)。none なら PR を作らず、push の前に git pull --rebase する",
  "PR の監視はしない（Conductor が行う）",
  "確かめのために自分で立てたセッション（Claude のセッション・Muse のサブチャットなど）は、確かめ終えたら自分でアーカイブしてから報告する。立てたまま終えない",
  "判断に迷ったら status: needs_input で質問を書いて止まる",
  '許可の求めには誰もすぐには答えられず、作業が止まる。Claude Code の安全確認は bypassPermissions でも出るので、rm で変数のパスを消すときは "${VAR:?}"/… の形か、パスをそのまま書く',
  "途中の発言と報告 (qt-report の summary・questions) は日本語で書く",
] as const;

/** 9.1 のテンプレートで指示書を組み立てる */
export function buildBrief(input: BriefInput): string {
  const constraints = input.replaceDefaultConstraints
    ? [...(input.constraints ?? [])]
    : [...DEFAULT_BRIEF_CONSTRAINTS, ...(input.constraints ?? [])];
  const lines = [
    `QT-LEASE: ${input.lease_id}`,
    `QT-TASK: ${input.task_id}`,
    `QT-BRANCH: ${input.branch}`,
    `QT-PR: ${input.pr ?? "open"}`,
    "# 目的",
    input.goal,
    "# 受け入れ条件",
    ...input.acceptance.map((a) => `- ${a}`),
    "# 制約",
    ...constraints.map((c) => `- ${c}`),
    "# 報告",
    "最後の応答に、次の形式の qt-report ブロックを必ず書く:",
    "```qt-report",
    "{",
    `  "lease_id": "${input.lease_id}",`,
    `  "task_id": "${input.task_id}",`,
    '  "status": "done",',
    '  "summary": "やったことの要約",',
    input.deliverableOptional ? '  "pr": null,' : '  "pr": "owner/repo#123",',
    `  "branch": "${input.branch}",`,
    '  "questions": [],',
    '  "artifacts": []',
    "}",
    "```",
    "status は done / blocked / needs_input のいずれか。blocked と needs_input のときは questions に理由と質問を書く。pr が無いときは pr と branch を省く。報告が無いと未完了として扱われ、最大2回まで報告のやり直しを求められる。",
    input.deliverableOptional
      ? "status: done の報告の artifacts は空でよい。branch は QT-BRANCH のまま書き、pr は null にする。"
      : "status: done の報告には、成果物の URL を artifacts に必ず入れる（コードは PR かコミットの URL、調べ物は Artifact などのリンク）",
    // FIX-30 (9.1): Worker から Conductor への send_message は使えない (信頼済みの端末の証明が要る)
    "返事は send_message で送らず、最後の応答に書く。Conductor はセッションのログを読む。",
  ];
  if (input.extra) lines.push("", input.extra);
  return `${lines.join("\n")}\n`;
}

export interface BriefHeaders {
  lease_id: string | null;
  task_id: string | null;
  branch: string | null;
  /** QT-PR (FIX-26)。行が無い古い指示書では null */
  pr: "open" | "none" | null;
}

/**
 * 指示書の先頭にある QT-LEASE / QT-TASK / QT-BRANCH / QT-PR を取り出す。
 * send_message で届いた指示書は <cross-session-message> に包まれ、各行が字下げされるので、行頭の空白を許す
 */
export function parseBriefHeaders(text: string): BriefHeaders {
  const lease = text.match(/^[ \t]*QT-LEASE:[ \t]*(\S+)[ \t]*$/m);
  const task = text.match(/^[ \t]*QT-TASK:[ \t]*(\S+)[ \t]*$/m);
  const branch = text.match(/^[ \t]*QT-BRANCH:[ \t]*(\S+)[ \t]*$/m);
  const pr = text.match(/^[ \t]*QT-PR:[ \t]*(open|draft|none)[ \t]*$/m);
  return {
    lease_id: lease?.[1] ?? null,
    task_id: task?.[1] ?? null,
    branch: branch?.[1] ?? null,
    // 下書きで PR を出していた頃の指示書 (QT-PR: draft) も PR を作る指示として読む
    pr: pr?.[1] === "none" ? "none" : pr?.[1] ? "open" : null,
  };
}
