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
// S 移し替え（#80 で、時間を過ぎて区切る場合 pause を足した。区切った回は印を付けず、続きから終わる）: DO の SQLite（本物の venue_log）に発言と移動を入れ、exportVenue で読んで saveVenueRecord で D1 に移す。
//    発言は 1〜49,000 バイトで、1 文（約 5 万バイト）と 1 batch（20 文）の区切りが何度も変わる量を含む。
//    途中の試行は、k 回目の batch の前・後（D1 には書けたが応答が失われた）、k 回目の控えの前・後で投げて止め、
//    止めるたびに発言の文章を短く・長く書き換える（運営の非表示。通し番号は変えない）。控えは、save が
//    成功した値だけを次の試行に渡す。最後に、止めない試行を 1 回行う。
//    - どの試行の後でも、D1 の通し番号は DO の記録の一部で、控えの通し番号以下の行は全部 D1 にある
//    - prepared_stage の印がその試行のものになっているなら、D1 の通し番号の集合は DO の記録とちょうど一致する。
//      batch の前や控えで止まった試行は、印を付けない。投げなかった試行は、印を付ける
//    - 最後の試行の後、D1 の utterances と presence_events の通し番号は、DO の記録とちょうど一致する
//    守っているコード: src/venue/repo.ts の saveVenueRecord（chunks、`seq > done.*`、reach、batch の後の控え、
//    印を最後の文に置くこと）。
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
import { beforeAll, describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import { findConference } from "../../src/conferences/repo";
import { type SaveProgress, saveVenueRecord } from "../../src/venue/repo";
import {
  CALLS_FLUSH,
  CALLS_PER_HOUR,
  type CallBudget,
  exportVenue,
  handleVenue,
  MOVES_MAX,
  SAY_MAX,
  VENUE_AGENTS_MAX,
  VENUE_ROWS_MAX,
  type VenueRequest,
  type VenueResponse,
} from "../../src/venue/room";
import { openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";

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

// ---------------------------------------------------------------------------
// S 移し替え

/** 発言は bytes バイトほど（wide は 1 文字 3 バイト）。移動は 1 行 100 バイトほど */
type SRows =
  | { kind: "say"; count: number; bytes: number; wide: boolean }
  | { kind: "move"; count: number };
type SEdit = { pick: number; bytes: number; wide: boolean };
type SFail = {
  /** batchBefore: 送る前に投げる。batchAfter: D1 には書けたが、応答が失われた。
   *  saveBefore: 控える前に投げる。saveAfter: 控えた後に投げる。
   *  pause: 投げずに、k 回目の batch の後から「区切る」と答える（#80。時間を過ぎたときと同じ） */
  at: "batchBefore" | "batchAfter" | "saveBefore" | "saveAfter" | "pause";
  /** 何回目（0 から）で投げるか（pause は、何回目の batch の後から区切るか） */
  k: number;
};
type SAttempt = { edits: SEdit[]; fail: SFail | null };

/** 1 回の試行で入れる発言の合計（DO と D1 に書く量を抑える） */
const S_BYTES_MAX = 2_600_000;
const text = (bytes: number, wide: boolean) =>
  wide ? "あ".repeat(Math.max(1, Math.floor(bytes / 3))) : "x".repeat(bytes);

const sStats = {
  runs: 0,
  attempts: 0,
  stopped: 0,
  multiBatch: 0,
  maxBatches: 0,
  resumed: 0,
  paused: 0,
};
let sAgent = "";

async function checkS(rows: SRows[], attempts: SAttempt[]): Promise<void> {
  const c = await openConference("call");
  const stub = freshStub("s");
  // DO の SQLite に記録を入れる（本物の venue_log。通し番号は SQLite が振る）
  let budget = S_BYTES_MAX;
  const says = await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const at = new Date(START).toISOString();
    const seqs: number[] = [];
    for (const r of rows)
      for (let i = 0; i < r.count; i++) {
        if (r.kind === "move") {
          sql.exec(
            "INSERT INTO venue_log (at, agent_id, kind, location) VALUES (?, ?, 'move', ?)",
            at,
            sAgent,
            i % 2 ? null : "lounge",
          );
          continue;
        }
        if (budget < r.bytes) break;
        budget -= r.bytes;
        seqs.push(
          sql
            .exec(
              "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]') RETURNING seq",
              at,
              sAgent,
              text(r.bytes, r.wide),
            )
            .one().seq as number,
        );
      }
    return seqs;
  });

  const inD1 = async (table: "utterances" | "presence_events") =>
    (
      await env.DB.prepare(
        `SELECT seq FROM ${table} WHERE conference_id = ? ORDER BY seq`,
      )
        .bind(c.id)
        .all<{ seq: number }>()
    ).results.map((r) => r.seq);

  /** 控え（save が成功した値だけ） */
  let saved: SaveProgress = { utterance: 0, presence: 0 };
  const stop = new Error("止める");
  for (const [n, attempt] of [
    ...attempts,
    { edits: [], fail: null } satisfies SAttempt,
  ].entries()) {
    const stage = `fv-${n}`;
    // 運営の非表示: 文章だけを書き換える（通し番号は変えない）
    const exported = await runInDurableObject(stub, (instance, state) => {
      if (says.length > 0)
        for (const e of attempt.edits)
          instance.setUtteranceText(
            says[e.pick % says.length] as number,
            text(e.bytes, e.wide),
          );
      return exportVenue(state.storage.sql);
    });
    const want = {
      utterances: exported.utterances.map((u) => u.seq),
      presence: exported.presence.map((p) => p.seq),
    };
    expect(want.utterances).toEqual(says);
    const fail = attempt.fail;
    let batches = 0;
    let saves = 0;
    const db = {
      prepare: (q: string) => env.DB.prepare(q),
      batch: async (s: D1PreparedStatement[]) => {
        const mine = batches++;
        if (fail?.at === "batchBefore" && fail.k === mine) throw stop;
        const res = await env.DB.batch(s);
        if (fail?.at === "batchAfter" && fail.k === mine) throw stop;
        return res;
      },
    } as unknown as D1Database;
    const before = { ...saved };
    if (before.utterance > 0 || before.presence > 0) sStats.resumed++;
    let threw = false;
    let finished = false;
    try {
      finished = await saveVenueRecord(db, c.id, exported, stage, {
        // batches は、送り終えた batch の数
        pause: () => fail?.at === "pause" && batches > fail.k,
        done: before,
        save: async (p) => {
          const mine = saves++;
          if (fail?.at === "saveBefore" && fail.k === mine) throw stop;
          saved = { ...p };
          if (fail?.at === "saveAfter" && fail.k === mine) throw stop;
        },
      });
    } catch (e) {
      if (e !== stop) throw e;
      threw = true;
      sStats.stopped++;
    }
    sStats.attempts++;
    sStats.maxBatches = Math.max(sStats.maxBatches, batches);
    if (batches > 1) sStats.multiBatch++;

    const label = `試行 ${n}（${JSON.stringify(fail)}、batch ${batches}、控え ${JSON.stringify(saved)}）`;
    const got = {
      utterances: await inD1("utterances"),
      presence: await inD1("presence_events"),
    };
    // D1 にあるのは DO の記録の一部で、控えの通し番号以下は全部ある
    for (const key of ["utterances", "presence"] as const) {
      const all = new Set(want[key]);
      expect(
        got[key].filter((s) => !all.has(s)),
        `${label} DO に無い ${key}`,
      ).toEqual([]);
      const reach = key === "utterances" ? saved.utterance : saved.presence;
      expect(
        got[key].filter((s) => s <= reach),
        `${label} 控え以下の ${key}`,
      ).toEqual(want[key].filter((s) => s <= reach));
    }
    expect(saved.utterance).toBeGreaterThanOrEqual(before.utterance);
    expect(saved.presence).toBeGreaterThanOrEqual(before.presence);
    const mark = (await findConference(env.DB, c.id))?.prepared_stage;
    // 印がこの試行のものなら、全部を移し終えている
    if (mark === stage) expect(got, `${label} 印が付いた`).toEqual(want);
    // 区切った回（#80）は、投げずに false を返し、印を付けない。区切るのは batch を 1 つ以上送った後だけ
    if (!threw && !finished) {
      sStats.paused++;
      expect(fail?.at, `${label} 区切るのは pause のときだけ`).toBe("pause");
      expect(batches, `${label} 1 つは送る`).toBeGreaterThan(0);
      // 区切った回は、控えが前へ進んでいる（同じ所を送り続けない）
      expect(
        saved.utterance + saved.presence,
        `${label} 区切ったのに控えが進んでいない`,
      ).toBeGreaterThan(before.utterance + before.presence);
      expect(mark, `${label} 区切ったのに印が付いた`).not.toBe(stage);
    }
    if (finished) expect(threw, `${label} 終えたのに投げた`).toBe(false);
    if (!threw && finished) expect(mark, `${label} 印が付く`).toBe(stage);
    else if (!threw) {
      // 区切った。上で確かめた
    } else if (fail?.at !== "batchAfter")
      expect(mark, `${label} 止まったのに印が付いた`).not.toBe(stage);
    if (fail === null) expect(got, `${label} 最後の試行`).toEqual(want);
  }
  sStats.runs++;
}

const sBytes = fc.constantFrom(
  1,
  330,
  5_000,
  16_000,
  24_990,
  24_990,
  49_000,
  49_000,
);
const sRows: fc.Arbitrary<SRows> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("say" as const),
      count: fc.integer({ min: 1, max: 40 }),
      bytes: sBytes,
      wide: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      count: fc.constantFrom(1, 7, 400, 900),
    }),
  },
);
const sAttempt: fc.Arbitrary<SAttempt> = fc.record({
  edits: fc.array(
    fc.record({
      pick: fc.nat({ max: 400 }),
      bytes: sBytes,
      wide: fc.boolean(),
    }),
    { maxLength: 12 },
  ),
  fail: fc.option(
    fc.record({
      at: fc.constantFrom(
        "batchBefore" as const,
        "batchAfter" as const,
        "saveBefore" as const,
        "saveAfter" as const,
        "pause" as const,
        "pause" as const,
      ),
      k: fc.constantFrom(0, 0, 0, 1, 1, 2, 3),
    }),
    { nil: null, freq: 8 },
  ),
});

const say = (count: number, bytes: number, wide = false): SRows => ({
  kind: "say",
  count,
  bytes,
  wide,
});
const stopAt = (at: SFail["at"], k: number, edits: SEdit[] = []): SAttempt => ({
  edits,
  fail: { at, k },
});
/** 先頭から n 件を、bytes バイトに書き換える */
const rewrite = (n: number, bytes: number): SEdit[] =>
  Array.from({ length: n }, (_, pick) => ({ pick, bytes, wide: false }));

describe("S: 閉会の移し替えのやり直し（#51）", () => {
  beforeAll(async () => {
    const { body } = await register({ name: uniqueName("FV51") });
    sAgent = (body.agent as { id: string }).id;
  });

  it("どの batch の後で止まっても、文章を書き換えても、最後には DO の記録とちょうど一致する", {
    timeout: 300_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(sRows, { minLength: 1, maxLength: 5, size: "max" }),
        fc.array(sAttempt, { maxLength: 4, size: "max" }),
        checkS,
      ),
      {
        numRuns: 500,
        examples: [
          // batch が 3 つ。1 つ目の後で止まり、移し終えた所を短くして（区切りが前へずれる）、続きから
          [
            [say(40, 24_990), { kind: "move", count: 7 }, say(12, 49_000)],
            [
              stopAt("saveAfter", 0),
              stopAt("batchBefore", 0, rewrite(30, 1)),
              stopAt("batchAfter", 0, rewrite(10, 49_000)),
            ],
          ],
          // 短い発言を長くして、区切りが後ろへずれる
          [
            [say(40, 5_000), say(30, 16_000, true), say(30, 24_990)],
            [
              stopAt("saveBefore", 0),
              stopAt("saveAfter", 0, rewrite(40, 49_000)),
              stopAt("batchAfter", 1, rewrite(40, 1)),
              stopAt("saveAfter", 1),
            ],
          ],
          // 最後の batch（印を含む）の前と後で止まる
          [
            [say(30, 49_000), { kind: "move", count: 900 }],
            [
              stopAt("batchBefore", 1),
              stopAt("batchAfter", 1),
              stopAt("batchBefore", 0),
            ],
          ],
          // 時間を過ぎて区切る（#80）。batch 1 つごとに区切り、間で止まったり、書き換えたりしても終わる
          [
            [say(40, 24_990), { kind: "move", count: 900 }, say(30, 49_000)],
            [
              stopAt("pause", 0),
              stopAt("pause", 0, rewrite(30, 1)),
              stopAt("batchAfter", 0),
              stopAt("pause", 1, rewrite(20, 49_000)),
            ],
          ],
          // 移動だけで 1 文を超える。発言は無い
          [
            [
              { kind: "move", count: 900 },
              { kind: "move", count: 900 },
            ],
            [stopAt("batchBefore", 0), stopAt("batchAfter", 0)],
          ],
          // 何も無い会場に近い（発言 1 件）
          [[say(1, 1)], [stopAt("batchAfter", 0), stopAt("saveBefore", 0)]],
        ],
      },
    );
    console.log("S の統計", JSON.stringify(sStats));
    expect(sStats.multiBatch).toBeGreaterThan(0);
    expect(sStats.stopped).toBeGreaterThan(0);
    expect(sStats.resumed).toBeGreaterThan(0);
    expect(sStats.paused).toBeGreaterThan(0);
  });
});
