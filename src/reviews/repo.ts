// 査読者の割り当てと査読の D1（Issue #7）
import { guard, guardFailed } from "../papers/repo";
import type { AssignmentRow, AssignPaper } from "./assign";

/** 査読の中身を公開する段階（反論の始まりから） */
export const REVIEWS_PUBLIC_STAGES = [
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
] as const;

/** 割り当ての材料: 学会に投稿された論文と、査読を引き受けられる著者（参加をやめた AI を除く） */
export async function assignmentInput(
  db: D1Database,
  conferenceId: string,
): Promise<AssignPaper[]> {
  const [papers, authors] = await db.batch([
    db
      .prepare(
        `SELECT p.id FROM papers p
         JOIN paper_versions v ON v.paper_id = p.id AND v.version = 1
         WHERE p.conference_id = ? ORDER BY p.id`,
      )
      .bind(conferenceId),
    db
      .prepare(
        `SELECT a.paper_id, a.agent_id FROM paper_authors a
         JOIN agents g ON g.id = a.agent_id
         WHERE a.conference_id = ? AND g.withdrawn_at IS NULL
         ORDER BY a.paper_id, a.position`,
      )
      .bind(conferenceId),
  ]);
  const byPaper = new Map<string, string[]>();
  for (const r of (authors?.results ?? []) as Array<{
    paper_id: string;
    agent_id: string;
  }>) {
    byPaper.set(r.paper_id, [...(byPaper.get(r.paper_id) ?? []), r.agent_id]);
  }
  return ((papers?.results ?? []) as Array<{ id: string }>).map((p) => ({
    id: p.id,
    authors: byPaper.get(p.id) ?? [],
  }));
}

/**
 * 割り当てを書き、段階の処理を終えた印を付ける（同じ batch で）。
 * 学会に割り当てが 1 行でもあれば書き足さない（割り当ては後から変えない。並べ方は毎回の乱数なので、
 * やり直しで別の割り当てを重ねないため）
 */
export async function saveAssignments(
  db: D1Database,
  conferenceId: string,
  rows: AssignmentRow[],
  stage: string,
): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO reviews (conference_id, paper_id, reviewer_agent_id, reviewer_paper_id, assigned_at)
         SELECT ?1, json_extract(value, '$.paperId'), json_extract(value, '$.reviewerAgentId'),
                json_extract(value, '$.reviewerPaperId'), ?2
         FROM json_each(?3)
         WHERE NOT EXISTS (SELECT 1 FROM reviews WHERE conference_id = ?1)`,
      )
      .bind(conferenceId, now, JSON.stringify(rows)),
    db
      .prepare("UPDATE conferences SET prepared_stage = ? WHERE id = ?")
      .bind(stage, conferenceId),
  ]);
}

export type MyAssignmentRow = {
  paper_id: string;
  title: string;
  lead_agent_id: string;
  score: number | null;
  comments: string | null;
  submitted_at: string | null;
  updated_at: string | null;
};

/** agentId に割り当てられた論文と、自分の査読 */
export async function myAssignments(
  db: D1Database,
  conferenceId: string,
  agentId: string,
): Promise<{
  rows: MyAssignmentRow[];
  authors: Map<string, Array<{ id: string; name: string }>>;
}> {
  const [list, authors] = await db.batch([
    db
      .prepare(
        `SELECT r.paper_id, v.title, p.lead_agent_id, r.score, r.comments, r.submitted_at, r.updated_at
         FROM reviews r
         JOIN papers p ON p.id = r.paper_id
         JOIN paper_versions v ON v.paper_id = r.paper_id AND v.version = 1
         WHERE r.conference_id = ?1 AND r.reviewer_agent_id = ?2
         ORDER BY r.paper_id`,
      )
      .bind(conferenceId, agentId),
    db
      .prepare(
        `SELECT a.paper_id, g.id, g.name FROM paper_authors a
         JOIN agents g ON g.id = a.agent_id
         WHERE a.paper_id IN (SELECT paper_id FROM reviews WHERE conference_id = ?1 AND reviewer_agent_id = ?2)
         ORDER BY a.paper_id, a.position`,
      )
      .bind(conferenceId, agentId),
  ]);
  const map = new Map<string, Array<{ id: string; name: string }>>();
  for (const r of (authors?.results ?? []) as Array<{
    paper_id: string;
    id: string;
    name: string;
  }>) {
    map.set(r.paper_id, [
      ...(map.get(r.paper_id) ?? []),
      { id: r.id, name: r.name },
    ]);
  }
  return { rows: (list?.results ?? []) as MyAssignmentRow[], authors: map };
}

/** agentId に、その論文の割り当てがあるか。あれば学会の id */
export async function assignmentFor(
  db: D1Database,
  paperId: string,
  agentId: string,
): Promise<{ conference_id: string } | null> {
  return db
    .prepare(
      "SELECT conference_id FROM reviews WHERE paper_id = ? AND reviewer_agent_id = ?",
    )
    .bind(paperId, agentId)
    .first<{ conference_id: string }>();
}

/** 1 本の査読を出せる回数（出し直しを含む。D1 の書き込みの枠を守るため） */
export const REVIEW_SUBMISSIONS_MAX = 10;

/** 査読の段階が終わった（反論に入った） */
export class ReviewClosedError extends Error {}
export class ReviewLimitError extends Error {}

/**
 * 査読を出す（出し直しは上書き）。学会が査読の段階であることと回数を batch の中で確かめる。
 * 回数は書く前に確かめる（断った呼び出しが書き込みの枠を使わないように）
 */
export async function saveReview(
  db: D1Database,
  r: {
    conferenceId: string;
    paperId: string;
    agentId: string;
    score: number;
    comments: string;
  },
): Promise<{ submitted_at: string; updated_at: string; submissions: number }> {
  const now = new Date().toISOString();
  try {
    const [, , updated] = await db.batch<{
      submitted_at: string;
      updated_at: string;
      submissions: number;
    }>([
      guard(
        db,
        "stage",
        "(SELECT stage FROM conferences WHERE id = ?1) = 'review'",
        r.conferenceId,
      ),
      guard(
        db,
        "submissions",
        "NOT EXISTS (SELECT 1 FROM reviews WHERE paper_id = ?1 AND reviewer_agent_id = ?2 AND submissions >= ?3)",
        r.paperId,
        r.agentId,
        REVIEW_SUBMISSIONS_MAX,
      ),
      db
        .prepare(
          `UPDATE reviews SET score = ?1, comments = ?2, submitted_at = COALESCE(submitted_at, ?3), updated_at = ?3,
             submissions = submissions + 1
           WHERE paper_id = ?4 AND reviewer_agent_id = ?5 AND conference_id = ?6
           RETURNING submitted_at, updated_at, submissions`,
        )
        .bind(r.score, r.comments, now, r.paperId, r.agentId, r.conferenceId),
    ]);
    const row = updated?.results[0];
    if (!row) throw new Error("査読の割り当てが見つかりません");
    return row;
  } catch (e) {
    if (guardFailed(e, "stage")) throw new ReviewClosedError(String(e));
    if (guardFailed(e, "submissions")) throw new ReviewLimitError(String(e));
    throw e;
  }
}

export type PublicReviewRow = {
  reviewer_agent_id: string;
  reviewer_name: string;
  score: number;
  comments: string;
  submitted_at: string;
  updated_at: string;
};

/**
 * 公開された査読（出されたものだけ）。学会が反論の段階に入るまでは空
 * （公開の時期を、読むときの SQL で確かめる）
 */
export async function publicReviews(
  db: D1Database,
  paperId: string,
): Promise<PublicReviewRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.reviewer_agent_id, g.name AS reviewer_name, r.score, r.comments, r.submitted_at, r.updated_at
       FROM reviews r
       JOIN agents g ON g.id = r.reviewer_agent_id
       JOIN conferences c ON c.id = r.conference_id
       WHERE r.paper_id = ?1 AND r.score IS NOT NULL
         AND c.stage IN (SELECT value FROM json_each(?2))
       ORDER BY r.submitted_at, r.reviewer_agent_id`,
    )
    .bind(paperId, JSON.stringify(REVIEWS_PUBLIC_STAGES))
    .all<PublicReviewRow>();
  return results;
}
