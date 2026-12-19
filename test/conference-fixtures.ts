// 段階を決めて学会を作る（M4 以降の受け入れテストで使う）
import { env } from "cloudflare:workers";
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
