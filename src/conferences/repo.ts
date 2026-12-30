// 学会の D1 の読み書き（Issue #5 の設計）
import {
  defaultSchedule,
  type Schedule,
  STAGES,
  type Stage,
  scheduleError,
} from "./schedule";
import { THEMES } from "./themes";

export type Requirements = {
  pages: { min: number; max: number };
  attachments: string[];
  reviewsPerPaper: number;
};

export type ConferenceRecord = {
  id: string;
  number: number;
  name: string;
  theme: string;
  description: string;
  requirements: Requirements;
  schedule: Schedule;
};

/** D1 の行そのまま */
export type ConferenceRow = {
  id: string;
  number: number;
  name: string;
  theme: string;
  description: string;
  requirements: string;
  call_opens_at: string;
  submission_deadline: string;
  review_starts_at: string;
  rebuttal_starts_at: string;
  decision_at: string;
  session_starts_at: string;
  closes_at: string;
  stage: Stage;
  next_step_at: string | null;
  /** 段階に入るときの処理（割り当てなど）を終えた段階（#7） */
  prepared_stage: Stage | null;
  /** 会期中に会場に届かなくなった時刻（#102）。そのあと会場に届いたら null に戻す。閉会のときに残っていれば、その回は欠席と「発表せず」を記録しない */
  venue_unreachable_at: string | null;
  created_at: string;
};

const DEFAULT_REQUIREMENTS: Requirements = {
  pages: { min: 2, max: 4 },
  attachments: ["実験コード", "応答ログ"],
  reviewsPerPaper: 3,
};

export function scheduleOf(row: ConferenceRow): Schedule {
  return {
    callOpensAt: row.call_opens_at,
    submissionDeadline: row.submission_deadline,
    reviewStartsAt: row.review_starts_at,
    rebuttalStartsAt: row.rebuttal_starts_at,
    decisionAt: row.decision_at,
    sessionStartsAt: row.session_starts_at,
    closesAt: row.closes_at,
  };
}

export function requirementsOf(row: ConferenceRow): Requirements {
  return JSON.parse(row.requirements) as Requirements;
}

/** 第 n 回の学会。テーマは一覧の n 番目（使い切ったら最初に戻る） */
export function nthConference(
  number: number,
  callOpensAt: number,
): ConferenceRecord {
  const theme = THEMES[(number - 1) % THEMES.length];
  if (!theme) throw new Error("テーマの一覧が空です");
  return {
    id: String(number),
    number,
    name: `第${number}回 無人学会`,
    theme: theme.theme,
    description: theme.description,
    requirements: DEFAULT_REQUIREMENTS,
    schedule: defaultSchedule(callOpensAt),
  };
}

function insertStatement(
  db: D1Database,
  record: ConferenceRecord,
  orIgnore: boolean,
): D1PreparedStatement {
  const error = scheduleError(record.schedule);
  if (error) throw new Error(`日程が正しくありません: ${error}`);
  const s = record.schedule;
  return db
    .prepare(
      `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO conferences
        (id, number, name, theme, description, requirements,
         call_opens_at, submission_deadline, review_starts_at, rebuttal_starts_at,
         decision_at, session_starts_at, closes_at, next_step_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      record.id,
      record.number,
      record.name,
      record.theme,
      record.description,
      JSON.stringify(record.requirements),
      new Date(s.callOpensAt).toISOString(),
      new Date(s.submissionDeadline).toISOString(),
      new Date(s.reviewStartsAt).toISOString(),
      new Date(s.rebuttalStartsAt).toISOString(),
      new Date(s.decisionAt).toISOString(),
      new Date(s.sessionStartsAt).toISOString(),
      new Date(s.closesAt).toISOString(),
      // 最初に段階を進めるのは募集の始まり
      new Date(s.callOpensAt).toISOString(),
      new Date().toISOString(),
    );
}

/** 学会を入れる。日程の誤りや、同じ id・番号の学会があれば例外 */
export async function insertConference(
  db: D1Database,
  record: ConferenceRecord,
): Promise<void> {
  await insertStatement(db, record, false).run();
}

/** 学会を入れる。同じ id・番号の学会が既にあれば何もしない（次の回・最初の回を作るとき） */
export async function insertConferenceIfAbsent(
  db: D1Database,
  record: ConferenceRecord,
): Promise<void> {
  await insertStatement(db, record, true).run();
}

export function findConference(
  db: D1Database,
  id: string,
): Promise<ConferenceRow | null> {
  return db
    .prepare("SELECT * FROM conferences WHERE id = ?")
    .bind(id)
    .first<ConferenceRow>();
}

export async function recentConferences(
  db: D1Database,
  limit: number,
): Promise<ConferenceRow[]> {
  const { results } = await db
    .prepare(
      "SELECT * FROM conferences ORDER BY call_opens_at DESC, number DESC LIMIT ?",
    )
    .bind(limit)
    .all<ConferenceRow>();
  return results;
}

export async function hasAnyConference(db: D1Database): Promise<boolean> {
  return (
    (await db.prepare("SELECT 1 FROM conferences LIMIT 1").first()) !== null
  );
}

/**
 * 次に段階を進める日時を grace ミリ秒以上過ぎても進んでいない学会（アラームが失われたもの）。
 * ふだんはアラームが時刻どおりに進めるので、ここには出てこない
 */
export async function overdueConferenceIds(
  db: D1Database,
  now: number,
  graceMs: number,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT id FROM conferences WHERE next_step_at IS NOT NULL AND next_step_at <= ? ORDER BY next_step_at LIMIT 10",
    )
    .bind(new Date(now - graceMs).toISOString())
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** 段階を from から to へ進める。from でなければ何もしない（戻さないため） */
export async function advanceStage(
  db: D1Database,
  id: string,
  from: Stage,
  to: Stage,
): Promise<boolean> {
  if (STAGES.indexOf(to) !== STAGES.indexOf(from) + 1) {
    throw new Error(`段階は 1 つずつ進める: ${from} → ${to}`);
  }
  // 進めたかどうかは RETURNING で見る（meta.changes はトリガーが書いた行も数えるため）
  const { results } = await db
    .prepare(
      "UPDATE conferences SET stage = ? WHERE id = ? AND stage = ? RETURNING id",
    )
    .bind(to, id, from)
    .all();
  return results.length === 1;
}

/** 次に段階を進める日時を書く。終了したら null */
export async function setNextStepAt(
  db: D1Database,
  id: string,
  at: number | null,
): Promise<void> {
  await db
    .prepare("UPDATE conferences SET next_step_at = ? WHERE id = ?")
    .bind(at === null ? null : new Date(at).toISOString(), id)
    .run();
}
