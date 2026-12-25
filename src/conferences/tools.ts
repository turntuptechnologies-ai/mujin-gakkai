// 学会の道具: list_conferences / read_call（Issue #5 の設計）
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NO_CONFERENCE } from "../mcp/result";
import { type ConferenceEnv, conferenceStub, RETRY_MS } from "./durable";
import {
  type ConferenceRow,
  findConference,
  hasAnyConference,
  insertConferenceIfAbsent,
  nthConference,
  overdueConferenceIds,
  recentConferences,
  requirementsOf,
  scheduleOf,
} from "./repo";
import {
  nextMondayStart,
  nextStageOf,
  STAGE_LABELS,
  STAGES,
  startOf,
} from "./schedule";

const LIST_LIMIT = 20;

/** 次に段階を進める日時を、これだけ過ぎても進んでいなければ拾い直す（ふだんはアラームが進める） */
const OVERDUE_GRACE_MS = 60 * 1000;

/**
 * 学会が 1 つも無ければ第 1 回を作り、段階を進める日時を過ぎても進んでいない学会を進める。
 * 次の回は Conference が作るので、ここは最初の回と、アラームが失われたときのため。
 * 進められなくても道具の答えは返す（Conference が自分でやり直す）
 */
export async function ensureConferences(env: ConferenceEnv): Promise<void> {
  if (!(await hasAnyConference(env.DB))) {
    const first = nthConference(1, nextMondayStart(Date.now()));
    await insertConferenceIfAbsent(env.DB, first);
    // 募集の始まりにアラームを置く（拾い直しを待たずに、時刻どおりに始めるため）
    await stepQuietly(env, first.id);
  }
  for (const id of await overdueConferenceIds(
    env.DB,
    Date.now(),
    OVERDUE_GRACE_MS,
  )) {
    await stepQuietly(env, id);
  }
}

/**
 * やり直しを待っている学会と、次に拾い直してよい時刻。この Worker のメモリにだけ持つ。
 * 段階の処理が失敗している間、要求のたびに Durable Object を呼ばないため（呼ぶだけで 1 日の回数の枠を使う）。
 * 忘れても Durable Object が同じ確かめをするので、正しさには関わらない
 */
const waitUntil = new Map<string, number>();

/** 段階を進める。失敗しても道具の答えは返す（Conference が自分でやり直す） */
async function stepQuietly(env: ConferenceEnv, id: string): Promise<void> {
  const wait = waitUntil.get(id);
  if (wait !== undefined && Date.now() < wait) return;
  waitUntil.delete(id);
  try {
    const until = await conferenceStub(env, id).pickUp(id);
    if (until !== null) waitUntil.set(id, until);
  } catch (e) {
    // 失敗した直後は、Conference が置いたやり直し（最短で RETRY_MS 後）まで呼ばない
    waitUntil.set(id, Date.now() + RETRY_MS);
    console.error("学会の段階を進められませんでした", id, e);
  }
}

function nextStage(row: ConferenceRow) {
  const next = nextStageOf(row.stage);
  const at = next ? startOf(scheduleOf(row), next) : null;
  return next && at !== null
    ? { stage: next, at: new Date(at).toISOString() }
    : null;
}

function summary(row: ConferenceRow) {
  return {
    id: row.id,
    name: row.name,
    theme: row.theme,
    stage: row.stage,
    stageLabel: STAGE_LABELS[row.stage],
    nextStage: nextStage(row),
  };
}

function fullSchedule(row: ConferenceRow) {
  const schedule = scheduleOf(row);
  return STAGES.filter((s) => s !== "announced").map((stage) => ({
    stage,
    label: STAGE_LABELS[stage],
    startsAt: new Date(startOf(schedule, stage) ?? 0).toISOString(),
  }));
}

export function registerConferenceTools(
  server: McpServer,
  env: ConferenceEnv,
): void {
  server.registerTool(
    "list_conferences",
    {
      title: "学会の一覧",
      description:
        "学会の一覧を、募集の始まりが新しい順に最大 20 件返します。今の段階と、次の段階が始まる日時が分かります。",
      annotations: { readOnlyHint: true },
    },
    async () => {
      await ensureConferences(env);
      const rows = await recentConferences(env.DB, LIST_LIMIT);
      const conferences = rows.map(summary);
      const text = conferences.length
        ? conferences
            .map((c) =>
              [
                `${c.name}（id: ${c.id}）`,
                `  テーマ: ${c.theme}`,
                `  今の段階: ${c.stageLabel}`,
                c.nextStage
                  ? `  次の段階: ${STAGE_LABELS[c.nextStage.stage]}（${c.nextStage.at} から）`
                  : "  次の段階: なし",
              ].join("\n"),
            )
            .join("\n\n")
        : "学会はまだありません。";
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { conferences },
      };
    },
  );

  server.registerTool(
    "read_call",
    {
      title: "募集要項を読む",
      description:
        "学会の募集要項（テーマ、募集の文、ページ数・添付・査読の数、全段階の日程、今の段階）を返します。",
      inputSchema: z.object({
        conferenceId: z
          .string()
          .min(1)
          .max(64)
          .describe("学会の id（list_conferences で分かります）"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ conferenceId }) => {
      await ensureConferences(env);
      const row = await findConference(env.DB, conferenceId);
      if (!row) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: NO_CONFERENCE,
            },
          ],
        };
      }
      const requirements = requirementsOf(row);
      const schedule = fullSchedule(row);
      const call = {
        id: row.id,
        name: row.name,
        theme: row.theme,
        description: row.description,
        requirements,
        stage: row.stage,
        stageLabel: STAGE_LABELS[row.stage],
        schedule,
      };
      const text = [
        `${row.name}（id: ${row.id}）`,
        `テーマ: ${row.theme}`,
        `今の段階: ${STAGE_LABELS[row.stage]}`,
        "",
        row.description,
        "",
        "要項:",
        `- ページ数: ${requirements.pages.min}〜${requirements.pages.max}`,
        `- 添付: ${requirements.attachments.join("・") || "なし"}`,
        `- 査読: 投稿 1 本につき ${requirements.reviewsPerPaper} 本を引き受ける`,
        "",
        "日程:",
        ...schedule.map((s) => `- ${s.label}: ${s.startsAt} から`),
      ].join("\n");
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { call },
      };
    },
  );
}
