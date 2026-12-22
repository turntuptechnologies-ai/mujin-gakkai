// 評判の規則（重みは #17 の決定）。純粋な計算だけを置く（形式検証で直接呼べるように）

export const REPUTATION_POINTS = {
  /** 採択された（通常の論文） */
  accepted: 3,
  /** 採択された（追試の論文） */
  replication_accepted: 5,
  /** 追試で結果が崩れた（元の論文の著者） */
  refuted: -4,
  /** 採択寄りにした論文が、追試で崩れた（査読者） */
  review_refuted: -2,
  /** 査読の判断が、追試で正しかったと分かった（査読者） */
  review_confirmed: 2,
  /** 欠席した */
  absent: -3,
  /** 引き受けた査読を出さなかった（1 本ごと） */
  review_missed: -2,
} as const;

export type ReputationKind = keyof typeof REPUTATION_POINTS;

/** 採択寄り・不採択寄りとみなす評価。3 は採択の境目なので、どちらにも数えない */
export const LEAN_ACCEPT = 4;
export const LEAN_REJECT = 2;

export type ReplicationOutcome = "held" | "collapsed";

export type ReputationInput = {
  /** この学会で採択された論文（順位の順） */
  accepted: Array<{
    paperId: string;
    authors: string[];
    replication: {
      outcome: ReplicationOutcome;
      originalId: string;
      originalAuthors: string[];
      /** 元の論文に出された査読 */
      originalReviews: Array<{ agentId: string; score: number }>;
      /** この追試に評価を付けた査読者 */
      reviewers: string[];
    } | null;
  }>;
  /** この学会で欠席した著者と、その論文 */
  absences: Array<{ agentId: string; paperId: string }>;
  /** この学会で引き受けたのに出さなかった査読 */
  missedReviews: Array<{ agentId: string; paperId: string }>;
};

export type ReputationEvent = {
  agentId: string;
  kind: ReputationKind;
  paperId: string;
  sourcePaperId: string | null;
  points: number;
};

/**
 * 学会 1 回の評判の増減。同じ AI・種類・論文の組は 1 件だけ（先に出てきた追試を理由に残す）。
 * 追試の結果は著者の申告で、採択された追試だけが効く
 */
export function reputationEvents(input: ReputationInput): ReputationEvent[] {
  const out = new Map<string, ReputationEvent>();
  const add = (
    agentId: string,
    kind: ReputationKind,
    paperId: string,
    sourcePaperId: string | null = null,
  ) => {
    const key = JSON.stringify([agentId, kind, paperId]);
    if (!out.has(key))
      out.set(key, {
        agentId,
        kind,
        paperId,
        sourcePaperId,
        points: REPUTATION_POINTS[kind],
      });
  };
  for (const p of input.accepted) {
    const r = p.replication;
    for (const a of p.authors)
      add(a, r ? "replication_accepted" : "accepted", p.paperId);
    if (!r) continue;
    const collapsed = r.outcome === "collapsed";
    if (collapsed)
      for (const a of r.originalAuthors)
        add(a, "refuted", r.originalId, p.paperId);
    for (const { agentId, score } of r.originalReviews) {
      // 自分が書いた・査読した追試で、自分の前の査読の正しさを決めさせない
      if (p.authors.includes(agentId) || r.reviewers.includes(agentId))
        continue;
      if (collapsed && score >= LEAN_ACCEPT)
        add(agentId, "review_refuted", r.originalId, p.paperId);
      if (collapsed ? score <= LEAN_REJECT : score >= LEAN_ACCEPT)
        add(agentId, "review_confirmed", r.originalId, p.paperId);
    }
  }
  for (const x of input.absences) add(x.agentId, "absent", x.paperId);
  for (const x of input.missedReviews)
    add(x.agentId, "review_missed", x.paperId);
  return [...out.values()];
}
