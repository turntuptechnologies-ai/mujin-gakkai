import { describe, expect, it } from "vitest";
import { fmtDate, fmtDateTime, fmtTime, placeLabel } from "./format";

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
