import type { ConsoleTaskDetail } from "@quartetto/core/pure/console";
import { WORKER_TEXT_ARTIFACT_KIND } from "@quartetto/core/pure/report";
import { ChevronDown } from "lucide-react";
import { LinkedText } from "./linked-text.js";
import { relativeText } from "./view.js";

const REPORT_LABELS: Record<string, { tone: string; label: string }> = {
  done: { tone: "green", label: "完了の報告" },
  blocked: { tone: "red", label: "進められないという報告" },
  needs_input: { tone: "amber", label: "返事を求める報告" },
};

const textOf = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);

/** Worker の報告。全文があれば、要約の下に畳んで添える */
export function TaskReport({ detail, now }: { detail: ConsoleTaskDetail; now: Date }) {
  const { report } = detail;
  const full = textOf(
    detail.artifacts.find((a) => a.kind === WORKER_TEXT_ARTIFACT_KIND)?.data.text,
  );
  if (!report && !full) return null;
  const look = REPORT_LABELS[report?.status ?? ""];
  return (
    <section className="section-card bordered" aria-label="結果">
      <div className="section-head">
        <h2 className="section-title">結果</h2>
        {look ? <span className={`chip chip-${look.tone}`}>{look.label}</span> : null}
        {report ? (
          <time className="t-time" dateTime={report.reported_at}>
            {relativeText(report.reported_at, now)}
          </time>
        ) : null}
      </div>
      {report ? <LinkedText text={report.summary} /> : null}
      {full && full.trim() !== report?.summary.trim() ? (
        <details className="qt-fold" open={!report}>
          <summary>
            報告の全文
            <ChevronDown size={14} />
          </summary>
          <LinkedText text={full} />
        </details>
      ) : null}
    </section>
  );
}

/** 依頼した内容と、終わったとみなす条件 */
export function TaskRequest({ data }: { data: Record<string, unknown> }) {
  const goal = textOf(data.goal);
  const acceptance = Array.isArray(data.acceptance) ? data.acceptance.filter(textOf) : [];
  if (!goal && !acceptance.length) return null;
  return (
    <section className="section-card surface" aria-label="依頼">
      <h2 className="section-title">依頼</h2>
      {goal ? <LinkedText text={goal} fold /> : null}
      {acceptance.length ? (
        <>
          <h3 className="section-title">終わりの条件</h3>
          <ul className="qt-conditions">
            {acceptance.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
