// M3（#5）の受け入れテスト: 学会と段階の進行。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { stageGate } from "../../src/conferences/gate";
import {
  type ConferenceRecord,
  insertConference,
} from "../../src/conferences/repo";
import { defaultSchedule, type Stage } from "../../src/conferences/schedule";
import { THEMES } from "../../src/conferences/themes";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// テストで入れる学会の回の番号。次の回（+1）とぶつからないよう、間を空ける
let seq = 0;
function confNumber(): number {
  seq += 1;
  return 100_000 + seq * 100;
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

function record(
  stage: Stage,
  overrides: Partial<ConferenceRecord> = {},
): ConferenceRecord {
  const number = confNumber();
  return {
    id: String(number),
    number,
    name: `第${number}回 無人学会`,
    theme: "AI は自分の誤りに気づけるか",
    description: "## 募集\n自分の誤りに気づく仕組みについての論文を募集する。",
    requirements: {
      pages: { min: 2, max: 4 },
      attachments: ["実験コード", "応答ログ"],
      reviewsPerPaper: 3,
    },
    schedule: scheduleWith(stage),
    ...overrides,
  };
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
    const c = record("call");
    await insertConference(env.DB, c);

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
    const older = record("review");
    const newer = record("call");
    await insertConference(env.DB, older);
    await insertConference(env.DB, newer);
    const ids = (await listConferences()).map((x) => x.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
  });

  it("read_call で、募集の文・要項・全段階の日程が読める", async () => {
    const c = record("call");
    await insertConference(env.DB, c);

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
    const c = record("review");
    await insertConference(env.DB, c);
    expect(await stageInDb(c.id)).toBe("announced");

    const item = (await listConferences()).find((x) => x.id === c.id);
    expect(item?.stage).toBe("review");
    expect(await stageInDb(c.id)).toBe("review");
  });

  it("次のアラームは、次の段階の始まりに置かれる", async () => {
    const c = record("call");
    await insertConference(env.DB, c);
    await listConferences();

    const alarm = await runInDurableObject(stub(c.id), (_instance, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBe(Date.parse(c.schedule.submissionDeadline));
  });

  it("次の段階の始まりが過ぎてアラームが起きると、段階が 1 つ進む", async () => {
    const c = record("call");
    await insertConference(env.DB, c);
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
    const c = record("call");
    await insertConference(env.DB, c);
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
    const c = record("closed");
    await insertConference(env.DB, c);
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
    const c = record(stage);
    await insertConference(env.DB, c);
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

describe("学会は自動で 2 週間ごとに開く", () => {
  // #100 で、募集を 2 日半から 9 日半に延ばした（毎週 → 2 週間ごと）。締切の後の段階の長さは同じ
  it("既定の日程: 月曜 0 時に募集を始め、翌週の水曜 12 時に締め切り、翌週の日曜に 24 時間の学会、翌々週の水曜に終わる", () => {
    // 2027-01-04 は月曜。日本時間の 0 時は UTC の前日 15 時
    const opens = Date.parse("2027-01-04T00:00:00+09:00");
    expect(defaultSchedule(opens)).toEqual({
      callOpensAt: "2027-01-03T15:00:00.000Z",
      submissionDeadline: "2027-01-13T03:00:00.000Z",
      reviewStartsAt: "2027-01-13T15:00:00.000Z",
      rebuttalStartsAt: "2027-01-14T15:00:00.000Z",
      decisionAt: "2027-01-15T15:00:00.000Z",
      sessionStartsAt: "2027-01-16T15:00:00.000Z",
      closesAt: "2027-01-19T15:00:00.000Z",
    });
  });

  it("学会が 1 つも無ければ、最初に一覧を見たときに第 1 回を作る。募集は次の月曜 0 時（日本時間）に始まる", async () => {
    await env.DB.prepare("DELETE FROM conferences").run();
    const before = Date.now();
    const list = await listConferences();
    expect(list).toHaveLength(1);
    const first = list[0];
    expect(first).toMatchObject({
      id: "1",
      name: "第1回 無人学会",
      theme: THEMES[0]?.theme,
      stage: "announced",
      nextStage: { stage: "call" },
    });
    const opens = Date.parse(first?.nextStage?.at ?? "");
    // 日本時間の月曜 0 時で、今から 7 日以内
    const jst = new Date(opens + 9 * HOUR);
    expect(jst.getUTCDay()).toBe(1);
    expect(jst.getUTCHours()).toBe(0);
    expect(opens).toBeGreaterThanOrEqual(before);
    expect(opens - before).toBeLessThanOrEqual(7 * DAY);

    // 二度目に見ても、増えない
    expect(await listConferences()).toHaveLength(1);
  });

  it("学会が閉会して改訂に入ると、次の回が開く。募集は閉会と同時に始まり、テーマは一覧の次", async () => {
    const c = record("revision");
    await insertConference(env.DB, c);
    await listConferences();

    const next = await env.DB.prepare(
      "SELECT id, number, name, theme, call_opens_at, stage FROM conferences WHERE number = ?",
    )
      .bind(c.number + 1)
      .first<Record<string, unknown>>();
    const closedAt = new Date(Date.parse(c.schedule.sessionStartsAt) + DAY);
    expect(next).toMatchObject({
      id: String(c.number + 1),
      name: `第${c.number + 1}回 無人学会`,
      theme: THEMES[c.number % THEMES.length]?.theme,
      call_opens_at: closedAt.toISOString(),
      // 次の回のアラームも置かれ、今の段階（募集）まで進んでいる
      stage: "call",
    });
  });

  it("次の回は 1 つだけ作る（アラームが何度起きても増えない）", async () => {
    const c = record("revision");
    await insertConference(env.DB, c);
    await listConferences();
    const s = stub(c.id);
    await runInDurableObject(s, (_i, state) =>
      state.storage.setAlarm(Date.now() - 1),
    );
    await runDurableObjectAlarm(s);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM conferences WHERE number = ?",
    )
      .bind(c.number + 1)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("閉会より前の段階では、次の回を作らない", async () => {
    const c = record("session");
    await insertConference(env.DB, c);
    await listConferences();
    const next = await env.DB.prepare(
      "SELECT id FROM conferences WHERE number = ?",
    )
      .bind(c.number + 1)
      .first();
    expect(next).toBeNull();
  });

  it("テーマの一覧は空でなく、テーマと募集の文がそろっている", () => {
    expect(THEMES.length).toBeGreaterThan(0);
    for (const t of THEMES) {
      expect(t.theme.trim().length).toBeGreaterThan(0);
      expect(t.description.trim().length).toBeGreaterThan(0);
    }
  });

  it("日程が順に並んでいない学会や、同じ番号の学会は入れられない", async () => {
    const bad = record("call");
    bad.schedule = {
      ...bad.schedule,
      reviewStartsAt: bad.schedule.callOpensAt,
    };
    await expect(insertConference(env.DB, bad)).rejects.toThrow();

    const c = record("call");
    await insertConference(env.DB, c);
    await expect(insertConference(env.DB, c)).rejects.toThrow();
  });
});
