// 指示書の生成と解析 (9.1)。外部依存なし (MR-02)。

export interface BriefInput {
  lease_id: string;
  task_id: string;
  goal: string;
  acceptance: string[];
  /** 追加の制約。既定の制約 (9.1) の後ろに足される */
  constraints?: string[];
  /** 指示書の末尾に足す任意の追記 (qt_exec_start の brief_extra) */
  extra?: string;
}

export const DEFAULT_BRIEF_CONSTRAINTS = [
  "作業ブランチは qt/<task_id>-<slug>。PR はドラフトで作る",
  "PR の監視はしない（Conductor が行う）",
  "判断に迷ったら status: needs_input で質問を書いて止まる",
] as const;

/** 9.1 のテンプレートで指示書を組み立てる */
export function buildBrief(input: BriefInput): string {
  const constraints = [...DEFAULT_BRIEF_CONSTRAINTS, ...(input.constraints ?? [])];
  const lines = [
    `QT-LEASE: ${input.lease_id}`,
    `QT-TASK: ${input.task_id}`,
    "# 目的",
    input.goal,
    "# 受け入れ条件",
    ...input.acceptance.map((a) => `- ${a}`),
    "# 制約",
    ...constraints.map((c) => `- ${c}`),
    "# 報告",
    "最後の応答に qt-report ブロックを書く（形式は quartetto-worker の定義どおり）",
  ];
  if (input.extra) lines.push("", input.extra);
  return `${lines.join("\n")}\n`;
}

export interface BriefHeaders {
  lease_id: string | null;
  task_id: string | null;
}

/** 指示書の先頭にある QT-LEASE / QT-TASK を取り出す */
export function parseBriefHeaders(text: string): BriefHeaders {
  const lease = text.match(/^QT-LEASE:\s*(\S+)\s*$/m);
  const task = text.match(/^QT-TASK:\s*(\S+)\s*$/m);
  return { lease_id: lease?.[1] ?? null, task_id: task?.[1] ?? null };
}
