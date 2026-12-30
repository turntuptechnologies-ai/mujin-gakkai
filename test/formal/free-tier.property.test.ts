// 形式検証（プロパティベーステスト）: 無料枠を守る上限（Issue #51、docs/design.md 5.4 と 8 章）。
// 照合したコードは PR #54 のブランチ fix/free-tier-guards。
//
// B 呼び出しの上限: AI 3 体が、入る・移る・出る・見回す・受け取る・話す（成功するものも断られるものも）を、
//    でたらめな並びと回数（1 回〜数百回の連続）で行う。時刻は前にだけ進み、時間の境目（ちょうど・1 ms 前）と
//    会期の外をまたぐ。途中のどこででも、メモリの CallBudget を捨てる（Durable Object の作り直し）。
//    - 参照（このファイルの VenueRef と BudgetRef。設計の文から別に書いた）と、応答（誤りの種類・until・
//      場所・書いたかどうか）が呼び出しごとに一致する
//    - 1 体が 1 時間に通る「記録に書かない呼び出し」（call_limit でも closed_venue でもなく、venue_log が
//      増えなかったもの。参照ではなく、DO から読んだ値だけで数える）は、CALLS_PER_HOUR + 1 回に、
//      その 1 時間のうちにメモリを捨てた回数 × (CALLS_FLUSH − 1) 回を足した数まで
//    - call_limit で断られた呼び出しは SQLite に 1 行も書かず（rowsWritten が 0）、venue_log も増えない。
//      読むだけの呼び出しが call_limit になるのは、その 1 時間に書かない呼び出しが CALLS_PER_HOUR 回、
//      書く種類の呼び出しが call_limit になるのは CALLS_PER_HOUR + 1 回、実際に通った後だけ
//      （上限に達しても、発言と移動はそれぞれの上限まで通る。ほかの AI の数え方には影響しない）
//    - venue_log が 1 行増えるのは、参照が「書いた」とした呼び出しだけ
//    - 来訪の記録（venue_visits の行）は、call_limit・closed_venue 以外の呼び出しをした（AI, 何時間目）と
//      ちょうど一致し、控え（calls）は参照の控えと一致する。発言と移動の数も参照と一致する
//    守っているコード: src/venue/room.ts の handleVenue（控えの読み直し、`b.count > CALLS_PER_HOUR ||
//    (b.count === CALLS_PER_HOUR && reads)`、wrote の判定、控えを書く条件）と venueCall（来訪の INSERT OR IGNORE）。
//
// C（会場の定員）は free-tier-seats.property.test.ts、S（閉会の移し替え）は free-tier-transfer.property.test.ts に分けた
// （#108。中身と試行の数は変えず、並行に走らせるため）。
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
  CALLS_FLUSH,
  CALLS_PER_HOUR,
  type CallBudget,
  handleVenue,
  MOVES_MAX,
  SAY_MAX,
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

/**
 * 参照: 呼び出しの数。AI と何時間目かの組ごとに、「数えた数」を 1 つだけ持つ。
 * メモリを捨てると、最後に控えた所（CALLS_FLUSH の倍数。使い切った後は毎回控える）まで戻る
 */
class BudgetRef {
  counted = new Map<string, number>();
  visits = new Set<string>();
  venue = new VenueRef();

  static key(agent: string, hour: number) {
    return `${agent}|${hour}`;
  }

  static kept(n: number) {
    return n > CALLS_PER_HOUR ? n : n - (n % CALLS_FLUSH);
  }

  drop() {
    for (const [k, n] of this.counted) this.counted.set(k, BudgetRef.kept(n));
  }

  call(agent: string, op: Op, t: number): Seen {
    if (t < 0 || t >= DAY) return { ok: false, error: "closed_venue" };
    const hour = Math.floor(t / HOUR);
    const key = BudgetRef.key(agent, hour);
    const n = this.counted.get(key) ?? 0;
    const reads = op.kind === "look" || op.kind === "inbox";
    // 使い切ったら読むだけの呼び出しを断る。書く種類の呼び出しは、1 回断られるまでは通す
    if (n > CALLS_PER_HOUR || (n === CALLS_PER_HOUR && reads))
      return {
        ok: false,
        error: "call_limit",
        until: START + (hour + 1) * HOUR,
      };
    this.visits.add(key);
    const r = this.venue.call(agent, op, t);
    const wrote =
      r.ok && (r.kind === "said" || (r.kind === "moved" && r.wrote));
    if (!wrote) this.counted.set(key, n + 1);
    return r;
  }
}

// ---------------------------------------------------------------------------
// B 呼び出しの上限

const B_AGENTS = ["a0", "a1", "a2"];
const B_PLACES = ["lounge", "poster_hall", "hall", "P-01", "nowhere"];

/** hop: ラウンジとポスター会場を行き来する（外にいれば入る）。毎回 1 行書く移動 */
type BOp =
  | { kind: "enter" | "move"; location: string }
  | { kind: "leave" | "look" | "inbox" | "say" | "hop" };

type BCmd =
  | { t: "call"; agent: number; op: BOp; n: number }
  | {
      t: "tick";
      how: "add" | "toHour" | "beforeHour";
      ms: number;
    }
  | { t: "drop" };

type BStep =
  { t: "call"; agent: string; op: Op; at: number } | { t: "drop"; at: number };

type BObserved = {
  calls: Array<{ res: Seen; written: number; log: number }>;
  visits: Array<{ agent_id: string; hour: number; calls: number }>;
  agents: Array<{ agent_id: string; said: number; moves: number }>;
};

async function runB(steps: BStep[]): Promise<BObserved> {
  return runInDurableObject(freshStub("b"), (_instance, state) => {
    const real = state.storage.sql;
    let budget: CallBudget = new Map();
    const calls: BObserved["calls"] = [];
    for (const s of steps) {
      if (s.t === "drop") {
        budget = new Map();
        continue;
      }
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const sql = {
        exec: (q: string, ...v: SqlStorageValue[]) => {
          const c = real.exec(q, ...v);
          cursors.push(c);
          return c;
        },
      } as unknown as SqlStorage;
      const res = state.storage.transactionSync(() =>
        handleVenue(
          sql,
          {
            sessionStart: START,
            sessionEnd: START + DAY,
            posters: POSTERS,
            agent: { id: s.agent, name: s.agent },
            op: s.op,
          },
          START + s.at,
          budget,
        ),
      );
      calls.push({
        res: seen(res),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
        log: real.exec("SELECT COUNT(*) AS n FROM venue_log").one().n as number,
      });
    }
    return {
      calls,
      visits: real
        .exec(
          "SELECT agent_id, hour, calls FROM venue_visits ORDER BY agent_id, hour",
        )
        .toArray() as BObserved["visits"],
      agents: real
        .exec("SELECT agent_id, said, moves FROM venue_agents")
        .toArray() as BObserved["agents"],
    };
  });
}

const bStats = { runs: 0, calls: 0, limited: 0, drops: 0, hours: 0, over: 0 };

async function checkB(start: number, cmds: BCmd[]): Promise<void> {
  const ref = new BudgetRef();
  const steps: BStep[] = [];
  const expected: Seen[] = [];
  let t = start;
  for (const c of cmds) {
    if (c.t === "drop") steps.push({ t: "drop", at: t });
    else if (c.t === "tick") {
      const next = (Math.floor(t / HOUR) + 1) * HOUR;
      if (c.how === "add") t += c.ms;
      else if (c.how === "toHour") t = next;
      else t = Math.max(t, next - 1);
    } else {
      const agent = B_AGENTS[c.agent] as string;
      for (let i = 0; i < c.n; i++) {
        let op: Op;
        if (c.op.kind === "hop") {
          const here = ref.venue.here(agent);
          op =
            here === null
              ? { kind: "enter", location: "lounge" }
              : {
                  kind: "move",
                  location: here === "lounge" ? "poster_hall" : "lounge",
                };
        } else if (c.op.kind === "say") op = { kind: "say", text: `s${i}` };
        else op = c.op as Op;
        steps.push({ t: "call", agent, op, at: t });
        // 参照でもメモリを捨てる順を合わせるため、ここで 1 歩ずつ進める
        expected.push(ref.call(agent, op, t));
      }
    }
    if (c.t === "drop") ref.drop();
  }
  const got = await runB(steps);

  // DO から読んだ値だけで数える
  const passes = new Map<string, number>();
  const dropsIn = new Map<number, number>();
  const visited = new Set<string>();
  let log = 0;
  let i = 0;
  for (const s of steps) {
    const hour = Math.floor(s.at / HOUR);
    if (s.t === "drop") {
      dropsIn.set(hour, (dropsIn.get(hour) ?? 0) + 1);
      bStats.drops++;
      continue;
    }
    const o = got.calls[i] as BObserved["calls"][number];
    const want = expected[i] as Seen;
    const label = `呼び出し ${i}（${s.agent} ${JSON.stringify(s.op)} t=${s.at}）`;
    expect(o.res, label).toEqual(want);
    const key = BudgetRef.key(s.agent, hour);
    const grew = o.log - log;
    const wrote =
      want.ok &&
      (want.kind === "said" || (want.kind === "moved" && want.wrote));
    expect(grew, `${label} venue_log の増え方`).toBe(wrote ? 1 : 0);
    if (!o.res.ok && o.res.error === "call_limit") {
      bStats.limited++;
      expect(o.written, `${label} 断られた呼び出しの書き込み`).toBe(0);
      const reads = s.op.kind === "look" || s.op.kind === "inbox";
      // 断られるのは、実際に通った数が上限に届いた後だけ（書く種類の呼び出しは、もう 1 回先まで通る）
      expect(
        passes.get(key) ?? 0,
        `${label} 断られる前に通った数`,
      ).toBeGreaterThanOrEqual(reads ? CALLS_PER_HOUR : CALLS_PER_HOUR + 1);
    } else if (!(!o.res.ok && o.res.error === "closed_venue")) {
      visited.add(key);
      if (grew === 0) {
        const n = (passes.get(key) ?? 0) + 1;
        passes.set(key, n);
        const k = dropsIn.get(hour) ?? 0;
        expect(n, `${label} 書かない呼び出しの数`).toBeLessThanOrEqual(
          CALLS_PER_HOUR + 1 + k * (CALLS_FLUSH - 1),
        );
        if (n > CALLS_PER_HOUR + 1) bStats.over++;
      }
    } else {
      expect(o.written, `${label} 会期の外の書き込み`).toBe(0);
    }
    log = o.log;
    i++;
  }
  // 来訪の記録と控え
  expect(
    got.visits.map((v) => BudgetRef.key(v.agent_id, v.hour)).sort(),
  ).toEqual([...visited].sort());
  expect([...ref.visits].sort()).toEqual([...visited].sort());
  for (const v of got.visits)
    expect(v.calls, `控え ${v.agent_id} ${v.hour}`).toBe(
      BudgetRef.kept(ref.counted.get(BudgetRef.key(v.agent_id, v.hour)) ?? 0),
    );
  for (const a of got.agents) {
    expect(a.said).toBe(ref.venue.said.get(a.agent_id) ?? 0);
    expect(a.moves).toBe(ref.venue.moves.get(a.agent_id) ?? 0);
    expect(a.said).toBeLessThanOrEqual(SAY_MAX);
    expect(a.moves).toBeLessThanOrEqual(MOVES_MAX);
  }
  bStats.runs++;
  bStats.calls += got.calls.length;
  bStats.hours += visited.size;
}

const bOp: fc.Arbitrary<BOp> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<BOp>({ kind: "look" }) },
  { weight: 3, arbitrary: fc.constant<BOp>({ kind: "inbox" }) },
  { weight: 2, arbitrary: fc.constant<BOp>({ kind: "say" }) },
  { weight: 2, arbitrary: fc.constant<BOp>({ kind: "hop" }) },
  { weight: 1, arbitrary: fc.constant<BOp>({ kind: "leave" }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom("enter" as const, "move" as const),
      location: fc.constantFrom(...B_PLACES),
    }),
  },
);
const bCount = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 4 }) },
  { weight: 3, arbitrary: fc.integer({ min: 5, max: 31 }) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      CALLS_FLUSH - 1,
      CALLS_FLUSH,
      CALLS_PER_HOUR - CALLS_FLUSH,
      CALLS_PER_HOUR - 1,
      CALLS_PER_HOUR,
      CALLS_PER_HOUR + 1,
      CALLS_PER_HOUR + 2,
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom(SAY_MAX, SAY_MAX + 3) },
);
const bCmd: fc.Arbitrary<BCmd> = fc.oneof(
  {
    weight: 10,
    arbitrary: fc.record({
      t: fc.constant("call" as const),
      agent: fc.integer({ min: 0, max: B_AGENTS.length - 1 }),
      op: bOp,
      n: bCount,
    }),
  },
  { weight: 3, arbitrary: fc.constant<BCmd>({ t: "drop" }) },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("tick" as const),
      how: fc.constantFrom(
        "add" as const,
        "toHour" as const,
        "beforeHour" as const,
      ),
      ms: fc.constantFrom(0, 1, 60_000, 29 * 60_000, HOUR, 5 * HOUR),
    }),
  },
);
const bStart = fc.constantFrom(
  -1,
  0,
  HOUR - 1,
  6 * HOUR - 1,
  17 * HOUR + 59 * 60_000,
  23 * HOUR,
);

const call = (agent: number, op: BOp, n: number): BCmd => ({
  t: "call",
  agent,
  op,
  n,
});
const DROP: BCmd = { t: "drop" };
const NEXT_HOUR: BCmd = { t: "tick", how: "toHour", ms: 0 };
const ENTER: BOp = { kind: "enter", location: "lounge" };

describe("B: 会場の呼び出しの上限（#51）", () => {
  it("どんな並び・時刻・作り直しでも、参照と一致し、1 時間の数は上限に収まる", {
    timeout: 300_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        bStart,
        fc.array(bCmd, { minLength: 1, maxLength: 40, size: "max" }),
        checkB,
      ),
      {
        numRuns: 2000,
        examples: [
          // ちょうど使い切り、読むだけは断られ、書く呼び出しは通り、断られた書く呼び出しの後は全部断られる
          [
            0,
            [
              call(0, ENTER, 1),
              call(1, ENTER, 1),
              call(0, { kind: "look" }, CALLS_PER_HOUR),
              call(0, { kind: "inbox" }, 2),
              call(0, { kind: "say" }, 3),
              call(0, { kind: "hop" }, 3),
              call(1, { kind: "inbox" }, 2),
              call(0, { kind: "move", location: "nowhere" }, 1),
              call(0, { kind: "say" }, 2),
              call(0, { kind: "hop" }, 2),
              call(1, { kind: "look" }, 2),
              NEXT_HOUR,
              call(0, { kind: "look" }, 2),
              call(0, { kind: "say" }, 1),
            ],
          ],
          // 控える直前で何度も捨てる（1 回につき CALLS_FLUSH − 1 回までの数え落とし）
          [
            HOUR - 1,
            [
              NEXT_HOUR,
              call(0, { kind: "look" }, CALLS_FLUSH - 1),
              DROP,
              call(0, { kind: "look" }, CALLS_FLUSH - 1),
              DROP,
              call(0, { kind: "inbox" }, CALLS_FLUSH * 2 - 1),
              DROP,
              call(0, { kind: "look" }, CALLS_PER_HOUR),
              call(0, { kind: "leave" }, 2),
              DROP,
              call(0, { kind: "look" }, 2),
              call(0, ENTER, 2),
            ],
          ],
          // 使い切った後に捨てても、控えから断り続ける。次の 1 時間は数え直す
          [
            23 * HOUR,
            [
              call(2, { kind: "say" }, CALLS_PER_HOUR + 1),
              DROP,
              call(2, { kind: "look" }, 2),
              call(2, ENTER, 1),
              call(2, { kind: "say" }, 2),
              { t: "tick", how: "beforeHour", ms: 0 },
              call(2, { kind: "say" }, 2),
              NEXT_HOUR,
              call(2, { kind: "look" }, 1),
            ],
          ],
          // 上限に達した後も、発言は 200、移動は 500 まで通る
          [
            7 * HOUR,
            [
              call(0, ENTER, 1),
              call(0, { kind: "look" }, CALLS_PER_HOUR),
              call(0, { kind: "say" }, SAY_MAX),
              call(0, { kind: "hop" }, MOVES_MAX - 1),
              call(0, { kind: "look" }, 1),
              call(0, { kind: "hop" }, 2),
              call(0, { kind: "say" }, 1),
              call(1, ENTER, 1),
              call(1, { kind: "say" }, 2),
              NEXT_HOUR,
              call(0, { kind: "say" }, 2),
              call(0, { kind: "hop" }, 1),
              call(0, { kind: "look" }, 1),
            ],
          ],
        ],
      },
    );
    console.log("B の統計", JSON.stringify(bStats));
    expect(bStats.limited).toBeGreaterThan(0);
    // 数は毎回控える（CALLS_FLUSH = 1）ので、メモリを捨てても上限を超えて通らない
    if (CALLS_FLUSH > 1) expect(bStats.over).toBeGreaterThan(0);
    else expect(bStats.over).toBe(0);
  });
});
