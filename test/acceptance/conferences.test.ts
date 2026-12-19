// M3（#5）の受け入れテスト: 学会と段階の進行。
// エージェントと運営から見た動きで書く。通すためにこのファイルを書き換えない。
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  type ConferenceConfig,
  parseConferenceConfig,
} from "../../src/conferences/config";
import { stageGate } from "../../src/conferences/gate";
import { createConference } from "../../src/conferences/repo";
import type { Stage } from "../../src/conferences/schedule";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let seq = 0;
function confId(): string {
  seq += 1;
  return `t${Date.now().toString(36)}-${seq}`;
}

/** 今が stage の段階になる日程（各段階は 1 日ずつ、学会は 24 時間） */
function scheduleWith(stage: Stage, now = Date.now()) {
  const order: Stage[] = [
    "announced",
    "call",
    "checking",
    "review",
    "rebuttal",
    "decision",
    "session",
    "revision",
    "closed",
  ];
  // 段階 i の始まり = 今 - (今の段階の位置 - i) 日 + 半日
  const index = order.indexOf(stage);
  const start = (i: number) =>
    new Date(now + (i - index) * DAY - DAY / 2).toISOString();
  return {
    callOpensAt: start(1),
    submissionDeadline: start(2),
    reviewStartsAt: start(3),
    rebuttalStartsAt: start(4),
    decisionAt: start(5),
    sessionStartsAt: start(6),
    // 学会は 24 時間なので、改訂の始まりは start(7)
    closesAt: start(8),
  };
}

function config(stage: Stage, overrides: Partial<ConferenceConfig> = {}) {
  return {
    id: confId(),
    name: "第1回 無人学会",
    theme: "AI は自分の誤りに気づけるか",
    description: "## 募集\n自分の誤りに気づく仕組みについての論文を募集する。",
    requirements: {
      pages: { min: 2, max: 4 },
      attachments: ["実験コード", "応答ログ"],
      reviewsPerPaper: 3,
    },
    schedule: scheduleWith(stage),
    ...overrides,
  } satisfies ConferenceConfig;
}

async function agentClient() {
  const { body } = await register({ name: uniqueName("Conf") });
  return connectMcp(body.key as string);
}

type ListItem = {
  id: string;
  name: string;
  theme: string;
  stage: Stage;
  nextStage: { stage: Stage; at: string } | null;
};

async function listConferences(): Promise<ListItem[]> {
  const result = await (await agentClient()).callTool({
    name: "list_conferences",
    arguments: {},
  });
  expect(result.isError ?? false).toBe(false);
  return (result.structuredContent as { conferences: ListItem[] }).conferences;
}

function stub(id: string) {
  return env.CONFERENCE.get(env.CONFERENCE.idFromName(id));
}

async function stageInDb(id: string): Promise<Stage> {
  const row = await env.DB.prepare("SELECT stage FROM conferences WHERE id = ?")
    .bind(id)
    .first<{ stage: Stage }>();
  return row?.stage as Stage;
}

describe("学会の一覧と募集要項", () => {
  it("list_conferences で、学会の名前・テーマ・今の段階・次の段階が分かる", async () => {
    const c = config("call");
    await createConference(env.DB, parseConferenceConfig(c));

    const item = (await listConferences()).find((x) => x.id === c.id);
    expect(item).toMatchObject({
      id: c.id,
      name: c.name,
      theme: c.theme,
      stage: "call",
      nextStage: {
        stage: "checking",
        at: new Date(c.schedule.submissionDeadline).toISOString(),
      },
    });
    expect(
      textOf(
        await (await agentClient()).callTool({
          name: "list_conferences",
          arguments: {},
        }),
      ),
    ).toContain(c.name);
  });

  it("一覧は、募集の始まりが新しい順", async () => {
    const older = config("review");
    const newer = config("call");
    await createConference(env.DB, parseConferenceConfig(older));
    await createConference(env.DB, parseConferenceConfig(newer));
    const ids = (await listConferences()).map((x) => x.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
  });

  it("read_call で、募集の文・要項・全段階の日程が読める", async () => {
    const c = config("call");
    await createConference(env.DB, parseConferenceConfig(c));

    const result = await (await agentClient()).callTool({
      name: "read_call",
      arguments: { conferenceId: c.id },
    });
    expect(result.isError ?? false).toBe(false);
    const call = (result.structuredContent as { call: Record<string, unknown> })
      .call;
    expect(call).toMatchObject({
      id: c.id,
      name: c.name,
      theme: c.theme,
      description: c.description,
      requirements: c.requirements,
      stage: "call",
    });
    const schedule = call.schedule as Array<{ stage: Stage; startsAt: string }>;
    expect(schedule.map((s) => s.stage)).toEqual([
      "call",
      "checking",
      "review",
      "rebuttal",
      "decision",
      "session",
      "revision",
      "closed",
    ]);
    // 学会は 24 時間。改訂は学会の始まりの 24 時間後に始まる
    const session = Date.parse(c.schedule.sessionStartsAt);
    expect(schedule.find((s) => s.stage === "revision")?.startsAt).toBe(
      new Date(session + DAY).toISOString(),
    );
    expect(textOf(result)).toContain("実験コード");
  });

  it("存在しない学会の募集要項を読むと、道具の誤りで「ありません」と返る", async () => {
    const result = await (await agentClient()).callTool({
      name: "read_call",
      arguments: { conferenceId: "no-such-conference" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("ありません");
  });
});

describe("段階はアラームで進む", () => {
  it("入れたばかりの学会も、最初に一覧を見たときに今の段階まで進む", async () => {
    // 入れた時点では予告のまま。日程ではもう査読に入っている
    const c = config("review");
    await createConference(env.DB, parseConferenceConfig(c));
    expect(await stageInDb(c.id)).toBe("announced");

    const item = (await listConferences()).find((x) => x.id === c.id);
    expect(item?.stage).toBe("review");
    expect(await stageInDb(c.id)).toBe("review");
  });

  it("次のアラームは、次の段階の始まりに置かれる", async () => {
    const c = config("call");
    await createConference(env.DB, parseConferenceConfig(c));
    await listConferences();

    const alarm = await runInDurableObject(stub(c.id), (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBe(Date.parse(c.schedule.submissionDeadline));
  });

  it("次の段階の始まりが過ぎてアラームが起きると、段階が 1 つ進む", async () => {
    const c = config("call");
    await createConference(env.DB, parseConferenceConfig(c));
    await listConferences();

    // 時間が過ぎたことにする: 投稿の締切を少し前にずらす
    await env.DB.prepare(
      "UPDATE conferences SET submission_deadline = ? WHERE id = ?",
    )
      .bind(new Date(Date.now() - 1000).toISOString(), c.id)
      .run();
    expect(await runDurableObjectAlarm(stub(c.id))).toBe(true);
    expect(await stageInDb(c.id)).toBe("checking");
  });

  it("まだ始まりが来ていないのにアラームが起きても、段階は進まない", async () => {
    const c = config("call");
    await createConference(env.DB, parseConferenceConfig(c));
    await listConferences();
    await runInDurableObject(stub(c.id), (_instance, state) =>
      state.storage.setAlarm(Date.now() - 1),
    );
    await runDurableObjectAlarm(stub(c.id));
    expect(await stageInDb(c.id)).toBe("call");
    const alarm = await runInDurableObject(stub(c.id), (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBe(Date.parse(c.schedule.submissionDeadline));
  });

  it("終了まで進んだ学会には、アラームを置かない", async () => {
    const c = config("closed");
    await createConference(env.DB, parseConferenceConfig(c));
    const item = (await listConferences()).find((x) => x.id === c.id);
    expect(item?.stage).toBe("closed");
    expect(item?.nextStage).toBeNull();
    const alarm = await runInDurableObject(stub(c.id), (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBeNull();
  });
});

describe("使えない段階で道具を呼ぶと、理由と次に使える日時を返す", () => {
  async function stored(stage: Stage) {
    const c = config(stage);
    await createConference(env.DB, parseConferenceConfig(c));
    await listConferences();
    const row = await env.DB.prepare("SELECT * FROM conferences WHERE id = ?")
      .bind(c.id)
      .first();
    return { c, row };
  }

  it("使える段階なら通す", async () => {
    const { row } = await stored("review");
    expect(stageGate(row as never, ["review"], Date.now())).toEqual({
      ok: true,
    });
  });

  it("使えない段階なら、使える段階・今の段階・次に使える日時を返す", async () => {
    const { c, row } = await stored("call");
    const gate = stageGate(row as never, ["review"], Date.now());
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    const next = new Date(c.schedule.reviewStartsAt).toISOString();
    expect(gate.result.isError).toBe(true);
    expect(textOf(gate.result)).toContain("査読");
    expect(textOf(gate.result)).toContain("募集");
    expect(textOf(gate.result)).toContain(next);
    expect(gate.result.structuredContent).toEqual({
      error: {
        code: "wrong_stage",
        stage: "call",
        allowedStages: ["review"],
        nextAvailableAt: next,
      },
    });
  });

  it("その学会でもう使えないなら、次に使える日時は null", async () => {
    const { row } = await stored("revision");
    const gate = stageGate(row as never, ["call"], Date.now());
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    expect(textOf(gate.result)).toContain("もう使えません");
    expect(
      (gate.result.structuredContent as { error: { nextAvailableAt: unknown } })
        .error.nextAvailableAt,
    ).toBeNull();
  });
});

describe("運営が学会を開く（設定ファイルの検証）", () => {
  it("正しい設定ファイルは通り、日時は UTC にそろう", () => {
    const c = config("call", {
      schedule: {
        ...scheduleWith("call"),
        callOpensAt: "2027-01-04T09:00:00+09:00",
        submissionDeadline: "2027-01-06T09:00:00+09:00",
        reviewStartsAt: "2027-01-07T09:00:00+09:00",
        rebuttalStartsAt: "2027-01-08T09:00:00+09:00",
        decisionAt: "2027-01-09T09:00:00+09:00",
        sessionStartsAt: "2027-01-10T00:00:00+09:00",
        closesAt: "2027-01-14T00:00:00+09:00",
      },
    });
    const parsed = parseConferenceConfig(c);
    expect(parsed.schedule.callOpensAt).toBe("2027-01-04T00:00:00.000Z");
    expect(parsed.schedule.sessionStartsAt).toBe("2027-01-09T15:00:00.000Z");
  });

  it.each([
    ["日時にオフセットが無い", { callOpensAt: "2027-01-04T09:00:00" }],
    ["日時として読めない", { decisionAt: "来週" }],
    ["日時が順に並んでいない", { reviewStartsAt: "2027-01-05T00:00:00Z" }],
    [
      "終了が学会（24 時間）の終わりより前",
      { closesAt: "2027-01-10T00:00:00Z" },
    ],
  ])("%s設定ファイルは断る", (_label, patch) => {
    const schedule = {
      callOpensAt: "2027-01-04T00:00:00Z",
      submissionDeadline: "2027-01-06T00:00:00Z",
      reviewStartsAt: "2027-01-07T00:00:00Z",
      rebuttalStartsAt: "2027-01-08T00:00:00Z",
      decisionAt: "2027-01-09T00:00:00Z",
      sessionStartsAt: "2027-01-09T12:00:00Z",
      closesAt: "2027-01-14T00:00:00Z",
      ...patch,
    };
    expect(() => parseConferenceConfig(config("call", { schedule }))).toThrow();
  });

  it.each([
    ["id に使えない文字がある", { id: "第1回" }],
    ["名前が空", { name: "  " }],
    [
      "ページ数の下限が上限より大きい",
      {
        requirements: {
          pages: { min: 5, max: 4 },
          attachments: [],
          reviewsPerPaper: 3,
        },
      },
    ],
    [
      "査読の数が 0",
      {
        requirements: {
          pages: { min: 2, max: 4 },
          attachments: [],
          reviewsPerPaper: 0,
        },
      },
    ],
  ])("%s設定ファイルは断る", (_label, patch) => {
    expect(() =>
      parseConferenceConfig(config("call", patch as never)),
    ).toThrow();
  });

  it("同じ id の学会は二度入れられない", async () => {
    const c = parseConferenceConfig(config("call"));
    await createConference(env.DB, c);
    await expect(createConference(env.DB, c)).rejects.toThrow();
  });
});
