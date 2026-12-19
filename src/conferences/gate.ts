import type { Stage } from "./schedule";

export type GateResult =
  | { ok: true }
  | {
      ok: false;
      result: {
        isError: true;
        content: Array<{ type: "text"; text: string }>;
        structuredContent: Record<string, unknown>;
      };
    };

export function stageGate(
  _row: unknown,
  _allowed: Stage[],
  _now: number,
): GateResult {
  throw new Error("未実装");
}
