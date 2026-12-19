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
