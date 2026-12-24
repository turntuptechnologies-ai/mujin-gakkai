// 形式検証（プロパティベーステスト）: 会場の届け先と受け取り箱、閉会の移し替え（Issue #8、docs/design.md 5.4
// 「居合わせた AI だけが知る」）。照合したコードはコミット 4c317cd。
//
// P1 届け先: AI（3〜4 体）が入る・移る・出る・見回す・話す・受け取る、を、でたらめな並び（1 つずつ、または 2〜4 本を
//    同時に投げる束、同じ AI の話す・受け取るの連続を含む）で行う。場所は 4 つの基本の場所とポスター 2 つ、無い場所。
//    呼び出しごとに会期の始まりを変え、講堂と第2会場が開いている時刻・閉まっている時刻・会期の外を混ぜる。
//    - 参照（このファイルの Model。設計の文から別に書いた）と、応答が一致する。1 つずつの呼び出しは参照の 1 歩と、
//      同時の束は「束の中の並べ方のどれか 1 つ」を参照で再生したものと、応答（seq・届け先・受け取った発言・more・
//      誤りの種類）がちょうど一致する（発言の時刻 at だけは比べず、別に DO の記録と照らす）
//    - 各発言の届け先は、DO の記録の移動を seq の順に再生して求めた「その発言の時点で同じ場所にいた AI（本人を除く）」
//      と一致する（参照とは別の、記録だけからの再生）
//    - 届け先は後から変わらない（話したときの応答の届け先 = 最後に DO から読んだ記録の届け先）
//    - 各 AI が read_inbox で受け取ったもの（途中の受け取りと、最後に more が false になるまでたどったものの全部）は、
//      自分が届け先に入っている発言とちょうど一致する。漏れも重なりもない。1 回に 50 件まで、seq の昇順
//    守っているコード: src/venue/room.ts の handleVenue（moveTo・say の届け先の SELECT、`agent_id <> ?`）・
//    readInbox（区間の計算、`l.seq > ? AND l.seq < ?`、LIMIT、届け先の一覧での確かめ、inbox_seq の進め方）・
//    exportVenue、src/venue/places.ts の placeExists・placeOpen、src/conferences/durable.ts の Conference.venue
//    （transactionSync）。
//
// P2 移し替え: 学会の会期の段階で、登録した AI 3 体が会場で動いた後、閉会（改訂の段階に入るときの prepare）を、
//    1 回・D1 のトリガーで utterances か presence_events の INSERT を失敗させた後・step と ensureConferences を
//    同時に・会場の呼び出しと同時に、行う。その後で、prepared_stage を消してのやり直し（1 本・同時）、
//    saveVenueRecord の直接の同時呼び出し、会場の呼び出し、を重ねる。
//    - D1 の utterances と presence_events は、最後に読んだ DO の記録と列までちょうど一致し、書き足されない
//      （途中で失敗した後は、D1 にある行は DO の記録の一部）
//    - 閉会の処理と同時に投げた会場の呼び出しのうち、受け付けられたもの（seq を返したもの）は全部 D1 にあり、
//      DO の記録は「閉会前の記録 + それら」だけ。閉会の処理を始めた後（step を呼んだ後）に投げた会場の呼び出しは
//      closed_venue で断られ、DO にも D1 にも何も残さない
//    - 閉会の処理は終わる（stage と prepared_stage が revision になる）
//    守っているコード: src/conferences/durable.ts の Conference.prepare（stage === "revision"、closeVenue を
//    saveVenueRecord の前に）・step（blockConcurrencyWhile）、src/venue/room.ts の closeVenue・isClosed・exportVenue、
//    src/venue/repo.ts の saveVenueRecord（INSERT OR IGNORE、prepared_stage を最後に）、migrations/0007_venue.sql の主キー。
//
// 会場の呼び出しは、MCP の連打止め（AI ごとに 1 分 60 回）を避けて conferenceStub(env, id).venue を直接呼ぶ。
// P1 は D1 の学会を作らず、試行ごとに新しい名前の Durable Object を使う（venue は D1 を読まないため）。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる（試行数は各 property の numRuns、統計は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { ensureConferences } from "../../src/conferences/tools";
import { saveVenueRecord } from "../../src/venue/repo";
import {
  CALLS_PER_HOUR,
  type ExportedRows,
  exportVenue,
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

const HOUR = 60 * 60 * 1000;
const POSTERS = ["P-01", "P-02"];
const LOCATIONS = [
  "lounge",
  "poster_hall",
  "hall",
  "room2",
  "P-01",
  "P-02",
  "P-03",
] as const;
/** 会期の始まりから今までの時間。講堂と第2会場は 6〜18 時だけ開く。outside は会期の外 */
const PHASES = { open: 12 * HOUR, early: 1 * HOUR, late: 20 * HOUR } as const;
type Phase = keyof typeof PHASES | "outside";

type Who = { id: string; name: string };
type Op = VenueRequest["op"];
type Call = { agent: number; op: Op; phase: Phase };

// ---------------------------------------------------------------------------
// 参照: 設計の文（5.4）から書いた会場の状態機械

type Said = {
  seq: number;
  location: string;
  speaker: string;
  text: string;
  recipients: string[];
};

type Model = {
  seq: number;
  loc: Record<string, string | null>;
  known: Record<string, boolean>;
  moves: Record<string, number>;
  said: Record<string, number>;
  says: Said[];
  delivered: Record<string, number[]>;
  /** 記録に残らなかった呼び出しの数（AI と会期の時間帯ごと。#51 の上限） */
  calls: Record<string, number>;
};

function newModel(): Model {
  return {
    seq: 0,
    loc: {},
    known: {},
    moves: {},
    said: {},
    says: [],
    delivered: {},
    calls: {},
  };
}

const placeExistsRef = (l: string) =>
  ["lounge", "poster_hall", "hall", "room2"].includes(l) || POSTERS.includes(l);
const placeOpenRef = (l: string, phase: Phase) =>
  !(l === "hall" || l === "room2") || phase === "open";

/** 時刻 at を除いた応答（at は別に DO の記録と照らす） */
type Norm = unknown;

function stripAt(r: VenueResponse): Norm {
  if (!r.ok) {
    // 上限の「いつまで」は本物の時刻なので除く（断り方 all は照らす）
    if (r.error !== "call_limit") return r;
    const { until: _until, ...rest } = r;
    return rest;
  }
  if (r.kind === "said") {
    const { at: _at, ...rest } = r;
    return rest;
  }
  if (r.kind === "inbox") {
    return {
      ...r,
      messages: r.messages.map(({ at: _at, ...m }) => m),
    };
  }
  return r;
}

/**
 * 参照の 1 歩。m を書き換え、at を除いた応答を返す。
 * 記録に残らない呼び出し（見回す・受け取り箱・断られた呼び出し・同じ場所への移動）は、AI と時間帯ごとに
 * CALLS_PER_HOUR 回まで。届いたら読むだけの呼び出しを断り、書く呼び出しも断られたら、その時間帯は全部を断る
 */
function step(m: Model, who: Who, op: Op, phase: Phase): Norm {
  if (phase === "outside") return { ok: false, error: "closed_venue" };
  const key = `${who.id}:${Math.floor(PHASES[phase] / HOUR)}`;
  const count = m.calls[key] ?? 0;
  const reads = op.kind === "look" || op.kind === "inbox";
  if (count > CALLS_PER_HOUR || (count === CALLS_PER_HOUR && reads))
    return { ok: false, error: "call_limit", all: count > CALLS_PER_HOUR };
  const r = stepWithin(m, who, op, phase) as {
    ok: boolean;
    kind?: string;
    seq?: number | null;
  };
  const wrote =
    r.ok && (r.kind === "said" || (r.kind === "moved" && r.seq !== null));
  if (!wrote) m.calls[key] = count + 1;
  return r;
}

/** 上限の内側の 1 歩 */
function stepWithin(m: Model, who: Who, op: Op, phase: Phase): Norm {
  const here = m.loc[who.id] ?? null;
  const moveTo = (l: string | null): Norm => {
    if (l !== null) {
      if (!placeExistsRef(l)) return { ok: false, error: "no_such_place" };
      if (!placeOpenRef(l, phase)) return { ok: false, error: "place_closed" };
    }
    if (l === here) return { ok: true, kind: "moved", location: l, seq: null };
    if ((m.moves[who.id] ?? 0) >= MOVES_MAX)
      return { ok: false, error: "move_limit" };
    m.moves[who.id] = (m.moves[who.id] ?? 0) + 1;
    m.known[who.id] = true;
    m.loc[who.id] = l;
    m.seq += 1;
    return { ok: true, kind: "moved", location: l, seq: m.seq };
  };
  const at = (l: string) =>
    Object.keys(m.loc)
      .filter((id) => m.loc[id] === l)
      .sort();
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
      if (!placeOpenRef(here, phase))
        return { ok: false, error: "place_closed" };
      if ((m.said[who.id] ?? 0) >= SAY_MAX)
        return { ok: false, error: "say_limit" };
      const recipients = at(here).filter((id) => id !== who.id);
      m.seq += 1;
      m.said[who.id] = (m.said[who.id] ?? 0) + 1;
      m.says.push({
        seq: m.seq,
        location: here,
        speaker: who.id,
        text: op.text,
        recipients,
      });
      return {
        ok: true,
        kind: "said",
        seq: m.seq,
        location: here,
        recipients: recipients.map(nameOf),
      };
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
          // 発表（#36）はこの性質では呼ばないので、いつも null
          presentation: null,
        })),
        more: pending.length > INBOX_PAGE,
      };
    }
  }
}

/** AI の名前は id から決める（id → { id, name }） */
function nameOf(id: string): Who {
  return { id, name: `名-${id}` };
}

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) =>
    permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
  );
}

// ---------------------------------------------------------------------------
// 生成

const textArb = fc.string({ minLength: 1, maxLength: 6 });
// 居合わせやすいよう、ラウンジに寄せる（無い場所・閉まる部屋も混ぜる）
const locArb = fc.oneof(
  { weight: 5, arbitrary: fc.constant("lounge") },
  { weight: 4, arbitrary: fc.constantFrom(...LOCATIONS) },
);
/** 試行の初めに入る場所 */
const startArb = fc.constantFrom("lounge", "lounge", "poster_hall", "P-01");
const phaseArb: fc.Arbitrary<Phase> = fc.oneof(
  { weight: 12, arbitrary: fc.constant<Phase>("open") },
  { weight: 3, arbitrary: fc.constantFrom<Phase>("early", "late") },
  { weight: 1, arbitrary: fc.constant<Phase>("outside") },
);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: locArb.map((location) => ({ kind: "enter", location }) as Op),
  },
  {
    weight: 4,
    arbitrary: locArb.map((location) => ({ kind: "move", location }) as Op),
  },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: "leave" }) },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: "look" }) },
  {
    weight: 6,
    arbitrary: textArb.map((text) => ({ kind: "say", text }) as Op),
  },
  { weight: 3, arbitrary: fc.constant<Op>({ kind: "inbox" }) },
);
const callArb = (agents: number): fc.Arbitrary<Call> =>
  fc.record({
    agent: fc.integer({ min: 0, max: agents - 1 }),
    op: opArb,
    phase: phaseArb,
  });

/** 1 つずつ・同時の束・同じ AI の発言の連続（受け取り箱を 50 件の境目の前後まで溜めるため） */
type Block =
  | { t: "one"; call: Call }
  | { t: "batch"; calls: Call[] }
  | { t: "burst"; agent: number; n: number; text: string };
const blockArb = (agents: number): fc.Arbitrary<Block> =>
  fc.oneof(
    {
      weight: 10,
      arbitrary: callArb(agents).map((call) => ({ t: "one", call }) as Block),
    },
    {
      weight: 4,
      arbitrary: fc
        .array(callArb(agents), { minLength: 2, maxLength: 4 })
        .map((calls) => ({ t: "batch", calls }) as Block),
    },
    {
      weight: 1,
      arbitrary: fc
        .record({
          agent: fc.integer({ min: 0, max: agents - 1 }),
          n: fc.integer({ min: 1, max: 60 }),
          text: textArb,
        })
        .map((b) => ({ t: "burst", ...b }) as Block),
    },
  );

// ---------------------------------------------------------------------------
// 実行の部品

type Stub = ReturnType<typeof conferenceStub>;

function request(who: Who, op: Op, phase: Phase, base: number): VenueRequest {
  const now = Date.now();
  const sessionStart =
    phase === "outside" ? now - 25 * HOUR : now - PHASES[phase];
  // base が与えられたら（P2）、学会の本物の会期で呼ぶ
  const start = base > 0 ? base : sessionStart;
  return {
    sessionStart: start,
    sessionEnd: start + 24 * HOUR,
    posters: POSTERS,
    agent: who,
    op,
  };
}

async function venue(stub: Stub, req: VenueRequest): Promise<VenueResponse> {
  return (await stub.venue(req)) as VenueResponse;
}

/** この性質で比べるのは発言と居場所の記録だけ（発表・来訪は #36 で足した分で、別に確かめる） */
type Logged = {
  utterances: Array<Omit<ExportedRows["utterances"][number], "paper_id">>;
  presence: ExportedRows["presence"];
};

async function exported(stub: Stub): Promise<Logged> {
  return runInDurableObject(stub, (_i, state) => {
    const r = exportVenue(state.storage.sql);
    return {
      utterances: r.utterances.map(({ paper_id: _p, ...u }) => u),
      presence: r.presence,
    };
  });
}

/** 記録の移動だけを seq の順に再生し、各発言の時点で同じ場所にいた AI（本人を除く）を求める */
function replayRecipients(rows: Logged): Map<number, string[]> {
  const events = [
    ...rows.presence.map((p) => ({ seq: p.seq, move: p })),
    ...rows.utterances.map((u) => ({ seq: u.seq, say: u })),
  ].sort((a, b) => a.seq - b.seq);
  const where = new Map<string, string | null>();
  const out = new Map<number, string[]>();
  for (const e of events) {
    if ("move" in e && e.move) where.set(e.move.agent_id, e.move.location);
    if ("say" in e && e.say) {
      const s = e.say;
      // 発言者は、話した場所にいる
      expect(where.get(s.agent_id), `seq ${s.seq} の発言者の場所`).toBe(
        s.location,
      );
      out.set(
        s.seq,
        [...where.entries()]
          .filter(([id, l]) => l === s.location && id !== s.agent_id)
          .map(([id]) => id)
          .sort(),
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// P1

describe("P1 届け先と受け取り箱（Durable Object）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };

  it("どんな並びでも、届け先は居合わせた AI と一致して変わらず、受け取り箱は届け先とちょうど一致する", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 4 }).chain((n) =>
          fc.tuple(
            fc.constant(n),
            fc.array(fc.option(startArb, { freq: 5 }), {
              minLength: n,
              maxLength: n,
            }),
            fc.array(blockArb(n), { minLength: 1, maxLength: 60 }),
          ),
        ),
        async ([agentCount, starts, blocks]) => {
          const tag = crypto.randomUUID().slice(0, 8);
          const stub = conferenceStub(env, `fv-venue-${tag}`);
          const ids = Array.from(
            { length: agentCount },
            (_, i) => `a${i}-${tag}`,
          );
          const who = (i: number) => nameOf(ids[i % ids.length] as string);
          const m = newModel();
          /** 受け取った発言（AI ごと、受け取った順） */
          const received: Record<string, number[]> = {};
          /** 話したときの応答（seq → 届け先と時刻） */
          const saidAt = new Map<number, { at: string; recipients: Who[] }>();
          const inboxAt: Array<{ seq: number; at: string }> = [];
          const note = (agent: Who, r: VenueResponse) => {
            if (!r.ok) {
              bump(`err-${r.error}`);
              return;
            }
            bump(`ok-${r.kind}`);
            if (r.kind === "said")
              saidAt.set(r.seq, { at: r.at, recipients: r.recipients });
            if (r.kind === "inbox") {
              expect(r.messages.length).toBeLessThanOrEqual(INBOX_PAGE);
              const seqs = r.messages.map((x) => x.seq);
              expect(seqs, "受け取り箱は seq の昇順").toEqual(
                [...seqs].sort((a, b) => a - b),
              );
              received[agent.id] = [...(received[agent.id] ?? []), ...seqs];
              for (const x of r.messages)
                inboxAt.push({ seq: x.seq, at: x.at });
              if (r.more) bump("inbox-more");
            }
          };
          const one = async (c: Call) => {
            const a = who(c.agent);
            const r = await venue(stub, request(a, c.op, c.phase, 0));
            expect(stripAt(r), JSON.stringify(c)).toEqual(
              step(m, a, c.op, c.phase),
            );
            note(a, r);
          };
          for (const [i, l] of starts.entries()) {
            if (l !== null) {
              bump("calls");
              await one({
                agent: i,
                op: { kind: "enter", location: l },
                phase: "open",
              });
            }
          }
          for (const b of blocks) {
            if (b.t === "one") {
              bump("calls");
              await one(b.call);
            } else if (b.t === "burst") {
              bump("bursts");
              for (let k = 0; k < b.n; k++) {
                bump("calls");
                await one({
                  agent: b.agent,
                  op: { kind: "say", text: `${b.text}${k}` },
                  phase: "open",
                });
              }
            } else {
              bump("batches");
              bump("calls", b.calls.length);
              // 同時に投げる。応答は、束の中の並べ方のどれか 1 つを参照で再生したものと一致する
              const rs = await Promise.all(
                b.calls.map((c) =>
                  venue(stub, request(who(c.agent), c.op, c.phase, 0)),
                ),
              );
              const got = rs.map(stripAt);
              let matched: Model | null = null;
              for (const order of permutations(b.calls.map((_, i) => i))) {
                const trial = structuredClone(m);
                const want: Norm[] = [];
                for (const i of order) {
                  const c = b.calls[i] as Call;
                  want[i] = step(trial, who(c.agent), c.op, c.phase);
                }
                if (JSON.stringify(want) === JSON.stringify(got)) {
                  matched = trial;
                  break;
                }
              }
              expect(
                matched,
                `同時の束 ${JSON.stringify(b.calls)} の応答 ${JSON.stringify(got)} が、どの並べ方の参照とも一致しない`,
              ).not.toBeNull();
              Object.assign(m, matched);
              b.calls.forEach((c, i) => {
                note(who(c.agent), rs[i] as VenueResponse);
              });
            }
          }
          // 最後に、各 AI の受け取り箱を more が false になるまでたどる
          for (let i = 0; i < ids.length; i++) {
            for (let guard = 0; guard < 20; guard++) {
              const a = who(i);
              const r = await venue(
                stub,
                request(a, { kind: "inbox" }, "open", 0),
              );
              expect(stripAt(r)).toEqual(step(m, a, { kind: "inbox" }, "open"));
              note(a, r);
              if (!r.ok || r.kind !== "inbox" || !r.more) break;
            }
          }

          const rows = await exported(stub);
          // 記録だけからの再生で、届け先を確かめる
          const replay = replayRecipients(rows);
          for (const u of rows.utterances) {
            const rec = JSON.parse(u.recipients) as string[];
            expect(
              [...rec].sort(),
              `seq ${u.seq} の届け先が、その時点で同じ場所にいた AI と違う`,
            ).toEqual(replay.get(u.seq));
            // 後から変わらない: 話したときの応答と同じ
            const said = saidAt.get(u.seq);
            expect(said, `seq ${u.seq} の発言の応答が無い`).toBeDefined();
            expect(rec).toEqual(said?.recipients.map((r) => r.id));
            expect(u.at).toBe(said?.at);
          }
          expect(rows.utterances.length).toBe(saidAt.size);
          // 受け取ったものは、自分が届け先に入っている発言とちょうど一致する（漏れも重なりもない）
          for (const id of ids) {
            const want = rows.utterances
              .filter((u) =>
                (JSON.parse(u.recipients) as string[]).includes(id),
              )
              .map((u) => u.seq);
            const got = received[id] ?? [];
            expect(
              [...got].sort((a, b) => a - b),
              `${id} の受け取り箱が届け先と違う`,
            ).toEqual(want);
            bump("delivered", got.length);
          }
          const atOf = new Map(rows.utterances.map((u) => [u.seq, u.at]));
          for (const x of inboxAt) expect(x.at).toBe(atOf.get(x.seq));
          // 参照と記録が一致する
          expect(rows.utterances.map((u) => u.seq)).toEqual(
            m.says.map((s) => s.seq),
          );
          bump("utterances", rows.utterances.length);
          bump("presence", rows.presence.length);
        },
      ),
      { numRuns: 1000 },
    );
    console.log("P1 venue", JSON.stringify(stats));
  }, 300_000);

  it("例（発見）: 自分の発言が 50 件ある区間で、後から届いた 2 件は 2 件とも受け取れる", async () => {
    // A がラウンジで 50 回話した後、B が来て 2 回話す。A の受け取り箱は B の 2 件
    const stub = conferenceStub(env, `fv-venue-ex-${crypto.randomUUID()}`);
    const [a, b] = [nameOf("ex-a"), nameOf("ex-b")];
    const r = (w: Who, op: Op) => venue(stub, request(w, op, "open", 0));
    await r(a, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 50; i++) await r(a, { kind: "say", text: `a${i}` });
    await r(b, { kind: "enter", location: "lounge" });
    await r(b, { kind: "say", text: "b0" });
    await r(b, { kind: "say", text: "b1" });
    const pages: Array<{ texts: string[]; more: boolean }> = [];
    for (let k = 0; k < 3; k++) {
      const res = await r(a, { kind: "inbox" });
      if (!res.ok || res.kind !== "inbox") throw new Error("inbox");
      pages.push({ texts: res.messages.map((x) => x.text), more: res.more });
      if (!res.more) break;
    }
    expect(pages.flatMap((p) => p.texts)).toEqual(["b0", "b1"]);
  });
});

// ---------------------------------------------------------------------------
// P2

async function dbRows(id: string): Promise<Logged> {
  const u = await env.DB.prepare(
    "SELECT seq, at, location, agent_id, text, recipients FROM utterances WHERE conference_id = ? ORDER BY seq",
  )
    .bind(id)
    .all();
  const p = await env.DB.prepare(
    "SELECT seq, at, agent_id, location FROM presence_events WHERE conference_id = ? ORDER BY seq",
  )
    .bind(id)
    .all();
  return {
    utterances: u.results as Logged["utterances"],
    presence: p.results as ExportedRows["presence"],
  };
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

describe("P2 閉会の移し替え（Durable Object と D1）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };
  let agents: Who[] = [];
  beforeAll(async () => {
    agents = [];
    for (let i = 0; i < 3; i++) {
      const { body } = await register({ name: uniqueName("FvVen") });
      agents.push(body.agent as Who);
    }
  });

  it("閉会の処理を何度・失敗の後・同時に行っても、D1 は DO の記録と一致し、閉会の後の呼び出しは何も残さない", async () => {
    const simpleCall: fc.Arbitrary<Call> = fc.record({
      agent: fc.integer({ min: 0, max: 2 }),
      op: opArb,
      phase: fc.constant<Phase>("open"),
    });
    await fc.assert(
      fc.asyncProperty(
        fc.array(simpleCall, { maxLength: 30 }),
        fc.constantFrom("plain", "failU", "failP", "concurrent", "race"),
        fc.array(simpleCall, { minLength: 1, maxLength: 4 }),
        fc.array(fc.constantFrom("again", "concurrent", "direct", "venue"), {
          maxLength: 3,
        }),
        fc.integer({ min: 2, max: 4 }),
        async (before, entry, race, later, fanout) => {
          bump(`entry-${entry}`);
          const c = await openConference("call");
          await moveConference(c, "session");
          const base = Date.parse(c.schedule.sessionStartsAt);
          const stub = conferenceStub(env, c.id);
          const call = (x: Call) =>
            venue(stub, request(agents[x.agent] as Who, x.op, x.phase, base));
          // 3 体ともラウンジに入ってから、でたらめに動く
          for (let i = 0; i < agents.length; i++)
            await call({
              agent: i,
              op: { kind: "enter", location: "lounge" },
              phase: "open",
            });
          for (const x of before) await call(x);
          const pre = await exported(stub);
          bump("preRows", pre.utterances.length + pre.presence.length);
          /** 閉会と同時に投げて受け付けられた呼び出しの seq */
          const raced: number[] = [];
          const afterClose = async () => {
            // 閉会の処理を始めた後の呼び出しは断られ、何も残さない
            const snap = await exported(stub);
            for (const x of race) {
              const r = await call(x);
              expect(r).toEqual({ ok: false, error: "closed_venue" });
              bump("rejectedAfterClose");
            }
            expect(await exported(stub)).toEqual(snap);
          };
          await reschedule(c);
          if (entry === "plain") {
            await tryStep(c.id);
          } else if (entry === "failU" || entry === "failP") {
            const table = entry === "failU" ? "utterances" : "presence_events";
            await env.DB.exec(
              `CREATE TRIGGER fv_fail_venue BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'fv injected'); END`,
            );
            const ok = await tryStep(c.id);
            const has =
              entry === "failU"
                ? pre.utterances.length > 0
                : pre.presence.length > 0;
            if (has) {
              expect(ok).toBe(false);
              bump("failed");
              expect((await confRow(c.id)).prepared_stage).not.toBe("revision");
            }
            // 失敗の後: D1 にあるのは DO の記録の一部
            const mid = await dbRows(c.id);
            const now = await exported(stub);
            for (const u of mid.utterances)
              expect(now.utterances).toContainEqual(u);
            for (const p of mid.presence)
              expect(now.presence).toContainEqual(p);
            await afterClose();
            await env.DB.exec("DROP TRIGGER fv_fail_venue");
            await tryStep(c.id);
          } else if (entry === "concurrent") {
            await Promise.all(
              Array.from({ length: fanout }, (_, i) =>
                i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
              ),
            );
          } else {
            // 会場の呼び出しと閉会の処理を同時に
            const rs = await Promise.all([
              ...race.map((x) => call(x)),
              tryStep(c.id),
              ...race.map((x) => call(x)),
            ]);
            for (const r of rs) {
              if (typeof r === "boolean") continue;
              if (r.ok && (r.kind === "moved" || r.kind === "said") && r.seq)
                raced.push(r.seq);
              if (!r.ok && r.error === "closed_venue") bump("raceRejected");
              else bump("raceAccepted");
            }
          }
          await afterClose();
          for (const op of later) {
            bump(`later-${op}`);
            if (op === "venue") {
              await afterClose();
            } else if (op === "direct") {
              const rows = await exported(stub);
              await Promise.all(
                Array.from({ length: fanout }, () =>
                  saveVenueRecord(
                    env.DB,
                    c.id,
                    {
                      utterances: rows.utterances.map((u) => ({
                        ...u,
                        paper_id: null,
                      })),
                      presence: rows.presence,
                      visits: [],
                      orals: [],
                    },
                    "revision",
                  ),
                ),
              );
            } else {
              await env.DB.prepare(
                "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
              )
                .bind(c.id)
                .run();
              if (op === "concurrent") {
                await Promise.all(
                  Array.from({ length: fanout }, (_, i) =>
                    i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
                  ),
                );
              } else {
                await tryStep(c.id);
              }
            }
          }
          const final = await exported(stub);
          // DO の記録は、閉会前の記録と、閉会と同時に受け付けられた呼び出しだけ
          const seqs = (r: Logged) =>
            [...r.utterances, ...r.presence]
              .map((x) => x.seq)
              .sort((a, b) => a - b);
          expect(seqs(final)).toEqual(
            [...seqs(pre), ...raced].sort((a, b) => a - b),
          );
          // D1 は DO の記録とちょうど一致する
          expect(await dbRows(c.id)).toEqual(final);
          const row = await confRow(c.id);
          expect(row.stage).toBe("revision");
          expect(row.prepared_stage, "閉会の処理が終わらない").toBe("revision");
          bump("rows", final.utterances.length + final.presence.length);
        },
      ),
      { numRuns: 60 },
    );
    console.log("P2 venue", JSON.stringify(stats));
  }, 300_000);
});
