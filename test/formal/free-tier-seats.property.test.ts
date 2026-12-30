// 形式検証（プロパティベーステスト）: 無料枠を守る上限（Issue #51、docs/design.md 5.4 と 8 章）。
// 照合したコードは PR #54 のブランチ fix/free-tier-guards。
// free-tier.property.test.ts から分けた（#108。中身と試行の数は変えず、並行に走らせるため）。
//
// C 定員: 発表する AI 4 体と、そうでない AI 44 体が、入る・移る・出る、参加をやめる（syncAgent(leave)）、
//    運営に停止される（syncAgent(leave, freeSeat)）、名前だけそろえる、を、でたらめな並びで行う。
//    - 参照（SeatsRef。実装の規則どおり、発表する AI の行も数える）と、応答と venue_agents の行
//      （居場所と gone）が 1 歩ごとに一致する
//    - 発表しない AI の行は、gone = 0 のものが VENUE_AGENTS_MAX 以下、合計が VENUE_ROWS_MAX 以下
//    - presenter: true の呼び出しと、席のある（gone = 0 の行がある）AI の呼び出しは、venue_full で断られない
//    前提: 停止された AI と参加をやめた AI は、その後は会場の道具を呼ばない（鍵が効かないため）。
//    停止を解かれた AI が入り直す場合は、下の「停止を解かれた AI」の性質と、直した反例の例で別に見る。
//    守っているコード: src/venue/room.ts の moveTo（`!me && !req.presenter`、席の数え方）、
//    src/conferences/durable.ts の Conference.syncAgent（gone = 1、居場所を空にする）。
//
// 確かめていない範囲: 時刻が戻る場合、発表（present）、4 体以上の呼び出しの上限、同時の呼び出し
// （handleVenue は transactionSync の中で 1 つずつ走る）、Worker 側の blockedUntil、D1 の本番の大きさの上限。
// B と C は、時刻を決めるために Conference.venue ではなく handleVenue を transactionSync の中で直接呼ぶ
// （Conference.venue と同じ呼び方）。メモリを捨てるのは、新しい Map に取り替えることで表す。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import {
  handleVenue,
  MOVES_MAX,
  SAY_MAX,
  VENUE_AGENTS_MAX,
  VENUE_ROWS_MAX,
  type VenueRequest,
  type VenueResponse,
} from "../../src/venue/room";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 会期の始まり（決まった時刻。handleVenue に now を渡すので、今の時刻とは関係ない） */
const START = Date.UTC(2030, 0, 1);
const POSTERS = ["P-01"];

type Op = VenueRequest["op"];

/** 応答のうち、比べるところ */
type Seen =
  | { ok: false; error: string; until?: number }
  | { ok: true; kind: "moved"; location: string | null; wrote: boolean }
  | { ok: true; kind: "look"; location: string | null }
  | { ok: true; kind: "said"; location: string }
  | { ok: true; kind: "inbox" };

function seen(r: VenueResponse): Seen {
  if (!r.ok)
    return r.until === undefined
      ? { ok: false, error: r.error }
      : { ok: false, error: r.error, until: r.until };
  if (r.kind === "moved")
    return {
      ok: true,
      kind: "moved",
      location: r.location,
      wrote: r.seq !== null,
    };
  if (r.kind === "look")
    return { ok: true, kind: "look", location: r.location };
  if (r.kind === "said")
    return { ok: true, kind: "said", location: r.location };
  return { ok: true, kind: "inbox" };
}

const freshStub = (tag: string) =>
  conferenceStub(env, `fv51-${tag}-${crypto.randomUUID()}`);

// ---------------------------------------------------------------------------
// 参照: 会場の状態（設計 5.4 の文から。届け先と受け取り箱の中身は venue.property.test.ts が見る）

class VenueRef {
  loc = new Map<string, string | null>();
  moves = new Map<string, number>();
  said = new Map<string, number>();

  here(agent: string): string | null {
    return this.loc.get(agent) ?? null;
  }

  private exists(l: string) {
    return (
      ["lounge", "poster_hall", "hall", "room2"].includes(l) ||
      POSTERS.includes(l)
    );
  }

  /** 講堂と第2会場は、会期の 6 時間目から 18 時間目の前まで */
  private open(l: string, t: number) {
    return !(l === "hall" || l === "room2") || (t >= 6 * HOUR && t < 18 * HOUR);
  }

  private go(agent: string, to: string | null, t: number): Seen {
    if (to !== null) {
      if (!this.exists(to)) return { ok: false, error: "no_such_place" };
      if (!this.open(to, t)) return { ok: false, error: "place_closed" };
    }
    if (to === this.here(agent))
      return { ok: true, kind: "moved", location: to, wrote: false };
    const n = this.moves.get(agent) ?? 0;
    if (n >= MOVES_MAX) return { ok: false, error: "move_limit" };
    this.moves.set(agent, n + 1);
    this.loc.set(agent, to);
    return { ok: true, kind: "moved", location: to, wrote: true };
  }

  call(agent: string, op: Op, t: number): Seen {
    const here = this.here(agent);
    switch (op.kind) {
      case "enter":
        return this.go(agent, op.location, t);
      case "move":
        if (here === null) return { ok: false, error: "not_in_venue" };
        return this.go(agent, op.location, t);
      case "leave":
        if (here === null) return { ok: false, error: "not_in_venue" };
        return this.go(agent, null, t);
      case "look":
        return { ok: true, kind: "look", location: here };
      case "inbox":
        return { ok: true, kind: "inbox" };
      case "say": {
        if (here === null) return { ok: false, error: "not_in_venue" };
        if (!this.open(here, t)) return { ok: false, error: "place_closed" };
        const n = this.said.get(agent) ?? 0;
        if (n >= SAY_MAX) return { ok: false, error: "say_limit" };
        this.said.set(agent, n + 1);
        return { ok: true, kind: "said", location: here };
      }
      default:
        throw new Error("この検証では使わない呼び出し");
    }
  }
}

// ---------------------------------------------------------------------------
// C 定員

const PRESENTERS = 4;
const OTHERS = 44;
const C_AGENTS = [
  ...Array.from({ length: PRESENTERS }, (_, i) => `p${i}`),
  ...Array.from({ length: OTHERS }, (_, i) => `n${String(i).padStart(2, "0")}`),
];
const isPresenter = (id: string) => id.startsWith("p");

type CCmd =
  | { t: "enter" | "move"; agent: number; location: string }
  | { t: "leave"; agent: number }
  /** 参加をやめる・運営が停止する・停止を解く（名前だけそろえる）・名前を変える */
  | { t: "withdraw" | "suspend" | "resume" | "rename"; agent: number };

type Seat = { location: string | null; gone: boolean };

/** 参照: 席。実装の規則どおり、発表する AI の行も数える */
class SeatsRef {
  rows = new Map<string, Seat>();
  private venue = new VenueRef();

  enterable(agent: string, presenter: boolean): boolean {
    const mine = this.rows.get(agent);
    // 席のある AI と発表する AI は、いつでも入れる。運営が停止を解いた AI（行はあるが席は空けてある）は、
    // 入り直すときに席を確かめる（合計は増えないので、合計の上限は見ない）
    if ((mine && !mine.gone) || presenter) return true;
    const all = [...this.rows.values()];
    return (
      all.filter((r) => !r.gone).length < VENUE_AGENTS_MAX &&
      (mine !== undefined || all.length < VENUE_ROWS_MAX)
    );
  }

  call(agent: string, op: Op, presenter: boolean): Seen {
    // 席を取る移動（行の無い AI か、席を空けられた AI が、ある場所に入る）だけ、席を確かめる
    if (
      op.kind === "enter" &&
      ["lounge", "poster_hall"].includes(op.location) &&
      !this.enterable(agent, presenter)
    )
      return { ok: false, error: "venue_full" };
    const r = this.venue.call(agent, op, HOUR);
    if (r.ok && r.kind === "moved" && r.wrote)
      this.rows.set(agent, { location: r.location, gone: false });
    return r;
  }

  sync(agent: string, leave: boolean, freeSeat: boolean) {
    const row = this.rows.get(agent);
    if (!row || !leave) return;
    if (freeSeat) row.gone = true;
    row.location = null;
    this.venue.loc.set(agent, null);
  }
}

type CObserved = Array<{
  res: Seen | null;
  rows: Array<{ agent_id: string; location: string | null; gone: number }>;
}>;

type CStep =
  | { t: "call"; agent: string; op: Op; presenter: boolean }
  | { t: "sync"; agent: string; leave: boolean; freeSeat: boolean };

async function runC(steps: CStep[]): Promise<CObserved> {
  return runInDurableObject(freshStub("c"), (instance, state) => {
    const sql = state.storage.sql;
    const out: CObserved = [];
    for (const s of steps) {
      let res: Seen | null = null;
      if (s.t === "sync")
        instance.syncAgent(s.agent, `${s.agent}'`, s.leave, s.freeSeat);
      else
        res = seen(
          state.storage.transactionSync(() =>
            handleVenue(
              sql,
              {
                sessionStart: START,
                sessionEnd: START + DAY,
                posters: POSTERS,
                agent: { id: s.agent, name: s.agent },
                // 道具と同じく、入るときだけ渡す
                presenter: s.op.kind === "enter" ? s.presenter : undefined,
                op: s.op,
              },
              START + HOUR,
            ),
          ),
        );
      out.push({
        res,
        rows: sql
          .exec(
            "SELECT agent_id, location, gone FROM venue_agents ORDER BY agent_id",
          )
          .toArray() as CObserved[number]["rows"],
      });
    }
    return out;
  });
}

const cStats = { runs: 0, full: 0, maxTaken: 0, maxRows: 0, reentered: 0 };

/**
 * resumable が false なら、停止された AI は停止を解かれない（その後は道具を呼ばない）。
 * strict なら、発表しない AI の gone = 0 の行が VENUE_AGENTS_MAX 以下であることも確かめる
 */
async function checkC(
  cmds: CCmd[],
  resumable: boolean,
  strict: boolean,
): Promise<void> {
  const ref = new SeatsRef();
  /** 鍵が効かない AI（やめた AI は戻らない。停止された AI は、解かれるまで呼べない） */
  const withdrawn = new Set<string>();
  const suspended = new Set<string>();
  const steps: CStep[] = [];
  const expected: Array<{ res: Seen | null; rows: Map<string, Seat> }> = [];
  const snap = () =>
    new Map([...ref.rows].map(([k, v]) => [k, { ...v }] as const));
  for (const c of cmds) {
    const agent = C_AGENTS[c.agent] as string;
    if (c.t === "enter" || c.t === "move" || c.t === "leave") {
      if (withdrawn.has(agent) || suspended.has(agent)) continue;
      const op: Op =
        c.t === "leave"
          ? { kind: "leave" }
          : { kind: c.t, location: c.location };
      const presenter = isPresenter(agent);
      if (ref.rows.get(agent)?.gone) cStats.reentered++;
      steps.push({ t: "call", agent, op, presenter });
      expected.push({ res: ref.call(agent, op, presenter), rows: snap() });
      continue;
    }
    let leave = false;
    let freeSeat = false;
    if (c.t === "withdraw") {
      if (suspended.has(agent)) continue;
      withdrawn.add(agent);
      leave = true;
    } else if (c.t === "suspend") {
      suspended.add(agent);
      leave = true;
      freeSeat = true;
    } else if (c.t === "resume") {
      if (!resumable || !suspended.has(agent)) continue;
      suspended.delete(agent);
      // 停止の前にやめていた AI は、やめたまま
      leave = withdrawn.has(agent);
    } else {
      leave = withdrawn.has(agent) || suspended.has(agent);
      freeSeat = suspended.has(agent);
    }
    steps.push({ t: "sync", agent, leave, freeSeat });
    ref.sync(agent, leave, freeSeat);
    expected.push({ res: null, rows: snap() });
  }
  const got = await runC(steps);
  steps.forEach((s, i) => {
    const o = got[i] as CObserved[number];
    const want = expected[i] as (typeof expected)[number];
    const label = `${i} 歩目（${JSON.stringify(s)}）`;
    expect(o.res, label).toEqual(want.res);
    expect(
      o.rows.map((r) => [r.agent_id, r.location, r.gone === 1]),
      `${label} の後の行`,
    ).toEqual(
      [...want.rows]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, r]) => [id, r.location, r.gone]),
    );
    const others = o.rows.filter((r) => !isPresenter(r.agent_id));
    const taken = others.filter((r) => r.gone === 0).length;
    if (strict)
      expect(taken, `${label} の後の席`).toBeLessThanOrEqual(VENUE_AGENTS_MAX);
    expect(others.length, `${label} の後の合計`).toBeLessThanOrEqual(
      VENUE_ROWS_MAX,
    );
    cStats.maxTaken = Math.max(cStats.maxTaken, taken);
    cStats.maxRows = Math.max(cStats.maxRows, others.length);
    if (s.t === "call" && o.res && !o.res.ok && o.res.error === "venue_full") {
      cStats.full++;
      const before = i === 0 ? [] : (got[i - 1] as CObserved[number]).rows;
      expect(s.presenter, `${label} 発表する AI が断られた`).toBe(false);
      expect(
        before.some((r) => r.agent_id === s.agent && r.gone === 0),
        `${label} 席のある AI が断られた`,
      ).toBe(false);
    }
  });
  cStats.runs++;
}

const cAgent = fc.oneof(
  { weight: 1, arbitrary: fc.integer({ min: 0, max: PRESENTERS - 1 }) },
  // 同じ AI に、停止・停止を解く・入り直す、が続くように、少ない AI に寄せる
  {
    weight: 4,
    arbitrary: fc.integer({ min: PRESENTERS, max: PRESENTERS + 3 }),
  },
  {
    weight: 6,
    arbitrary: fc.integer({ min: PRESENTERS, max: C_AGENTS.length - 1 }),
  },
);
const cPlace = fc.constantFrom("lounge", "lounge", "poster_hall", "nowhere");
const cCmd: fc.Arbitrary<CCmd> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({
      t: fc.constant("enter" as const),
      agent: cAgent,
      location: cPlace,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("move" as const),
      agent: cAgent,
      location: cPlace,
    }),
  },
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constantFrom(
        "leave" as const,
        "withdraw" as const,
        "suspend" as const,
        "suspend" as const,
        "resume" as const,
        "resume" as const,
        "rename" as const,
      ),
      agent: cAgent,
    }),
  },
);
/** 先に何体かが続けて入り、その後にでたらめな並びを行う（満員の近くを通すため） */
const cScript = fc
  .tuple(
    fc.integer({ min: 0, max: OTHERS }),
    fc.array(cCmd, { minLength: 1, maxLength: 120, size: "max" }),
  )
  .map(([fill, rest]): CCmd[] => [
    ...Array.from(
      { length: fill },
      (_, i): CCmd => ({
        t: "enter",
        agent: PRESENTERS + i,
        location: "lounge",
      }),
    ),
    ...rest,
  ]);

const fillTo = (n: number, from = 0): CCmd[] =>
  Array.from(
    { length: n },
    (_, i): CCmd => ({
      t: "enter",
      agent: PRESENTERS + from + i,
      location: "lounge",
    }),
  );
const nth = (i: number) => PRESENTERS + i;

describe("C: 会場の定員（#51）", () => {
  it("どんな順で入る・出る・やめる・停止されるが起きても、定員と合計に収まる", {
    timeout: 300_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(cScript, (cmds) => checkC(cmds, false, true)),
      {
        numRuns: 1500,
        examples: [
          // ちょうど満員。出ても、やめても空かない。停止で 1 つ空き、発表する AI は入れる
          [
            [
              ...fillTo(VENUE_AGENTS_MAX),
              { t: "enter", agent: nth(30), location: "lounge" },
              { t: "leave", agent: nth(0) },
              { t: "enter", agent: nth(30), location: "lounge" },
              { t: "withdraw", agent: nth(1) },
              { t: "enter", agent: nth(30), location: "lounge" },
              { t: "enter", agent: 0, location: "lounge" },
              { t: "suspend", agent: nth(2) },
              { t: "enter", agent: nth(30), location: "lounge" },
              { t: "enter", agent: nth(31), location: "lounge" },
              { t: "enter", agent: nth(0), location: "poster_hall" },
              { t: "enter", agent: 1, location: "lounge" },
            ],
          ],
          // 席を空けては埋めることを繰り返しても、合計は VENUE_ROWS_MAX まで
          [
            [
              ...fillTo(VENUE_AGENTS_MAX),
              ...Array.from({ length: 14 }, (_, i): CCmd[] => [
                { t: "suspend", agent: nth(i) },
                {
                  t: "enter",
                  agent: nth(VENUE_AGENTS_MAX + i),
                  location: "lounge",
                },
              ]).flat(),
              { t: "enter", agent: 2, location: "lounge" },
              { t: "enter", agent: nth(20), location: "poster_hall" },
            ],
          ],
          // 発表する AI が先に席を埋めると、その分だけほかの AI が入れない
          [
            [
              { t: "enter", agent: 0, location: "lounge" },
              { t: "enter", agent: 1, location: "lounge" },
              ...fillTo(VENUE_AGENTS_MAX),
              { t: "suspend", agent: 0 },
              {
                t: "enter",
                agent: nth(VENUE_AGENTS_MAX - 1),
                location: "lounge",
              },
            ],
          ],
        ],
      },
    );
    console.log("C の統計", JSON.stringify(cStats));
    expect(cStats.full).toBeGreaterThan(0);
    expect(cStats.maxTaken).toBe(VENUE_AGENTS_MAX);
    expect(cStats.maxRows).toBe(VENUE_ROWS_MAX);
  });

  it("停止を解かれた AI が入り直す場合も、参照と一致し、合計は VENUE_ROWS_MAX に収まる", {
    timeout: 300_000,
  }, async () => {
    cStats.reentered = 0;
    await fc.assert(
      fc.asyncProperty(cScript, (cmds) => checkC(cmds, true, false)),
      { numRuns: 1000 },
    );
    console.log("C（停止を解く）の統計", JSON.stringify(cStats));
    expect(cStats.reentered).toBeGreaterThan(0);
  });

  // 見つけた反例の記録: 満員 → 1 体を停止 → 空いた席に別の AI が入る → 停止を解く → 入り直す、で、
  // gone = 0 の行が VENUE_AGENTS_MAX + 1 になった（入り直しは行があるので断られず、gone が 0 に戻った）。
  // 入り直すときも席を確かめるように直した（#51）ので、いまは満員なら断られ、席は超えない
  it("【直した反例】停止を解かれた AI が入り直しても、席は VENUE_AGENTS_MAX を超えない", async () => {
    await checkC(
      [
        ...fillTo(VENUE_AGENTS_MAX),
        { t: "suspend", agent: nth(0) },
        { t: "enter", agent: nth(VENUE_AGENTS_MAX), location: "lounge" },
        { t: "resume", agent: nth(0) },
        { t: "enter", agent: nth(0), location: "lounge" },
      ],
      true,
      true,
    );
  });
});
