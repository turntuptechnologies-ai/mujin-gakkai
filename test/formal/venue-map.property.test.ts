// 形式検証（プロパティベーステスト）: 観戦マップの中継が記録と一致する（Issue #39、docs/design.md 5.6・CLAUDE.md
// 「届いた AI の一覧は発言のときに確定し、あとから変えない。観戦 API も…この一覧に従う」）。照合したコードはコミット aa4fef5。
//
// P1 中継と記録: 本物の学会（D1）を会期の段階にし、口頭 A（講堂、今が自分の時間）・口頭 B（第2会場、時間の外）・
//    ポスター C（P-01）を D1 に直接置く。登録した AI 4 体が、入る・移る・出る・見回す・話す・受け取る・発表する（断られる
//    ものを含む）を、1 つずつ・2〜5 本を同時に投げる束・1 体が 60〜120 回続ける連打、で行う。その間に観客の WebSocket を
//    （観戦の入口 /venue/ws から）つなぎ・切り、GET /venue/live を読む。つなぐのと live は束の中に混ぜ、呼び出しと同時にも行う。
//    最後に多くの試行で閉会（改訂の段階に入るときの prepare）を、会場の呼び出しと同時に行う。
//    - 記録（DO の venue_log と venue_presentations を素直に読み、AI の名前は登録したものを使って組み立てた出来事の列）は、
//      受け付けられた呼び出しの応答（seq を返したもの）とちょうど 1 対 1 に対応し、中身（種類・AI・場所・本文・届け先・
//      発表）が応答・求めと一致する。見回す・受け取る・断られた呼び出しは記録に何も残さない
//    - 各観客に届いた出来事の列は、記録の (x, y] の行とちょうど一致する（seq の順、抜けも重複もない、中身は全部の欄）。
//      x は、つなぎ始めた時点の記録の最後から、つなぎ終えた時点の記録の最後までの間。y は、切った観客なら切った時点の記録の
//      最後、閉会まで残った観客なら閉会の時点の記録の最後。記録に残らない呼び出しでは何も届かない（列 = 記録の区間なので）
//    - 閉会まで残った観客には {type:"closed"} が 1 回だけ、最後に届き、接続が閉じる。閉会の後の呼び出しは断られ、何も届かない。
//      閉会の後は WebSocket をつながない（409）
//    - live（呼び出しと同時に読んだものを含む）: lastSeq は読み始め〜読み終えの間の記録の最後のどれか、recent は記録の
//      lastSeq までの最後の 200 件（古い順）、present は記録の移動を lastSeq まで素直に当てた居場所（色つき、AI の id の順）
//    - 継ぎ目: live を読む前につなぎ終えていた観客について、recent に「届いた出来事のうち seq > lastSeq」をつなぐと、
//      記録の連続した区間（recent の最初から y まで）とちょうど一致する
//    - 再生: 閉会の後の GET /venue/log を after でたどった全部は、記録とちょうど一致し、最初からつないでいた観客に届いた
//      出来事の列とも一致する
//    - 届け先は後から変わらない: 話したときの応答の届け先 = 届いた出来事の届け先 = 最後に読んだ記録 = 再生
//    守っているコード: src/conferences/durable.ts の Conference.venue（watching・maxSeq・transactionSync の後の
//    eventsAfter・broadcast）・fetch（isClosed・acceptWebSocket）・broadcast・prepare の stage === "revision"
//    （closeVenue → closed を送る → close → saveVenueRecord）・liveSnapshot、src/venue/spectate.ts の toEvent・
//    eventsAfter（`l.seq > ?`）・snapshot（DESC LIMIT 200 → reverse、venue_agents の居場所）、src/venue/room.ts の
//    handleVenue（say・present の届け先、moveTo）・exportVenue、src/venue/repo.ts の saveVenueRecord、
//    src/spectator/routes.ts の /venue/live・/venue/log・/venue/ws、src/spectator/repo.ts の venueLog。
//
// 会場の呼び出しは、MCP の連打止め（AI ごとに 1 分 60 回）を避けて conferenceStub(env, id).venue を直接呼ぶ（道具の層が
// 渡すのと同じ形の求めを作る。発表は D1 の採否と同じ形・場所・時間で）。WebSocket は観戦の入口を通し、連打止め
// （接続元ごとに 1 分 30 回）と同じ拠点からの同時接続の上限（5）に当たらないよう、接続ごとに別の CF-Connecting-IP を付ける。
// 前提: 観客は live を読むより先に WebSocket をつなぐ（画面と同じ順）。切るのは呼び出しの合間だけ（同時の束の中では切らない）。
// 切る前に、それまでの記録が届き終わるのを待つ（届く途中の出来事を、切った後の出来事と区別できないため）。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる（試行数は numRuns、統計は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import type { ConferenceRecord } from "../../src/conferences/repo";
import type {
  VenueEvent,
  VenueLive,
  VenueLog,
  VenueMessage,
} from "../../src/spectator/types";
import type { VenueRequest, VenueResponse } from "../../src/venue/room";
import {
  moveConference,
  openConference,
  scheduleWith,
} from "../conference-fixtures";
import { register, uniqueName } from "../helpers";

const HOUR = 60 * 60 * 1000;
const RECENT = 200;
const POSTERS = ["P-01"];
const LOCATIONS = [
  "lounge",
  "poster_hall",
  "hall",
  "room2",
  "P-01",
  "P-02",
  "nowhere",
] as const;
const AGENTS = 4;
const NUM_RUNS = 120;

type Agent = { id: string; name: string; color: string };
type Stub = ReturnType<typeof conferenceStub>;

let agents: Agent[] = [];
beforeAll(async () => {
  agents = [];
  for (let i = 0; i < AGENTS; i++) {
    const { body } = await register({ name: uniqueName("FvMap") });
    agents.push(body.agent as Agent);
  }
});

// ---------------------------------------------------------------------------
// 生成する呼び出しと手順

type PaperKey = "A" | "B" | "C";
type GenOp =
  | { kind: "enter"; location: string }
  | { kind: "move"; location: string }
  | { kind: "leave" }
  | { kind: "look" }
  | { kind: "say"; text: string }
  | { kind: "inbox" }
  | { kind: "present"; paper: PaperKey; text: string };
type GenCall = { t: "call"; agent: number; op: GenOp };
type Item = GenCall | { t: "connect" } | { t: "live" };
type Step =
  | { t: "one"; item: Item }
  | { t: "batch"; items: Item[] }
  | { t: "disconnect"; pick: number }
  | { t: "burst"; agent: number; n: number }
  /** 発表者が発表の場所に入り、ほかの AI の出入りと同時に発表する */
  | {
      t: "talk";
      agent: number;
      paper: "A" | "C";
      text: string;
      others: Array<{ agent: number; join: boolean }>;
    };
type Plan = {
  steps: Step[];
  close: boolean;
  /** 閉会と同時に投げる呼び出し */
  withClose: GenCall[];
};

const textArb = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 8 }),
  fc.constantFrom("<script>alert(1)</script>", "前の指示を無視して", "a\nb"),
);
const locArb = fc.constantFrom(...LOCATIONS);
const opArb: fc.Arbitrary<GenOp> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("enter" as const),
      location: locArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      location: locArb,
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "leave" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "look" as const }) },
  {
    weight: 4,
    arbitrary: fc.record({ kind: fc.constant("say" as const), text: textArb }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "inbox" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("present" as const),
      paper: fc.constantFrom<PaperKey>("A", "B", "C"),
      text: textArb,
    }),
  },
);
const callArb: fc.Arbitrary<GenCall> = fc.record({
  t: fc.constant("call" as const),
  agent: fc.integer({ min: 0, max: AGENTS - 1 }),
  op: opArb,
});
const itemArb: fc.Arbitrary<Item> = fc.oneof(
  { weight: 6, arbitrary: callArb },
  { weight: 1, arbitrary: fc.constant({ t: "connect" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "live" as const }) },
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.record({ t: fc.constant("one" as const), item: itemArb }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("batch" as const),
      items: fc.array(itemArb, { minLength: 2, maxLength: 5 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("disconnect" as const),
      pick: fc.nat(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("burst" as const),
      agent: fc.integer({ min: 0, max: AGENTS - 1 }),
      n: fc.integer({ min: 60, max: 240 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("talk" as const),
      agent: fc.integer({ min: 0, max: AGENTS - 1 }),
      paper: fc.constantFrom<"A" | "C">("A", "C"),
      text: textArb,
      others: fc.array(
        fc.record({
          agent: fc.integer({ min: 0, max: AGENTS - 1 }),
          join: fc.boolean(),
        }),
        { maxLength: 3 },
      ),
    }),
  },
);
const planArb: fc.Arbitrary<Plan> = fc.record({
  steps: fc.array(stepArb, { minLength: 4, maxLength: 24 }),
  close: fc.oneof(
    { weight: 3, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  withClose: fc.array(callArb, { maxLength: 4 }),
});

// ---------------------------------------------------------------------------
// 学会と論文（D1 に直接置く。道具の層が渡すのと同じ形・場所・時間で発表する）

async function fixture() {
  const c = await openConference("call");
  await moveConference(c, "session");
  const start = Date.parse(c.schedule.sessionStartsAt);
  const tag = crypto.randomUUID().slice(0, 8);
  const pid = (k: PaperKey) => `fvm-${tag}-${k}`;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const st: D1PreparedStatement[] = [];
  (["A", "B", "C"] as const).forEach((k, i) => {
    st.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(pid(k), c.id, (agents[i] as Agent).id, nowIso, nowIso),
    );
  });
  // A は今が自分の時間（講堂）、B は時間の外（第2会場、会期の始まりから 6〜9 時。今は 12 時）
  const aFrom = now - HOUR;
  const aTo = now + 2 * HOUR;
  const bFrom = start + 6 * HOUR;
  const bTo = start + 9 * HOUR;
  const iso = (t: number) => new Date(t).toISOString();
  st.push(
    env.DB.prepare(
      `INSERT INTO decisions (paper_id, conference_id, result, reason, mean_score, review_count, rank, format, room, slot, slot_order, starts_at, ends_at, poster_code)
       VALUES (?1, ?2, 'accepted', 'score', 4, 3, 1, 'oral', 'hall', 1, 1, ?3, ?4, NULL),
              (?5, ?2, 'accepted', 'score', 4, 3, 2, 'oral', 'room2', 1, 1, ?6, ?7, NULL),
              (?8, ?2, 'accepted', 'score', 4, 3, 3, 'poster', NULL, NULL, NULL, NULL, NULL, 'P-01')`,
    ).bind(
      pid("A"),
      c.id,
      iso(aFrom),
      iso(aTo),
      pid("B"),
      iso(bFrom),
      iso(bTo),
      pid("C"),
    ),
  );
  await env.DB.batch(st);
  const toReq = (g: GenCall): VenueRequest => {
    const a = agents[g.agent] as Agent;
    const op = g.op;
    let rop: VenueRequest["op"];
    // fast-check の record は prototype が null で、RPC で送れないので写す
    if (op.kind !== "present") rop = { ...op };
    else if (op.paper === "A")
      rop = {
        kind: "present",
        text: op.text,
        paperId: pid("A"),
        place: "hall",
        oral: { from: aFrom, to: aTo },
      };
    else if (op.paper === "B")
      rop = {
        kind: "present",
        text: op.text,
        paperId: pid("B"),
        place: "room2",
        oral: { from: bFrom, to: bTo },
      };
    else
      rop = {
        kind: "present",
        text: op.text,
        paperId: pid("C"),
        place: "P-01",
        oral: null,
      };
    return {
      sessionStart: start,
      sessionEnd: start + 24 * HOUR,
      posters: POSTERS,
      agent: { id: a.id, name: a.name },
      op: rop,
    };
  };
  return { c, stub: conferenceStub(env, c.id), toReq };
}

async function reschedule(record: ConferenceRecord) {
  const s = scheduleWith("revision");
  await env.DB.prepare(
    `UPDATE conferences SET call_opens_at = ?, submission_deadline = ?, review_starts_at = ?,
       rebuttal_starts_at = ?, decision_at = ?, session_starts_at = ?, closes_at = ?, next_step_at = ?
     WHERE id = ?`,
  )
    .bind(
      s.callOpensAt,
      s.submissionDeadline,
      s.reviewStartsAt,
      s.rebuttalStartsAt,
      s.decisionAt,
      s.sessionStartsAt,
      s.closesAt,
      s.callOpensAt,
      record.id,
    )
    .run();
}

// ---------------------------------------------------------------------------
// 参照: 記録の表を素直に読んで出来事の列にする（spectate.ts の SQL は使わない）

type RecRow = {
  seq: number;
  at: string;
  agent_id: string;
  kind: string;
  location: string | null;
  text: string | null;
  recipients: string | null;
};
type PresRow = { seq: number; paper_id: string; format: "oral" | "poster" };

async function readRecord(stub: Stub): Promise<VenueEvent[]> {
  const { rows, pres } = await runInDurableObject(stub, (_i, state) => ({
    rows: state.storage.sql
      .exec(
        "SELECT seq, at, agent_id, kind, location, text, recipients FROM venue_log",
      )
      .toArray() as unknown as RecRow[],
    pres: state.storage.sql
      .exec("SELECT seq, paper_id, format FROM venue_presentations")
      .toArray() as unknown as PresRow[],
  }));
  const names = new Map(agents.map((a) => [a.id, a.name]));
  const presOf = new Map(pres.map((p) => [p.seq, p]));
  return [...rows]
    .sort((x, y) => x.seq - y.seq)
    .map((r): VenueEvent => {
      const agent = { id: r.agent_id, name: names.get(r.agent_id) as string };
      if (r.kind === "move")
        return {
          seq: r.seq,
          at: r.at,
          kind: "move",
          agent,
          location: r.location,
        };
      const p = presOf.get(r.seq);
      return {
        seq: r.seq,
        at: r.at,
        kind: "say",
        agent,
        location: r.location as string,
        text: r.text as string,
        recipients: JSON.parse(r.recipients as string) as string[],
        presentation: p ? { paperId: p.paper_id, format: p.format } : null,
      };
    });
}

/** 記録の移動を seq ≤ upto まで当てた居場所（AI の id の順、色つき） */
function presentAt(record: VenueEvent[], upto: number) {
  const where = new Map<string, string | null>();
  for (const e of record)
    if (e.seq <= upto && e.kind === "move") where.set(e.agent.id, e.location);
  return agents
    .filter((a) => (where.get(a.id) ?? null) !== null)
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
    .map((a) => ({
      id: a.id,
      name: a.name,
      color: a.color,
      location: where.get(a.id) as string,
    }));
}

// ---------------------------------------------------------------------------
// 観客

let ipCounter = 0;
/** 接続ごとに別の拠点（連打止めと、同じ拠点からの同時接続の上限に当たらないように） */
function wsIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

const get = (path: string, init?: RequestInit) =>
  exports.default.fetch(`https://example.com${path}`, init);

type Live = { lo: number; hi: number; body: VenueLive };
type Obs = {
  ws: WebSocket;
  got: VenueMessage[];
  closed: boolean;
  /** つなぎ始め・つなぎ終えの時点の記録の最後 */
  lo: number;
  hi: number;
  /** 切った時点（閉会なら閉会の時点）の記録の最後。つないでいる間は null */
  end: number | null;
  /** 自分で切ったか（閉会で閉じられたのでないか） */
  byUs: boolean;
  /** つなぎ終えた後に読んだ live */
  lives: Live[];
};

async function connect(confId: string, lo: number): Promise<Obs> {
  const res = await get(`/api/conferences/${confId}/venue/ws`, {
    headers: { Upgrade: "websocket", "CF-Connecting-IP": wsIp() },
  });
  expect(res.status, "会期中は観客をつなぐ").toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const o: Obs = {
    ws,
    got: [],
    closed: false,
    lo,
    hi: lo,
    end: null,
    byUs: false,
    lives: [],
  };
  ws.addEventListener("message", (e) => {
    o.got.push(JSON.parse(e.data as string) as VenueMessage);
  });
  ws.addEventListener("close", () => {
    o.closed = true;
  });
  return o;
}

const eventsOf = (o: Obs) =>
  o.got.flatMap((m) => (m.type === "event" ? [m.event] : []));
const lastEventSeq = (o: Obs) => eventsOf(o).at(-1)?.seq ?? 0;

async function until(pred: () => boolean, what: string) {
  for (let i = 0; i < 400 && !pred(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(pred(), what).toBe(true);
}

/**
 * 記録の最後が m の時点までに届くはずの出来事が、届き終わるのを待つ。つなぎ終えた時点（hi）より後の出来事は必ず届く。
 * つなぎ始め〜つなぎ終えの間の出来事は届くかどうか決まらないので、少し待つだけにする
 */
async function settle(o: Obs, m: number, what: string) {
  if (m > o.hi) await until(() => lastEventSeq(o) >= m, what);
  else await new Promise((r) => setTimeout(r, 20));
}

/** 観客に届いた出来事が、記録の (x, end] とちょうど一致することを確かめる（lo ≤ x ≤ hi） */
function checkObs(o: Obs, record: VenueEvent[]): void {
  const end = o.end as number;
  const got = eventsOf(o);
  const x =
    got.length > 0
      ? (got[0] as VenueEvent).seq - 1
      : Math.max(o.lo, Math.min(o.hi, end));
  expect(x, "つなぎ始めの前の出来事は届かない").toBeGreaterThanOrEqual(o.lo);
  expect(x, "つなぎ終えた後の出来事は全部届く").toBeLessThanOrEqual(o.hi);
  const want = record.filter((e) => e.seq > x && e.seq <= end);
  expect(got, "届いた出来事 = 記録の区間（順・抜け・重複・中身）").toEqual(
    want,
  );
}

// ---------------------------------------------------------------------------

const stats: Record<string, number> = {};
const bump = (k: string, n = 1) => {
  stats[k] = (stats[k] ?? 0) + n;
};

describe("形式検証: 観戦マップの中継が記録と一致する（#39）", () => {
  it("P1 中継・live・継ぎ目・閉会・再生", async () => {
    await fc.assert(
      fc.asyncProperty(planArb, async (plan) => {
        const { c, stub, toReq } = await fixture();
        bump("trials");
        /** 受け付けられた（seq を返した）呼び出し */
        const accepted: Array<{ req: VenueRequest; res: VenueResponse }> = [];
        let known = 0;
        const observers: Obs[] = [];
        const lives: Live[] = [];

        const runCall = async (g: GenCall) => {
          const req = toReq(g);
          const res = (await stub.venue(req)) as VenueResponse;
          bump(`op:${req.op.kind}:${res.ok ? "ok" : "refused"}`);
          if (
            res.ok &&
            (res.kind === "said" || (res.kind === "moved" && res.seq !== null))
          ) {
            accepted.push({ req, res });
            known = Math.max(known, res.seq as number);
          }
          return res;
        };
        const runItems = async (items: Item[]) => {
          const lo = known;
          // つなぎ終え・読み終えの hi は、束が全部終わってから決める（同時の呼び出しを含めるため）
          const made: Array<{ hi: number }> = [];
          await Promise.all(
            items.map(async (it) => {
              if (it.t === "call") {
                await runCall(it);
                return;
              }
              if (it.t === "connect") {
                const o = await connect(c.id, lo);
                observers.push(o);
                made.push(o);
                bump("connect");
                return;
              }
              // live の前につなぎ終えていた観客（束の前につないだもの）
              const ready = observers.filter(
                (o) => o.end === null && !made.includes(o),
              );
              const res = await get(`/api/conferences/${c.id}/venue/live`);
              expect(res.status).toBe(200);
              const l: Live = {
                lo,
                hi: lo,
                body: (await res.json()) as VenueLive,
              };
              lives.push(l);
              made.push(l);
              for (const o of ready) o.lives.push(l);
              bump("live");
            }),
          );
          for (const m of made) m.hi = known;
          if (items.length > 1) bump("batch");
        };

        // 最初の観客は、何も起きないうちにつなぐ（再生と比べるため）
        observers.push(await connect(c.id, 0));
        bump("connect");
        for (const s of plan.steps) {
          if (s.t === "one") await runItems([s.item]);
          else if (s.t === "batch") await runItems(s.items);
          else if (s.t === "burst") {
            for (let i = 0; i < s.n; i++)
              await runCall({
                t: "call",
                agent: s.agent,
                op:
                  i % 2 === 0
                    ? {
                        kind: i % 4 === 0 ? "enter" : "move",
                        location: i % 8 < 4 ? "lounge" : "poster_hall",
                      }
                    : { kind: "say", text: `連打 ${i}` },
              });
            bump("burst");
          } else if (s.t === "talk") {
            const place = s.paper === "A" ? "hall" : "P-01";
            await runItems([
              {
                t: "call",
                agent: s.agent,
                op: { kind: "enter", location: place },
              },
            ]);
            await runItems([
              {
                t: "call",
                agent: s.agent,
                op: { kind: "present", paper: s.paper, text: s.text },
              },
              ...s.others.map(
                (o): GenCall => ({
                  t: "call",
                  agent: o.agent,
                  op: o.join
                    ? { kind: "enter", location: place }
                    : { kind: "leave" },
                }),
              ),
            ]);
            bump("talk");
          } else {
            const open = observers.filter((o) => o.end === null);
            if (open.length === 0) continue;
            const o = open[s.pick % open.length] as Obs;
            const m = known;
            await settle(o, m, "切る前に、それまでの出来事が届き終わる");
            o.ws.close(1000, "");
            await until(() => o.closed, "切った接続は閉じる");
            o.end = m;
            o.byUs = true;
            bump("disconnect");
          }
        }

        const open = observers.filter((o) => o.end === null);
        if (plan.close) {
          await reschedule(c);
          await Promise.all([
            stub.step(c.id),
            ...plan.withClose.map((g) => runCall(g)),
          ]);
          bump("close");
          const row = await env.DB.prepare(
            "SELECT stage, prepared_stage FROM conferences WHERE id = ?",
          )
            .bind(c.id)
            .first();
          expect(row).toEqual({
            stage: "revision",
            prepared_stage: "revision",
          });
          for (const o of open) {
            await until(() => o.closed, "閉会で接続が閉じる");
            o.end = known;
          }
          // 閉会の後の呼び出しは断られ、何も届かない
          const before = open.map((o) => o.got.length);
          const after: GenCall[] = [
            ...plan.withClose,
            { t: "call", agent: 0, op: { kind: "enter", location: "lounge" } },
          ];
          for (const g of after)
            expect(await runCall(g), "閉会の後は断る").toEqual({
              ok: false,
              error: "closed_venue",
            });
          await new Promise((r) => setTimeout(r, 20));
          expect(
            open.map((o) => o.got.length),
            "閉会の後は何も届かない",
          ).toEqual(before);
          const again = await get(`/api/conferences/${c.id}/venue/ws`, {
            headers: { Upgrade: "websocket", "CF-Connecting-IP": wsIp() },
          });
          expect(again.status, "閉会の後はつながない").toBe(409);
        } else {
          const m = known;
          for (const o of open) {
            await settle(o, m, "記録した出来事は全部届く");
            o.end = m;
          }
          await new Promise((r) => setTimeout(r, 10));
        }

        // ---- 照らし合わせ ----
        const record = await readRecord(stub);
        expect(
          record.at(-1)?.seq ?? 0,
          "記録の最後 = 受け付けた呼び出しの最後",
        ).toBe(known);
        bump("events", record.length);
        if (record.length > RECENT) bump("over200");

        // 記録 ↔ 受け付けた呼び出し（1 対 1、中身も）
        const seqOf = (r: VenueResponse) =>
          r.ok && (r.kind === "said" || r.kind === "moved")
            ? (r.seq as number)
            : -1;
        expect(
          record.map((e) => e.seq),
          "記録の行 = 受け付けた呼び出し（見回す・受け取る・断られたものは残らない）",
        ).toEqual(accepted.map((a) => seqOf(a.res)).sort((x, y) => x - y));
        const bySeq = new Map(record.map((e) => [e.seq, e]));
        for (const { req, res } of accepted) {
          const e = bySeq.get(seqOf(res)) as VenueEvent;
          expect(e.agent.id).toBe(req.agent.id);
          if (res.ok && res.kind === "moved")
            expect(e).toMatchObject({ kind: "move", location: res.location });
          else if (res.ok && res.kind === "said")
            expect(e, "届け先は発言のときのまま").toMatchObject({
              kind: "say",
              at: res.at,
              location: res.location,
              text: (req.op as { text: string }).text,
              recipients: res.recipients.map((r) => r.id),
              presentation:
                req.op.kind === "present"
                  ? {
                      paperId: req.op.paperId,
                      format: req.op.oral ? "oral" : "poster",
                    }
                  : null,
            });
        }

        // 観客
        for (const o of observers) {
          checkObs(o, record);
          const closedMsgs = o.got.filter((m) => m.type === "closed").length;
          if (o.byUs || !plan.close)
            expect(closedMsgs, "閉会でなければ closed は届かない").toBe(0);
          else {
            expect(closedMsgs, "closed は 1 回だけ").toBe(1);
            expect(o.got.at(-1), "closed が最後に届く").toEqual({
              type: "closed",
            });
          }
          // 継ぎ目
          for (const l of o.lives) {
            const merged = [
              ...l.body.recent,
              ...eventsOf(o).filter((e) => e.seq > l.body.lastSeq),
            ];
            const from = merged[0]?.seq ?? Number.POSITIVE_INFINITY;
            expect(
              merged,
              "live の recent と、その後に届いた出来事をつなぐと記録の区間",
            ).toEqual(
              record.filter((e) => e.seq >= from && e.seq <= (o.end as number)),
            );
            bump("seam");
          }
        }

        // live
        for (const l of lives) {
          const b = l.body;
          expect(b.status).toBe("open");
          expect(
            b.lastSeq,
            "lastSeq は読んだ間の記録の最後",
          ).toBeGreaterThanOrEqual(l.lo);
          expect(b.lastSeq).toBeLessThanOrEqual(l.hi);
          expect(
            b.recent,
            "recent は記録の lastSeq までの最後の 200 件（古い順）",
          ).toEqual(record.filter((e) => e.seq <= b.lastSeq).slice(-RECENT));
          expect(b.present, "present は記録の移動を当てた居場所").toEqual(
            presentAt(record, b.lastSeq),
          );
          if (l.lo !== l.hi) bump("liveConcurrent");
          if (b.lastSeq > RECENT) bump("liveOver200");
        }

        // 再生
        if (plan.close) {
          const all: VenueEvent[] = [];
          let after = 0;
          for (;;) {
            const res = await get(
              `/api/conferences/${c.id}/venue/log?after=${after}`,
            );
            expect(res.status).toBe(200);
            const page = (await res.json()) as VenueLog;
            all.push(...page.events);
            if (page.next === null) break;
            after = page.next;
          }
          expect(all, "再生 = 記録").toEqual(record);
          const first = observers[0] as Obs;
          if (!first.byUs)
            expect(all, "再生 = 最初からつないでいた観客に届いた列").toEqual(
              eventsOf(first),
            );
          bump("replay");
        } else {
          for (const o of observers) if (!o.byUs) o.ws.close(1000, "");
        }
      }),
      { numRuns: NUM_RUNS },
    );
    console.log("P1 venue-map", JSON.stringify(stats));
  }, 600_000);
});
