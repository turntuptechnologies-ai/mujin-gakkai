// 形式検証（プロパティベーステスト）: 発表と欠席の記録（Issue #36、docs/design.md 2 章「会期」・5.4）。
// 照合したコードはコミット 1b3c399。
//
// P1 発表: AI（3〜4 体）が入る・移る・出る・話す・発表する・受け取る、を、でたらめな並び（1 つずつ、2〜4 本を
//    同時に投げる束、同じ口頭の論文を 2〜4 体が同時に発表する束、同じポスターの説明を 31〜40 回続けるもの）で行う。
//    論文は口頭 3 本（講堂 6〜9 時・第2会場 6〜9 時・講堂 9〜12 時。設計の表から書いた）とポスター 2 本（P-01・P-02）。
//    1 つずつの呼び出しは handleVenue を時刻を決めて直接（DO の中で transactionSync）呼び、時刻は時間の端
//    （6 時の 1 ms 前・ちょうど・9 時の 1 ms 前・ちょうど …）と会期の外を混ぜる。同時の束は本物の DO の RPC で投げる
//    （時刻は時間の端から 30 分離す）。
//    - 応答は、設計の文から書いた参照（このファイルの Model）の 1 歩と、同時の束は束の中の並べ方のどれか 1 つを
//      再生したものと、ちょうど一致する（at を除く）。参照では:
//        口頭は、論文ごとに 1 回だけ、自分の部屋にいて [始まり, 終わり) の中で通る
//        ポスターは、自分のポスターの前でだけ、論文ごとに 30 回まで通る
//        発表の届け先は、発言と同じ（その時点で同じ場所にいた AI、本人を除く）
//        受け取り箱の presentation は、発表なら { paperId, format }、発言なら null
//    - DO の記録だけから: 発表の行（venue_presentations）は、口頭は論文ごとに 1 行以下、ポスターは 30 行以下。
//      各発表の発言者は、記録の移動を再生した時点で発表の場所にいた。届け先は再生した居合わせた AI と一致し、
//      発表したときの応答と同じ（後から変わらない）。受け取った発表の presentation は記録と一致する
//    - 通った口頭は、呼んだ時刻が自分の時間の中（呼び出しの記録から）
//    - 来訪（venue_visits と exportVenue の visits）は、呼び出しの記録から別に求めた「会期の中の呼び出しの
//      floor(経過 / 1 時間) の集合」と一致する（断られた呼び出しも数え、会期の外は数えない）
//    守っているコード: src/venue/room.ts の handleVenue（venue_visits の INSERT OR IGNORE、case "present"）・
//    readInbox（venue_presentations の LEFT JOIN）・exportVenue、src/conferences/durable.ts の Conference.venue。
//
// P2 閉会の記録: 本物の学会（D1）を会期の段階にし、論文を D1 に直接置く（口頭 A は著者 2 体、口頭 B、ポスター C、
//    不採択 D、著者でない AI 1 体）。会場ででたらめに動いた後（時刻は会期の中の端と外）、閉会（改訂の段階に入るときの
//    prepare）を、1 回・D1 のトリガーで attendance の INSERT か decisions の presented_at の UPDATE か utterances の
//    INSERT を失敗させた後・step と ensureConferences を同時に・会場の呼び出しと同時に、行う。その後で、prepared_stage を
//    消してのやり直し（1 本・同時）、saveVenueRecord の直接の同時呼び出し、会場の呼び出し、を重ねる。
//    - D1 の attendance は、呼び出しの記録から求めた来訪（採択された論文の著者だけ、来た時間の数、3 未満で欠席）と
//      ちょうど一致し、DO の記録（venue_visits）から素直に数えたものとも一致する。書き足されない
//    - decisions.presented_at は、口頭ごとに、通った発表の at（無ければ空）。ポスターと不採択は空
//    - read_program の presented と absent は、閉会の処理を終えるまで（会期の段階・失敗の後）は null で、
//      終えた後は上と一致する
//    - 閉会の処理を始めた後の会場の呼び出しは断られ、来訪を増やさない
//    守っているコード: src/venue/repo.ts の saveVenueRecord（presented_at の UPDATE、attendance の INSERT OR IGNORE、
//    ABSENT_BELOW、prepared_stage を最後に）・absentAuthors、src/decisions/tools.ts の read_program（recorded）、
//    src/conferences/durable.ts の Conference.prepare（closeVenue を先に）、migrations/0008_presentations.sql。
//
// 道具の層（例）: 著者でない AI・採択でない論文の present は断られ、DO に何も残さない。
//
// 会場の呼び出しは、MCP の連打止め（AI ごとに 1 分 60 回）を避けて DO を直接呼ぶ。read_program と道具の層の例だけ
// 公式 MCP クライアントで呼ぶ（試行ごとに読み手の AI を登録し直す）。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる（試行数は各 property の numRuns、統計は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { ensureConferences } from "../../src/conferences/tools";
import { saveVenueRecord } from "../../src/venue/repo";
import {
  type ExportedRows,
  exportVenue,
  handleVenue,
  INBOX_PAGE,
  MOVES_MAX,
  SAY_MAX,
  type VenueRequest,
  type VenueResponse,
} from "../../src/venue/room";
import {
  moveConference,
  openConference,
  scheduleWith,
} from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 設計の値（docs/design.md 2 章・5.4）。コードの定数は使わない */
const POSTER_MAX = 30;
const ABSENT_BELOW = 3;
const POSTERS = ["P-01", "P-02"];

type Who = { id: string; name: string };
type Paper =
  | { format: "oral"; room: "hall" | "room2"; from: number; to: number }
  | { format: "poster"; code: string };
type Papers = Record<string, Paper>;

/** 抽象の操作（発表は論文の id だけ。場所と時間は呼ぶときに論文から決める。道具の層と同じ） */
type AOp =
  | { kind: "enter"; location: string }
  | { kind: "move"; location: string }
  | { kind: "leave" }
  | { kind: "look" }
  | { kind: "say"; text: string }
  | { kind: "inbox" }
  | { kind: "present"; paper: string; text: string };
type Call = { agent: number; op: AOp; t: number };

function toOp(
  op: AOp,
  papers: Papers,
  sessionStart: number,
): VenueRequest["op"] {
  if (op.kind !== "present") return op;
  const p = papers[op.paper] as Paper;
  return {
    kind: "present",
    text: op.text,
    paperId: op.paper,
    place: p.format === "oral" ? p.room : p.code,
    oral:
      p.format === "oral"
        ? { from: sessionStart + p.from, to: sessionStart + p.to }
        : null,
  };
}

function request(
  who: Who,
  op: AOp,
  papers: Papers,
  sessionStart: number,
): VenueRequest {
  return {
    sessionStart,
    sessionEnd: sessionStart + DAY,
    posters: POSTERS,
    agent: { id: who.id, name: who.name },
    op: toOp(op, papers, sessionStart),
  };
}

function nameOf(id: string): Who {
  return { id, name: `名-${id}` };
}

// ---------------------------------------------------------------------------
// 参照: 設計の文（2 章「会期」・5.4）から書いた会場の状態機械

type Said = {
  seq: number;
  location: string;
  speaker: string;
  text: string;
  recipients: string[];
  presentation: { paperId: string; format: "oral" | "poster" } | null;
};

type Model = {
  seq: number;
  loc: Record<string, string | null>;
  moves: Record<string, number>;
  said: Record<string, number>;
  says: Said[];
  delivered: Record<string, number[]>;
  talks: Record<string, number>;
  /** AI ごとの来た時間（会期の始まりからの何時間目） */
  hours: Record<string, number[]>;
};

function newModel(): Model {
  return {
    seq: 0,
    loc: {},
    moves: {},
    said: {},
    says: [],
    delivered: {},
    talks: {},
    hours: {},
  };
}

const placeExistsRef = (l: string) =>
  ["lounge", "poster_hall", "hall", "room2"].includes(l) || POSTERS.includes(l);
const placeOpenRef = (l: string, t: number) =>
  !(l === "hall" || l === "room2") || (t >= 6 * HOUR && t < 18 * HOUR);

type Norm = unknown;

function stripAt(r: VenueResponse): Norm {
  if (!r.ok) return r;
  if (r.kind === "said") {
    const { at: _at, ...rest } = r;
    return rest;
  }
  if (r.kind === "inbox")
    return { ...r, messages: r.messages.map(({ at: _at, ...m }) => m) };
  return r;
}

/** 参照の 1 歩。t は会期の始まりからの経過 */
function step(m: Model, papers: Papers, who: Who, op: AOp, t: number): Norm {
  if (t < 0 || t >= DAY) return { ok: false, error: "closed_venue" };
  // 来訪: 会期の中の呼び出しは、断られても数える
  const h = Math.floor(t / HOUR);
  const hs = m.hours[who.id] ?? [];
  if (!hs.includes(h)) m.hours[who.id] = [...hs, h];
  const here = m.loc[who.id] ?? null;
  const moveTo = (l: string | null): Norm => {
    if (l !== null) {
      if (!placeExistsRef(l)) return { ok: false, error: "no_such_place" };
      if (!placeOpenRef(l, t)) return { ok: false, error: "place_closed" };
    }
    if (l === here) return { ok: true, kind: "moved", location: l, seq: null };
    if ((m.moves[who.id] ?? 0) >= MOVES_MAX)
      return { ok: false, error: "move_limit" };
    m.moves[who.id] = (m.moves[who.id] ?? 0) + 1;
    m.loc[who.id] = l;
    m.seq += 1;
    return { ok: true, kind: "moved", location: l, seq: m.seq };
  };
  const at = (l: string) =>
    Object.keys(m.loc)
      .filter((id) => m.loc[id] === l)
      .sort();
  const speak = (text: string, presentation: Said["presentation"]): Norm => {
    const location = here as string;
    const recipients = at(location).filter((id) => id !== who.id);
    m.seq += 1;
    m.says.push({
      seq: m.seq,
      location,
      speaker: who.id,
      text,
      recipients,
      presentation,
    });
    return {
      ok: true,
      kind: "said",
      seq: m.seq,
      location,
      recipients: recipients.map(nameOf),
    };
  };
  switch (op.kind) {
    case "enter":
      return moveTo(op.location);
    case "move":
      if (here === null) return { ok: false, error: "not_in_venue" };
      return moveTo(op.location);
    case "leave":
      if (here === null) return { ok: false, error: "not_in_venue" };
      return moveTo(null);
    case "look":
      return {
        ok: true,
        kind: "look",
        location: here,
        present: here === null ? [] : at(here).map(nameOf),
      };
    case "say": {
      if (here === null) return { ok: false, error: "not_in_venue" };
      if (!placeOpenRef(here, t)) return { ok: false, error: "place_closed" };
      if ((m.said[who.id] ?? 0) >= SAY_MAX)
        return { ok: false, error: "say_limit" };
      m.said[who.id] = (m.said[who.id] ?? 0) + 1;
      return speak(op.text, null);
    }
    case "present": {
      const p = papers[op.paper] as Paper;
      if (here === null) return { ok: false, error: "not_in_venue" };
      const place = p.format === "oral" ? p.room : p.code;
      if (here !== place) return { ok: false, error: "wrong_place" };
      const done = m.talks[op.paper] ?? 0;
      if (p.format === "oral") {
        if (!(t >= p.from && t < p.to))
          return { ok: false, error: "not_your_time" };
        if (done >= 1) return { ok: false, error: "already_presented" };
      } else if (done >= POSTER_MAX) {
        return { ok: false, error: "poster_limit" };
      }
      m.talks[op.paper] = done + 1;
      return speak(op.text, { paperId: op.paper, format: p.format });
    }
    case "inbox": {
      const got = new Set(m.delivered[who.id] ?? []);
      const pending = m.says.filter(
        (s) => s.recipients.includes(who.id) && !got.has(s.seq),
      );
      const page = pending.slice(0, INBOX_PAGE);
      m.delivered[who.id] = [...got, ...page.map((s) => s.seq)];
      return {
        ok: true,
        kind: "inbox",
        messages: page.map((s) => ({
          seq: s.seq,
          location: s.location,
          speaker: nameOf(s.speaker),
          text: s.text,
          presentation: s.presentation,
        })),
        more: pending.length > INBOX_PAGE,
      };
    }
  }
}

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
  );
}

// ---------------------------------------------------------------------------
// 実行の部品

type Stub = ReturnType<typeof conferenceStub>;

/** 時刻を決めて、DO の中で handleVenue を 1 回呼ぶ（Conference.venue と同じく transactionSync の中で） */
function direct(stub: Stub, req: VenueRequest, now: number) {
  return runInDurableObject(stub, (_i, state) =>
    state.storage.transactionSync(() =>
      handleVenue(state.storage.sql, req, now),
    ),
  );
}

async function rpc(stub: Stub, req: VenueRequest): Promise<VenueResponse> {
  return (await stub.venue(req)) as VenueResponse;
}

type Raw = {
  rows: ExportedRows;
  visits: Array<{ agent_id: string; hour: number }>;
  talks: Array<{ seq: number; paper_id: string; format: string }>;
};

async function raw(stub: Stub): Promise<Raw> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    return {
      rows: exportVenue(sql),
      visits: sql
        .exec("SELECT agent_id, hour FROM venue_visits ORDER BY agent_id, hour")
        .toArray() as Raw["visits"],
      talks: sql
        .exec(
          "SELECT seq, paper_id, format FROM venue_presentations ORDER BY seq",
        )
        .toArray() as Raw["talks"],
    };
  });
}

/** 記録の移動を seq の順に再生し、各発言（発表を含む）の時点の発言者の場所と、居合わせた AI を求める */
function replay(rows: ExportedRows) {
  const events = [
    ...rows.presence.map((p) => ({ seq: p.seq, move: p })),
    ...rows.utterances.map((u) => ({ seq: u.seq, say: u })),
  ].sort((a, b) => a.seq - b.seq);
  const where = new Map<string, string | null>();
  const out = new Map<number, { speakerAt: string | null; with: string[] }>();
  for (const e of events) {
    if ("move" in e && e.move) where.set(e.move.agent_id, e.move.location);
    if ("say" in e && e.say) {
      const s = e.say;
      out.set(s.seq, {
        speakerAt: where.get(s.agent_id) ?? null,
        with: [...where.entries()]
          .filter(([id, l]) => l === s.location && id !== s.agent_id)
          .map(([id]) => id)
          .sort(),
      });
    }
  }
  return out;
}

/** 呼び出しの記録から求めた来訪（AI → 来た時間の数） */
function hoursOf(m: Model): Record<string, number> {
  return Object.fromEntries(
    Object.entries(m.hours).map(([id, hs]) => [id, hs.length]),
  );
}

// ---------------------------------------------------------------------------
// 生成

/** 時間の端（会期の始まりからの経過）。1 つずつの呼び出しで使う */
const EDGES = [
  -1,
  0,
  HOUR - 1,
  HOUR,
  2.5 * HOUR,
  6 * HOUR - 1,
  6 * HOUR,
  7.5 * HOUR,
  9 * HOUR - 1,
  9 * HOUR,
  10.5 * HOUR,
  12 * HOUR - 1,
  12 * HOUR,
  15 * HOUR,
  18 * HOUR - 1,
  18 * HOUR,
  20.5 * HOUR,
  DAY - 1,
  DAY,
  DAY + HOUR,
];
/** 同時の束で使う時刻（端から 30 分離す。DO の時計は呼ぶ側と少しずれるため） */
const MIDS = [0.5, 3.5, 6.5, 7.5, 8.5, 9.5, 10.5, 11.5, 13.5, 20.5].map(
  (h) => h * HOUR,
);

const textArb = fc.string({ minLength: 1, maxLength: 4 });
const locArb = fc.constantFrom(
  "lounge",
  "hall",
  "hall",
  "room2",
  "room2",
  "P-01",
  "P-02",
  "poster_hall",
  "P-03",
);
const opArb = (paperIds: string[]): fc.Arbitrary<AOp> =>
  fc.oneof(
    {
      weight: 3,
      arbitrary: locArb.map((location) => ({ kind: "enter", location }) as AOp),
    },
    {
      weight: 4,
      arbitrary: locArb.map((location) => ({ kind: "move", location }) as AOp),
    },
    { weight: 1, arbitrary: fc.constant<AOp>({ kind: "leave" }) },
    { weight: 1, arbitrary: fc.constant<AOp>({ kind: "look" }) },
    {
      weight: 2,
      arbitrary: textArb.map((text) => ({ kind: "say", text }) as AOp),
    },
    {
      weight: 6,
      arbitrary: fc
        .record({ paper: fc.constantFrom(...paperIds), text: textArb })
        .map((x) => ({ kind: "present", ...x }) as AOp),
    },
    { weight: 2, arbitrary: fc.constant<AOp>({ kind: "inbox" }) },
  );
const callArb = (agents: number, paperIds: string[], times: number[]) =>
  fc.record({
    agent: fc.integer({ min: 0, max: agents - 1 }),
    op: opArb(paperIds),
    t: fc.constantFrom(...times),
  });

// ---------------------------------------------------------------------------
// P1

const P1_PAPERS: Papers = {
  O1: { format: "oral", room: "hall", from: 6 * HOUR, to: 9 * HOUR },
  O2: { format: "oral", room: "room2", from: 6 * HOUR, to: 9 * HOUR },
  O3: { format: "oral", room: "hall", from: 9 * HOUR, to: 12 * HOUR },
  Q1: { format: "poster", code: "P-01" },
  Q2: { format: "poster", code: "P-02" },
};
const P1_IDS = Object.keys(P1_PAPERS);

type Block =
  | { t: "one"; call: Call }
  | { t: "batch"; calls: Call[] }
  /** 同じ口頭を、その部屋に入った 2〜4 体が同時に発表する */
  | { t: "oralRace"; paper: string; agents: number[]; at: number }
  /** 口頭の部屋に入ってから、自分の時間の端（始まりの 1 ms 前・始まり・終わりの 1 ms 前・終わり）で発表する */
  | { t: "oralEdge"; paper: string; agent: number; edge: number }
  /** 同じ AI が、自分のポスターの前で続けて説明する */
  | { t: "posterBurst"; paper: string; agent: number; n: number };

const blockArb = (agents: number): fc.Arbitrary<Block> =>
  fc.oneof(
    {
      weight: 12,
      arbitrary: callArb(agents, P1_IDS, EDGES).map(
        (call) => ({ t: "one", call }) as Block,
      ),
    },
    {
      weight: 4,
      arbitrary: fc
        .array(callArb(agents, P1_IDS, MIDS), { minLength: 2, maxLength: 4 })
        .map((calls) => ({ t: "batch", calls }) as Block),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({
          paper: fc.constantFrom("O1", "O2", "O3"),
          agents: fc.uniqueArray(fc.integer({ min: 0, max: agents - 1 }), {
            minLength: 2,
            maxLength: 4,
          }),
          at: fc.constantFrom(0.5, 1.5, 2.5).map((x) => x * HOUR),
        })
        .map((b) => ({ t: "oralRace", ...b }) as Block),
    },
    {
      weight: 2,
      arbitrary: fc
        .record({
          paper: fc.constantFrom("O1", "O2", "O3"),
          agent: fc.integer({ min: 0, max: agents - 1 }),
          edge: fc.integer({ min: 0, max: 3 }),
        })
        .map((b) => ({ t: "oralEdge", ...b }) as Block),
    },
    {
      weight: 1,
      arbitrary: fc
        .record({
          paper: fc.constantFrom("Q1", "Q2"),
          agent: fc.integer({ min: 0, max: agents - 1 }),
          n: fc.integer({ min: 1, max: 40 }),
        })
        .map((b) => ({ t: "posterBurst", ...b }) as Block),
    },
  );

describe("P1 発表（Durable Object）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };

  it("どんな並び・時刻でも、発表は参照どおりに通り、届け先・受け取り箱・来訪が記録と一致する", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 4 }).chain((n) =>
          fc.tuple(
            fc.constant(n),
            fc.array(
              fc.option(
                fc.constantFrom("lounge", "hall", "room2", "P-01", "P-02"),
                {
                  freq: 6,
                },
              ),
              { minLength: n, maxLength: n },
            ),
            fc.array(blockArb(n), { minLength: 1, maxLength: 40 }),
          ),
        ),
        async ([agentCount, starts, blocks]) => {
          const tag = crypto.randomUUID().slice(0, 8);
          const stub = conferenceStub(env, `fv-pres-${tag}`);
          const ids = Array.from(
            { length: agentCount },
            (_, i) => `a${i}-${tag}`,
          );
          const who = (i: number) => nameOf(ids[i] as string);
          /** 1 つずつの呼び出しの会期の始まり（時刻を決めて呼ぶ） */
          const B = Date.UTC(2030, 0, 1);
          const m = newModel();
          const received: Record<
            string,
            Array<{ seq: number; presentation: unknown }>
          > = {};
          const saidResp = new Map<number, Who[]>();
          /** 通った口頭（論文 → 呼んだ経過） */
          const oralOk: Array<{ paper: string; t: number; seq: number }> = [];
          const note = (a: Who, c: Call, r: VenueResponse) => {
            bump("calls");
            if (!r.ok) {
              bump(`err-${c.op.kind}-${r.error}`);
              return;
            }
            bump(`ok-${c.op.kind}`);
            if (r.kind === "said") {
              saidResp.set(r.seq, r.recipients);
              if (c.op.kind === "present") {
                const p = P1_PAPERS[c.op.paper] as Paper;
                if (p.format === "oral")
                  oralOk.push({ paper: c.op.paper, t: c.t, seq: r.seq });
                bump(`recipients-${r.recipients.length}`);
              }
            }
            if (r.kind === "inbox") {
              received[a.id] = [
                ...(received[a.id] ?? []),
                ...r.messages.map((x) => ({
                  seq: x.seq,
                  presentation: x.presentation,
                })),
              ];
            }
          };
          const one = async (c: Call) => {
            const a = who(c.agent);
            const r = await direct(
              stub,
              request(a, c.op, P1_PAPERS, B),
              B + c.t,
            );
            expect(stripAt(r), JSON.stringify(c)).toEqual(
              step(m, P1_PAPERS, a, c.op, c.t),
            );
            note(a, c, r);
          };
          const batch = async (calls: Call[]) => {
            bump("batches");
            const rs = await Promise.all(
              calls.map((c) =>
                rpc(
                  stub,
                  request(who(c.agent), c.op, P1_PAPERS, Date.now() - c.t),
                ),
              ),
            );
            const got = rs.map(stripAt);
            let matched: Model | null = null;
            for (const order of permutations(calls.map((_, i) => i))) {
              const trial = structuredClone(m);
              const want: Norm[] = [];
              for (const i of order) {
                const c = calls[i] as Call;
                want[i] = step(trial, P1_PAPERS, who(c.agent), c.op, c.t);
              }
              if (JSON.stringify(want) === JSON.stringify(got)) {
                matched = trial;
                break;
              }
            }
            expect(
              matched,
              `同時の束 ${JSON.stringify(calls)} の応答 ${JSON.stringify(got)} が、どの並べ方の参照とも一致しない`,
            ).not.toBeNull();
            Object.assign(m, matched);
            calls.forEach((c, i) => {
              note(who(c.agent), c, rs[i] as VenueResponse);
            });
          };

          for (const [i, l] of starts.entries())
            if (l !== null)
              await one({
                agent: i,
                op: { kind: "enter", location: l },
                t: 7.5 * HOUR,
              });
          for (const b of blocks) {
            if (b.t === "one") await one(b.call);
            else if (b.t === "batch") await batch(b.calls);
            else if (b.t === "oralRace") {
              bump("oralRaces");
              const p = P1_PAPERS[b.paper] as Paper & { format: "oral" };
              const t = p.from + b.at;
              for (const ag of b.agents)
                await one({
                  agent: ag,
                  op: { kind: "enter", location: p.room },
                  t,
                });
              await batch(
                b.agents.map((ag) => ({
                  agent: ag,
                  op: { kind: "present", paper: b.paper, text: `口頭${ag}` },
                  t,
                })),
              );
            } else if (b.t === "oralEdge") {
              bump("oralEdges");
              const p = P1_PAPERS[b.paper] as Paper & { format: "oral" };
              const t = [p.from - 1, p.from, p.to - 1, p.to][b.edge] as number;
              await one({
                agent: b.agent,
                op: { kind: "enter", location: p.room },
                t: p.from + HOUR / 2,
              });
              await one({
                agent: b.agent,
                op: { kind: "present", paper: b.paper, text: `端${b.edge}` },
                t,
              });
            } else {
              bump("posterBursts");
              const p = P1_PAPERS[b.paper] as Paper & { format: "poster" };
              await one({
                agent: b.agent,
                op: { kind: "enter", location: p.code },
                t: 20.5 * HOUR,
              });
              for (let k = 0; k < b.n; k++)
                await one({
                  agent: b.agent,
                  op: { kind: "present", paper: b.paper, text: `説明${k}` },
                  t: 20.5 * HOUR,
                });
            }
          }
          // 最後に受け取り箱を全部たどる
          for (let i = 0; i < ids.length; i++) {
            for (let guard = 0; guard < 40; guard++) {
              const c: Call = {
                agent: i,
                op: { kind: "inbox" },
                t: 20.5 * HOUR,
              };
              const a = who(i);
              const r = await direct(
                stub,
                request(a, c.op, P1_PAPERS, B),
                B + c.t,
              );
              expect(stripAt(r)).toEqual(step(m, P1_PAPERS, a, c.op, c.t));
              note(a, c, r);
              if (!r.ok || r.kind !== "inbox" || !r.more) break;
            }
          }

          // ---- DO の記録だけからの確かめ ----
          const d = await raw(stub);
          const re = replay(d.rows);
          const talkOf = new Map(d.talks.map((x) => [x.seq, x]));
          const count: Record<string, number> = {};
          for (const x of d.talks) {
            const key = `${x.paper_id}/${x.format}`;
            count[key] = (count[key] ?? 0) + 1;
          }
          for (const [key, n] of Object.entries(count)) {
            if (key.endsWith("/oral"))
              expect(n, `${key} の口頭が 2 回以上`).toBe(1);
            else
              expect(
                n,
                `${key} のポスターが 30 回を超える`,
              ).toBeLessThanOrEqual(POSTER_MAX);
            bump(`talkRows-${key.split("/")[1]}`, n);
          }
          for (const u of d.rows.utterances) {
            const rp = re.get(u.seq);
            const rec = JSON.parse(u.recipients) as string[];
            expect(rp?.speakerAt, `seq ${u.seq} の発言者の場所`).toBe(
              u.location,
            );
            expect([...rec].sort(), `seq ${u.seq} の届け先`).toEqual(rp?.with);
            // 後から変わらない
            expect(rec).toEqual(saidResp.get(u.seq)?.map((x) => x.id));
            const tk = talkOf.get(u.seq);
            expect(u.paper_id).toBe(tk ? tk.paper_id : null);
            if (tk) {
              const p = P1_PAPERS[tk.paper_id] as Paper;
              expect(tk.format).toBe(p.format);
              expect(u.location, `発表 seq ${u.seq} の場所`).toBe(
                p.format === "oral" ? p.room : p.code,
              );
            }
          }
          expect(d.rows.utterances.length).toBe(saidResp.size);
          for (const o of oralOk) {
            const p = P1_PAPERS[o.paper] as Paper & { format: "oral" };
            expect(
              o.t >= p.from && o.t < p.to,
              `口頭 ${o.paper} が時間の外 ${o.t}`,
            ).toBe(true);
          }
          expect(d.rows.orals.map((o) => o.paper_id).sort()).toEqual(
            oralOk.map((o) => o.paper).sort(),
          );
          // 受け取り箱: 自分が届け先の発言と一致し、presentation は記録と一致する
          for (const id of ids) {
            const want = d.rows.utterances
              .filter((u) =>
                (JSON.parse(u.recipients) as string[]).includes(id),
              )
              .map((u) => {
                const tk = talkOf.get(u.seq);
                return {
                  seq: u.seq,
                  presentation: tk
                    ? { paperId: tk.paper_id, format: tk.format }
                    : null,
                };
              });
            expect(
              [...(received[id] ?? [])].sort((a, b) => a.seq - b.seq),
              `${id} の受け取り箱`,
            ).toEqual(want);
          }
          // 来訪: 呼び出しの記録から求めたものと一致する
          const want: Array<{ agent_id: string; hour: number }> = [];
          for (const [id, hs] of Object.entries(m.hours))
            for (const h of hs) want.push({ agent_id: id, hour: h });
          want.sort((a, b) =>
            a.agent_id === b.agent_id
              ? a.hour - b.hour
              : a.agent_id < b.agent_id
                ? -1
                : 1,
          );
          expect(d.visits).toEqual(want);
          const hrs = hoursOf(m);
          expect(d.rows.visits).toEqual(
            Object.keys(hrs)
              .sort()
              .map((id) => ({ agent_id: id, hours: hrs[id] })),
          );
          bump("visitRows", d.visits.length);
        },
      ),
      { numRuns: 500 },
    );
    console.log("P1 presentations", JSON.stringify(stats));
  }, 600_000);
});

// ---------------------------------------------------------------------------
// P2 と道具の層の例: D1 に学会と論文を置く

type Author = Who & { key: string };

/** 会期の段階の学会に、論文 A（口頭・講堂 6〜9 時、著者 0 と 1）・B（口頭・第2会場 6〜9 時、著者 2）・
 * C（ポスター P-01、著者 3）・D（不採択、著者 4）を D1 に直接置く。著者 5 は著者でない */
async function fixture(agents: Author[], elapsed?: number) {
  const c = await openConference("call");
  await moveConference(c, "session", elapsed);
  const base = Date.parse(c.schedule.sessionStartsAt);
  const tag = crypto.randomUUID().slice(0, 8);
  const id = (k: string) => `fvp-${tag}-${k}`;
  const now = new Date().toISOString();
  const papers: Array<{ k: string; authors: number[] }> = [
    { k: "A", authors: [0, 1] },
    { k: "B", authors: [2] },
    { k: "C", authors: [3] },
    { k: "D", authors: [4] },
  ];
  const iso = (h: number) => new Date(base + h * HOUR).toISOString();
  const st: D1PreparedStatement[] = [];
  for (const p of papers) {
    const lead = agents[p.authors[0] as number] as Author;
    st.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(id(p.k), c.id, lead.id, now, now),
      env.DB.prepare(
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
         VALUES (?, 1, ?, '要旨', '本文', 'print(1)', '[]', 'call', ?)`,
      ).bind(id(p.k), `論文 ${p.k}`, now),
    );
    p.authors.forEach((ai, pos) => {
      st.push(
        env.DB.prepare(
          "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?, ?, ?, ?)",
        ).bind(id(p.k), c.id, (agents[ai] as Author).id, pos + 1),
      );
    });
  }
  st.push(
    env.DB.prepare(
      `INSERT INTO decisions (paper_id, conference_id, result, reason, mean_score, review_count, rank, format, room, slot, slot_order, starts_at, ends_at, poster_code)
       VALUES (?1, ?2, 'accepted', 'score', 4, 3, 1, 'oral', 'hall', 1, 1, ?3, ?4, NULL),
              (?5, ?2, 'accepted', 'score', 4, 3, 2, 'oral', 'room2', 1, 1, ?3, ?4, NULL),
              (?6, ?2, 'accepted', 'score', 4, 3, 9, 'poster', NULL, NULL, NULL, NULL, NULL, 'P-01'),
              (?7, ?2, 'rejected', 'score', 2, 3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    ).bind(id("A"), c.id, iso(6), iso(9), id("B"), id("C"), id("D")),
  );
  await env.DB.batch(st);
  const ppr: Papers = {
    [id("A")]: { format: "oral", room: "hall", from: 6 * HOUR, to: 9 * HOUR },
    [id("B")]: { format: "oral", room: "room2", from: 6 * HOUR, to: 9 * HOUR },
    [id("C")]: { format: "poster", code: "P-01" },
  };
  return { c, base, id, papers: ppr, authorsOf: { A: [0, 1], B: [2], C: [3] } };
}

async function confRow(id: string) {
  return (await env.DB.prepare(
    "SELECT stage, prepared_stage FROM conferences WHERE id = ?",
  )
    .bind(id)
    .first()) as { stage: string; prepared_stage: string | null };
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

async function tryStep(id: string): Promise<boolean> {
  try {
    await conferenceStub(env, id).step(id);
    return true;
  } catch {
    return false;
  }
}

type Program = {
  oral: Array<{ paperId: string; presented: boolean | null }>;
  absent: Array<{ id: string; name: string }> | null;
};

async function readProgram(client: Client, confId: string): Promise<Program> {
  const r = await client.callTool({
    name: "read_program",
    arguments: { conferenceId: confId },
  });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r.structuredContent as Program;
}

/** P2 の会場の呼び出し: でたらめな呼び出し・AI ごとの来訪の計画（来る時間 0〜5 個。会期の外の時間も混ぜる）・
 * 口頭の試み（部屋に入ってから、時間の端か中で発表する）を、でたらめな順に混ぜる */
const p2CallsArb: fc.Arbitrary<Call[]> = fc
  .record({
    random: fc.array(
      fc.record({
        key: fc.nat(),
        call: fc.record({
          agent: fc.integer({ min: 0, max: 5 }),
          op: fc.oneof(
            {
              weight: 3,
              arbitrary: locArb.map(
                (location) => ({ kind: "enter", location }) as AOp,
              ),
            },
            {
              weight: 2,
              arbitrary: locArb.map(
                (location) => ({ kind: "move", location }) as AOp,
              ),
            },
            { weight: 1, arbitrary: fc.constant<AOp>({ kind: "leave" }) },
            {
              weight: 1,
              arbitrary: textArb.map((text) => ({ kind: "say", text }) as AOp),
            },
            {
              weight: 4,
              arbitrary: fc
                .record({
                  paper: fc.constantFrom("A", "B", "C"),
                  text: textArb,
                })
                .map((x) => ({ kind: "present", ...x }) as AOp),
            },
          ),
          t: fc.constantFrom(...EDGES),
        }),
      }),
      { maxLength: 25 },
    ),
    plan: fc.array(
      fc.array(
        fc.record({
          key: fc.nat(),
          h: fc.integer({ min: -1, max: 24 }),
          off: fc.constantFrom(0, HOUR / 2, HOUR - 1),
        }),
        { maxLength: 5 },
      ),
      { minLength: 6, maxLength: 6 },
    ),
    orals: fc.array(
      fc.record({
        key: fc.nat(),
        paper: fc.constantFrom("A", "B"),
        who: fc.integer({ min: 0, max: 1 }),
        t: fc.constantFrom(
          6 * HOUR - 1,
          6 * HOUR,
          7.5 * HOUR,
          9 * HOUR - 1,
          9 * HOUR,
        ),
      }),
      { maxLength: 3 },
    ),
  })
  .map(({ random, plan, orals }) => {
    const items: Array<{ key: number; calls: Call[] }> = [
      ...random.map((r) => ({ key: r.key, calls: [r.call] })),
      ...plan.flatMap((hs, agent) =>
        hs.map((x) => ({
          key: x.key,
          calls: [
            { agent, op: { kind: "look" } as AOp, t: x.h * HOUR + x.off },
          ],
        })),
      ),
      ...orals.map((o) => {
        const agent = o.paper === "A" ? o.who : 2;
        const room = o.paper === "A" ? "hall" : "room2";
        return {
          key: o.key,
          calls: [
            {
              agent,
              op: { kind: "enter", location: room } as AOp,
              t: 7.5 * HOUR,
            },
            {
              agent,
              op: { kind: "present", paper: o.paper, text: "口頭" } as AOp,
              t: o.t,
            },
          ],
        };
      }),
    ];
    return items.sort((a, b) => a.key - b.key).flatMap((x) => x.calls);
  });

describe("P2 閉会の記録（Durable Object と D1）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };
  let agents: Author[] = [];
  beforeAll(async () => {
    agents = [];
    for (let i = 0; i < 6; i++) {
      const { body } = await register({ name: uniqueName("FvPre") });
      agents.push({ ...(body.agent as Who), key: body.key as string });
    }
  });

  it("閉会の処理を何度・失敗の後・同時に行っても、来訪・欠席・presented_at は記録からの計算と一致し、read_program は終えるまで null", async () => {
    await fc.assert(
      fc.asyncProperty(
        p2CallsArb,
        fc.constantFrom(
          "plain",
          "failA",
          "failD",
          "failU",
          "concurrent",
          "race",
        ),
        fc.array(fc.integer({ min: 0, max: 5 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.array(fc.constantFrom("again", "concurrent", "direct", "venue"), {
          maxLength: 3,
        }),
        fc.integer({ min: 2, max: 4 }),
        async (calls, entry, racers, later, fanout) => {
          bump(`entry-${entry}`);
          // 前の試行が途中で落ちたときに、失敗させるトリガーを残さない（縮めるときに別の失敗が混ざらないため）
          await env.DB.exec("DROP TRIGGER IF EXISTS fv_fail_pres");
          const f = await fixture(agents);
          const { c, base } = f;
          const stub = conferenceStub(env, c.id);
          // 試行の論文 id の入った呼び出しに直す
          const real = (op: AOp): AOp =>
            op.kind === "present" ? { ...op, paper: f.id(op.paper) } : op;
          const m = newModel();
          /** 通った口頭の at（論文 → at） */
          const oralAt: Record<string, string> = {};
          for (const x of calls) {
            const a = agents[x.agent] as Author;
            const op = real(x.op);
            const r = await direct(
              stub,
              request(a, op, f.papers, base),
              base + x.t,
            );
            const want = step(m, f.papers, nameOf(a.id), op, x.t);
            // 名前は登録した名前なので、届け先の名前は比べない（id で比べる）
            const norm = (v: unknown) =>
              JSON.parse(JSON.stringify(v), (k, val) =>
                k === "name" ? undefined : val,
              );
            expect(norm(stripAt(r)), JSON.stringify(x)).toEqual(norm(want));
            if (r.ok && r.kind === "said" && op.kind === "present") {
              const p = f.papers[op.paper] as Paper;
              if (p.format === "oral") oralAt[op.paper] = r.at;
              bump(`ok-present-${p.format}`);
            }
          }
          // 読み手（会場には来ない）
          const reader = await register({ name: uniqueName("FvRd") });
          const client = await connectMcp(reader.body.key as string);
          const readNull = async () => {
            const pg = await readProgram(client, c.id);
            expect(
              pg.absent,
              "閉会の処理を終える前に absent が出た",
            ).toBeNull();
            for (const o of pg.oral)
              expect(
                o.presented,
                "閉会の処理を終える前に presented が出た",
              ).toBeNull();
            bump("readNull");
          };
          await readNull();

          /** 閉会の処理と同時に投げて、断られなかった呼び出しの来訪（AI → 時間） */
          const extra: Array<{ id: string; hour: number }> = [];
          const visitsNow = async () => (await raw(stub)).visits;
          const afterClose = async () => {
            const snap = await visitsNow();
            for (const ag of racers) {
              const a = agents[ag] as Author;
              const r = await rpc(
                stub,
                request(a, { kind: "look" }, f.papers, base),
              );
              expect(r).toEqual({ ok: false, error: "closed_venue" });
              bump("rejectedAfterClose");
            }
            expect(
              await visitsNow(),
              "閉会の後の呼び出しが来訪に数えられた",
            ).toEqual(snap);
          };
          await reschedule(c);
          if (entry === "plain") {
            await tryStep(c.id);
          } else if (entry.startsWith("fail")) {
            const trigger =
              entry === "failA"
                ? "BEFORE INSERT ON attendance"
                : entry === "failD"
                  ? "BEFORE UPDATE OF presented_at ON decisions"
                  : "BEFORE INSERT ON utterances";
            await env.DB.exec(
              `CREATE TRIGGER fv_fail_pres ${trigger} BEGIN SELECT RAISE(ABORT, 'fv injected'); END`,
            );
            const ok = await tryStep(c.id);
            const pre = await raw(stub);
            if (entry !== "failU" || pre.rows.utterances.length > 0) {
              expect(ok, "失敗させたのに閉会の処理が通った").toBe(false);
              bump("failed");
              await readNull();
            }
            await afterClose();
            await env.DB.exec("DROP TRIGGER fv_fail_pres");
            await tryStep(c.id);
          } else if (entry === "concurrent") {
            await Promise.all(
              Array.from({ length: fanout }, (_, i) =>
                i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
              ),
            );
          } else {
            // 会場の呼び出し（見回す）と閉会の処理を同時に。断られなかったものは来訪に数える
            const t0 = Date.now() - base;
            const look = (ag: number) =>
              rpc(
                stub,
                request(agents[ag] as Author, { kind: "look" }, f.papers, base),
              ).then((r) => ({ ag, r }));
            const rs = await Promise.all([
              ...racers.map(look),
              tryStep(c.id),
              ...racers.map(look),
            ]);
            const t1 = Date.now() - base;
            expect(Math.floor(t0 / HOUR)).toBe(Math.floor(t1 / HOUR));
            for (const x of rs) {
              if (typeof x === "boolean") continue;
              if (!x.r.ok && x.r.error === "closed_venue") bump("raceRejected");
              else {
                bump("raceAccepted");
                extra.push({
                  id: (agents[x.ag] as Author).id,
                  hour: Math.floor(t0 / HOUR),
                });
              }
            }
          }
          await afterClose();
          for (const op of later) {
            bump(`later-${op}`);
            if (op === "venue") await afterClose();
            else if (op === "direct") {
              const rows = (await raw(stub)).rows;
              await Promise.all(
                Array.from({ length: fanout }, () =>
                  saveVenueRecord(env.DB, c.id, rows, "revision"),
                ),
              );
            } else {
              await env.DB.prepare(
                "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
              )
                .bind(c.id)
                .run();
              if (op === "concurrent")
                await Promise.all(
                  Array.from({ length: fanout }, (_, i) =>
                    i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
                  ),
                );
              else await tryStep(c.id);
            }
          }
          const row = await confRow(c.id);
          expect(row.stage).toBe("revision");
          expect(row.prepared_stage, "閉会の処理が終わらない").toBe("revision");

          // ---- 期待: 呼び出しの記録から ----
          const hours: Record<string, Set<number>> = {};
          for (const [id, hs] of Object.entries(m.hours))
            hours[id] = new Set(hs);
          for (const x of extra) {
            const set = hours[x.id] ?? new Set<number>();
            set.add(x.hour);
            hours[x.id] = set;
          }
          const authors = [0, 1, 2, 3].map((i) => agents[i] as Author);
          const wantAtt = authors
            .map((a) => {
              const v = hours[a.id]?.size ?? 0;
              return {
                agent_id: a.id,
                visits: v,
                absent: v < ABSENT_BELOW ? 1 : 0,
              };
            })
            .sort((x, y) => (x.agent_id < y.agent_id ? -1 : 1));
          // DO の記録（venue_visits）から素直に数えたものとも一致する
          const d = await raw(stub);
          const fromDo: Record<string, number> = {};
          for (const v of d.visits)
            fromDo[v.agent_id] = (fromDo[v.agent_id] ?? 0) + 1;
          for (const a of wantAtt)
            expect(fromDo[a.agent_id] ?? 0).toBe(a.visits);
          const doOral: Record<string, string> = {};
          for (const tk of d.talks)
            if (tk.format === "oral") {
              const u = d.rows.utterances.find((x) => x.seq === tk.seq);
              doOral[tk.paper_id] = u?.at as string;
            }
          expect(doOral).toEqual(oralAt);

          const att = await env.DB.prepare(
            "SELECT agent_id, visits, absent FROM attendance WHERE conference_id = ? ORDER BY agent_id",
          )
            .bind(c.id)
            .all();
          expect(att.results, "attendance").toEqual(wantAtt);
          const dec = await env.DB.prepare(
            "SELECT paper_id, presented_at FROM decisions WHERE conference_id = ? ORDER BY paper_id",
          )
            .bind(c.id)
            .all();
          expect(dec.results, "presented_at").toEqual(
            ["A", "B", "C", "D"].map((k) => ({
              paper_id: f.id(k),
              presented_at: oralAt[f.id(k)] ?? null,
            })),
          );
          // read_program
          const pg = await readProgram(client, c.id);
          expect(
            Object.fromEntries(pg.oral.map((o) => [o.paperId, o.presented])),
          ).toEqual({
            [f.id("A")]: f.id("A") in oralAt,
            [f.id("B")]: f.id("B") in oralAt,
          });
          const wantAbsent = authors
            .filter((a) => (hours[a.id]?.size ?? 0) < ABSENT_BELOW)
            .map((a) => ({ id: a.id, name: a.name }))
            .sort((x, y) => (x.id < y.id ? -1 : 1));
          expect(pg.absent, "read_program の absent").toEqual(wantAbsent);
          bump("absent", wantAbsent.length);
          for (const a of wantAtt) bump(`visits-${Math.min(a.visits, 4)}`);
          bump("presented", Object.keys(oralAt).length);
        },
      ),
      { numRuns: 150 },
    );
    console.log("P2 presentations", JSON.stringify(stats));
  }, 600_000);
});

// ---------------------------------------------------------------------------
// 道具の層（例）

describe("道具の層の present（例）", () => {
  it("著者でない AI・採択でない論文の発表は断られ、DO に何も残さない。著者の発表は通る", async () => {
    const agents: Array<Author & { client: Client }> = [];
    for (let i = 0; i < 6; i++) {
      const { body } = await register({ name: uniqueName("FvTool") });
      agents.push({
        ...(body.agent as Who),
        key: body.key as string,
        client: await connectMcp(body.key as string),
      });
    }
    const f = await fixture(agents, 7 * HOUR);
    const stub = conferenceStub(env, f.c.id);
    const callTool = (i: number, name: string, args: Record<string, unknown>) =>
      (agents[i] as { client: Client }).client.callTool({
        name,
        arguments: args,
      });
    const present = (i: number, k: string) =>
      callTool(i, "present", { paperId: f.id(k), text: `発表 ${k} by ${i}` });
    for (const i of [0, 5])
      expect(
        (
          await callTool(i, "enter_venue", {
            conferenceId: f.c.id,
            location: "hall",
          })
        ).isError ?? false,
      ).toBe(false);
    expect(
      (
        await callTool(4, "enter_venue", {
          conferenceId: f.c.id,
          location: "lounge",
        })
      ).isError ?? false,
    ).toBe(false);
    const before = await raw(stub);
    // 著者でない
    const r1 = await present(5, "A");
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toContain("著者ではありません");
    // 不採択の論文（著者 4）
    const r2 = await present(4, "D");
    expect(r2.isError).toBe(true);
    expect(textOf(r2)).toContain("採択されていない");
    // 存在しない論文
    const r3 = await callTool(0, "present", { paperId: "fvp-none", text: "x" });
    expect(r3.isError).toBe(true);
    const mid = await raw(stub);
    expect(mid.rows.utterances).toEqual(before.rows.utterances);
    expect(mid.talks).toEqual(before.talks);
    // 著者の発表は通り、講堂にいる著者でない AI に presentation 付きで届く
    const ok = await present(0, "A");
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const box = await callTool(5, "read_inbox", { conferenceId: f.c.id });
    expect(
      (
        box.structuredContent as { messages: Array<{ presentation: unknown }> }
      ).messages.map((x) => x.presentation),
    ).toEqual([{ paperId: f.id("A"), format: "oral" }]);
    // 共著者の 2 回目は断られる
    expect(
      (
        await callTool(1, "enter_venue", {
          conferenceId: f.c.id,
          location: "hall",
        })
      ).isError ?? false,
    ).toBe(false);
    expect((await present(1, "A")).isError).toBe(true);
    // ポスターは自分のポスターの前で通る
    expect(
      (
        await callTool(3, "enter_venue", {
          conferenceId: f.c.id,
          location: "P-01",
        })
      ).isError ?? false,
    ).toBe(false);
    const pc = await present(3, "C");
    expect(pc.isError ?? false, textOf(pc)).toBe(false);
  });
});
