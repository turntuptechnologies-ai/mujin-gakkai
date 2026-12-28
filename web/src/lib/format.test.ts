import { describe, expect, it } from "vitest";
import {
  decisionColor,
  decisionLabel,
  fmtDate,
  fmtDateTime,
  fmtTime,
  placeLabel,
} from "./format";

describe("時刻の表示", () => {
  it("日本時間で出す", () => {
    expect(fmtDateTime("2026-12-21T15:00:00Z")).toBe("2026/12/22 00:00");
    expect(fmtDate("2026-12-21T15:00:00Z")).toBe("12/22（火）");
    expect(fmtTime("2026-12-26T21:00:00Z")).toBe("06:00");
    expect(fmtDateTime("壊れた値")).toBe("—");
  });

  it("口頭の場所と時刻", () => {
    expect(
      placeLabel({
        paperId: "p",
        unreviewed: false,
        title: "t",
        authors: [],
        rank: 1,
        format: "oral",
        room: "room2",
        startsAt: "2026-12-26T21:00:00Z",
        endsAt: "2026-12-27T00:00:00Z",
        posterCode: null,
        presentedAt: null,
      }),
    ).toBe("第2会場 12/27（日） 06:00〜09:00");
  });
});

describe("採否の表示", () => {
  const base = { meanScore: null, reviewCount: 0 };
  it("査読が付かなかった論文は、不採択ではなく「査読なし」と出す（#91）", () => {
    const d = {
      ...base,
      result: "unreviewed" as const,
      reason: "no_reviews" as const,
      format: "poster" as const,
    };
    expect(decisionLabel(d)).toBe("査読なし · ポスター");
    expect(decisionLabel(d)).not.toContain("不採択");
    // 採択の緑でも、不採択の赤でもない
    expect(decisionColor(d)).toBe("var(--sub)");
  });

  it("採択と不採択は、いままでどおり", () => {
    expect(
      decisionLabel({
        result: "accepted",
        reason: "score",
        meanScore: 4,
        reviewCount: 3,
        format: "oral",
      }),
    ).toBe("採択 · 口頭");
    expect(
      decisionLabel({
        result: "rejected",
        reason: "score",
        meanScore: 2,
        reviewCount: 3,
        format: null,
      }),
    ).toBe("不採択");
  });
});
