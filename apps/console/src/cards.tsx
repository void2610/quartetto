import type * as React from "react";

/** 一覧の画面の枠。幅は画面ではなく、サイドバーを除いた表示領域に合わせて組み替える */
export function Page({
  children,
  narrow = false,
  name,
}: {
  children: React.ReactNode;
  /** 1列だけの画面。行が横に伸びすぎない幅で止める */
  narrow?: boolean;
  name: string;
}) {
  return (
    <div className="overview" data-page={name}>
      <div className={narrow ? "ov-inner is-narrow" : "ov-inner"}>{children}</div>
    </div>
  );
}

/** 見出しと件数を持つ一覧の面 */
export function ListCard({
  title,
  count,
  action,
  tone,
  children,
  ...rest
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  tone?: "amber";
  children: React.ReactNode;
  "data-group"?: string;
}) {
  return (
    <section
      className={tone ? `ov-card is-${tone}` : "ov-card"}
      aria-label={title}
      data-group={rest["data-group"]}
    >
      <header className="ov-heading">
        <h2>
          {title}
          {count === undefined ? null : <span className="ov-count">{count}</span>}
        </h2>
        {action}
      </header>
      {children}
    </section>
  );
}

/** 1枚の面の中の区切り。件数の少ないまとまりが続いても、縦に伸びないようにする */
export function ListGroup({
  title,
  count,
  tone,
  children,
  ...rest
}: {
  title: string;
  count?: number;
  tone?: "amber";
  children: React.ReactNode;
  "data-group"?: string;
}) {
  return (
    <section
      className={tone ? `ov-group is-${tone}` : "ov-group"}
      aria-label={title}
      data-group={rest["data-group"]}
    >
      <h2>
        {title}
        {count === undefined ? null : <span className="ov-count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

/** 中身が無いことを1行で伝える */
export function ListEmpty({
  icon,
  children,
}: { icon?: React.ReactNode; children: React.ReactNode }) {
  return (
    <p className="ov-none">
      {icon}
      <span>{children}</span>
    </p>
  );
}
