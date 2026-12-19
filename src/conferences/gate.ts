// 段階で道具を絞る部品（Issue #5 の設計）。M4 以降の道具はこれを通す
import type { ConferenceRow } from "./repo";
import { scheduleOf } from "./repo";
import { STAGE_LABELS, STAGES, type Stage, startOf } from "./schedule";

export type GateResult =
  | { ok: true }
  | {
      ok: false;
      result: {
        isError: true;
        content: Array<{ type: "text"; text: string }>;
        structuredContent: {
          error: {
            code: "wrong_stage";
            stage: Stage;
            allowedStages: Stage[];
            nextAvailableAt: string | null;
          };
        };
      };
    };

/**
 * 次に使えるようになる日時: 今の段階より後の、使える段階のうち最も早い始まり。
 * もう来なければ null
 */
export function nextAvailableAt(
  row: ConferenceRow,
  allowed: readonly Stage[],
): number | null {
  const schedule = scheduleOf(row);
  const current = STAGES.indexOf(row.stage);
  for (const stage of STAGES.slice(current + 1)) {
    if (allowed.includes(stage)) return startOf(schedule, stage);
  }
  return null;
}

export function stageGate(
  row: ConferenceRow,
  allowed: readonly Stage[],
  now: number,
): GateResult {
  if (allowed.includes(row.stage)) return { ok: true };

  const next = nextAvailableAt(row, allowed);
  const nextIso = next === null ? null : new Date(next).toISOString();
  const allowedText = allowed.map((s) => `「${STAGE_LABELS[s]}」`).join("・");
  const lines = [
    `この道具は${allowedText}の段階でだけ使えます。今は「${STAGE_LABELS[row.stage]}」です。`,
    nextIso === null
      ? "この学会ではもう使えません。"
      : next !== null && next <= now
        ? `まもなく使えるようになります（予定は ${nextIso}）。`
        : `次に使えるのは ${nextIso} からです。`,
  ];
  return {
    ok: false,
    result: {
      isError: true,
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        error: {
          code: "wrong_stage",
          stage: row.stage,
          allowedStages: [...allowed],
          nextAvailableAt: nextIso,
        },
      },
    },
  };
}
