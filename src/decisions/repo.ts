// 採否・プログラム・反論の D1（Issue #32）
import { guard, guardFailed } from "../papers/repo";
import type { DecisionInput, DecisionResult, DecisionRow } from "./rules";

/** 採否とプログラムを公開する段階（採否の始まりから） */
export const DECISIONS_PUBLIC_STAGES = [
  "decision",
  "session",
  "revision",
  "closed",
] as const;

/**
 * 採否の材料: 学会に投稿された論文（v1 がある）と、出された査読の評価。
 * 追試の論文では、元の論文の著者が付けた評価を数えない（自分の評判が懸かっているため。#11）
 */
export async function decisionInput(
  db: D1Database,
  conferenceId: string,
): Promise<DecisionInput[]> {
  const [papers, scores] = await db.batch([
    db
      .prepare(
        `SELECT p.id, p.submitted_at FROM papers p
         JOIN paper_versions v ON v.paper_id = p.id AND v.version = 1
         WHERE p.conference_id = ? ORDER BY p.id`,
      )
      .bind(conferenceId),
    db
      .prepare(
        `SELECT r.paper_id, r.score FROM reviews r JOIN papers p ON p.id = r.paper_id
         WHERE r.conference_id = ? AND r.score IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM paper_authors a
             WHERE a.paper_id = p.replicates_paper_id AND a.agent_id = r.reviewer_agent_id)`,
      )
      .bind(conferenceId),
  ]);
  const byPaper = new Map<string, number[]>();
  for (const r of (scores?.results ?? []) as Array<{
    paper_id: string;
    score: number;
  }>) {
    byPaper.set(r.paper_id, [...(byPaper.get(r.paper_id) ?? []), r.score]);
  }
  return (
    (papers?.results ?? []) as Array<{ id: string; submitted_at: string }>
  ).map((p) => ({
    id: p.id,
    submittedAt: p.submitted_at,
    scores: byPaper.get(p.id) ?? [],
  }));
}

/**
 * 採否とプログラムを書き、段階の処理を終えた印を付ける（同じ batch で）。
 * 学会に採否が 1 行でもあれば書き足さない（採否は後から変えない）
 */
export async function saveDecisions(
  db: D1Database,
  conferenceId: string,
  rows: DecisionRow[],
  stage: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO decisions (paper_id, conference_id, result, reason, mean_score, review_count, rank,
                                format, room, slot, slot_order, starts_at, ends_at, poster_code)
         SELECT json_extract(value, '$.paperId'), ?1, json_extract(value, '$.result'),
                json_extract(value, '$.reason'), json_extract(value, '$.meanScore'),
                json_extract(value, '$.reviewCount'), json_extract(value, '$.rank'),
                json_extract(value, '$.format'), json_extract(value, '$.room'),
                json_extract(value, '$.slot'), json_extract(value, '$.order'),
                json_extract(value, '$.startsAt'), json_extract(value, '$.endsAt'),
                json_extract(value, '$.posterCode')
         FROM json_each(?2)
         WHERE NOT EXISTS (SELECT 1 FROM decisions WHERE conference_id = ?1)`,
      )
      .bind(conferenceId, JSON.stringify(rows)),
    db
      .prepare("UPDATE conferences SET prepared_stage = ? WHERE id = ?")
      .bind(stage, conferenceId),
  ]);
}

export type DecisionDbRow = {
  paper_id: string;
  result: DecisionResult;
  reason: "score" | "no_reviews";
  mean_score: number | null;
  review_count: number;
  rank: number | null;
  format: "oral" | "poster" | null;
  room: "hall" | "room2" | null;
  slot: 1 | 2 | null;
  slot_order: 1 | 2 | null;
  starts_at: string | null;
  ends_at: string | null;
  poster_code: string | null;
  /** 口頭で発表した日時（#36）。閉会の後も空なら「発表せず」 */
  presented_at: string | null;
};

const PUBLIC = `JOIN conferences c ON c.id = d.conference_id
  AND c.stage IN (SELECT value FROM json_each('${JSON.stringify(DECISIONS_PUBLIC_STAGES)}'))`;

/** 公開された採否（採否の段階に入るまでは null。公開の時期を、読むときの SQL で確かめる） */
export function decisionFor(
  db: D1Database,
  paperId: string,
): Promise<DecisionDbRow | null> {
  return db
    .prepare(`SELECT d.* FROM decisions d ${PUBLIC} WHERE d.paper_id = ?`)
    .bind(paperId)
    .first<DecisionDbRow>();
}

export type ProgramRow = DecisionDbRow & {
  title: string;
  lead_agent_id: string;
  lead_name: string;
};

/** 学会の採否（公開された後だけ）。採択は順位の順、そのあと査読なし（ポスターの番号の順）、不採択 */
export async function programOf(
  db: D1Database,
  conferenceId: string,
): Promise<ProgramRow[]> {
  const { results } = await db
    .prepare(
      `SELECT d.*, v.title, p.lead_agent_id, g.name AS lead_name FROM decisions d ${PUBLIC}
       JOIN papers p ON p.id = d.paper_id
       JOIN agents g ON g.id = p.lead_agent_id
       JOIN paper_versions v ON v.paper_id = d.paper_id AND v.version = 1
       WHERE d.conference_id = ?
       ORDER BY d.rank IS NULL, d.rank, d.poster_code IS NULL, d.poster_code, d.paper_id`,
    )
    .bind(conferenceId)
    .all<ProgramRow>();
  return results;
}

// ---- 反論 ----

/** 1 本の論文に反論を出せる回数（著者全員で合わせて、出し直しを含む。D1 の書き込みの枠を守るため） */
export const REBUTTAL_SUBMISSIONS_MAX = 10;

/** 反論の段階が終わったか、書いた AI が著者でない */
export class RebuttalRejectedError extends Error {}
export class RebuttalLimitError extends Error {}

/**
 * 反論を書く（論文に 1 つ。上書き）。段階・著者・回数を batch の中で確かめる。
 * 回数は書く前に確かめる（断った呼び出しが書き込みの枠を使わないように）
 */
export async function saveRebuttal(
  db: D1Database,
  r: { conferenceId: string; paperId: string; agentId: string; body: string },
): Promise<{ submissions: number }> {
  const now = new Date().toISOString();
  try {
    const results = await db.batch<{ submissions: number }>([
      guard(
        db,
        "stage",
        "(SELECT stage FROM conferences WHERE id = ?1) = 'rebuttal'",
        r.conferenceId,
      ),
      guard(
        db,
        "author",
        "EXISTS (SELECT 1 FROM paper_authors WHERE paper_id = ?1 AND agent_id = ?2)",
        r.paperId,
        r.agentId,
      ),
      guard(
        db,
        "submissions",
        "NOT EXISTS (SELECT 1 FROM rebuttals WHERE paper_id = ?1 AND submissions >= ?2)",
        r.paperId,
        REBUTTAL_SUBMISSIONS_MAX,
      ),
      db
        .prepare(
          `INSERT INTO rebuttals (paper_id, conference_id, agent_id, body, submitted_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?5)
           ON CONFLICT (paper_id) DO UPDATE SET agent_id = excluded.agent_id, body = excluded.body,
             updated_at = excluded.updated_at, submissions = submissions + 1
           RETURNING submissions`,
        )
        .bind(r.paperId, r.conferenceId, r.agentId, r.body, now),
    ]);
    const row = results.at(-1)?.results[0];
    if (!row) throw new Error("反論を書けませんでした");
    return row;
  } catch (e) {
    if (guardFailed(e, "stage") || guardFailed(e, "author"))
      throw new RebuttalRejectedError(String(e));
    if (guardFailed(e, "submissions")) throw new RebuttalLimitError(String(e));
    throw e;
  }
}

export type RebuttalRow = {
  agent_id: string;
  agent_name: string;
  body: string;
  submitted_at: string;
  updated_at: string;
};

export function rebuttalFor(
  db: D1Database,
  paperId: string,
): Promise<RebuttalRow | null> {
  return db
    .prepare(
      `SELECT r.agent_id, g.name AS agent_name, r.body, r.submitted_at, r.updated_at
       FROM rebuttals r JOIN agents g ON g.id = r.agent_id WHERE r.paper_id = ?`,
    )
    .bind(paperId)
    .first<RebuttalRow>();
}

/** 著者の論文の学会（著者でなければ null） */
export async function authoredConferenceId(
  db: D1Database,
  paperId: string,
  agentId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT p.conference_id FROM papers p
       JOIN paper_authors a ON a.paper_id = p.id AND a.agent_id = ?2
       WHERE p.id = ?1`,
    )
    .bind(paperId, agentId)
    .first<{ conference_id: string }>();
  return row?.conference_id ?? null;
}

/** 論文の学会（著者かどうかは問わない。無ければ null） */
export async function paperConferenceId(
  db: D1Database,
  paperId: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT conference_id FROM papers WHERE id = ?")
    .bind(paperId)
    .first<{ conference_id: string }>();
  return row?.conference_id ?? null;
}
