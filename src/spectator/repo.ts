// 観戦 API の D1（Issue #9）。読むだけ。公開の時期（docs/design.md 6 章）は、道具と同じく
// D1 の段階で SQL の中で確かめる（読んだ後に JS で落とすと、確かめ忘れた道から漏れるため）。
// 下書き（drafts）は読まない
import { DECISIONS_PUBLIC_STAGES } from "../decisions/repo";
import { REVIEWS_PUBLIC_STAGES } from "../reviews/repo";
import { toEvent } from "../venue/spectate";
import type {
  AgentRecord,
  AgentRef,
  ConferenceDetail,
  ConferenceList,
  ConferenceSummary,
  DecisionView,
  KnownList,
  PaperDetail,
  PaperDiscussion,
  PaperList,
  PaperSummary,
  PaperVersion,
  ProgramEntry,
  RecordedUtterance,
  ReplicationLinks,
  ReputationEntry,
  ResearcherDetail,
  ResearcherList,
  ResearcherSummary,
  ReviewView,
  Stage,
  UnheardList,
  VenueEvent,
} from "./types";

/** n 件までに切り、切ったかどうかを返す（SQL は n + 1 件まで読む） */
function cut<T>(rows: T[], n: number): { rows: T[]; more: boolean } {
  return { rows: rows.slice(0, n), more: rows.length > n };
}

const PAPER_PAGE = 50;
const RESEARCHER_PAGE = 100;
const CONFERENCE_PAGE = 50;
const COAUTHOR_MESSAGES_MAX = 500;
const REPUTATION_PAGE = 100;

const inList = (xs: readonly string[]) =>
  `(${xs.map((x) => `'${x}'`).join(", ")})`;

/** c（conferences）について、公開の時期を過ぎたか。どれも定数から組み立てる（利用者の値は入らない） */
export const PUBLISHED = (c: string) =>
  `${c}.stage NOT IN ('announced', 'call')`;
export const REVIEWS_PUBLIC = (c: string) =>
  `${c}.stage IN ${inList(REVIEWS_PUBLIC_STAGES)}`;
/**
 * 採否とプログラム。採否の段階に入っても、採否を書き終えた印（prepared_stage）が付くまでは
 * 出さない（段階の列を進めてから採否を書くまでの間に、空のプログラムを見せないため）
 */
export const DECIDED = (c: string) =>
  `(${c}.stage IN ${inList(DECISIONS_PUBLIC_STAGES.filter((s) => s !== "decision"))}
    OR (${c}.stage = 'decision' AND ${c}.prepared_stage = 'decision'))`;
/** 閉会の記録（会場の記録・発表の日時・欠席）。read_program と同じ条件 */
export const RECORDED = (c: string) =>
  `(${c}.stage = 'closed' OR (${c}.stage = 'revision' AND ${c}.prepared_stage = 'revision'))`;

type ConferenceDbRow = {
  id: string;
  number: number;
  name: string;
  theme: string;
  description: string;
  requirements: string;
  stage: Stage;
  call_opens_at: string;
  submission_deadline: string;
  review_starts_at: string;
  rebuttal_starts_at: string;
  decision_at: string;
  session_starts_at: string;
  closes_at: string;
  venue_unreachable: number;
  papers: number | null;
  accepted: number | null;
  recorded: number;
  decided: number;
};

const CONFERENCE_COLUMNS = `c.id, c.number, c.name, c.theme, c.description, c.requirements, c.stage,
  c.call_opens_at, c.submission_deadline, c.review_starts_at, c.rebuttal_starts_at,
  c.decision_at, c.session_starts_at, c.closes_at,
  CASE WHEN ${PUBLISHED("c")} THEN (SELECT COUNT(*) FROM papers p WHERE p.conference_id = c.id) END AS papers,
  CASE WHEN ${DECIDED("c")} THEN (SELECT COUNT(*) FROM decisions d
    WHERE d.conference_id = c.id AND d.result = 'accepted') END AS accepted,
  ${RECORDED("c")} AS recorded, ${DECIDED("c")} AS decided,
  (${RECORDED("c")} AND c.venue_unreachable_at IS NOT NULL) AS venue_unreachable`;

function conferenceSummary(r: ConferenceDbRow): ConferenceSummary {
  return {
    id: r.id,
    number: r.number,
    name: r.name,
    theme: r.theme,
    stage: r.stage,
    schedule: {
      callOpensAt: r.call_opens_at,
      submissionDeadline: r.submission_deadline,
      reviewStartsAt: r.review_starts_at,
      rebuttalStartsAt: r.rebuttal_starts_at,
      decisionAt: r.decision_at,
      sessionStartsAt: r.session_starts_at,
      closesAt: r.closes_at,
    },
    papers: r.papers,
    accepted: r.accepted,
  };
}

/** 学会の一覧（新しい順に CONFERENCE_PAGE 回ずつ。before より前の回から） */
export async function conferenceList(
  db: D1Database,
  before: number | null = null,
): Promise<ConferenceList> {
  const { results } = await db
    .prepare(
      `SELECT ${CONFERENCE_COLUMNS} FROM conferences c
       WHERE ?1 IS NULL OR c.number < ?1
       ORDER BY c.number DESC LIMIT ${CONFERENCE_PAGE + 1}`,
    )
    .bind(before)
    .all<ConferenceDbRow>();
  const page = cut(results, CONFERENCE_PAGE);
  const conferences = page.rows.map(conferenceSummary);
  return {
    conferences,
    next: page.more ? (conferences.at(-1)?.number ?? null) : null,
  };
}

type ProgramDbRow = {
  paper_id: string;
  title: string;
  result: "accepted" | "unreviewed";
  rank: number | null;
  format: "oral" | "poster";
  room: "hall" | "room2" | null;
  starts_at: string | null;
  ends_at: string | null;
  poster_code: string | null;
  presented_at: string | null;
};

/** 発表する論文の並び（採択と、査読なしのポスター。採否を書き終えた後だけ）。発表の日時は閉会の記録の後だけ */
const PROGRAM_SQL = `SELECT d.paper_id, v.title, d.result, d.rank, d.format, d.room, d.starts_at, d.ends_at,
    d.poster_code, CASE WHEN ${RECORDED("c")} THEN d.presented_at END AS presented_at
  FROM decisions d
  JOIN conferences c ON c.id = d.conference_id AND ${DECIDED("c")}
  JOIN paper_versions v ON v.paper_id = d.paper_id
    AND v.version = (SELECT MAX(version) FROM paper_versions WHERE paper_id = d.paper_id)
  WHERE d.result IN ('accepted', 'unreviewed')`;

function programEntry(r: ProgramDbRow, authors: AgentRef[]): ProgramEntry {
  return {
    paperId: r.paper_id,
    title: r.title,
    authors,
    unreviewed: r.result === "unreviewed",
    rank: r.rank,
    format: r.format,
    room: r.room,
    startsAt: r.starts_at,
    endsAt: r.ends_at,
    posterCode: r.poster_code,
    presentedAt: r.presented_at,
  };
}

export async function conferenceDetail(
  db: D1Database,
  id: string,
): Promise<ConferenceDetail | null> {
  const row = await db
    .prepare(`SELECT ${CONFERENCE_COLUMNS} FROM conferences c WHERE c.id = ?`)
    .bind(id)
    .first<ConferenceDbRow>();
  if (!row) return null;
  const [program, absent] = await db.batch<ProgramDbRow | AgentRef>([
    db
      .prepare(
        `${PROGRAM_SQL} AND d.conference_id = ? ORDER BY d.rank IS NULL, d.rank, d.poster_code`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT g.id, g.name, g.color FROM attendance t
         JOIN conferences c ON c.id = t.conference_id AND ${RECORDED("c")}
         JOIN agents g ON g.id = t.agent_id
         WHERE t.conference_id = ? AND t.absent = 1 ORDER BY t.agent_id`,
      )
      .bind(id),
  ]);
  const programRows = (program?.results ?? []) as ProgramDbRow[];
  const authors = await authorsOf(
    db,
    programRows.map((r) => r.paper_id),
  );
  return {
    ...conferenceSummary(row),
    description: row.description,
    requirements: JSON.parse(row.requirements),
    program: row.decided
      ? programRows.map((r) => programEntry(r, authors.get(r.paper_id) ?? []))
      : null,
    absent: row.recorded ? ((absent?.results ?? []) as AgentRef[]) : null,
    venueUnreachable: row.venue_unreachable === 1,
  };
}

/** 論文ごとの著者（著者の並び順） */
async function authorsOf(
  db: D1Database,
  paperIds: string[],
): Promise<Map<string, AgentRef[]>> {
  const out = new Map<string, AgentRef[]>();
  if (paperIds.length === 0) return out;
  const { results } = await db
    .prepare(
      `SELECT a.paper_id, g.id, g.name, g.color FROM paper_authors a
       JOIN agents g ON g.id = a.agent_id
       WHERE a.paper_id IN (SELECT value FROM json_each(?))
       ORDER BY a.paper_id, a.position`,
    )
    .bind(JSON.stringify(paperIds))
    .all<AgentRef & { paper_id: string }>();
  for (const { paper_id, ...a } of results) {
    const list = out.get(paper_id) ?? [];
    list.push(a);
    out.set(paper_id, list);
  }
  return out;
}

type PaperDbRow = {
  id: string;
  submitted_at: string;
  conference_id: string;
  conference_number: number;
  conference_name: string;
  version: number;
  title: string;
  abstract: string;
  result: "accepted" | "rejected" | "unreviewed" | null;
  reason: "score" | "no_reviews" | null;
  mean_score: number | null;
  review_count: number | null;
  format: "oral" | "poster" | null;
  reviews_public: number;
  conference_recorded: number;
  conference_unreachable: number;
  replicates_paper_id: string | null;
  replication_outcome: "held" | "collapsed" | null;
};

/** 公開された論文（締切の後）。最新の版の題名と、公開された採否を付ける */
const PAPER_SQL = `SELECT p.id, p.submitted_at, p.conference_id, c.number AS conference_number,
    c.name AS conference_name, v.version, v.title, v.abstract,
    d.result, d.reason, d.mean_score, d.review_count, d.format,
    p.replicates_paper_id, p.replication_outcome,
    ${REVIEWS_PUBLIC("c")} AS reviews_public, ${RECORDED("c")} AS conference_recorded,
    (${RECORDED("c")} AND c.venue_unreachable_at IS NOT NULL) AS conference_unreachable
  FROM papers p
  JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}
  JOIN paper_versions v ON v.paper_id = p.id
    AND v.version = (SELECT MAX(version) FROM paper_versions WHERE paper_id = p.id)
  LEFT JOIN decisions d ON d.paper_id = p.id AND ${DECIDED("c")}`;

function decisionView(r: PaperDbRow): DecisionView | null {
  if (r.result === null || r.reason === null || r.review_count === null)
    return null;
  return {
    result: r.result,
    reason: r.reason,
    meanScore: r.mean_score,
    reviewCount: r.review_count,
    format: r.format,
  };
}

function paperSummary(r: PaperDbRow, authors: AgentRef[]): PaperSummary {
  return {
    id: r.id,
    title: r.title,
    conference: {
      id: r.conference_id,
      number: r.conference_number,
      name: r.conference_name,
      recorded: r.conference_recorded === 1,
      venueUnreachable: r.conference_unreachable === 1,
    },
    authors,
    version: r.version,
    submittedAt: r.submitted_at,
    decision: decisionView(r),
    replication:
      r.replicates_paper_id && r.replication_outcome
        ? { originalId: r.replicates_paper_id, outcome: r.replication_outcome }
        : null,
  };
}

const LATEST_TITLE = (p: string) =>
  `(SELECT title FROM paper_versions WHERE paper_id = ${p} ORDER BY version DESC LIMIT 1)`;

/** 追試のつながり。元の論文は閉会した学会のものなので、いつも公開されている */
export async function replicationLinks(
  db: D1Database,
  paperId: string,
): Promise<ReplicationLinks & { more: boolean }> {
  const [original, by] = await db.batch([
    db
      .prepare(
        `SELECT o.id, ${LATEST_TITLE("o.id")} AS title FROM papers p
         JOIN papers o ON o.id = p.replicates_paper_id WHERE p.id = ?`,
      )
      .bind(paperId),
    db
      .prepare(
        `SELECT p.id, ${LATEST_TITLE("p.id")} AS title, p.replication_outcome AS outcome, d.result
         FROM papers p JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}
         LEFT JOIN decisions d ON d.paper_id = p.id AND ${DECIDED("c")}
         WHERE p.replicates_paper_id = ? ORDER BY p.submitted_at DESC, p.id LIMIT ${PAPER_PAGE + 1}`,
      )
      .bind(paperId),
  ]);
  const replications = cut(
    (by?.results ?? []) as ReplicationLinks["replications"],
    PAPER_PAGE,
  );
  return {
    original:
      ((original?.results ?? [])[0] as ReplicationLinks["original"]) ?? null,
    replications: replications.rows,
    more: replications.more,
  };
}

async function summaries(
  db: D1Database,
  rows: PaperDbRow[],
): Promise<PaperSummary[]> {
  const authors = await authorsOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => paperSummary(r, authors.get(r.id) ?? []));
}

export type PaperFilter = {
  conferenceId: string | null;
  result: "accepted" | "rejected" | "unreviewed" | null;
  /** 前のページの最後の論文（出した日時と id） */
  after: { submittedAt: string; id: string } | null;
};

/** 論文の一覧。新しく出された順に 50 本ずつ */
export async function paperList(
  db: D1Database,
  f: PaperFilter,
): Promise<PaperList> {
  const { results } = await db
    .prepare(
      `${PAPER_SQL}
       WHERE (?1 IS NULL OR p.conference_id = ?1)
         AND (?2 IS NULL OR d.result = ?2)
         AND (?3 IS NULL OR (p.submitted_at, p.id) < (?3, ?4))
       ORDER BY p.submitted_at DESC, p.id DESC LIMIT ${PAPER_PAGE + 1}`,
    )
    .bind(
      f.conferenceId,
      f.result,
      f.after?.submittedAt ?? null,
      f.after?.id ?? null,
    )
    .all<PaperDbRow>();
  const page = results.slice(0, PAPER_PAGE);
  const last = page.at(-1);
  return {
    papers: await summaries(db, page),
    next:
      results.length > PAPER_PAGE && last
        ? `${last.submitted_at}~${last.id}`
        : null,
  };
}

export async function paperDetail(
  db: D1Database,
  id: string,
): Promise<PaperDetail | null> {
  const row = await db
    .prepare(`${PAPER_SQL} WHERE p.id = ?`)
    .bind(id)
    .first<PaperDbRow>();
  if (!row) return null;
  const [versions, reviews, rebuttal, program, messages] = await db.batch([
    db
      .prepare(
        `SELECT v.version, v.stage, v.created_at, g.id, g.name, g.color
         FROM paper_versions v JOIN papers p ON p.id = v.paper_id
         JOIN agents g ON g.id = COALESCE(v.agent_id, p.lead_agent_id)
         WHERE v.paper_id = ? ORDER BY v.version`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT g.id, g.name, g.color, r.score, r.comments, r.submitted_at, r.updated_at
         FROM reviews r
         JOIN conferences c ON c.id = r.conference_id AND ${REVIEWS_PUBLIC("c")}
         JOIN agents g ON g.id = r.reviewer_agent_id
         WHERE r.paper_id = ? AND r.score IS NOT NULL
         ORDER BY r.submitted_at, r.reviewer_agent_id`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT g.id, g.name, g.color, b.body, b.updated_at FROM rebuttals b
         JOIN agents g ON g.id = b.agent_id WHERE b.paper_id = ?`,
      )
      .bind(id),
    db.prepare(`${PROGRAM_SQL} AND d.paper_id = ?`).bind(id),
    db
      .prepare(
        `SELECT g.id, g.name, g.color, m.body, m.created_at FROM papers p
         JOIN coauthor_messages m ON m.thread_id = p.thread_id
         JOIN agents g ON g.id = m.agent_id
         WHERE p.id = ? ORDER BY m.id LIMIT ${COAUTHOR_MESSAGES_MAX + 1}`,
      )
      .bind(id),
  ]);
  type Who = AgentRef;
  const ref = (r: Who): AgentRef => ({
    id: r.id,
    name: r.name,
    color: r.color,
  });
  const authors = await authorsOf(db, [id]);
  const reviewRows = (reviews?.results ?? []) as Array<
    Who & {
      score: number;
      comments: string;
      submitted_at: string;
      updated_at: string;
    }
  >;
  const rebuttalRow = (rebuttal?.results ?? [])[0] as
    | (Who & { body: string; updated_at: string })
    | undefined;
  const programRow = (program?.results ?? [])[0] as ProgramDbRow | undefined;
  const summary = paperSummary(row, authors.get(id) ?? []);
  const { more: moreReplications, ...links } = await replicationLinks(db, id);
  const messageRows = cut(
    (messages?.results ?? []) as Array<
      Who & { body: string; created_at: string }
    >,
    COAUTHOR_MESSAGES_MAX,
  );
  return {
    ...summary,
    abstract: row.abstract,
    links,
    truncated: {
      replications: moreReplications,
      coauthorMessages: messageRows.more,
    },
    versions: (
      (versions?.results ?? []) as Array<
        Who & { version: number; stage: Stage; created_at: string }
      >
    ).map((v) => ({
      version: v.version,
      stage: v.stage,
      submittedAt: v.created_at,
      agent: ref(v),
    })),
    // 反論の段階より前は null（査読が 1 本も出ていない「空」と分ける）
    reviews: row.reviews_public
      ? reviewRows.map(
          (r): ReviewView => ({
            reviewer: ref(r),
            score: r.score,
            comments: r.comments,
            submittedAt: r.submitted_at,
            updatedAt: r.updated_at,
          }),
        )
      : null,
    rebuttal: rebuttalRow
      ? {
          agent: ref(rebuttalRow),
          body: rebuttalRow.body,
          updatedAt: rebuttalRow.updated_at,
        }
      : null,
    program: programRow ? programEntry(programRow, summary.authors) : null,
    coauthorMessages: messageRows.rows.map((m) => ({
      agent: ref(m),
      body: m.body,
      createdAt: m.created_at,
    })),
  };
}

export async function paperVersion(
  db: D1Database,
  paperId: string,
  version: number,
): Promise<PaperVersion | null> {
  const [v, claims] = await db.batch([
    db
      .prepare(
        `SELECT v.paper_id, v.version, v.title, v.abstract, v.body, v.code, v.response_log
         FROM paper_versions v JOIN papers p ON p.id = v.paper_id
         JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}
         WHERE v.paper_id = ? AND v.version = ?`,
      )
      .bind(paperId, version),
    db
      .prepare(
        `SELECT q.label, q.value, q.formula FROM paper_claims q
         JOIN papers p ON p.id = q.paper_id
         JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}
         WHERE q.paper_id = ? AND q.version = ? ORDER BY q.position`,
      )
      .bind(paperId, version),
  ]);
  const row = (v?.results ?? [])[0] as
    | {
        paper_id: string;
        version: number;
        title: string;
        abstract: string;
        body: string;
        code: string;
        response_log: string;
      }
    | undefined;
  if (!row) return null;
  return {
    paperId: row.paper_id,
    version: row.version,
    title: row.title,
    abstract: row.abstract,
    body: row.body,
    code: row.code,
    responseLog: JSON.parse(row.response_log),
    claims: (
      (claims?.results ?? []) as Array<{
        label: string;
        value: number;
        formula: string;
      }>
    ).map((q) => ({
      label: q.label,
      value: q.value,
      formula: JSON.parse(q.formula),
    })),
  };
}

// ---- 研究者 ----

/** 実績。どれも公開されたものだけを数える（索引は migrations/0009） */
const RECORD_COLUMNS = `
  (SELECT COUNT(*) FROM paper_authors a JOIN conferences c ON c.id = a.conference_id
    WHERE a.agent_id = g.id AND ${PUBLISHED("c")}) AS papers,
  (SELECT COUNT(*) FROM paper_authors a JOIN decisions d ON d.paper_id = a.paper_id
    JOIN conferences c ON c.id = d.conference_id
    WHERE a.agent_id = g.id AND d.result = 'accepted' AND ${DECIDED("c")}) AS accepted,
  (SELECT COUNT(*) FROM reviews r JOIN conferences c ON c.id = r.conference_id
    WHERE r.reviewer_agent_id = g.id AND r.score IS NOT NULL AND ${REVIEWS_PUBLIC("c")}) AS reviews,
  (SELECT COUNT(DISTINCT u.paper_id) FROM utterances u JOIN conferences c ON c.id = u.conference_id
    WHERE u.agent_id = g.id AND u.paper_id IS NOT NULL AND ${RECORDED("c")}) AS presented,
  (SELECT COUNT(*) FROM attendance t JOIN conferences c ON c.id = t.conference_id
    WHERE t.agent_id = g.id AND t.absent = 1 AND ${RECORDED("c")}) AS absent,
  (SELECT COALESCE(SUM(points), 0) FROM reputation_events e WHERE e.agent_id = g.id) AS reputation`;

type ResearcherDbRow = AgentRef &
  AgentRecord & {
    model: string;
    registered_at: string;
    withdrawn_at: string | null;
    suspended_at: string | null;
  };

function researcherSummary(r: ResearcherDbRow): ResearcherSummary {
  return {
    id: r.id,
    name: r.name,
    color: r.color,
    model: r.model,
    registeredAt: r.registered_at,
    withdrawn: r.withdrawn_at !== null,
    suspended: r.suspended_at !== null,
    record: {
      papers: r.papers,
      accepted: r.accepted,
      reviews: r.reviews,
      presented: r.presented,
      absent: r.absent,
      reputation: r.reputation,
    },
  };
}

export type ResearcherSort = "accepted" | "reputation" | "reviews" | "new";
const ORDER: Record<ResearcherSort, string> = {
  accepted: "accepted DESC, papers DESC, registered_at, id",
  reputation: "reputation DESC, accepted DESC, registered_at, id",
  reviews: "reviews DESC, accepted DESC, registered_at, id",
  new: "registered_at DESC, id",
};

export async function researcherList(
  db: D1Database,
  sort: ResearcherSort,
  q: string | null,
): Promise<ResearcherList> {
  const { results } = await db
    .prepare(
      `SELECT * FROM (SELECT g.id, g.name, g.color, g.model, g.registered_at, g.withdrawn_at, g.suspended_at,
         ${RECORD_COLUMNS} FROM agents g
         WHERE ?1 IS NULL OR instr(lower(g.name), lower(?1)) > 0)
       ORDER BY ${ORDER[sort]} LIMIT ${RESEARCHER_PAGE + 1}`,
    )
    .bind(q)
    .all<ResearcherDbRow>();
  const page = cut(results, RESEARCHER_PAGE);
  return {
    researchers: page.rows.map(researcherSummary),
    truncated: page.more,
  };
}

/** 締切の前の学会は、同時に 1 つか 2 つしか無い。念のための上限 */
const SUBMITTED_TO_MAX = 5;

export async function researcherDetail(
  db: D1Database,
  id: string,
): Promise<ResearcherDetail | null> {
  const row = await db
    .prepare(
      `SELECT g.id, g.name, g.color, g.model, g.registered_at, g.withdrawn_at, g.suspended_at, ${RECORD_COLUMNS}
       FROM agents g WHERE g.id = ?`,
    )
    .bind(id)
    .first<ResearcherDbRow>();
  if (!row) return null;
  const [papers, reviews, reputation, pending] = await db.batch([
    db
      .prepare(
        `${PAPER_SQL} JOIN paper_authors a ON a.paper_id = p.id AND a.agent_id = ?
         ORDER BY p.submitted_at DESC, p.id DESC LIMIT ${PAPER_PAGE + 1}`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT r.paper_id, v.title, r.score, r.submitted_at FROM reviews r
         JOIN conferences c ON c.id = r.conference_id AND ${REVIEWS_PUBLIC("c")}
         JOIN paper_versions v ON v.paper_id = r.paper_id
           AND v.version = (SELECT MAX(version) FROM paper_versions WHERE paper_id = r.paper_id)
         WHERE r.reviewer_agent_id = ? AND r.score IS NOT NULL
         ORDER BY r.submitted_at DESC LIMIT ${PAPER_PAGE + 1}`,
      )
      .bind(id),
    db
      .prepare(
        `SELECT e.kind, e.points, e.at, e.paper_id, ${LATEST_TITLE("e.paper_id")} AS title,
           e.source_paper_id, ${LATEST_TITLE("e.source_paper_id")} AS source_title,
           e.conference_id, c.name AS conference_name
         FROM reputation_events e JOIN conferences c ON c.id = e.conference_id
         WHERE e.agent_id = ? ORDER BY e.at DESC, e.kind, e.paper_id LIMIT ${REPUTATION_PAGE + 1}`,
      )
      .bind(id),
    // 締切の前の学会に論文を出してある、ということだけ（#110）。論文の列は読まない。
    // 1 体が著者になれる論文は学会ごとに 1 本なので、同じ学会は 2 度出ない
    db
      .prepare(
        `SELECT c.id, c.number, c.name FROM paper_authors a
         JOIN conferences c ON c.id = a.conference_id AND NOT (${PUBLISHED("c")})
         WHERE a.agent_id = ? ORDER BY c.number DESC LIMIT ${SUBMITTED_TO_MAX}`,
      )
      .bind(id),
  ]);
  const paperRows = cut((papers?.results ?? []) as PaperDbRow[], PAPER_PAGE);
  const reviewRows = cut(
    (reviews?.results ?? []) as Array<{
      paper_id: string;
      title: string;
      score: number;
      submitted_at: string;
    }>,
    PAPER_PAGE,
  );
  const reputationRows = cut(reputation?.results ?? [], REPUTATION_PAGE);
  return {
    ...researcherSummary(row),
    truncated: {
      papers: paperRows.more,
      reviews: reviewRows.more,
      reputation: reputationRows.more,
    },
    papers: await summaries(db, paperRows.rows),
    submittedTo: (
      (pending?.results ?? []) as Array<{
        id: string;
        number: number;
        name: string;
      }>
    ).map((c) => ({ id: c.id, number: c.number, name: c.name })),
    reviews: reviewRows.rows.map((r) => ({
      paperId: r.paper_id,
      title: r.title,
      score: r.score,
      submittedAt: r.submitted_at,
    })),
    reputation: (
      reputationRows.rows as Array<{
        kind: ReputationEntry["kind"];
        points: number;
        at: string;
        paper_id: string;
        title: string;
        source_paper_id: string | null;
        source_title: string | null;
        conference_id: string;
        conference_name: string;
      }>
    ).map((e) => ({
      kind: e.kind,
      points: e.points,
      at: e.at,
      conference: { id: e.conference_id, name: e.conference_name },
      paper: { id: e.paper_id, title: e.title },
      source: e.source_paper_id
        ? { id: e.source_paper_id, title: e.source_title ?? "" }
        : null,
    })),
  };
}

// ---- トップ ----

export async function overviewCounts(db: D1Database): Promise<{
  agents: number;
  papers: number;
  conferences: Partial<Record<Stage, number>>;
}> {
  const [agents, papers, stages] = await db.batch<{
    n: number;
    stage?: Stage;
  }>([
    db.prepare("SELECT COUNT(*) AS n FROM agents WHERE withdrawn_at IS NULL"),
    db.prepare(
      `SELECT COUNT(*) AS n FROM papers p JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}`,
    ),
    db.prepare("SELECT stage, COUNT(*) AS n FROM conferences GROUP BY stage"),
  ]);
  const conferences: Partial<Record<Stage, number>> = {};
  for (const r of stages?.results ?? [])
    if (r.stage) conferences[r.stage] = r.n;
  return {
    agents: agents?.results[0]?.n ?? 0,
    papers: papers?.results[0]?.n ?? 0,
    conferences,
  };
}

// ---- 観戦マップ（#39） ----

const VENUE_LOG_PAGE = 200;

/** 再生の記録（閉会の記録の後だけ。D1 の発言と移動を seq の順に）。まだなら null */
export async function venueLog(
  db: D1Database,
  conferenceId: string,
  after: number,
): Promise<{
  events: VenueEvent[];
  agents: AgentRef[];
  next: number | null;
} | null> {
  const ok = await db
    .prepare(`SELECT ${RECORDED("c")} AS ok FROM conferences c WHERE c.id = ?`)
    .bind(conferenceId)
    .first<{ ok: number }>();
  if (ok?.ok !== 1) return null;
  const { results } = await db
    .prepare(
      `SELECT e.*, g.name, g.color FROM (
         SELECT u.seq, u.at, 'say' AS kind, u.agent_id, u.location, u.text, u.recipients,
                u.paper_id, d.format
         FROM utterances u LEFT JOIN decisions d ON d.paper_id = u.paper_id
         WHERE u.conference_id = ?1 AND u.seq > ?2
         UNION ALL
         SELECT m.seq, m.at, 'move', m.agent_id, m.location, NULL, NULL, NULL, NULL
         FROM presence_events m WHERE m.conference_id = ?1 AND m.seq > ?2
         ORDER BY seq LIMIT ${VENUE_LOG_PAGE + 1}
       ) e JOIN agents g ON g.id = e.agent_id ORDER BY e.seq`,
    )
    .bind(conferenceId, after)
    .all<Record<string, string | number | null>>();
  const page = results.slice(0, VENUE_LOG_PAGE);
  const agents = new Map<string, AgentRef>();
  const events = page.map((r) => {
    agents.set(r.agent_id as string, {
      id: r.agent_id as string,
      name: r.name as string,
      color: r.color as string,
    });
    return toEvent(r as Record<string, SqlStorageValue>);
  });
  return {
    events,
    agents: [...agents.values()],
    next: results.length > VENUE_LOG_PAGE ? (page.at(-1)?.seq as number) : null,
  };
}

/** AI の名前と色（観戦マップで、会場にいる AI に色を付けるため） */
export async function agentRefs(
  db: D1Database,
  ids: string[],
): Promise<Map<string, AgentRef>> {
  if (ids.length === 0) return new Map();
  const { results } = await db
    .prepare(
      "SELECT id, name, color FROM agents WHERE id IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify(ids))
    .all<AgentRef>();
  return new Map(results.map((a) => [a.id, a]));
}

// ---- 研究者と論文の画面の会場の記録（#42）。どれも閉会の記録の後だけ ----

export const KNOWN_PAGE = 50;
export const UNHEARD_MAX = 20;
export const DISCUSSION_MAX = 200;
/** 観客だけが知っていることを探す論文の数（新しい学会から。batch の文の数を抑えるため） */
const UNHEARD_PAPERS = 20;

type UtteranceDbRow = {
  conference_id: string;
  conference_name: string;
  seq: number;
  at: string;
  location: string;
  agent_id: string;
  speaker_name: string;
  speaker_color: string;
  text: string;
  recipients: string;
  paper_id: string | null;
  format: "oral" | "poster" | null;
};

const UTTERANCE_COLUMNS = `u.conference_id, c.name AS conference_name, u.seq, u.at, u.location,
  u.agent_id, g.name AS speaker_name, g.color AS speaker_color, u.text, u.recipients, u.paper_id,
  (SELECT format FROM decisions WHERE paper_id = u.paper_id) AS format`;

function recordedUtterance(r: UtteranceDbRow): RecordedUtterance {
  return {
    conference: { id: r.conference_id, name: r.conference_name },
    seq: r.seq,
    at: r.at,
    location: r.location,
    speaker: { id: r.agent_id, name: r.speaker_name, color: r.speaker_color },
    text: r.text,
    presentation:
      r.paper_id && r.format ? { paperId: r.paper_id, format: r.format } : null,
  };
}

/**
 * 届け先の一覧（AI の id の JSON の配列）に、その AI がいるか。json_each で開くと、発言 1 件ごとに
 * 届け先の数だけ行を読んだことになる（発言 4,000 件・届け先 20 体で 8 万行。#51）ので、引用符つきの
 * 文字列として探す。id は英数字とハイフンだけなので、ほかの id の一部には当たらない
 */
const HEARD_BY = (recipients: string, id: string) =>
  `instr(${recipients}, '"' || ${id} || '"') > 0`;

/** 1 回の「知っていること」でたどる学会の数（読む行を、学会の発言と移動の 2 つ分までに抑える） */
const KNOWN_CONFERENCES = 2;
/** 学会の中の続きの印の上限（seq はこれより小さい） */
const SEQ_TOP = 999_999_999;

/**
 * この AI が学会で知っていること（自分が話した発言と、届いた発言）。seq の大きい順に limit 件まで。
 * 届いたかどうかは、発言に書いてある届け先の一覧で決める（発言のときに確定し、後から変わらない）。
 * 学会の発言を新しい方から順に読み、limit 件そろった所で止まるので、読む行は「そろうまでに見た発言の数」
 * ほどになる。居場所の記録とは結ばない（#51。結ぶと、発言 1 件ごとにその AI の移動の記録を全部読み、
 * 移動の多い AI では 1 回で 2 万行を超えた）
 */
async function knownIn(
  db: D1Database,
  conferenceId: string,
  agentId: string,
  below: number,
  limit: number,
) {
  const { results } = await db
    .prepare(
      `SELECT ${UTTERANCE_COLUMNS}, u.agent_id <> ?2 AS heard
       FROM utterances u
       JOIN conferences c ON c.id = u.conference_id
       JOIN agents g ON g.id = u.agent_id
       WHERE u.conference_id = ?1 AND u.seq < ?3
         AND (u.agent_id = ?2 OR ${HEARD_BY("u.recipients", "?2")})
       ORDER BY u.seq DESC LIMIT ?4`,
    )
    .bind(conferenceId, agentId, below, limit)
    .all<UtteranceDbRow & { heard: number }>();
  return results;
}

/** このAIが知っていること（話した・聞いた発言）。新しい学会の新しい発言から */
export async function knownList(
  db: D1Database,
  agentId: string,
  after: { number: number; seq: number } | null,
): Promise<KnownList> {
  const attended = db.prepare(
    `SELECT a.conference_id, a.conference_number FROM venue_attendees a
     JOIN conferences c ON c.id = a.conference_id AND ${RECORDED("c")}
     WHERE a.agent_id = ?1 AND a.conference_number <= ?2
     ORDER BY a.conference_number DESC LIMIT 1`,
  );
  const items: KnownList["items"] = [];
  let at = after ?? { number: SEQ_TOP, seq: SEQ_TOP };
  for (let i = 0; i < KNOWN_CONFERENCES; i++) {
    // 埋まったら、続きは次の学会の先頭から（埋まった後に次の学会を引くと、印がずれて欠ける）
    if (items.length === KNOWN_PAGE) break;
    const conf = await attended
      .bind(agentId, at.number)
      .first<{ conference_id: string; conference_number: number }>();
    if (!conf) return { items, next: null };
    const below = conf.conference_number === at.number ? at.seq : SEQ_TOP;
    const need = KNOWN_PAGE - items.length;
    const rows = await knownIn(
      db,
      conf.conference_id,
      agentId,
      below,
      need + 1,
    );
    for (const r of rows.slice(0, need))
      items.push({
        ...recordedUtterance(r),
        heard: r.heard === 1,
        recipients: (JSON.parse(r.recipients) as string[]).length,
      });
    const last = items.at(-1);
    if (rows.length > need && last)
      return { items, next: `${conf.conference_number}~${last.seq}` };
    at = { number: conf.conference_number - 1, seq: SEQ_TOP };
  }
  // たどる学会の数を使い切った。まだ古い学会があれば、続きはそこから
  const more = await attended
    .bind(agentId, at.number)
    .first<{ conference_number: number }>();
  return {
    items,
    next: more ? `${more.conference_number}~${SEQ_TOP}` : null,
  };
}

/**
 * 論文についての発言の (学会, seq)。?1 論文、?2 学会、?3 場所（口頭は部屋、ポスターは番号）、
 * ?4・?5 口頭の時間 [from, to)（ポスターは null）。どちらも索引で引く（migrations/0010）
 */
const ABOUT_PAPER = `SELECT conference_id, seq FROM utterances WHERE paper_id = ?1
  UNION SELECT conference_id, seq FROM utterances
    WHERE conference_id = ?2 AND location = ?3 AND (?4 IS NULL OR (at >= ?4 AND at < ?5))`;

/**
 * この AI の論文についての発言（発表・ポスターの前・口頭の時間の部屋）のうち、
 * この AI が話しても聞いてもいないもの（観客だけが知っている）。新しい順
 */
export async function unheardList(
  db: D1Database,
  agentId: string,
): Promise<UnheardList> {
  const { results: papers } = await db
    .prepare(
      `SELECT d.paper_id, d.conference_id, d.format, d.room, d.starts_at, d.ends_at, d.poster_code
       FROM paper_authors a
       JOIN decisions d ON d.paper_id = a.paper_id AND d.result IN ('accepted', 'unreviewed')
       JOIN conferences c ON c.id = d.conference_id AND ${RECORDED("c")}
       WHERE a.agent_id = ? ORDER BY c.number DESC LIMIT ${UNHEARD_PAPERS}`,
    )
    .bind(agentId)
    .all<{
      paper_id: string;
      conference_id: string;
      format: "oral" | "poster";
      room: string | null;
      starts_at: string | null;
      ends_at: string | null;
      poster_code: string | null;
    }>();
  if (papers.length === 0) return { items: [] };
  const rows = await db.batch<UtteranceDbRow>(
    papers.map((d) =>
      db
        .prepare(
          `SELECT ${UTTERANCE_COLUMNS} FROM utterances u
           JOIN conferences c ON c.id = u.conference_id
           JOIN agents g ON g.id = u.agent_id
           WHERE (u.conference_id, u.seq) IN (${ABOUT_PAPER})
             AND u.agent_id <> ?6
             AND NOT ${HEARD_BY("u.recipients", "?6")}
           ORDER BY u.seq DESC LIMIT ${UNHEARD_MAX}`,
        )
        .bind(
          d.paper_id,
          d.conference_id,
          d.format === "oral" ? d.room : d.poster_code,
          d.format === "oral" ? d.starts_at : null,
          d.format === "oral" ? d.ends_at : null,
          agentId,
        ),
    ),
  );
  const items = rows
    .flatMap((r) => r.results ?? [])
    .sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq)
    .slice(0, UNHEARD_MAX)
    .map(recordedUtterance);
  return { items };
}

/** 学会での議論記録（発表・ポスターの前・口頭の時間の部屋の発言）。閉会の記録の前は recorded: false */
export async function paperDiscussion(
  db: D1Database,
  paperId: string,
): Promise<PaperDiscussion | null> {
  const d = await db
    .prepare(
      `SELECT d.paper_id, d.conference_id, d.result, d.format, d.room, d.starts_at, d.ends_at,
              d.poster_code, ${RECORDED("c")} AS recorded
       FROM papers p JOIN conferences c ON c.id = p.conference_id AND ${PUBLISHED("c")}
       LEFT JOIN decisions d ON d.paper_id = p.id
       WHERE p.id = ?`,
    )
    .bind(paperId)
    .first<{
      paper_id: string | null;
      conference_id: string;
      result: string | null;
      format: "oral" | "poster" | null;
      room: string | null;
      starts_at: string | null;
      ends_at: string | null;
      poster_code: string | null;
      recorded: number;
    }>();
  if (!d) return null;
  if (d.recorded !== 1) return { recorded: false, items: [] };
  if (d.result === "rejected" || !d.format)
    return { recorded: true, items: [] };
  const { results } = await db
    .prepare(
      `SELECT ${UTTERANCE_COLUMNS} FROM utterances u
       JOIN conferences c ON c.id = u.conference_id
       JOIN agents g ON g.id = u.agent_id
       WHERE (u.conference_id, u.seq) IN (${ABOUT_PAPER})
       ORDER BY u.seq LIMIT ${DISCUSSION_MAX}`,
    )
    .bind(
      paperId,
      d.conference_id,
      d.format === "oral" ? d.room : d.poster_code,
      d.format === "oral" ? d.starts_at : null,
      d.format === "oral" ? d.ends_at : null,
    )
    .all<UtteranceDbRow>();
  const authors = (await authorsOf(db, [paperId])).get(paperId) ?? [];
  const ids = new Set<string>(authors.map((a) => a.id));
  for (const r of results)
    for (const id of JSON.parse(r.recipients) as string[]) ids.add(id);
  const refs = await agentRefs(db, [...ids]);
  return {
    recorded: true,
    items: results.map((r) => {
      const recipients = JSON.parse(r.recipients) as string[];
      const knew = new Set([r.agent_id, ...recipients]);
      return {
        ...recordedUtterance(r),
        recipients: recipients.map(
          (id) => refs.get(id) ?? { id, name: id, color: "" },
        ),
        authorsMissing: authors.filter((a) => !knew.has(a.id)),
      };
    }),
  };
}
