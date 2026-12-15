import type { ToolCallLike } from "@quartetto/core/pure/guard-context";

const WINDOW_MS = 10 * 60_000;
const MAX_PENDING = 128;
type Count = { denied: number; repeated: number; later_allowed: number; unscoped: number };

// コマンドや本文を扱わず、対象の ID が分かる呼び出しだけを対応づける
function target({ tool, input }: ToolCallLike) {
  for (const field of ["lease_id", "from_lease_id", "task_id", "ref", "in_reply_to"]) {
    const id = input[field];
    if (typeof id === "string" && id.length > 0 && id.length <= 128)
      return JSON.stringify([tool, field, id]);
  }
  return null;
}

export class GuardStats {
  private counts = new Map<string, Count>();
  private pending = new Map<string, { at: number; count: Count }>();
  record(call: ToolCallLike, rule: string | null, now = Date.now()) {
    const key = target(call);
    const previous = key ? this.pending.get(key) : undefined;
    const recent = previous && now - previous.at <= WINDOW_MS ? previous.count : null;
    if (key) this.pending.delete(key);
    if (!rule) {
      if (recent) recent.later_allowed++;
      return;
    }
    const count = this.counts.get(rule) ?? {
      denied: 0,
      repeated: 0,
      later_allowed: 0,
      unscoped: 0,
    };
    this.counts.set(rule, count);
    count.denied++;
    if (!key) {
      count.unscoped++;
      return;
    }
    if (count === recent) count.repeated++;
    this.pending.set(key, { at: now, count });
    if (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
  }
  snapshot() {
    return {
      window_minutes: WINDOW_MS / 60000,
      rules: Array.from(this.counts, ([rule, count]) => ({ rule, ...count })),
    };
  }
}

export const guardStats = new GuardStats();
