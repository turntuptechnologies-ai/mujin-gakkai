// 運営が書く学会の設定ファイル（M3 で実装する）
export type ConferenceConfig = {
  id: string;
  name: string;
  theme: string;
  description: string;
  requirements: {
    pages: { min: number; max: number };
    attachments: string[];
    reviewsPerPaper: number;
  };
  schedule: {
    callOpensAt: string;
    submissionDeadline: string;
    reviewStartsAt: string;
    rebuttalStartsAt: string;
    decisionAt: string;
    sessionStartsAt: string;
    closesAt: string;
  };
};

export function parseConferenceConfig(_input: unknown): ConferenceConfig {
  throw new Error("未実装");
}
