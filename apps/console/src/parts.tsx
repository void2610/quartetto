import type { Tone } from "@quartetto/core/pure/machine";
import { ChevronDown, CircleCheck, CircleDashed, Minus, Plus, TriangleAlert } from "lucide-react";
import * as React from "react";

export type AnyTone = Tone | "off";

export function Card({
  title,
  note,
  right,
  className,
  children,
}: {
  title: string;
  note?: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={className ? `card ${className}` : "card"} aria-label={title}>
      <header className="card-head">
        <h2>
          {title}
          {note ? <small>{note}</small> : null}
        </h2>
        {right}
      </header>
      {children}
    </section>
  );
}

/** 割合の帯。percent は塗る長さ */
export function Bar({ percent, tone = "ok" }: { percent: number; tone?: AnyTone }) {
  return (
    <span className="bar" data-tone={tone} aria-hidden="true">
      <i style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />
    </span>
  );
}

export function ToneIcon({ tone }: { tone: AnyTone }) {
  const Icon = tone === "ok" ? CircleCheck : tone === "off" ? CircleDashed : TriangleAlert;
  const label = tone === "ok" ? "正常" : tone === "off" ? "情報なし" : "注意";
  return (
    <span className="tone" data-tone={tone}>
      <Icon size={16} aria-label={label} />
    </span>
  );
}

export function StatePill({ tone, children }: { tone: AnyTone; children: React.ReactNode }) {
  return (
    <span className="pill" data-tone={tone}>
      <i />
      {children}
    </span>
  );
}

export function KeyValue({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="kv">
      <span>{label}</span>
      <span>{children}</span>
    </div>
  );
}

/** 同時に動かす数。上限なしは数を変えられないので、言葉だけを出す */
export function Stepper({
  name,
  value,
  onStep,
}: { name: string; value: number | null; onStep: (dir: -1 | 1) => void }) {
  if (value === null) return <span className="stepper-none">上限なし</span>;
  return (
    <span className="stepper">
      <button
        type="button"
        aria-label={`${name} の同時に動かす数を減らす`}
        disabled={value <= 1}
        onClick={() => onStep(-1)}
      >
        <Minus size={14} />
      </button>
      <b>{value}</b>
      <button
        type="button"
        aria-label={`${name} の同時に動かす数を増やす`}
        disabled={value >= 99}
        onClick={() => onStep(1)}
      >
        <Plus size={14} />
      </button>
    </span>
  );
}

export function Disclosure({
  label,
  icon,
  children,
}: {
  label: string;
  icon: React.ReactNode;
  children: React.ReactNode | ((open: boolean) => React.ReactNode);
}) {
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  return (
    <>
      <button
        type="button"
        className="rd-bundle-btn"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        {icon}
        <span className="rd-bundle-label">{label}</span>
        <ChevronDown size={16} className={open ? "rd-chev rd-chev-open" : "rd-chev"} />
      </button>
      <div id={id} className="rd-reveal" inert={!open}>
        <div className="rd-bundle-rows">
          {typeof children === "function" ? children(open) : children}
        </div>
      </div>
    </>
  );
}
