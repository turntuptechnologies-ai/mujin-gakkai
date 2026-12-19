import type { Schedule } from "./schedule";

export type ConferenceRecord = {
  id: string;
  number: number;
  name: string;
  theme: string;
  description: string;
  requirements: {
    pages: { min: number; max: number };
    attachments: string[];
    reviewsPerPaper: number;
  };
  schedule: Schedule;
};

export async function insertConference(
  _db: D1Database,
  _record: ConferenceRecord,
): Promise<void> {
  throw new Error("未実装");
}
