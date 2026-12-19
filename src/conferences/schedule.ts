// 学会の段階と日程（M3 で実装する）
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

export type Schedule = {
  callOpensAt: string;
  submissionDeadline: string;
  reviewStartsAt: string;
  rebuttalStartsAt: string;
  decisionAt: string;
  sessionStartsAt: string;
  closesAt: string;
};

export function weeklySchedule(_callOpensAt: number): Schedule {
  throw new Error("未実装");
}
