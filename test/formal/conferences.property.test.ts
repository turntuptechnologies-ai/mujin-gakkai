// 形式検証（プロパティベーステスト）: 学会の段階の進みと、段階で道具を絞る部品（Issue #5、docs/design.md 2 章）
//
// P1 段階の進み: どんな正しい日程（段階の始まりが真に増え、学会がちょうど 24 時間）と、どんな時刻の列で
//    step()・アラーム・同時の step()・ensureConferences（list_conferences の中身）が呼ばれても、
//    - D1 の stage は戻らず、飛ばさない（stage の UPDATE はどれも、ちょうど 1 段階先へ）
//    - step の後の stage は stageAt(日程, それまでに step が見た最も遅い時刻)。時刻が進むだけなら
//      stageAt(日程, t) そのもの（時刻が戻った場合、段階は戻らないので「最も遅い時刻」で比べる）
//    - アラームは、stage の次の段階の始まり。終了したら置かない
//    - D1 の next_step_at も、step の後は次の段階の始まり（終了なら NULL）。入れたときは募集の始まり
//    - 改訂に入ったら、次の回（number+1）がちょうど 1 つある。募集の始まり = この回の学会の終わり、
//      テーマ = THEMES[number % THEMES.length]。改訂より前には無い（下の障害を入れた場合を除く）
//    - 障害: ある段階へ進める UPDATE を、1 回の呼び出しの間だけ D1 のトリガー（RAISE）で失敗させる
//      （D1 の一時的な誤りの代わり）。失敗しても段階は戻らず飛ばさず（失敗させた段階の手前まで進む）、
//      step は誤りを投げ、alarm() は投げず、アラームは失敗した時刻 + RETRY_MS × 2^(続けて失敗した回数 − 1)
//      （RETRY_MAX_MS まで。#51）に置き直され、
//      next_step_at は書き換わらない。失敗を外せば、次の step（やり直しのアラーム）で今の時刻の段階に
//      追いつき、上の性質が成り立ち、次の回は 1 つのまま（openNext の冪等性）
//    守っているコード: src/conferences/durable.ts の Conference.step（blockConcurrencyWhile と、失敗時の
//    setAlarm(Date.now() + RETRY_MS)）・alarm（誤りを飲む）・advance（1 つずつ進める for、setNextStepAt、
//    setAlarm）・openNext、src/conferences/repo.ts の advanceStage（AND stage = ?）・
//    insertConferenceIfAbsent（OR IGNORE、next_step_at の初期値）・nthConference・
//    setNextStepAt、src/conferences/tools.ts の ensureConferences（overdueConferenceIds）、src/conferences/schedule.ts の stageAt・stageStarts。
//    P1 の補助: advanceStage は、D1 の stage が from のときだけ 1 段階進め、そうでなければ何も変えない。
//    日程の純粋関数（stageAt・stageStarts・scheduleError・defaultSchedule・nextMondayStart）も直接確かめる。
//
// P2 段階で道具を絞る: どんな正しい日程・今の段階・使える段階の組・now でも、stageGate が通すのは
//    今の段階が使える段階に入っているときだけ。断るときは code "wrong_stage"、nextAvailableAt は
//    「今の段階より後（段階の順で）の、使える段階の始まりのうち最も早いもの」（無ければ null）、
//    文には今の段階の表示名と、使える段階の表示名が全部入る。
//    守っているコード: src/conferences/gate.ts の stageGate・nextAvailableAt。
//
// 時刻の進め方: vi.useFakeTimers({ toFake: ["Date"] }) と vi.setSystemTime で Date.now() を動かす。
// @cloudflare/vitest-plugin では Durable Object もテストと同じ isolate で動くので、Conference.step の中の
// Date.now() にも効く（このファイルを書くときに、step が偽の時刻で段階を進めることを確かめた）。
// 日程はどれも本物の時計の 1 年以上先に置く。workerd のアラームは本物の時計で起きるので、
// テストの途中でアラームが勝手に起きることはなく、アラームはテストが runDurableObjectAlarm で起こす。
//
// 段階の変化の観察: D1 に AFTER UPDATE OF stage のトリガーを作り、すべての変化を記録用の表に残す
// （D1 は差し替えない）。
//
// 注意: fast-check v5 の fc.assert は同期の性質でも Promise を返すので、必ず await する。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RETRY_MAX_MS, RETRY_MS } from "../../src/conferences/durable";
import { stageGate } from "../../src/conferences/gate";
import {
  advanceStage,
  type ConferenceRow,
  insertConference,
  nthConference,
} from "../../src/conferences/repo";
import {
  defaultSchedule,
  nextMondayStart,
  type Schedule,
  STAGE_LABELS,
  type Stage,
  scheduleError,
  stageAt,
  stageStarts,
} from "../../src/conferences/schedule";
import { THEMES } from "../../src/conferences/themes";
import { ensureConferences } from "../../src/conferences/tools";
import { register } from "../helpers";
import { connectMcp } from "../mcp-client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

// 段階の順（仕様から書き写したもの。実装の STAGES は使わない）
const ORDER: Stage[] = [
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
const idx = (s: Stage) => ORDER.indexOf(s);

// ---- 日程の生成 -------------------------------------------------------------------

/** 段階 call..closed の始まり（8 つ）。真に増え、revision = session + 24h */
type Starts = number[];

function startsToSchedule(s: Starts): Schedule {
  const iso = (t: number) => new Date(t).toISOString();
  return {
    callOpensAt: iso(s[0] as number),
    submissionDeadline: iso(s[1] as number),
    reviewStartsAt: iso(s[2] as number),
    rebuttalStartsAt: iso(s[3] as number),
    decisionAt: iso(s[4] as number),
    sessionStartsAt: iso(s[5] as number),
    closesAt: iso(s[7] as number),
  };
}

/** 段階の間隔。ごく小さいもの（1〜5 ms）も多めに出す */
const gapArb = fc.oneof(
  fc.integer({ min: 1, max: 5 }),
  fc.integer({ min: 1, max: 2 * HOUR }),
  fc.integer({ min: 1, max: 5 * DAY }),
);

/** base からの正しい日程 */
function startsArb(base: fc.Arbitrary<number>): fc.Arbitrary<Starts> {
  return fc
    .tuple(base, fc.array(gapArb, { minLength: 6, maxLength: 6 }))
    .map(([call, g]) => {
      const s = [call];
      for (let i = 0; i < 5; i++) s.push((s[i] as number) + (g[i] as number));
      const session = s[5] as number;
      s.push(session + DAY);
      s.push(session + DAY + (g[5] as number));
      return s;
    });
}

/** 仕様どおりの「その時刻の段階」（実装の stageAt とは別に書いたもの） */
function modelStageAt(s: Starts, t: number): Stage {
  let i = 0;
  for (let k = 0; k < 8; k++) if ((s[k] as number) <= t) i = k + 1;
  return ORDER[i] as Stage;
}

/** stage の次の段階の始まり（無ければ null） */
function modelNextStart(s: Starts, stage: Stage): number | null {
  const i = idx(stage);
  return i >= 8 ? null : (s[i] as number);
}

/** 時刻の指定: 段階の境目の前後（±数 ms）か、日程の前後 1 日を含む範囲の一様な位置 */
type TimeSpec =
  { kind: "edge"; at: number; delta: number } | { kind: "frac"; frac: number };
const timeSpecArb: fc.Arbitrary<TimeSpec> = fc.oneof(
  fc.record({
    kind: fc.constant("edge" as const),
    at: fc.integer({ min: 0, max: 7 }),
    delta: fc.integer({ min: -2, max: 2 }),
  }),
  fc.record({
    kind: fc.constant("frac" as const),
    frac: fc.double({ min: 0, max: 1, noNaN: true }),
  }),
);
function resolveTime(s: Starts, spec: TimeSpec): number {
  if (spec.kind === "edge") return (s[spec.at] as number) + spec.delta;
  const lo = (s[0] as number) - DAY;
  const hi = (s[7] as number) + DAY;
  return Math.floor(lo + spec.frac * (hi - lo));
}

// 本物の時計の 1 年以上先（アラームが本物の時計で勝手に起きないように）
const FUTURE = Date.now() + 400 * DAY;

// ---- D1 の観察（トリガー）と障害 ---------------------------------------------------

async function installObservers(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS formal_stage_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, old_stage TEXT, new_stage TEXT)",
    ),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS formal_fault (id TEXT PRIMARY KEY, stage TEXT)",
    ),
    // formal_fault にある学会の、その段階へ進める UPDATE を失敗させる（D1 の一時的な誤りの代わり）。
    // 読むだけのトリガーなので、UPDATE の meta.changes は変わらない（advanceStage の検査で確かめている）
    env.DB.prepare(
      `CREATE TRIGGER IF NOT EXISTS formal_fault_t BEFORE UPDATE OF stage ON conferences
       WHEN EXISTS (SELECT 1 FROM formal_fault WHERE id = NEW.id AND stage = NEW.stage)
       BEGIN SELECT RAISE(ABORT, 'formal: injected fault'); END`,
    ),
  ]);
}

/**
 * stage の変化を記録するトリガーを置く・外す。
 * 注意: D1 の meta.changes はトリガーが書いた行も数える（ローカルの D1 で確かめた）。記録のトリガーを
 * 置くと advanceStage は進めても false を返し、step は「ほかで進められた」側（読み直して続き）を通る。
 * そこで試行ごとに、記録あり（飛ばしを直接見る）と記録なし（本番と同じ道を通る）を半々にする
 */
async function setStageLog(on: boolean): Promise<void> {
  await env.DB.prepare(
    on
      ? `CREATE TRIGGER IF NOT EXISTS formal_stage_log_t AFTER UPDATE OF stage ON conferences
         BEGIN INSERT INTO formal_stage_log (id, old_stage, new_stage) VALUES (OLD.id, OLD.stage, NEW.stage); END`
      : "DROP TRIGGER IF EXISTS formal_stage_log_t",
  ).run();
}

async function logOf(
  id: string,
): Promise<Array<{ old_stage: Stage; new_stage: Stage }>> {
  const { results } = await env.DB.prepare(
    "SELECT old_stage, new_stage FROM formal_stage_log WHERE id = ? ORDER BY seq",
  )
    .bind(id)
    .all<{ old_stage: Stage; new_stage: Stage }>();
  return results;
}

async function stageInDb(id: string): Promise<Stage> {
  const row = await env.DB.prepare("SELECT stage FROM conferences WHERE id = ?")
    .bind(id)
    .first<{ stage: Stage }>();
  return row?.stage as Stage;
}

function stub(id: string) {
  return env.CONFERENCE.get(env.CONFERENCE.idFromName(id));
}

async function alarmOf(id: string): Promise<number | null> {
  return runInDurableObject(stub(id), (_i, state) => state.storage.getAlarm());
}

/** 1 つの学会のトリガーの記録: どの変化も 1 段階先で、announced から final まで切れ目なく並ぶ */
async function expectConsecutiveLog(id: string, final: Stage): Promise<void> {
  const log = await logOf(id);
  for (const e of log) {
    expect(idx(e.new_stage), `${id}: ${e.old_stage} → ${e.new_stage}`).toBe(
      idx(e.old_stage) + 1,
    );
  }
  expect(
    log.map((e) => e.new_stage),
    `${id} の stage の変化の列`,
  ).toEqual(ORDER.slice(1, idx(final) + 1));
}

// ---- P1: 操作の列 ---------------------------------------------------------------

type Op =
  | { kind: "step"; time: TimeSpec }
  | { kind: "alarm"; time: TimeSpec }
  | { kind: "concurrent"; time: TimeSpec; n: number; withAlarm: boolean }
  | { kind: "ensure"; time: TimeSpec }
  | {
      kind: "fault";
      time: TimeSpec;
      stage: Stage;
      via: "step" | "alarm";
      retry: boolean;
      late: boolean;
    };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("step" as const),
      time: timeSpecArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("alarm" as const),
      time: timeSpecArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("concurrent" as const),
      time: timeSpecArb,
      n: fc.integer({ min: 2, max: 4 }),
      withAlarm: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("ensure" as const),
      time: timeSpecArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("fault" as const),
      time: timeSpecArb,
      // 改訂へ進む UPDATE（openNext の直後）を多めに失敗させる
      stage: fc.oneof(
        fc.constant("revision" as Stage),
        fc.constantFrom(...ORDER.slice(1)),
      ),
      // 失敗させる呼び方（step か、アラーム）と、失敗を外した直後にやり直しのアラームを起こすか
      via: fc.constantFrom("step" as const, "alarm" as const),
      retry: fc.boolean(),
      // 時刻を、失敗させる段階の始まり以後に寄せる（失敗が実際に起きる試行を増やす）
      late: fc.boolean(),
    }),
  },
);

let runCounter = 0;

type ChildRow = {
  id: string;
  number: number;
  theme: string;
  call_opens_at: string;
  stage: Stage;
};

async function childRows(number: number): Promise<ChildRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, number, theme, call_opens_at, stage FROM conferences WHERE number = ?",
  )
    .bind(number + 1)
    .all<ChildRow>();
  return results;
}

async function runOps(
  s: Starts,
  offset: number,
  observe: boolean,
  ops: Op[],
): Promise<void> {
  await setStageLog(observe);
  runCounter += 1;
  const number = 5_000_000 + runCounter * 1000 + offset;
  const rec = {
    ...nthConference(number, s[0] as number),
    schedule: startsToSchedule(s),
  };
  const id = rec.id;
  await insertConference(env.DB, rec);

  // モデル
  let expected: Stage = "announced";
  let alarmModel: number | null = null;
  // D1 の next_step_at。入れたときは募集の始まり
  let nextStepModel: number | null = s[0] as number;
  let childMayExist = false; // 改訂への UPDATE が障害で失敗した後（openNext は済んでいる）
  let childChecked = false;
  const sessionEnd = (s[5] as number) + DAY;

  // 続けて失敗した回数（成功すると 0 に戻る。やり直しの間隔は失敗のたびに倍になる。#51）
  let fails = 0;

  // 1 段階ずつ進めるモデル（障害なし）
  const stepModel = (t: number) => {
    fails = 0;
    const target = modelStageAt(s, t);
    if (idx(target) > idx(expected)) expected = target;
    alarmModel = modelNextStart(s, expected);
    nextStepModel = alarmModel;
  };

  for (const op of ops) {
    const raw = resolveTime(s, op.time);
    const t =
      op.kind === "fault" && op.late
        ? Math.max(raw, s[idx(op.stage) - 1] as number)
        : raw;
    vi.setSystemTime(t);
    const before = expected;

    if (op.kind === "step") {
      await stub(id).step(id);
      stepModel(t);
    } else if (op.kind === "alarm") {
      const ran = await runDurableObjectAlarm(stub(id));
      expect(ran, "アラームが置かれているときだけ起きる").toBe(
        alarmModel !== null,
      );
      if (alarmModel !== null) stepModel(t);
    } else if (op.kind === "concurrent") {
      const calls: Promise<unknown>[] = [];
      for (let i = 0; i < op.n; i++) calls.push(stub(id).step(id));
      if (op.withAlarm) calls.push(runDurableObjectAlarm(stub(id)));
      await Promise.all(calls);
      stepModel(t);
    } else if (op.kind === "ensure") {
      // list_conferences の中身。next_step_at を 1 分以上過ぎていれば step が走る
      await Promise.all([ensureConferences(env), stub(id).step(id)]);
      stepModel(t);
    } else {
      // 障害: この 1 回の呼び出しの間だけ、op.stage へ進める UPDATE を失敗させる
      await env.DB.prepare("INSERT INTO formal_fault (id, stage) VALUES (?, ?)")
        .bind(id, op.stage)
        .run();
      const target = modelStageAt(s, t);
      // アラームで呼ぶときは、アラームが置かれていなければ何も走らない
      const runs = op.via === "step" || alarmModel !== null;
      let threw = false;
      // DO の RPC の Promise は try/catch で受ける（expect().rejects だと捕まえていない誤りとして報告される）
      try {
        if (op.via === "step") await stub(id).step(id);
        else await runDurableObjectAlarm(stub(id));
      } catch {
        threw = true;
      }
      await env.DB.prepare("DELETE FROM formal_fault WHERE id = ?")
        .bind(id)
        .run();
      const hits =
        runs && idx(op.stage) > idx(expected) && idx(op.stage) <= idx(target);
      // step は失敗を投げる。alarm() は投げない（やり直しは step が置いたアラームに任せる）
      expect(threw, "失敗させた段階へ進むときだけ、step が失敗を投げる").toBe(
        hits && op.via === "step",
      );
      if (hits) {
        // 失敗させた段階の手前までは進んでいる。改訂へ進む UPDATE なら openNext は済んでいる。
        // アラームは RETRY_MS（続けて失敗するたびに倍、RETRY_MAX_MS まで）後に置き直され、next_step_at は書かれない
        expected = ORDER[idx(op.stage) - 1] as Stage;
        fails += 1;
        alarmModel = t + Math.min(RETRY_MS * 2 ** (fails - 1), RETRY_MAX_MS);
        if (op.stage === "revision") childMayExist = true;
        expect(await stageInDb(id), "失敗しても段階は戻らず、手前まで").toBe(
          expected,
        );
        expect(
          await alarmOf(id),
          "失敗したら RETRY_MS × 2^(続けて失敗した回数 − 1) 後にアラーム",
        ).toBe(alarmModel);
        if (op.retry) {
          // 失敗を外した後のやり直しのアラームで、今の時刻の段階に追いつく
          expect(await runDurableObjectAlarm(stub(id))).toBe(true);
          stepModel(t);
          expect(
            await stageInDb(id),
            "やり直しで今の時刻の段階に追いつく",
          ).toBe(expected);
        }
      } else if (runs) {
        stepModel(t);
      }
    }

    // ---- 確かめる ----
    const actual = await stageInDb(id);
    expect(idx(actual), "段階は戻らない").toBeGreaterThanOrEqual(idx(before));
    expect(
      actual,
      `t=${t - (s[0] as number)}（募集の始まりから）の後の段階`,
    ).toBe(expected);
    expect(
      await alarmOf(id),
      "アラームは次の段階の始まり（終了なら無し）",
    ).toBe(alarmModel);
    const nextStepAt = await env.DB.prepare(
      "SELECT next_step_at FROM conferences WHERE id = ?",
    )
      .bind(id)
      .first<{ next_step_at: string | null }>();
    expect(
      nextStepAt?.next_step_at,
      "next_step_at は次の段階の始まり（終了なら NULL）",
    ).toBe(
      nextStepModel === null ? null : new Date(nextStepModel).toISOString(),
    );
    if (observe) await expectConsecutiveLog(id, actual);

    const children = await childRows(number);
    if (idx(actual) >= idx("revision")) {
      expect(children, "改訂に入ったら次の回はちょうど 1 つ").toHaveLength(1);
      const child = children[0] as ChildRow;
      expect(child.id).toBe(String(number + 1));
      expect(child.call_opens_at).toBe(new Date(sessionEnd).toISOString());
      expect(child.theme).toBe(THEMES[number % THEMES.length]?.theme);
      if (!childChecked) {
        // 次の回は作られたときの時刻まで進み、次の段階にアラームが置かれる
        childChecked = true;
        const cs = stageStarts(defaultSchedule(sessionEnd));
        const childStarts = [
          cs.call,
          cs.checking,
          cs.review,
          cs.rebuttal,
          cs.decision,
          cs.session,
          cs.revision,
          cs.closed,
        ];
        // 障害で先に作られていた場合は、作られた時刻が分からないので、段階の並びだけ確かめる
        if (!childMayExist) {
          expect(child.stage).toBe(modelStageAt(childStarts, t));
          expect(await alarmOf(child.id)).toBe(
            modelNextStart(childStarts, child.stage),
          );
        }
        if (observe) await expectConsecutiveLog(child.id, child.stage);
      }
    } else if (childMayExist) {
      expect(children.length, "次の回は多くても 1 つ").toBeLessThanOrEqual(1);
    } else {
      expect(children, "改訂より前には次の回を作らない").toHaveLength(0);
    }
  }
}

describe("P1: 段階の進み（Conference.step・アラーム・同時の呼び出し・障害）", () => {
  beforeEach(async () => {
    await installObservers();
    vi.useFakeTimers({ toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("段階は戻らず飛ばさず、その時刻の段階に一致し、アラームは次の段階の始まり。改訂で次の回が 1 つ開く", async () => {
    await fc.assert(
      fc.asyncProperty(
        startsArb(fc.integer({ min: FUTURE, max: FUTURE + 30 * DAY })),
        fc.nat({ max: 3 * THEMES.length }),
        fc.boolean(),
        fc.array(opArb, { minLength: 1, maxLength: 12 }),
        runOps,
      ),
      { numRuns: 150 },
    );
  }, 120_000);

  it("list_conferences の同時の呼び出しと step が重なっても、段階は 1 つずつ進む", async () => {
    vi.useRealTimers();
    const { body } = await register({});
    const client = await connectMcp(body.key as string);
    vi.useFakeTimers({ toFake: ["Date"] });
    await fc.assert(
      fc.asyncProperty(
        startsArb(fc.integer({ min: FUTURE, max: FUTURE + 30 * DAY })),
        timeSpecArb,
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        async (s, spec, lists, observe) => {
          await setStageLog(observe);
          runCounter += 1;
          const number = 5_000_000 + runCounter * 1000;
          const rec = {
            ...nthConference(number, s[0] as number),
            schedule: startsToSchedule(s),
          };
          await insertConference(env.DB, rec);
          const t = resolveTime(s, spec);
          vi.setSystemTime(t);
          const calls: Promise<unknown>[] = [stub(rec.id).step(rec.id)];
          for (let i = 0; i < lists; i++) {
            calls.push(
              client
                .callTool({ name: "list_conferences", arguments: {} })
                .then((r) => {
                  expect(r.isError ?? false).toBe(false);
                }),
            );
          }
          await Promise.all(calls);
          const expected = modelStageAt(s, t);
          expect(await stageInDb(rec.id)).toBe(expected);
          expect(await alarmOf(rec.id)).toBe(modelNextStart(s, expected));
          if (observe) await expectConsecutiveLog(rec.id, expected);
          expect(await childRows(number)).toHaveLength(
            idx(expected) >= idx("revision") ? 1 : 0,
          );
        },
      ),
      // MCP の連打止め（AI ごとに 60 回/分）に当たらない回数にする
      { numRuns: 15 },
    );
  }, 60_000);
});

describe("P1 の補助: advanceStage は from のときだけ 1 段階進める", () => {
  beforeEach(async () => {
    await installObservers();
    await setStageLog(false);
  });

  it("D1 の段階が from でなければ何も変えず false、from なら 1 段階進めて true", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 7 }),
        async (actualIdx, fromIdx) => {
          runCounter += 1;
          const number = 5_000_000 + runCounter * 1000;
          const s: Starts = [0, 1, 2, 3, 4, 5].map((i) => FUTURE + i * DAY);
          s.push((s[5] as number) + DAY, (s[5] as number) + 2 * DAY);
          const rec = {
            ...nthConference(number, FUTURE),
            schedule: startsToSchedule(s),
          };
          await insertConference(env.DB, rec);
          const actual = ORDER[actualIdx] as Stage;
          // トリガーの記録と別に、直接その段階にする
          await env.DB.prepare("UPDATE conferences SET stage = ? WHERE id = ?")
            .bind(actual, rec.id)
            .run();
          const from = ORDER[fromIdx] as Stage;
          const to = ORDER[fromIdx + 1] as Stage;
          const ok = await advanceStage(env.DB, rec.id, from, to);
          expect(ok).toBe(actual === from);
          expect(await stageInDb(rec.id)).toBe(actual === from ? to : actual);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("1 段階先でない進め方は例外", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 0, max: 8 }),
        async (a, b) => {
          fc.pre(b !== a + 1);
          await expect(
            advanceStage(env.DB, "x", ORDER[a] as Stage, ORDER[b] as Stage),
          ).rejects.toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });
});

// ---- 日程の純粋関数 ---------------------------------------------------------------

describe("P1 の補助: 日程の純粋関数", () => {
  const anyStarts = startsArb(fc.integer({ min: -1e14, max: 1e14 }));

  it("stageStarts は列の値をそのまま返し、改訂は学会の始まり + 24 時間。scheduleError は正しい日程で null", async () => {
    await fc.assert(
      fc.property(anyStarts, (s) => {
        const sched = startsToSchedule(s);
        const st = stageStarts(sched);
        expect([
          st.call,
          st.checking,
          st.review,
          st.rebuttal,
          st.decision,
          st.session,
          st.revision,
          st.closed,
        ]).toEqual(s);
        expect(scheduleError(sched)).toBeNull();
      }),
      { numRuns: 3000 },
    );
  });

  it("stageAt は、始まりが now 以前の最後の段階（どれも来ていなければ予告）", async () => {
    await fc.assert(
      fc.property(anyStarts, timeSpecArb, (s, spec) => {
        const t = resolveTime(s, spec);
        expect(stageAt(startsToSchedule(s), t)).toBe(modelStageAt(s, t));
      }),
      { numRuns: 5000 },
    );
  });

  it("scheduleError は、どこか 1 か所でも前の段階以前に始まる日程や、読めない日時を拒む", async () => {
    await fc.assert(
      fc.property(
        anyStarts,
        // 壊す段階（call..closed のうち、列に持つもの。revision は session から出すので除く）
        fc.constantFrom(1, 2, 3, 4, 5, 7),
        fc.integer({ min: 0, max: 3 * DAY }),
        fc.boolean(),
        (s, k, back, unreadable) => {
          const broken = [...s];
          broken[k] = (s[k - 1] as number) - back; // 前の段階と同じか前
          if (k === 5) broken[6] = (broken[5] as number) + DAY;
          if (k === 7) broken[7] = (s[6] as number) - back;
          const sched = startsToSchedule(broken);
          if (unreadable) sched.reviewStartsAt = "not-a-date";
          expect(scheduleError(sched)).not.toBeNull();
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("defaultSchedule: 月曜 0 時から、翌週の水 12 時・木・金・土・日（24 時間）・翌々週の水。次の回は月曜 0 時に始まる（#100）", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -1e14, max: 1e14 }), (t) => {
        const monday = nextMondayStart(t);
        const st = stageStarts(defaultSchedule(monday));
        expect(st.call).toBe(monday);
        expect(st.checking).toBe(monday + 9 * DAY + 12 * HOUR);
        expect(st.review).toBe(monday + 10 * DAY);
        expect(st.rebuttal).toBe(monday + 11 * DAY);
        expect(st.decision).toBe(monday + 12 * DAY);
        expect(st.session).toBe(monday + 13 * DAY);
        expect(st.revision).toBe(monday + 14 * DAY);
        expect(st.closed).toBe(monday + 16 * DAY);
        // 次の回の募集は閉会（改訂の始まり）と同時で、これも月曜 0 時
        expect(nextMondayStart(st.revision)).toBe(st.revision);
        expect(scheduleError(defaultSchedule(monday))).toBeNull();
      }),
      { numRuns: 3000 },
    );
  });

  it("nextMondayStart(t) は日本時間の月曜 0 時で、t 以上、t + 7 日未満", async () => {
    // 2027-01-04T00:00+09:00 は月曜。その前後の週の境目 ±数 ms も多めに出す
    const monday0 = Date.parse("2027-01-04T00:00:00+09:00");
    const tArb = fc.oneof(
      fc.integer({ min: -1e14, max: 1e14 }),
      fc
        .tuple(
          fc.integer({ min: -5000, max: 5000 }),
          fc.integer({ min: 0, max: 6 }),
          fc.integer({ min: -3, max: 3 }),
        )
        .map(([w, d, delta]) => monday0 + w * 7 * DAY + d * DAY + delta),
    );
    await fc.assert(
      fc.property(tArb, (t) => {
        const r = nextMondayStart(t);
        const local = new Date(r + JST);
        expect(local.getUTCDay(), "月曜").toBe(1);
        expect(
          local.getUTCHours() * HOUR +
            local.getUTCMinutes() * 60_000 +
            local.getUTCSeconds() * 1000 +
            local.getUTCMilliseconds(),
          "0 時ちょうど",
        ).toBe(0);
        expect(r).toBeGreaterThanOrEqual(t);
        expect(r).toBeLessThan(t + 7 * DAY);
      }),
      { numRuns: 10_000 },
    );
  });
});

// ---- P2: 段階で道具を絞る ---------------------------------------------------------

function rowOf(s: Starts, stage: Stage): ConferenceRow {
  const sched = startsToSchedule(s);
  return {
    id: "gate",
    number: 1,
    name: "第1回 無人学会",
    theme: "t",
    description: "d",
    requirements: "{}",
    call_opens_at: sched.callOpensAt,
    submission_deadline: sched.submissionDeadline,
    review_starts_at: sched.reviewStartsAt,
    rebuttal_starts_at: sched.rebuttalStartsAt,
    decision_at: sched.decisionAt,
    session_starts_at: sched.sessionStartsAt,
    closes_at: sched.closesAt,
    stage,
    next_step_at: sched.callOpensAt,
    prepared_stage: null,
    venue_unreachable_at: null,
    created_at: sched.callOpensAt,
  };
}

describe("P2: stageGate", () => {
  it("通すのは今の段階が使える段階のときだけ。断るときの次に使える日時は、段階の順で今より後の使える段階の最も早い始まり", async () => {
    await fc.assert(
      fc.property(
        startsArb(fc.integer({ min: -1e14, max: 1e14 })),
        fc.constantFrom(...ORDER),
        fc.subarray(ORDER),
        fc.shuffledSubarray(ORDER),
        timeSpecArb,
        fc.boolean(),
        (s, stage, ordered, shuffled, spec, useShuffled) => {
          const allowed = useShuffled ? shuffled : ordered;
          const now = resolveTime(s, spec);
          const gate = stageGate(rowOf(s, stage), allowed, now);
          if (allowed.includes(stage)) {
            expect(gate).toEqual({ ok: true });
            return;
          }
          expect(gate.ok).toBe(false);
          if (gate.ok) return;
          const later = allowed
            .filter((a) => idx(a) > idx(stage))
            .map((a) => s[idx(a) - 1] as number);
          const expectedNext =
            later.length === 0
              ? null
              : new Date(Math.min(...later)).toISOString();
          expect(gate.result.isError).toBe(true);
          expect(gate.result.structuredContent).toEqual({
            error: {
              code: "wrong_stage",
              stage,
              allowedStages: allowed,
              nextAvailableAt: expectedNext,
            },
          });
          const text = gate.result.content.map((c) => c.text).join("\n");
          expect(text).toContain(`今は「${STAGE_LABELS[stage]}」`);
          for (const a of allowed)
            expect(text).toContain(`「${STAGE_LABELS[a]}」`);
          if (expectedNext === null) expect(text).toContain("もう使えません");
          else expect(text).toContain(expectedNext);
        },
      ),
      { numRuns: 5000 },
    );
  });
});
