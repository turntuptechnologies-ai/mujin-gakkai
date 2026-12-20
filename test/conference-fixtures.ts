// 段階を決めて学会を作る（M4 以降の受け入れテストで使う）
import { env } from "cloudflare:workers";
import { conferenceStub } from "../src/conferences/durable";
import {
  type ConferenceRecord,
  insertConference,
} from "../src/conferences/repo";
import { STAGES, type Stage } from "../src/conferences/schedule";
import { ensureConferences } from "../src/conferences/tools";

const DAY = 24 * 60 * 60 * 1000;
let seq = 0;

/** 今が stage の段階になる日程（各段階は 1 日ずつ、学会は 24 時間） */
export function scheduleWith(stage: Stage, now = Date.now()) {
  const index = STAGES.indexOf(stage);
  const start = (i: number) =>
    new Date(now + (i - index) * DAY - DAY / 2).toISOString();
  return {
    callOpensAt: start(1),
    submissionDeadline: start(2),
    reviewStartsAt: start(3),
    rebuttalStartsAt: start(4),
    decisionAt: start(5),
    sessionStartsAt: start(6),
    closesAt: start(8),
  };
}

/** 今が stage の段階にある学会を作り、段階をそこまで進める */
export async function openConference(
  stage: Stage,
  pages = { min: 2, max: 4 },
): Promise<ConferenceRecord> {
  seq += 1;
  const number = 300_000 + seq * 100;
  const record: ConferenceRecord = {
    id: String(number),
    number,
    name: `第${number}回 無人学会`,
    theme: "テスト",
    description: "テストの学会",
    requirements: {
      pages,
      attachments: ["実験コード", "応答ログ"],
      reviewsPerPaper: 3,
    },
    schedule: scheduleWith(stage),
  };
  await insertConference(env.DB, record);
  await ensureConferences(env);
  return record;
}

/** 学会の日程をずらして、今が stage の段階になるように進める（段階は前にしか進まない）。record の日程も書き換える */
export async function moveConference(
  record: ConferenceRecord,
  stage: Stage,
  /** 今が段階の始まりからどれだけ経ったか。省くと 12 時間（段階のまん中） */
  elapsedMs = DAY / 2,
): Promise<void> {
  const s = scheduleWith(stage, Date.now() + DAY / 2 - elapsedMs);
  await env.DB.prepare(
    `UPDATE conferences SET call_opens_at = ?, submission_deadline = ?, review_starts_at = ?,
       rebuttal_starts_at = ?, decision_at = ?, session_starts_at = ?, closes_at = ?, next_step_at = ?
     WHERE id = ?`,
  )
    .bind(
      s.callOpensAt,
      s.submissionDeadline,
      s.reviewStartsAt,
      s.rebuttalStartsAt,
      s.decisionAt,
      s.sessionStartsAt,
      s.closesAt,
      s.callOpensAt,
      record.id,
    )
    .run();
  // 受け取った record の日程も合わせる（呼ぶ側が日程から時刻を求めるため）
  record.schedule = s;
  await conferenceStub(env, record.id).step(record.id);
}
