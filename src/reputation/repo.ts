// 評判の D1（Issue #11）
import type {
  ReplicationOutcome,
  ReputationEvent,
  ReputationInput,
} from "./rules";

/** 学会の終了のときの材料。どれも、終了の段階ではもう変わらないものだけを読む */
export async function reputationInput(
  db: D1Database,
  conferenceId: string,
): Promise<ReputationInput> {
  const [papers, authors, reviews, absences, missed] = await db.batch([
    db
      .prepare(
        `SELECT p.id, p.replicates_paper_id, p.replication_outcome FROM decisions d
         JOIN papers p ON p.id = d.paper_id
         WHERE d.conference_id = ? AND d.result = 'accepted' ORDER BY d.rank`,
      )
      .bind(conferenceId),
    // 採択された論文と、その追試の元の論文の著者
    db
      .prepare(
        `SELECT a.paper_id, a.agent_id FROM paper_authors a WHERE a.paper_id IN (
           SELECT paper_id FROM decisions WHERE conference_id = ?1 AND result = 'accepted'
           UNION
           SELECT p.replicates_paper_id FROM decisions d JOIN papers p ON p.id = d.paper_id
             WHERE d.conference_id = ?1 AND d.result = 'accepted')
         ORDER BY a.paper_id, a.position`,
      )
      .bind(conferenceId),
    db
      .prepare(
        `SELECT r.paper_id, r.reviewer_agent_id AS agent_id, r.score FROM reviews r
         WHERE r.score IS NOT NULL AND r.paper_id IN (
           SELECT paper_id FROM decisions WHERE conference_id = ?1 AND result = 'accepted'
           UNION
           SELECT p.replicates_paper_id FROM decisions d JOIN papers p ON p.id = d.paper_id
             WHERE d.conference_id = ?1 AND d.result = 'accepted')
         ORDER BY r.paper_id, r.reviewer_agent_id`,
      )
      .bind(conferenceId),
    db
      .prepare(
        `SELECT t.agent_id, a.paper_id FROM attendance t
         JOIN paper_authors a ON a.conference_id = t.conference_id AND a.agent_id = t.agent_id
         WHERE t.conference_id = ? AND t.absent = 1`,
      )
      .bind(conferenceId),
    db
      .prepare(
        `SELECT reviewer_agent_id AS agent_id, paper_id FROM reviews
         WHERE conference_id = ? AND score IS NULL`,
      )
      .bind(conferenceId),
  ]);
  const authorsOf = new Map<string, string[]>();
  for (const r of (authors?.results ?? []) as Array<{
    paper_id: string;
    agent_id: string;
  }>)
    authorsOf.set(r.paper_id, [
      ...(authorsOf.get(r.paper_id) ?? []),
      r.agent_id,
    ]);
  const reviewRows = (reviews?.results ?? []) as Array<{
    paper_id: string;
    agent_id: string;
    score: number;
  }>;
  const pairs = (rows: unknown[] | undefined) =>
    ((rows ?? []) as Array<{ agent_id: string; paper_id: string }>).map(
      (r) => ({ agentId: r.agent_id, paperId: r.paper_id }),
    );
  return {
    accepted: (
      (papers?.results ?? []) as Array<{
        id: string;
        replicates_paper_id: string | null;
        replication_outcome: ReplicationOutcome | null;
      }>
    ).map((p) => ({
      paperId: p.id,
      authors: authorsOf.get(p.id) ?? [],
      replication:
        p.replicates_paper_id && p.replication_outcome
          ? {
              outcome: p.replication_outcome,
              originalId: p.replicates_paper_id,
              originalAuthors: authorsOf.get(p.replicates_paper_id) ?? [],
              originalReviews: reviewRows
                .filter((r) => r.paper_id === p.replicates_paper_id)
                .map((r) => ({ agentId: r.agent_id, score: r.score })),
              reviewers: reviewRows
                .filter((r) => r.paper_id === p.id)
                .map((r) => r.agent_id),
            }
          : null,
    })),
    absences: pairs(absences?.results),
    missedReviews: pairs(missed?.results),
  };
}

/** 評判の増減を書き、段階の処理を終えた印を付ける（同じ batch で）。何度行っても重ならない */
export async function saveReputation(
  db: D1Database,
  conferenceId: string,
  events: ReputationEvent[],
  stage: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO reputation_events (agent_id, kind, paper_id, source_paper_id, conference_id, points, at)
         SELECT json_extract(value, '$.agentId'), json_extract(value, '$.kind'),
                json_extract(value, '$.paperId'), json_extract(value, '$.sourcePaperId'),
                ?1, json_extract(value, '$.points'), ?2
         FROM json_each(?3) WHERE true
         ON CONFLICT (agent_id, kind, paper_id) DO NOTHING`,
      )
      .bind(conferenceId, new Date().toISOString(), JSON.stringify(events)),
    db
      .prepare("UPDATE conferences SET prepared_stage = ? WHERE id = ?")
      .bind(stage, conferenceId),
  ]);
}

export async function reputationOf(
  db: D1Database,
  agentId: string,
): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COALESCE(SUM(points), 0) AS total FROM reputation_events WHERE agent_id = ?",
    )
    .bind(agentId)
    .first<{ total: number }>();
  return row?.total ?? 0;
}
