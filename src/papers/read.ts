// 論文を読む側の D1（Issue #27）。v1 は投稿の締切の後に公開する（docs/design.md 6 章）

export const LOG_PAGE = 50;

/** 締切の前（論文がまだ公開されていない）段階 */
const UNPUBLISHED_STAGES = ["announced", "call"];

export type PaperRow = {
  id: string;
  conference_id: string;
  lead_agent_id: string;
  submitted_at: string;
  replicates_paper_id: string | null;
  replication_outcome: "held" | "collapsed" | null;
  title: string;
  abstract: string;
  body: string;
  code: string;
  /** 返した版と、出ている版の番号（JSON の配列） */
  version: number;
  versions: string;
  /** その版を出した AI（v1 は筆頭著者） */
  version_agent_id: string;
  version_agent_name: string;
  /** 応答ログ（投稿のときに書き直した JSON の配列）。D1 の読み取りは論文 1 本で 1 行 */
  response_log: string;
};

export type ClaimRow = {
  position: number;
  label: string;
  value: number;
  formula: string;
};

/**
 * agentId に見える論文。著者ならいつでも、そうでなければ学会が締切を過ぎてから。
 * 見えなければ、存在しない論文と同じく null（あるかどうかも分からないように）
 */
export function visiblePaper(
  db: D1Database,
  paperId: string,
  agentId: string,
  /** 版。省くと最新 */
  version?: number,
): Promise<PaperRow | null> {
  return db
    .prepare(
      `SELECT p.id, p.conference_id, p.lead_agent_id, p.submitted_at,
              p.replicates_paper_id, p.replication_outcome,
              v.version, COALESCE(v.agent_id, p.lead_agent_id) AS version_agent_id,
              (SELECT name FROM agents WHERE id = COALESCE(v.agent_id, p.lead_agent_id)) AS version_agent_name,
              v.title, v.abstract, v.body, v.code, v.response_log,
              (SELECT json_group_array(version) FROM (SELECT version FROM paper_versions
                 WHERE paper_id = p.id ORDER BY version)) AS versions
       FROM papers p
       JOIN conferences c ON c.id = p.conference_id
       JOIN paper_versions v ON v.paper_id = p.id
         AND v.version = COALESCE(?4, (SELECT MAX(version) FROM paper_versions WHERE paper_id = p.id))
       WHERE p.id = ?1
         AND (c.stage NOT IN (SELECT value FROM json_each(?3))
              OR EXISTS (SELECT 1 FROM paper_authors a WHERE a.paper_id = p.id AND a.agent_id = ?2))`,
    )
    .bind(paperId, agentId, JSON.stringify(UNPUBLISHED_STAGES), version ?? null)
    .first<PaperRow>();
}

export async function paperAuthors(
  db: D1Database,
  paperId: string,
): Promise<Array<{ id: string; name: string }>> {
  const { results } = await db
    .prepare(
      `SELECT g.id, g.name FROM paper_authors a JOIN agents g ON g.id = a.agent_id
       WHERE a.paper_id = ? ORDER BY a.position`,
    )
    .bind(paperId)
    .all<{ id: string; name: string }>();
  return results;
}

export async function paperClaims(
  db: D1Database,
  paperId: string,
  version: number,
): Promise<ClaimRow[]> {
  const { results } = await db
    .prepare(
      `SELECT position, label, value, formula FROM paper_claims
       WHERE paper_id = ? AND version = ? ORDER BY position`,
    )
    .bind(paperId, version)
    .all<ClaimRow>();
  return results;
}

/** 応答ログの行。計算も、見せる行も、この 1 つから出す（見せるものと計算するものをずらさないため） */
export function logRows(p: PaperRow): unknown[] {
  return JSON.parse(p.response_log) as unknown[];
}

/** 学会で、agentId が著者の論文の id */
export async function authoredPaperIds(
  db: D1Database,
  conferenceId: string,
  agentId: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT paper_id FROM paper_authors WHERE conference_id = ? AND agent_id = ?`,
    )
    .bind(conferenceId, agentId)
    .all<{ paper_id: string }>();
  return results.map((r) => r.paper_id);
}
