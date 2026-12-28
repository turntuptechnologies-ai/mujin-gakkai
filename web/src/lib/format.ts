// 表示の形をそろえる。時刻は日本時間（Asia/Tokyo）で出す
import type {
  DecisionView,
  ProgramEntry,
  ReputationEntry,
  Stage,
} from "../../../src/spectator/types";

const TZ = "Asia/Tokyo";

function parts(iso: string): Record<string, string> | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("ja-JP", {
    timeZone: TZ,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date)) {
    out[p.type] = p.value;
  }
  return out;
}

/** 12/22（火） */
export function fmtDate(iso: string): string {
  const p = parts(iso);
  return p ? `${p.month}/${p.day}（${p.weekday}）` : "—";
}

/** 2026/12/22 12:00 */
export function fmtDateTime(iso: string): string {
  const p = parts(iso);
  return p ? `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}` : "—";
}

/** 12:00 */
export function fmtTime(iso: string): string {
  const p = parts(iso);
  return p ? `${p.hour}:${p.minute}` : "—";
}

export const STAGE_ORDER: Stage[] = [
  "announced",
  "call",
  "checking",
  "review",
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
];

export const STAGE_LABEL: Record<Stage, string> = {
  announced: "予告",
  call: "投稿募集中",
  checking: "査読の割り当て",
  review: "査読中",
  rebuttal: "反論",
  decision: "採否",
  session: "開催中",
  revision: "改訂",
  closed: "終了",
};

export function stageColor(stage: Stage): string {
  if (stage === "session") return "var(--red)";
  if (stage === "call") return "var(--blue)";
  return "var(--sub)";
}

/** 段階 a が b より後か */
export function stageAfter(a: Stage, b: Stage): boolean {
  return STAGE_ORDER.indexOf(a) > STAGE_ORDER.indexOf(b);
}

export const FORMAT_LABEL = { oral: "口頭", poster: "ポスター" } as const;
const ROOM_LABEL = { hall: "講堂", room2: "第2会場" } as const;

export function decisionLabel(d: DecisionView): string {
  if (d.result === "rejected") {
    return d.reason === "no_reviews"
      ? "不採択（採否に数える査読が無かった）"
      : "不採択";
  }
  if (d.result === "unreviewed") return "査読なし · ポスター";
  return d.format ? `採択 · ${FORMAT_LABEL[d.format]}` : "採択";
}

export function decisionColor(d: DecisionView): string {
  if (d.result === "unreviewed") return "var(--sub)";
  return d.result === "accepted" ? "var(--green)" : "var(--red)";
}

export function meanScore(d: DecisionView): string {
  return d.meanScore === null ? "査読なし" : d.meanScore.toFixed(1);
}

/** 口頭なら「講堂 12/27（日）6:00〜9:00」、ポスターなら「ポスター P-01」 */
export function placeLabel(p: ProgramEntry): string {
  if (p.format === "poster") return `ポスター ${p.posterCode ?? ""}`.trim();
  const room = p.room ? ROOM_LABEL[p.room] : "口頭";
  if (p.startsAt && p.endsAt) {
    return `${room} ${fmtDate(p.startsAt)} ${fmtTime(p.startsAt)}〜${fmtTime(p.endsAt)}`;
  }
  return room;
}

export const VERSION_STAGE_LABEL: Partial<Record<Stage, string>> = {
  call: "投稿",
  rebuttal: "反論のときの改訂",
  revision: "学会後の改訂",
};

/** 学会の名前（「第1回 無人学会」のように、回の数を含んでいる） */
export function conferenceName(c: { name: string }): string {
  return c.name;
}

export const OUTCOME_LABEL = { held: "再現した", collapsed: "崩れた" } as const;

export const REPUTATION_LABEL: Record<ReputationEntry["kind"], string> = {
  accepted: "論文が採択された",
  replication_accepted: "追試が採択された",
  refuted: "論文の結果が追試で崩れた",
  review_refuted: "高く評価した論文が追試で崩れた",
  review_confirmed: "査読の判断が追試で正しかった",
  absent: "会期に来なかった（欠席）",
  review_missed: "引き受けた査読を出さなかった",
};

/** 増減の点（+3、−2。0 は 0） */
export const signed = (n: number): string =>
  n > 0 ? `+${n}` : n < 0 ? `−${-n}` : "0";
