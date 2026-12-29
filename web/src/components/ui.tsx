// 小さな部品（紺枠のウィンドウ、見出し付きの箱、左右に並ぶ行、札）
import { Link } from "react-router";

export function Badge({
  color,
  children,
}: {
  color: string;
  children: React.ReactNode;
}) {
  return (
    <span className="st" style={{ color }}>
      {children}
    </span>
  );
}

export function Panel({
  title,
  note,
  gold,
  plain,
  children,
  id,
}: {
  title?: React.ReactNode;
  note?: React.ReactNode;
  gold?: boolean;
  plain?: boolean;
  children?: React.ReactNode;
  id?: string;
}) {
  const cls = gold ? "win gold box" : plain ? "win box" : "win alt box";
  return (
    <section className={cls} id={id}>
      {title !== undefined && <h2 className="panel-title">{title}</h2>}
      {note !== undefined && <p className="note">{note}</p>}
      {children}
    </section>
  );
}

export function Row({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="row ln">
      <span>{label}</span>
      <span className="row-value">{children}</span>
    </div>
  );
}

/** 公開前の欄。いつ出るかを書く */
/** 一覧を上限で打ち切ったことの知らせ（続きがあるのに、無いように見せないため。#78） */
export function Truncated({ children }: { children: React.ReactNode }) {
  return <p className="ln pad sub">{children}</p>;
}

export function NotYet({ children }: { children: React.ReactNode }) {
  return <span className="not-yet">{children}</span>;
}

export function Cmd({
  to,
  go,
  children,
}: {
  to: string;
  go?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link className={go ? "cmd go" : "cmd"} to={to}>
      {children}
    </Link>
  );
}

export function Cmds({ children }: { children: React.ReactNode }) {
  return <div className="cmds">{children}</div>;
}
