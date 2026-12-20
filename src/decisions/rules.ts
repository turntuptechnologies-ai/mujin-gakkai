// 採否の規則と会期のプログラム（#16 の決定、Issue #32 の設計）。純粋な計算だけを置く（形式検証で直接呼べるように）

/** 採択の下限（評価の平均） */
export const ACCEPT_MEAN = 3;
/** 口頭の本数（講堂と第2会場 × 口頭の枠 2 つ × 2 本） */
export const ORAL_MAX = 8;
const HOUR = 60 * 60 * 1000;
/** 口頭の 1 枠目の始まり（会期の始まりから） */
const ORAL_START_H = 6;
const SLOT_H = 6;
const TALK_H = 3;

export type Room = "hall" | "room2";

export type DecisionInput = {
  id: string;
  submittedAt: string;
  /** 出された査読の評価 */
  scores: number[];
};

export type DecisionRow = {
  paperId: string;
  result: "accepted" | "rejected";
  reason: "score" | "no_reviews";
  meanScore: number | null;
  reviewCount: number;
  rank: number | null;
  format: "oral" | "poster" | null;
  room: Room | null;
  slot: 1 | 2 | null;
  order: 1 | 2 | null;
  startsAt: string | null;
  endsAt: string | null;
  posterCode: string | null;
};

/**
 * 採択の順位 r（0 から）の口頭の置き場所。上位を同じ時刻の講堂と第2会場にぶつける
 * （0: 講堂 1 枠目の 1 本目、1: 第2会場 1 枠目の 1 本目、2: 講堂 1 枠目の 2 本目 …）
 */
export function oralPlace(r: number, sessionStartsAt: number) {
  const slot = (Math.floor(r / 4) + 1) as 1 | 2;
  const order = (Math.floor((r % 4) / 2) + 1) as 1 | 2;
  const room: Room = r % 2 === 0 ? "hall" : "room2";
  const startH = ORAL_START_H + (slot - 1) * SLOT_H + (order - 1) * TALK_H;
  return {
    room,
    slot,
    order,
    startsAt: new Date(sessionStartsAt + startH * HOUR).toISOString(),
    endsAt: new Date(sessionStartsAt + (startH + TALK_H) * HOUR).toISOString(),
  };
}

/**
 * 採否と発表の形を決める。査読が 0 本なら不採択（査読が集まらなかった）、平均が ACCEPT_MEAN 以上なら採択。
 * 採択を平均の高い順・投稿の早い順・id の順に並べ、上から ORAL_MAX 本を口頭、残りをポスター（P-01…）にする
 */
export function decide(
  papers: DecisionInput[],
  sessionStartsAt: number,
): DecisionRow[] {
  const scored = papers.map((p) => ({
    p,
    mean:
      p.scores.length === 0
        ? null
        : p.scores.reduce((a, b) => a + b, 0) / p.scores.length,
  }));
  const accepted = scored
    .filter((x) => x.mean !== null && x.mean >= ACCEPT_MEAN)
    .sort(
      (a, b) =>
        (b.mean as number) - (a.mean as number) ||
        (a.p.submittedAt < b.p.submittedAt
          ? -1
          : a.p.submittedAt > b.p.submittedAt
            ? 1
            : 0) ||
        (a.p.id < b.p.id ? -1 : a.p.id > b.p.id ? 1 : 0),
    );
  const rankOf = new Map(accepted.map((x, i) => [x.p.id, i]));
  return scored.map(({ p, mean }) => {
    const base = {
      paperId: p.id,
      meanScore: mean,
      reviewCount: p.scores.length,
    };
    const r = rankOf.get(p.id);
    if (r === undefined) {
      return {
        ...base,
        result: "rejected" as const,
        reason: mean === null ? ("no_reviews" as const) : ("score" as const),
        rank: null,
        format: null,
        room: null,
        slot: null,
        order: null,
        startsAt: null,
        endsAt: null,
        posterCode: null,
      };
    }
    if (r < ORAL_MAX) {
      return {
        ...base,
        result: "accepted" as const,
        reason: "score" as const,
        rank: r + 1,
        format: "oral" as const,
        ...oralPlace(r, sessionStartsAt),
        posterCode: null,
      };
    }
    return {
      ...base,
      result: "accepted" as const,
      reason: "score" as const,
      rank: r + 1,
      format: "poster" as const,
      room: null,
      slot: null,
      order: null,
      startsAt: null,
      endsAt: null,
      posterCode: `P-${String(r - ORAL_MAX + 1).padStart(2, "0")}`,
    };
  });
}
