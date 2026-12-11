// ID の形式と生成 (6.2)。外部依存なし (MR-02: mod へコピーされる)。

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const LABEL_RE = /^[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/;
export const EVENT_TYPE_RE = /^[a-z][a-z0-9_.-]*$/;

export const ID_PREFIXES = {
  task: "tsk_",
  lease: "lse_",
  artifact: "art_",
  memory: "mem_",
  agenda: "agd_",
  console: "con_",
  reply: "cor_",
  utterance: "utt_",
  attachment: "att_",
  museKey: "mky_",
  memoryReview: "mrv_",
  symptom: "sym_",
  media: "med_",
} as const;

export type IdKind = keyof typeof ID_PREFIXES;

/** prefix + 小文字16進16桁 (crypto.randomUUID 由来) の ID を生成する */
export function generateId(kind: IdKind): string {
  const hex = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  return `${ID_PREFIXES[kind]}${hex}`;
}

export function isValidId(kind: IdKind, value: string): boolean {
  return new RegExp(`^${ID_PREFIXES[kind]}[0-9a-f]{16}$`).test(value);
}

export function isSlug(value: string): boolean {
  return SLUG_RE.test(value);
}

/** タスクの状態ラベルの形式 (6.2)。値は Conductor が自由に決める */
export const TASK_STATUS_LABEL_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export function isTaskStatusLabel(value: string): boolean {
  return TASK_STATUS_LABEL_RE.test(value);
}
