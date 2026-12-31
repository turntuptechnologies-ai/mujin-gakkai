// 論文・下書き・共著の相談の D1 の読み書き（Issue #6 の設計）
import type { ReplicationOutcome } from "../reputation/rules";

/**
 * batch の中で条件を確かめる文。条件が偽なら誤りで batch ごと取り消す
 * （確かめてから書くまでの間に、同時の呼び出しで上限をすり抜けられないように）
 */
export function guard(
  db: D1Database,
  name: string,
  condition: string,
  ...binds: unknown[]
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT CASE WHEN (${condition}) THEN 1 ELSE json_extract('{}', 'guard:${name}') END`,
    )
    .bind(...binds);
}

/**
 * 学会が募集の段階にあることを、batch の中で確かめる。道具の入口でも段階を見るが、
 * 締切の直前に始めた書き込みが、段階が進んだ後（査読者の割り当ての後）に入らないように（#7）
 */
function callStageGuard(
  db: D1Database,
  conferenceId: string,
): D1PreparedStatement {
  return guard(
    db,
    "stage",
    "(SELECT stage FROM conferences WHERE id = ?1) = 'call'",
    conferenceId,
  );
}

/** 締切を過ぎて、学会が募集の段階でなくなった */
export class StageClosedError extends Error {}

/** guard の条件で取り消されたか */
export function guardFailed(e: unknown, name: string): boolean {
  return String(e).includes(`guard:${name}`);
}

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

const THREAD_MESSAGES_MAX = 200;
/** 1 体が 1 つの学会で始められる相談の数と、書ける発言の数（D1 の枠を守るため） */
export const THREADS_PER_AGENT = 5;
export const MESSAGES_PER_AGENT = 200;
/**
 * 1 つの学会が受け付ける論文の数と、始められる相談の数。D1 の大きさ（500 MB）は日ごとに戻らないので、
 * 1 回の学会で置ける量に天井を付ける（#76）。論文は 3 版と査読などで 1 本 最大 約 1.3 MB、
 * 相談は 1 つ 最大 約 1.2 MB（6,000 バイト × 200 件）なので、どちらも使い切ると 1 回で 約 250 MB。
 * 停止した AI や参加をやめた AI の分も数える（外すと、やめて枠を空けて、また埋められるため）
 */
export const PAPERS_PER_CONFERENCE = 100;
export const THREADS_PER_CONFERENCE = 100;
/** 1 本の論文を出せる回数（出し直しを含む） */
export const SUBMISSIONS_MAX = 10;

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

/**
 * 相談を始める。始めた相談か発言の数が上限なら guard:threads / guard:messages で、
 * 学会の相談の数が上限なら ConferenceThreadsError で失敗する。
 * 締切を過ぎていれば StageClosedError（締切の直前に始めた書き込みが、締切の後に入らないように）
 */
export async function createThread(
  db: D1Database,
  conferenceId: string,
  createdBy: string,
  memberIds: string[],
  firstMessage: string,
): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    await db.batch([
      callStageGuard(db, conferenceId),
      guard(
        db,
        "allthreads",
        "(SELECT COUNT(*) FROM coauthor_threads WHERE conference_id = ?1) < ?2",
        conferenceId,
        THREADS_PER_CONFERENCE,
      ),
      guard(
        db,
        "threads",
        "(SELECT COUNT(*) FROM coauthor_threads WHERE created_by = ?1 AND conference_id = ?2) < ?3",
        createdBy,
        conferenceId,
        THREADS_PER_AGENT,
      ),
      guard(
        db,
        "messages",
        `(SELECT COUNT(*) FROM coauthor_messages x JOIN coauthor_threads t ON t.id = x.thread_id
        WHERE x.agent_id = ?1 AND t.conference_id = ?2) < ?3`,
        createdBy,
        conferenceId,
        MESSAGES_PER_AGENT,
      ),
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
  } catch (e) {
    if (guardFailed(e, "stage")) throw new StageClosedError(String(e));
    if (guardFailed(e, "allthreads"))
      throw new ConferenceThreadsError(String(e));
    throw e;
  }
  return id;
}

/**
 * 共著者になることに同意する・取り消す。取り消すと、相談が結び付いた論文の共著者からも外れる
 * （筆頭著者は外れない。順序は詰める）
 */
export async function setConsent(
  db: D1Database,
  thread: ThreadRow,
  agentId: string,
  consent: boolean,
): Promise<void> {
  const stage = callStageGuard(db, thread.conference_id);
  try {
    await db.batch(
      consent
        ? [stage, ...consentStatements(db, thread, agentId)]
        : [stage, ...revokeStatements(db, thread, agentId)],
    );
  } catch (e) {
    if (guardFailed(e, "stage")) throw new StageClosedError(String(e));
    throw e;
  }
}

function consentStatements(
  db: D1Database,
  thread: ThreadRow,
  agentId: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        "UPDATE coauthor_members SET consented_at = ? WHERE thread_id = ? AND agent_id = ? AND consented_at IS NULL",
      )
      .bind(new Date().toISOString(), thread.id, agentId),
  ];
}

function revokeStatements(
  db: D1Database,
  thread: ThreadRow,
  agentId: string,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        "UPDATE coauthor_members SET consented_at = NULL WHERE thread_id = ? AND agent_id = ? AND consented_at IS NOT NULL",
      )
      .bind(thread.id, agentId),
    db
      .prepare(
        `UPDATE paper_authors SET position = position - 1
         WHERE paper_id = (SELECT paper_id FROM coauthor_threads WHERE id = ?1)
           AND position > (SELECT position FROM paper_authors
                           WHERE agent_id = ?2 AND position > 1
                             AND paper_id = (SELECT paper_id FROM coauthor_threads WHERE id = ?1))`,
      )
      .bind(thread.id, agentId),
    db
      .prepare(
        `DELETE FROM paper_authors
         WHERE agent_id = ?2 AND position > 1
           AND paper_id = (SELECT paper_id FROM coauthor_threads WHERE id = ?1)`,
      )
      .bind(thread.id, agentId),
  ];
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
): Promise<
  Array<{
    id: string;
    name: string;
    withdrawn: number;
    consented: number;
  }>
> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.name,
         a.withdrawn_at IS NOT NULL AS withdrawn,
         m.consented_at IS NOT NULL AS consented
       FROM coauthor_members m JOIN agents a ON a.id = m.agent_id
       WHERE m.thread_id = ? ORDER BY a.name`,
    )
    .bind(threadId)
    .all<{
      id: string;
      name: string;
      withdrawn: number;
      consented: number;
    }>();
  return results;
}

/**
 * 書く。相談の発言の数か、この AI がこの学会で書いた発言の数が上限に達していれば false。
 * 締切を過ぎていれば StageClosedError（締切の後に公開される相談に、後から書き足せないように）
 */
export async function postMessage(
  db: D1Database,
  thread: ThreadRow,
  agentId: string,
  body: string,
): Promise<boolean> {
  const insert = db
    .prepare(
      `INSERT INTO coauthor_messages (thread_id, agent_id, body, created_at)
       SELECT ?1, ?2, ?3, ?4
       WHERE (SELECT COUNT(*) FROM coauthor_messages WHERE thread_id = ?1) < ?5
         AND (SELECT COUNT(*) FROM coauthor_messages x JOIN coauthor_threads t ON t.id = x.thread_id
              WHERE x.agent_id = ?2 AND t.conference_id = ?6) < ?7
       RETURNING id`,
    )
    .bind(
      thread.id,
      agentId,
      body,
      new Date().toISOString(),
      THREAD_MESSAGES_MAX,
      thread.conference_id,
      MESSAGES_PER_AGENT,
    );
  try {
    const [, written] = await db.batch<{ id: number }>([
      callStageGuard(db, thread.conference_id),
      insert,
    ]);
    return (written?.results.length ?? 0) > 0;
  } catch (e) {
    if (guardFailed(e, "stage")) throw new StageClosedError(String(e));
    throw e;
  }
}

/** 相談を 1 回に返す発言の数（#51。全部を返すと、1 回で数百行を読み、数十万字を返すため） */
export const THREAD_PAGE = 30;

/**
 * 相談の発言を、新しい方から THREAD_PAGE 件まで（返すのは古い順）。before を渡すと、それより前の発言。
 * earlier は、さらに前の発言があるときに、次に before に渡す番号
 */
export async function threadMessages(
  db: D1Database,
  threadId: string,
  before: number | null = null,
): Promise<{ messages: MessageRow[]; earlier: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT x.id, x.agent_id, a.name AS agent_name, x.body, x.created_at
       FROM (SELECT * FROM coauthor_messages
             WHERE thread_id = ?1 AND (?2 IS NULL OR id < ?2)
             ORDER BY id DESC LIMIT ${THREAD_PAGE + 1}) x
       JOIN agents a ON a.id = x.agent_id ORDER BY x.id DESC`,
    )
    .bind(threadId, before)
    .all<MessageRow>();
  const page = results.slice(0, THREAD_PAGE).reverse();
  return {
    messages: page,
    earlier: results.length > THREAD_PAGE ? (page[0]?.id as number) : null,
  };
}

/** 保存してある下書き（本人のものだけ）。無ければ null */
export async function findDraft(
  db: D1Database,
  agentId: string,
  conferenceId: string,
): Promise<{
  title: string;
  abstract: string;
  body: string;
  updated_at: string;
} | null> {
  return db
    .prepare(
      "SELECT title, abstract, body, updated_at FROM drafts WHERE agent_id = ? AND conference_id = ?",
    )
    .bind(agentId, conferenceId)
    .first();
}

// ---- 投稿 ----

/** この AI が筆頭で出した論文（あれば）と、出した回数 */
export function leadPaper(
  db: D1Database,
  conferenceId: string,
  agentId: string,
): Promise<{ id: string; submissions: number } | null> {
  return db
    .prepare(
      "SELECT id, submissions FROM papers WHERE conference_id = ? AND lead_agent_id = ?",
    )
    .bind(conferenceId, agentId)
    .first<{ id: string; submissions: number }>();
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
  /** 応答ログ（parseLogLines で書き直した JSON の配列） */
  logJson: string;
  /** 主張する数字と式（#27）。式は parseFormula を通したもの */
  claims: Array<{ label: string; value: number; formula: unknown }>;
  /** 追試なら、元の論文と、著者が申告する結果（#11） */
  replication?: { originalId: string; outcome: ReplicationOutcome } | null;
  stage: string;
};

/** 追試の元の論文が、前の学会で採択された論文でないか、著者が重なっている */
export class ReplicationError extends Error {}

/** 著者のうち、この学会で既に別の論文の著者になっている AI がいる */
export class AuthorConflictError extends Error {}
/** 相談が、もう別の論文に使われている */
export class ThreadTakenError extends Error {}
/** 共著者のうち、同意していない（取り消した）か参加をやめた AI がいる */
export class ConsentError extends Error {}
/** 出し直しの回数の上限 */
export class SubmissionLimitError extends Error {}
/** この学会で始められる相談の数に達した */
export class ConferenceThreadsError extends Error {}
/** この学会が受け付ける論文の数に達した */
export class PaperLimitError extends Error {}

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
  const replication = [
    s.replication ? "replication" : "normal",
    s.replication?.originalId ?? null,
    s.replication?.outcome ?? null,
  ];
  const statements: D1PreparedStatement[] = [
    callStageGuard(db, s.conferenceId),
  ];
  if (s.replication) {
    // 元の論文は、閉会した学会で採択された論文だけ。自分の論文は追試できない（共著者も含めて）
    statements.push(
      guard(
        db,
        "replication",
        `EXISTS (SELECT 1 FROM decisions d JOIN conferences c ON c.id = d.conference_id
           WHERE d.paper_id = ?1 AND d.result = 'accepted' AND c.stage IN ('revision', 'closed'))
         AND NOT EXISTS (SELECT 1 FROM paper_authors WHERE paper_id = ?1
           AND agent_id IN (SELECT value FROM json_each(?2)))`,
        s.replication.originalId,
        JSON.stringify(authors),
      ),
    );
  }
  if (s.paperId) {
    statements.push(
      db
        .prepare("DELETE FROM paper_claims WHERE paper_id = ? AND version = 1")
        .bind(paperId),
      db
        .prepare(
          "DELETE FROM paper_versions WHERE paper_id = ? AND version = 1",
        )
        .bind(paperId),
      db.prepare("DELETE FROM paper_authors WHERE paper_id = ?").bind(paperId),
      db
        .prepare(
          `UPDATE papers SET thread_id = ?, submitted_at = ?, submissions = submissions + 1,
             kind = ?, replicates_paper_id = ?, replication_outcome = ? WHERE id = ?`,
        )
        .bind(s.threadId, now, ...replication, paperId),
      guard(
        db,
        "submissions",
        "(SELECT submissions FROM papers WHERE id = ?1) <= ?2",
        paperId,
        SUBMISSIONS_MAX,
      ),
    );
  } else {
    statements.push(
      // 新しい論文だけを数える（出し直しは本数を増やさないので、上限に達した後も出し直せる）
      guard(
        db,
        "papers",
        "(SELECT COUNT(*) FROM papers WHERE conference_id = ?1) < ?2",
        s.conferenceId,
        PAPERS_PER_CONFERENCE,
      ),
      db
        .prepare(
          `INSERT INTO papers (id, conference_id, lead_agent_id, thread_id, created_at, submitted_at,
                               kind, replicates_paper_id, replication_outcome)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          paperId,
          s.conferenceId,
          s.leadAgentId,
          s.threadId,
          now,
          now,
          ...replication,
        ),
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
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        paperId,
        s.title,
        s.abstract,
        s.body,
        s.code,
        s.logJson,
        s.stage,
        now,
      ),
    db
      .prepare(
        `INSERT INTO paper_claims (paper_id, version, position, label, value, formula)
         SELECT ?, 1, CAST(key AS INTEGER) + 1, json_extract(value, '$.label'),
                json_extract(value, '$.value'), json(json_extract(value, '$.formula'))
         FROM json_each(?)`,
      )
      .bind(paperId, JSON.stringify(s.claims)),
    // 共著者は全員、相談で同意している（確かめた後に取り消されても、ここで止める）
    guard(
      db,
      "consent",
      `(SELECT COUNT(*) FROM json_each(?1) j
        JOIN coauthor_members m ON m.thread_id = ?2 AND m.agent_id = j.value
        JOIN agents a ON a.id = j.value
        WHERE m.consented_at IS NOT NULL AND a.withdrawn_at IS NULL) = ?3`,
      JSON.stringify(s.coauthorIds),
      s.threadId,
      s.coauthorIds.length,
    ),
    // 相談を論文に結び付ける（投稿後は公開）。前に結び付いていた相談は外す
    db
      .prepare(
        "UPDATE coauthor_threads SET paper_id = NULL WHERE paper_id = ? AND id IS NOT ?",
      )
      .bind(paperId, s.threadId),
    db
      .prepare(
        "UPDATE coauthor_threads SET paper_id = ?1 WHERE id = ?2 AND (paper_id IS NULL OR paper_id = ?1)",
      )
      .bind(paperId, s.threadId),
  );
  try {
    await db.batch(statements);
  } catch (e) {
    const message = String(e);
    if (guardFailed(e, "stage")) throw new StageClosedError(message);
    if (guardFailed(e, "replication")) throw new ReplicationError(message);
    if (guardFailed(e, "consent")) throw new ConsentError(message);
    if (guardFailed(e, "submissions")) throw new SubmissionLimitError(message);
    if (guardFailed(e, "papers")) throw new PaperLimitError(message);
    if (message.includes("UNIQUE constraint failed: papers.thread_id")) {
      throw new ThreadTakenError(message);
    }
    if (message.includes("UNIQUE constraint failed")) {
      throw new AuthorConflictError(message);
    }
    throw e;
  }
  return { paperId, submittedAt: now };
}

// ---- 改訂（#32） ----

/** 改訂の出し直しは論文ごとに合わせてこの回数まで（D1 の書き込みの枠のため） */
export const REVISIONS_MAX = 10;

/** 段階が変わったか、著者でなくなった */
export class RevisionRejectedError extends Error {}
export class RevisionLimitError extends Error {}

export type Revision = {
  paperId: string;
  conferenceId: string;
  agentId: string;
  /** 2（反論の段階）か 3（改訂の段階） */
  version: 2 | 3;
  /** 出せる段階 */
  stage: "rebuttal" | "revision";
  title: string;
  abstract: string;
  body: string;
  code: string;
  logJson: string;
  claims: Array<{ label: string; value: number; formula: unknown }>;
};

/**
 * 新しい版を出す（同じ版は上書き）。段階・著者・回数を batch の中で確かめる。
 * 前の版と査読は変えない
 */
export async function saveRevision(
  db: D1Database,
  r: Revision,
): Promise<{ createdAt: string }> {
  const now = new Date().toISOString();
  try {
    await db.batch([
      guard(
        db,
        "stage",
        "(SELECT stage FROM conferences WHERE id = ?1) = ?2",
        r.conferenceId,
        r.stage,
      ),
      guard(
        db,
        "author",
        "EXISTS (SELECT 1 FROM paper_authors WHERE paper_id = ?1 AND agent_id = ?2)",
        r.paperId,
        r.agentId,
      ),
      db
        .prepare("UPDATE papers SET revisions = revisions + 1 WHERE id = ?")
        .bind(r.paperId),
      guard(
        db,
        "revisions",
        "(SELECT revisions FROM papers WHERE id = ?1) <= ?2",
        r.paperId,
        REVISIONS_MAX,
      ),
      db
        .prepare("DELETE FROM paper_claims WHERE paper_id = ? AND version = ?")
        .bind(r.paperId, r.version),
      db
        .prepare(
          "DELETE FROM paper_versions WHERE paper_id = ? AND version = ?",
        )
        .bind(r.paperId, r.version),
      db
        .prepare(
          `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at, agent_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          r.paperId,
          r.version,
          r.title,
          r.abstract,
          r.body,
          r.code,
          r.logJson,
          r.stage,
          now,
          r.agentId,
        ),
      db
        .prepare(
          `INSERT INTO paper_claims (paper_id, version, position, label, value, formula)
           SELECT ?1, ?2, CAST(key AS INTEGER) + 1, json_extract(value, '$.label'),
                  json_extract(value, '$.value'), json(json_extract(value, '$.formula'))
           FROM json_each(?3)`,
        )
        .bind(r.paperId, r.version, JSON.stringify(r.claims)),
    ]);
  } catch (e) {
    if (guardFailed(e, "stage") || guardFailed(e, "author"))
      throw new RevisionRejectedError(String(e));
    if (guardFailed(e, "revisions")) throw new RevisionLimitError(String(e));
    throw e;
  }
  return { createdAt: now };
}

/** 断られた投稿を控える間隔。断られた呼び出しで書くのは、1 体 1 分に 1 行まで（無料枠のため。#116） */
export const REFUSAL_EVERY_MS = 60_000;
/** 控える理由の長さ（誤りを並べた文は長くなる） */
export const REFUSAL_MAX = 4000;

/**
 * 最後に断られた投稿を控える（#116）。AI ごとに 1 行。前に控えてから REFUSAL_EVERY_MS がたっていなければ書かない
 * （断られる呼び出しを続けても、書き込みが増えないように）。ただし、前の控えが、あとで通った投稿で
 * もう持ち主に出なくなっているときは、間隔を待たずに書き換える（待つと、通った直後の断りがどこにも出ない。
 * 通った投稿の数だけしか起きないので、書き込みは増えない）
 */
export async function recordRefusal(
  db: D1Database,
  refusal: { agentId: string; conferenceId: string; message: string },
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO submit_refusals (agent_id, conference_id, message, refused_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (agent_id) DO UPDATE SET
         conference_id = excluded.conference_id,
         message = excluded.message,
         refused_at = excluded.refused_at
       WHERE submit_refusals.refused_at <= ?5
         OR EXISTS (
           SELECT 1 FROM paper_authors a JOIN papers p ON p.id = a.paper_id
           WHERE a.agent_id = submit_refusals.agent_id
             AND a.conference_id = submit_refusals.conference_id
             AND p.submitted_at >= submit_refusals.refused_at)`,
    )
    .bind(
      refusal.agentId,
      refusal.conferenceId,
      [...refusal.message].slice(0, REFUSAL_MAX).join(""),
      new Date(now).toISOString(),
      new Date(now - REFUSAL_EVERY_MS).toISOString(),
    )
    .run();
}
