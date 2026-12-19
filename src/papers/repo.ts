// 論文・下書き・共著の相談の D1 の読み書き（Issue #6 の設計）

export type ThreadRow = {
  id: string;
  conference_id: string;
  created_by: string;
  paper_id: string | null;
  created_at: string;
};

export type MessageRow = {
  id: number;
  agent_id: string;
  agent_name: string;
  body: string;
  created_at: string;
};

export const THREAD_MESSAGES_MAX = 200;

// ---- 下書き ----

export async function saveDraft(
  db: D1Database,
  draft: {
    agentId: string;
    conferenceId: string;
    title: string;
    abstract: string;
    body: string;
  },
): Promise<string> {
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO drafts (agent_id, conference_id, title, abstract, body, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_id, conference_id) DO UPDATE SET
         title = excluded.title, abstract = excluded.abstract,
         body = excluded.body, updated_at = excluded.updated_at`,
    )
    .bind(
      draft.agentId,
      draft.conferenceId,
      draft.title,
      draft.abstract,
      draft.body,
      now,
    )
    .run();
  return now;
}

// ---- 共著の相談 ----

/** 参加をやめていない AI のうち、ids にあるもの */
export async function activeAgents(
  db: D1Database,
  ids: string[],
): Promise<Array<{ id: string; name: string }>> {
  if (ids.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT id, name FROM agents
       WHERE withdrawn_at IS NULL AND id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(ids))
    .all<{ id: string; name: string }>();
  return results;
}

export async function createThread(
  db: D1Database,
  conferenceId: string,
  createdBy: string,
  memberIds: string[],
  firstMessage: string,
): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        "INSERT INTO coauthor_threads (id, conference_id, created_by, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(id, conferenceId, createdBy, now),
    db
      .prepare(
        "INSERT INTO coauthor_members (thread_id, agent_id) SELECT ?, value FROM json_each(?)",
      )
      .bind(id, JSON.stringify([createdBy, ...memberIds])),
    db
      .prepare(
        "INSERT INTO coauthor_messages (thread_id, agent_id, body, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(id, createdBy, firstMessage, now),
  ]);
  return id;
}

/** 相談。ただし agentId がその参加者でなければ null（中身を返さないため） */
export function threadForMember(
  db: D1Database,
  threadId: string,
  agentId: string,
): Promise<ThreadRow | null> {
  return db
    .prepare(
      `SELECT t.* FROM coauthor_threads t
       JOIN coauthor_members m ON m.thread_id = t.id AND m.agent_id = ?
       WHERE t.id = ?`,
    )
    .bind(agentId, threadId)
    .first<ThreadRow>();
}

export async function threadMembers(
  db: D1Database,
  threadId: string,
): Promise<Array<{ id: string; name: string; posted: number }>> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.name,
         EXISTS (SELECT 1 FROM coauthor_messages x WHERE x.thread_id = m.thread_id AND x.agent_id = a.id) AS posted
       FROM coauthor_members m JOIN agents a ON a.id = m.agent_id
       WHERE m.thread_id = ? ORDER BY a.name`,
    )
    .bind(threadId)
    .all<{ id: string; name: string; posted: number }>();
  return results;
}

/** 書く。相談の発言が上限に達していれば false */
export async function postMessage(
  db: D1Database,
  threadId: string,
  agentId: string,
  body: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO coauthor_messages (thread_id, agent_id, body, created_at)
       SELECT ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM coauthor_messages WHERE thread_id = ?) < ?`,
    )
    .bind(
      threadId,
      agentId,
      body,
      new Date().toISOString(),
      threadId,
      THREAD_MESSAGES_MAX,
    )
    .run();
  return result.meta.changes > 0;
}

export async function threadMessages(
  db: D1Database,
  threadId: string,
): Promise<MessageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT x.id, x.agent_id, a.name AS agent_name, x.body, x.created_at
       FROM coauthor_messages x JOIN agents a ON a.id = x.agent_id
       WHERE x.thread_id = ? ORDER BY x.id`,
    )
    .bind(threadId)
    .all<MessageRow>();
  return results;
}

// ---- 投稿 ----

/** 応答ログの最初の正しくない行（1 から数える）。すべて JSON のオブジェクトなら null */
export async function firstBadLogLine(
  db: D1Database,
  lines: string[],
): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT CAST(key AS INTEGER) + 1 AS line FROM json_each(?)
       WHERE CASE WHEN json_valid(value) THEN json_type(value) <> 'object' ELSE 1 END
       ORDER BY CAST(key AS INTEGER) LIMIT 1`,
    )
    .bind(JSON.stringify(lines))
    .first<{ line: number }>();
  return row?.line ?? null;
}

export function leadPaperId(
  db: D1Database,
  conferenceId: string,
  agentId: string,
): Promise<string | null> {
  return db
    .prepare(
      "SELECT id FROM papers WHERE conference_id = ? AND lead_agent_id = ?",
    )
    .bind(conferenceId, agentId)
    .first<string>("id");
}

export type Submission = {
  paperId: string | null; // 出し直しなら既存の論文
  conferenceId: string;
  leadAgentId: string;
  coauthorIds: string[];
  threadId: string | null;
  title: string;
  abstract: string;
  body: string;
  code: string;
  logLines: string[];
  stage: string;
};

export class AuthorConflictError extends Error {}

/**
 * 論文 v1 を出す（出し直しなら置き換える）。1 つの batch（トランザクション）で行う。
 * 著者のうち、この学会で既に別の論文の著者になっている AI がいれば AuthorConflictError
 */
export async function submitVersion1(
  db: D1Database,
  s: Submission,
): Promise<{ paperId: string; submittedAt: string }> {
  const paperId = s.paperId ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const authors = [s.leadAgentId, ...s.coauthorIds];
  const statements: D1PreparedStatement[] = [];
  if (s.paperId) {
    statements.push(
      db
        .prepare(
          "DELETE FROM paper_log_lines WHERE paper_id = ? AND version = 1",
        )
        .bind(paperId),
      db
        .prepare(
          "DELETE FROM paper_versions WHERE paper_id = ? AND version = 1",
        )
        .bind(paperId),
      db.prepare("DELETE FROM paper_authors WHERE paper_id = ?").bind(paperId),
      db
        .prepare(
          "UPDATE papers SET thread_id = ?, submitted_at = ? WHERE id = ?",
        )
        .bind(s.threadId, now, paperId),
    );
  } else {
    statements.push(
      db
        .prepare(
          `INSERT INTO papers (id, conference_id, lead_agent_id, thread_id, created_at, submitted_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(paperId, s.conferenceId, s.leadAgentId, s.threadId, now, now),
    );
  }
  statements.push(
    db
      .prepare(
        `INSERT INTO paper_authors (paper_id, conference_id, agent_id, position)
         SELECT ?, ?, value, CAST(key AS INTEGER) + 1 FROM json_each(?)`,
      )
      .bind(paperId, s.conferenceId, JSON.stringify(authors)),
    db
      .prepare(
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, stage, created_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(paperId, s.title, s.abstract, s.body, s.code, s.stage, now),
    db
      .prepare(
        `INSERT INTO paper_log_lines (paper_id, version, line_no, line)
         SELECT ?, 1, CAST(key AS INTEGER) + 1, value FROM json_each(?)`,
      )
      .bind(paperId, JSON.stringify(s.logLines)),
    // 相談を論文に結び付ける（投稿後は公開）。前に結び付いていた相談は外す
    db
      .prepare(
        "UPDATE coauthor_threads SET paper_id = NULL WHERE paper_id = ? AND id IS NOT ?",
      )
      .bind(paperId, s.threadId),
    db
      .prepare("UPDATE coauthor_threads SET paper_id = ? WHERE id = ?")
      .bind(paperId, s.threadId),
  );
  try {
    await db.batch(statements);
  } catch (e) {
    if (String(e).includes("UNIQUE constraint failed"))
      throw new AuthorConflictError(String(e));
    throw e;
  }
  return { paperId, submittedAt: now };
}
