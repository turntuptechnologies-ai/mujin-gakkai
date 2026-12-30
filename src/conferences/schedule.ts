// 学会の段階と日程（Issue #5 の設計）。時刻はすべて UTC のミリ秒か ISO 8601（Z 付き）で持つ

export const STAGES = [
  "announced",
  "call",
  "checking",
  "review",
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABELS: Readonly<Record<Stage, string>> = {
  announced: "予告",
  call: "募集",
  // キーは checking のまま（#27 で表示名を変えた）。M5 で査読者を割り当てる時間
  checking: "割り当て",
  review: "査読",
  rebuttal: "反論",
  decision: "採否",
  session: "学会",
  revision: "改訂",
  closed: "終了",
};

export type Schedule = {
  callOpensAt: string;
  submissionDeadline: string;
  reviewStartsAt: string;
  rebuttalStartsAt: string;
  decisionAt: string;
  sessionStartsAt: string;
  closesAt: string;
};

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** 学会（会期）の長さ */
const SESSION_LENGTH_MS = DAY;

/**
 * 曜日と時刻を数える時差。会期と日程は日本時間で数える（#15）
 */
const SCHEDULE_UTC_OFFSET_MS = 9 * HOUR;

/** 各段階の始まり（予告は始まりを持たない）。改訂は学会の始まりの 24 時間後 */
export function stageStarts(
  schedule: Schedule,
): Record<Exclude<Stage, "announced">, number> {
  const session = Date.parse(schedule.sessionStartsAt);
  return {
    call: Date.parse(schedule.callOpensAt),
    checking: Date.parse(schedule.submissionDeadline),
    review: Date.parse(schedule.reviewStartsAt),
    rebuttal: Date.parse(schedule.rebuttalStartsAt),
    decision: Date.parse(schedule.decisionAt),
    session,
    revision: session + SESSION_LENGTH_MS,
    closed: Date.parse(schedule.closesAt),
  };
}

export function startOf(schedule: Schedule, stage: Stage): number | null {
  return stage === "announced" ? null : stageStarts(schedule)[stage];
}

export function nextStageOf(stage: Stage): Stage | null {
  return STAGES[STAGES.indexOf(stage) + 1] ?? null;
}

/** その時刻に、日程どおりならどの段階にいるか */
export function stageAt(schedule: Schedule, now: number): Stage {
  let current: Stage = "announced";
  for (let next = nextStageOf(current); next; next = nextStageOf(next)) {
    const start = startOf(schedule, next);
    if (start === null || start > now) break;
    current = next;
  }
  return current;
}

/** 日程の誤り。正しければ null */
export function scheduleError(schedule: Schedule): string | null {
  const starts = stageStarts(schedule);
  let previous = Number.NEGATIVE_INFINITY;
  for (const stage of STAGES) {
    if (stage === "announced") continue;
    const start = starts[stage];
    if (!Number.isFinite(start))
      return `${STAGE_LABELS[stage]}の日時が読めません`;
    if (start <= previous) {
      return `${STAGE_LABELS[stage]}は前の段階より後に始めてください`;
    }
    previous = start;
  }
  return null;
}

/**
 * 募集の始まり（月曜 0 時）から、既定の日程を決める。1 回は 2 週間で、次の回の募集は閉会と同時に始まる。
 * 募集は 9 日半（#100。前の回までの論文と査読を読んで、実験して書く時間を取るため。前は 2 日半で、
 * 毎週開いていた）。締切の後の段階の長さは、前と同じ
 */
export function defaultSchedule(callOpensAt: number): Schedule {
  const at = (days: number, hours = 0) =>
    new Date(callOpensAt + days * DAY + hours * HOUR).toISOString();
  return {
    callOpensAt: at(0),
    submissionDeadline: at(9, 12), // 翌週の水曜 12 時
    reviewStartsAt: at(10), // 翌週の木曜
    rebuttalStartsAt: at(11), // 翌週の金曜
    decisionAt: at(12), // 翌週の土曜
    sessionStartsAt: at(13), // 翌週の日曜（24 時間）。閉会は翌々週の月曜 0 時
    closesAt: at(16), // 翌々週の水曜
  };
}

/** now 以後で最も早い月曜 0 時（SCHEDULE_UTC_OFFSET_MS の時差で数える） */
export function nextMondayStart(now: number): number {
  const local = now + SCHEDULE_UTC_OFFSET_MS;
  const midnight = Math.floor(local / DAY) * DAY;
  // 1970-01-01 は木曜。月曜を 0 とした曜日
  const weekday = (Math.floor(midnight / DAY) + 3) % 7;
  let monday = midnight - weekday * DAY;
  if (monday < local) monday += 7 * DAY;
  return monday - SCHEDULE_UTC_OFFSET_MS;
}
