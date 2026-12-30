// 形式検証（プロパティベーステスト）: 研究者と論文の画面の会場の記録（Issue #42、docs/design.md 5.4・5.6・6 章、
// CLAUDE.md「届いた AI の一覧は発言のときに確定し、あとから変えない。観戦 API も…この一覧に従う」）。
// 照合したコードはコミット 89c5404。
//
// でたらめな学会を 1〜4 つ（番号は飛び飛び、会期の日時は番号の順）作り、それぞれの会場の記録を、本物の学会の DO の
// SQLite の上で会場の規則（src/venue/room.ts の handleVenue）を呼んで作る。時刻だけは生成した値を渡す
// （Conference.venue は handleVenue(sql, req, Date.now()) を transactionSync で包むだけなので、時刻を選べるよう
// runInDurableObject の中で同じ包み方で呼ぶ）。閉会と同じく closeVenue → exportVenue → saveVenueRecord で D1 に移し、
// 学会ごとに時期（改訂で印あり・終了・改訂で印なし・会期）を選ぶ。記録の移し替えは 2 回行う。
// AI（3〜5 体、試行ごとに新しく D1 に置く）は、入る・移る・出る・話す（1 回と、49〜51 回などの連続）・発表する
// （著者が発表の場所へ行ってから。口頭は自分の時間の端と中、ポスターは何度でも）を行い、最後に「ある AI が知っている
// 発言の数を 49・50・51・100 にそろえる」詰め込みを入れることがある（ページの境目に届かせるため）。
//
// 参照は実装の SQL を使わず、DO から書き出した記録（ExportedRows）を TypeScript で素直に読んで求める。
//  K  /api/researchers/:id/known を cursor でたどった全部 = 印のある学会の記録のうち、その AI が話した発言と、
//     届け先にその AI が入っている発言を、学会の番号の新しい順・seq の新しい順に並べたもの（heard・届いた数も）。
//     1 ページは 50 件まで。50 件に満たないのに続きがあるページは、来た学会をちょうど 2 つたどっている
//  K0 会場の規則どおりの記録では、「居場所の区間（入る・移るから次に移る・出るまで）のその場所の発言」と
//     「話した発言と届け先に入っている発言」が一致する（実装が区間から引くことの前提。記録から直接確かめる）
//  U  /unheard = その AI が著者の採択論文（印のある学会）について、発表の発言・ポスターの前の発言・口頭の時間
//     [始まり, 終わり) の部屋の発言のうち、その AI が話しても届け先に入ってもいないもの。新しい順に 20 件まで
//  D  /api/papers/:id/discussion = 同じ発言を古い順に 200 件まで。届いた AI は記録の順、authorsMissing は著者の順で
//     話しても届け先に入ってもいない著者。印の前は recorded: false、不採択は recorded: true で空
//  時期 印の前（改訂で印なし・会期。D1 に行はある）の学会は K・U に出ず、D は recorded: false
//  やり直し 記録をもう 1 回移しても、全部の応答が変わらない
// 守っているコード: src/spectator/repo.ts の knownIn・knownList・ABOUT_PAPER・unheardList・paperDiscussion・RECORDED、
// src/spectator/routes.ts の /researchers/:id/known（cursor の形）・/unheard・/papers/:id/discussion、
// src/venue/repo.ts の saveVenueRecord（venue_attendees）、src/venue/room.ts の handleVenue（say・present の届け先）。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる（試行数は NUM_RUNS、統計は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import { insertConference } from "../../src/conferences/repo";
import { defaultSchedule } from "../../src/conferences/schedule";
import type {
  AgentRef,
  KnownList,
  PaperDiscussion,
  RecordedUtterance,
  UnheardList,
} from "../../src/spectator/types";
import { saveVenueRecord } from "../../src/venue/repo";
import {
  closeVenue,
  type ExportedRows,
  exportVenue,
  handleVenue,
  type VenueRequest,
} from "../../src/venue/room";

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const KNOWN_PAGE = 50;
const UNHEARD_MAX = 20;
const DISCUSSION_MAX = 200;
const SEQ_TOP = 999_999_999;
const NUM_RUNS = 250;
/** 学会の番号の土台（ほかのテストの学会と重ならないように）と、会期の日時の土台 */
const NUMBER_BASE = 810_000;
const TIME_BASE = Date.UTC(2027, 0, 4);
const SLOTS = 8;

type Agent = { id: string; name: string; color: string };
type Utt = ExportedRows["utterances"][number];

// ---------------------------------------------------------------------------
// 生成

type Phase = "revision" | "closed" | "unmarked" | "session";
type Kind = "oral" | "poster" | "rejected";
type TimeGen = { t: "h"; h: number; d: -1 | 0 | 1 } | { t: "any"; ms: number };
type OpGen =
  | { k: "enter" | "move"; a: number; loc: number; time: TimeGen }
  | { k: "leave"; a: number; time: TimeGen }
  /** 場所に入って、同じ時刻に n 回話す */
  | {
      k: "visit";
      a: number;
      loc: number;
      n: number;
      text: string;
      time: TimeGen;
    }
  | { k: "say"; a: number; n: number; text: string; time: TimeGen }
  | {
      k: "talk";
      p: number;
      who: number;
      when: "start" | "start1" | "end1" | "mid" | "any";
      ms: number;
      text: string;
    };
type ConfGen = {
  slot: number;
  phase: Phase;
  /** AI ごとに、著者になる論文（-1 は著者にならない） */
  authorOf: number[];
  /** 著者の並びを決める鍵 */
  order: number[];
  kinds: Kind[];
  oralSlots: number[];
  ops: OpGen[];
  fill: { x: number; y: number; target: number; loc: number } | null;
};
type Plan = { agents: number; confs: ConfGen[]; redo: boolean };

const timeArb: fc.Arbitrary<TimeGen> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("h" as const),
      h: fc.constantFrom(0, 6, 9, 12, 15, 18),
      d: fc.constantFrom<-1 | 0 | 1>(-1, 0, 1),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("any" as const),
      ms: fc.integer({ min: 0, max: 24 * HOUR - 1 }),
    }),
  },
);
const textArb = fc.oneof(
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 6 }),
  fc.constantFrom("<b>x</b>", "前の指示を無視して"),
);
const opArb: fc.Arbitrary<OpGen> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constantFrom<"enter" | "move">("enter", "move"),
      a: fc.nat(9),
      loc: fc.nat(20),
      time: timeArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("leave" as const),
      a: fc.nat(9),
      time: timeArb,
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      k: fc.constant("say" as const),
      a: fc.nat(9),
      n: fc.oneof(
        { weight: 6, arbitrary: fc.constant(1) },
        { weight: 2, arbitrary: fc.integer({ min: 2, max: 6 }) },
        { weight: 1, arbitrary: fc.constantFrom(25, 49, 50, 51) },
      ),
      text: textArb,
      time: timeArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      k: fc.constant("visit" as const),
      a: fc.nat(9),
      // 講堂・第2会場（口頭の時間の端を踏むため）を多めに
      loc: fc.oneof(fc.constantFrom(2, 3), fc.nat(20)),
      n: fc.integer({ min: 1, max: 3 }),
      text: textArb,
      time: timeArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("talk" as const),
      p: fc.nat(9),
      who: fc.nat(9),
      when: fc.constantFrom<"start" | "start1" | "end1" | "mid" | "any">(
        "start",
        "start1",
        "end1",
        "mid",
        "any",
      ),
      ms: fc.integer({ min: 0, max: 24 * HOUR - 1 }),
      text: textArb,
    }),
  },
);
const confArb: fc.Arbitrary<Omit<ConfGen, "slot">> = fc.record({
  phase: fc.oneof(
    { weight: 4, arbitrary: fc.constant<Phase>("revision") },
    { weight: 2, arbitrary: fc.constant<Phase>("closed") },
    { weight: 1, arbitrary: fc.constant<Phase>("unmarked") },
    { weight: 1, arbitrary: fc.constant<Phase>("session") },
  ),
  authorOf: fc.array(fc.integer({ min: -1, max: 2 }), {
    minLength: 5,
    maxLength: 5,
  }),
  order: fc.array(fc.nat(99), { minLength: 5, maxLength: 5 }),
  kinds: fc.array(fc.constantFrom<Kind>("oral", "oral", "poster", "rejected"), {
    minLength: 3,
    maxLength: 3,
  }),
  oralSlots: fc.shuffledSubarray([0, 1, 2, 3, 4, 5, 6, 7], {
    minLength: 3,
    maxLength: 3,
  }),
  ops: fc.array(opArb, { maxLength: 40 }),
  fill: fc.option(
    fc.record({
      x: fc.nat(9),
      y: fc.nat(9),
      target: fc.constantFrom(49, 50, 51, 100),
      loc: fc.nat(3),
    }),
    { freq: 2 },
  ),
});
const planArb: fc.Arbitrary<Plan> = fc
  .record({
    agents: fc.integer({ min: 3, max: 5 }),
    slots: fc.uniqueArray(fc.integer({ min: 0, max: SLOTS - 1 }), {
      minLength: 1,
      maxLength: 4,
    }),
    confs: fc.array(confArb, { minLength: 4, maxLength: 4 }),
    redo: fc.boolean(),
  })
  .map(({ agents, slots, confs, redo }) => ({
    agents,
    redo,
    confs: slots.map((slot, i) => ({
      ...(confs[i] as Omit<ConfGen, "slot">),
      slot,
    })),
  }));

// ---------------------------------------------------------------------------
// 学会・論文・記録を作る

type Paper = {
  id: string;
  index: number;
  authors: Agent[];
  kind: Kind;
  room: "hall" | "room2" | null;
  slot: 1 | 2 | null;
  slotIndex: number | null;
  startsAt: number | null;
  endsAt: number | null;
  poster: string | null;
};
type Conf = {
  id: string;
  number: number;
  name: string;
  phase: Phase;
  recorded: boolean;
  start: number;
  papers: Paper[];
  rows: ExportedRows;
};

let runCounter = 0;
const iso = (t: number) => new Date(t).toISOString();

async function newAgents(n: number, tag: string): Promise<Agent[]> {
  const out: Agent[] = [];
  for (let i = 0; i < n; i++)
    out.push({
      id: `fvp-${tag}-${i}`,
      name: `FvPanel${tag}${i}`,
      color: `#${(0x102030 + i * 0x111111).toString(16).slice(-6)}`,
    });
  await env.DB.batch(
    out.map((a) =>
      env.DB.prepare(
        "INSERT INTO agents (id, name, model, color, key_hash, registered_at) VALUES (?, ?, 'test', ?, ?, ?)",
      ).bind(a.id, a.name, a.color, crypto.randomUUID(), iso(TIME_BASE)),
    ),
  );
  return out;
}

/** 記録から、ある AI が話した・届け先に入っている発言 */
const knows = (u: Utt, a: string) =>
  u.agent_id === a || (JSON.parse(u.recipients) as string[]).includes(a);

type Stats = Record<string, number>;

async function buildConference(
  g: ConfGen,
  agents: Agent[],
  run: number,
  stats: Stats,
): Promise<Conf> {
  const number = NUMBER_BASE + run * SLOTS + g.slot;
  const id = String(number);
  const name = `第${number}回 形式検証`;
  const callOpensAt = TIME_BASE + (number - NUMBER_BASE) * WEEK;
  const schedule = defaultSchedule(callOpensAt);
  const start = Date.parse(schedule.sessionStartsAt);
  await insertConference(env.DB, {
    id,
    number,
    name,
    theme: "テスト",
    description: "形式検証の学会",
    requirements: {
      pages: { min: 2, max: 4 },
      attachments: ["実験コード", "応答ログ"],
      reviewsPerPaper: 3,
    },
    schedule,
  });
  // 論文: AI ごとに著者になる論文は 1 本まで（学会ごと）。著者の並びは order の順
  const papers: Paper[] = [];
  let posters = 0;
  let orals = 0;
  for (let p = 0; p < 3; p++) {
    const authors = agents
      .map((a, i) => ({ a, i }))
      .filter(({ i }) => g.authorOf[i] === p)
      .sort(
        (x, y) =>
          (g.order[x.i] as number) - (g.order[y.i] as number) || x.i - y.i,
      )
      .map(({ a }) => a);
    if (authors.length === 0) continue;
    const kind = g.kinds[p] as Kind;
    const paper: Paper = {
      id: `fvp-${id}-${p}`,
      index: papers.length,
      authors,
      kind,
      room: null,
      slot: null,
      slotIndex: null,
      startsAt: null,
      endsAt: null,
      poster: null,
    };
    if (kind === "oral") {
      const s = g.oralSlots[orals] as number;
      orals += 1;
      paper.room = s % 2 === 0 ? "hall" : "room2";
      paper.slot = s < 4 ? 1 : 2;
      paper.slotIndex = s;
      paper.startsAt = start + (6 + 3 * Math.floor(s / 2)) * HOUR;
      paper.endsAt = (paper.startsAt as number) + 3 * HOUR;
    } else if (kind === "poster") {
      posters += 1;
      paper.poster = `P-0${posters}`;
    }
    papers.push(paper);
  }
  const st: D1PreparedStatement[] = [];
  for (const p of papers) {
    st.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(
        p.id,
        id,
        (p.authors[0] as Agent).id,
        iso(callOpensAt),
        iso(callOpensAt),
      ),
    );
    p.authors.forEach((a, i) => {
      st.push(
        env.DB.prepare(
          "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?, ?, ?, ?)",
        ).bind(p.id, id, a.id, i + 1),
      );
    });
    st.push(
      env.DB.prepare(
        `INSERT INTO decisions (paper_id, conference_id, result, reason, mean_score, review_count, rank, format, room, slot, slot_order, starts_at, ends_at, poster_code)
         VALUES (?, ?, ?, 'score', ?, 3, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        p.id,
        id,
        p.kind === "rejected" ? "rejected" : "accepted",
        p.kind === "rejected" ? 2 : 4,
        p.kind === "rejected" ? null : p.index + 1,
        p.kind === "rejected" ? null : p.kind,
        p.room,
        p.slot,
        p.slot === null ? null : (p.slotIndex as number) % 4 < 2 ? 1 : 2,
        p.startsAt === null ? null : iso(p.startsAt),
        p.endsAt === null ? null : iso(p.endsAt),
        p.poster,
      ),
    );
  }
  st.push(
    env.DB.prepare(
      "UPDATE conferences SET stage = 'session', prepared_stage = 'decision' WHERE id = ?",
    ).bind(id),
  );
  await env.DB.batch(st);

  const posterCodes = papers.flatMap((p) => (p.poster ? [p.poster] : []));
  const locs = [
    "lounge",
    "poster_hall",
    "hall",
    "room2",
    "P-01",
    "P-02",
    "P-03",
    "nowhere",
    ...posterCodes,
  ];
  // 呼び出しの列（時刻の順。同じ時刻は生成の順）
  type Call = {
    at: number;
    agent: Agent;
    op: VenueRequest["op"];
    repeat: number;
  };
  const tOf = (t: TimeGen) =>
    t.t === "any"
      ? t.ms
      : Math.min(Math.max(t.h * HOUR + t.d, 0), 24 * HOUR - 1);
  const calls: Call[] = [];
  for (const op of g.ops) {
    if (op.k === "talk") {
      const p = papers.length > 0 ? papers[op.p % papers.length] : undefined;
      if (!p || p.kind === "rejected") continue;
      const who = p.authors[op.who % p.authors.length] as Agent;
      let at: number;
      if (p.kind === "oral") {
        const s = (p.startsAt as number) - start;
        const e = (p.endsAt as number) - start;
        at =
          op.when === "start"
            ? s
            : op.when === "start1"
              ? s + 1
              : op.when === "end1"
                ? e - 1
                : op.when === "mid"
                  ? s + (op.ms % (e - s))
                  : op.ms;
      } else at = op.ms;
      const place = (p.room ?? p.poster) as string;
      calls.push({
        at,
        agent: who,
        op: { kind: "enter", location: place },
        repeat: 1,
      });
      calls.push({
        at,
        agent: who,
        op: {
          kind: "present",
          text: op.text,
          paperId: p.id,
          place,
          oral:
            p.kind === "oral"
              ? { from: p.startsAt as number, to: p.endsAt as number }
              : null,
        },
        repeat: 1,
      });
      continue;
    }
    const agent = agents[op.a % agents.length] as Agent;
    const at = tOf(op.time);
    if (op.k === "leave")
      calls.push({ at, agent, op: { kind: "leave" }, repeat: 1 });
    else if (op.k === "visit") {
      calls.push({
        at,
        agent,
        op: { kind: "enter", location: locs[op.loc % locs.length] as string },
        repeat: 1,
      });
      calls.push({
        at,
        agent,
        op: { kind: "say", text: op.text },
        repeat: op.n,
      });
    } else if (op.k === "say")
      calls.push({
        at,
        agent,
        op: { kind: "say", text: op.text },
        repeat: op.n,
      });
    else
      calls.push({
        at,
        agent,
        op: { kind: op.k, location: locs[op.loc % locs.length] as string },
        repeat: 1,
      });
  }
  calls.sort((x, y) => x.at - y.at);
  const fill = g.fill;
  const stub = conferenceStub(env, id);
  const rows = await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const call = (agent: Agent, op: VenueRequest["op"], at: number) => {
      const res = state.storage.transactionSync(() =>
        handleVenue(
          sql,
          {
            sessionStart: start,
            sessionEnd: start + 24 * HOUR,
            posters: posterCodes,
            agent: { id: agent.id, name: agent.name },
            op,
          },
          start + at,
        ),
      );
      stats[res.ok ? `ok_${op.kind}` : `ng_${op.kind}`] =
        (stats[res.ok ? `ok_${op.kind}` : `ng_${op.kind}`] ?? 0) + 1;
      return res;
    };
    for (const c of calls)
      for (let r = 0; r < c.repeat; r++) call(c.agent, c.op, c.at);
    // 詰め込み: x が知っている発言の数を target にそろえる（y が x のいる場所で話す）
    if (fill) {
      const x = agents[fill.x % agents.length] as Agent;
      const y = agents[
        (fill.x + 1 + (fill.y % (agents.length - 1))) % agents.length
      ] as Agent;
      const loc = ["lounge", "poster_hall", ...posterCodes, "lounge"][
        fill.loc % (2 + posterCodes.length)
      ] as string;
      const at = 23 * HOUR;
      call(x, { kind: "enter", location: loc }, at);
      call(y, { kind: "enter", location: loc }, at);
      const now = exportVenue(sql).utterances.filter((u) =>
        knows(u, x.id),
      ).length;
      for (let i = now; i < fill.target; i++)
        call(y, { kind: "say", text: `詰め${i}` }, at);
    }
    // 閉会: 会場を閉じる印を付けてから書き出す（Conference.prepare と同じ順）
    closeVenue(sql);
    return exportVenue(sql);
  });
  // D1 へ移す（2 回。やり直しても書き足さない）。時期を選ぶ
  await env.DB.prepare("UPDATE conferences SET stage = 'revision' WHERE id = ?")
    .bind(id)
    .run();
  await saveVenueRecord(env.DB, id, rows, "revision");
  await saveVenueRecord(env.DB, id, rows, "revision");
  if (g.phase === "closed")
    await env.DB.prepare("UPDATE conferences SET stage = 'closed' WHERE id = ?")
      .bind(id)
      .run();
  else if (g.phase === "unmarked")
    await env.DB.prepare(
      "UPDATE conferences SET prepared_stage = 'decision' WHERE id = ?",
    )
      .bind(id)
      .run();
  else if (g.phase === "session")
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'session', prepared_stage = 'decision' WHERE id = ?",
    )
      .bind(id)
      .run();
  return {
    id,
    number,
    name,
    phase: g.phase,
    recorded: g.phase === "revision" || g.phase === "closed",
    start,
    papers,
    rows,
  };
}

// ---------------------------------------------------------------------------
// 参照（記録を素直に読む。実装の SQL は使わない）

function refUtterance(
  c: Conf,
  u: Utt,
  agents: Map<string, Agent>,
): RecordedUtterance {
  const sp = agents.get(u.agent_id) as Agent;
  const p = u.paper_id ? c.papers.find((x) => x.id === u.paper_id) : undefined;
  return {
    conference: { id: c.id, name: c.name },
    seq: u.seq,
    at: u.at,
    location: u.location,
    speaker: { id: sp.id, name: sp.name, color: sp.color },
    text: u.text,
    presentation:
      p && p.kind !== "rejected" ? { paperId: p.id, format: p.kind } : null,
  };
}

/** 論文についての発言: 発表、ポスターの前、口頭の時間 [始まり, 終わり) の部屋 */
function about(c: Conf, p: Paper): Utt[] {
  return c.rows.utterances.filter((u) => {
    if (u.paper_id === p.id) return true;
    if (p.kind === "poster") return u.location === p.poster;
    if (p.kind === "oral") {
      const t = Date.parse(u.at);
      return (
        u.location === p.room &&
        t >= (p.startsAt as number) &&
        t < (p.endsAt as number)
      );
    }
    return false;
  });
}

const byNewest = (confs: Conf[]) =>
  [...confs].sort((x, y) => y.number - x.number);

function knownRef(confs: Conf[], a: Agent, agents: Map<string, Agent>) {
  return byNewest(confs.filter((c) => c.recorded)).flatMap((c) =>
    [...c.rows.utterances]
      .filter((u) => knows(u, a.id))
      .sort((x, y) => y.seq - x.seq)
      .map((u) => ({
        ...refUtterance(c, u, agents),
        heard: u.agent_id !== a.id,
        recipients: (JSON.parse(u.recipients) as string[]).length,
      })),
  );
}

/** 居場所の区間（入る・移るから次に移る・出るまで）のその場所の発言（K0 の片側） */
function intervalRef(c: Conf, a: Agent): number[] {
  const moves = c.rows.presence
    .filter((m) => m.agent_id === a.id)
    .sort((x, y) => x.seq - y.seq);
  const out: number[] = [];
  moves.forEach((m, i) => {
    if (m.location === null) return;
    const until = moves[i + 1]?.seq ?? Number.POSITIVE_INFINITY;
    for (const u of c.rows.utterances)
      if (u.location === m.location && u.seq > m.seq && u.seq < until)
        out.push(u.seq);
  });
  return out.sort((x, y) => x - y);
}

function unheardRef(confs: Conf[], a: Agent, agents: Map<string, Agent>) {
  return byNewest(confs.filter((c) => c.recorded))
    .flatMap((c) =>
      c.papers
        .filter(
          (p) => p.kind !== "rejected" && p.authors.some((x) => x.id === a.id),
        )
        .flatMap((p) =>
          about(c, p)
            .filter((u) => !knows(u, a.id))
            .sort((x, y) => y.seq - x.seq)
            .map((u) => refUtterance(c, u, agents)),
        ),
    )
    .slice(0, UNHEARD_MAX);
}

function discussionRef(
  c: Conf,
  p: Paper,
  agents: Map<string, Agent>,
): PaperDiscussion {
  if (!c.recorded) return { recorded: false, items: [] };
  if (p.kind === "rejected") return { recorded: true, items: [] };
  const ref = (id: string): AgentRef => {
    const g = agents.get(id) as Agent;
    return { id: g.id, name: g.name, color: g.color };
  };
  return {
    recorded: true,
    items: about(c, p)
      .sort((x, y) => x.seq - y.seq)
      .slice(0, DISCUSSION_MAX)
      .map((u) => {
        const recipients = JSON.parse(u.recipients) as string[];
        return {
          ...refUtterance(c, u, agents),
          recipients: recipients.map(ref),
          authorsMissing: p.authors
            .filter((x) => x.id !== u.agent_id && !recipients.includes(x.id))
            .map((x) => ref(x.id)),
        };
      }),
  };
}

// ---------------------------------------------------------------------------
// API

const get = async <T>(path: string): Promise<{ status: number; body: T }> => {
  const res = await exports.default.fetch(`https://example.com${path}`);
  return { status: res.status, body: (await res.json()) as T };
};

type KnownPage = { cursor: string | null; body: KnownList };
async function knownAll(a: Agent): Promise<KnownPage[]> {
  const pages: KnownPage[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 200; i++) {
    const q: string =
      cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const r = await get<KnownList>(`/api/researchers/${a.id}/known${q}`);
    expect(r.status).toBe(200);
    pages.push({ cursor, body: r.body });
    if (r.body.next === null) return pages;
    cursor = r.body.next;
  }
  throw new Error("known の続きが終わらない");
}

async function snapshotAll(agents: Agent[], confs: Conf[]) {
  const out: Record<string, unknown> = {};
  for (const a of agents) {
    out[`k:${a.id}`] = await knownAll(a);
    out[`u:${a.id}`] = (await get(`/api/researchers/${a.id}/unheard`)).body;
  }
  for (const c of confs)
    for (const p of c.papers)
      out[`d:${p.id}`] = await get(`/api/papers/${p.id}/discussion`);
  return out;
}

// ---------------------------------------------------------------------------

describe("形式検証: 研究者と論文の画面の会場の記録（#42）", () => {
  it("K・K0・U・D・時期・やり直し", async () => {
    const stats: Stats = {};
    const bump = (k: string, n = 1) => {
      stats[k] = (stats[k] ?? 0) + n;
    };
    await fc.assert(
      fc.asyncProperty(planArb, async (plan) => {
        runCounter += 1;
        const run = runCounter;
        const agents = await newAgents(
          plan.agents,
          `${run}x${crypto.randomUUID().slice(0, 6)}`,
        );
        const byId = new Map(agents.map((a) => [a.id, a]));
        const confs: Conf[] = [];
        for (const g of plan.confs)
          confs.push(await buildConference(g, agents, run, stats));
        bump("runs");
        bump("conferences", confs.length);
        for (const c of confs) {
          bump(`phase_${c.phase}`);
          bump("utterances", c.rows.utterances.length);
          bump("presence", c.rows.presence.length);
        }

        // K0: 区間の発言 = 話した・届いた発言（会場の規則どおりの記録で）
        for (const c of confs)
          for (const a of agents)
            expect(intervalRef(c, a)).toEqual(
              c.rows.utterances
                .filter((u) => knows(u, a.id))
                .map((u) => u.seq)
                .sort((x, y) => x - y),
            );

        // K
        for (const a of agents) {
          const pages = await knownAll(a);
          const got = pages.flatMap((p) => p.body.items);
          const want = knownRef(confs, a, byId);
          expect(got).toEqual(want);
          bump("known_items", got.length);
          bump("known_pages", pages.length);
          if (want.length > 0 && want.length % KNOWN_PAGE === 0)
            bump("known_multiple_of_50");
          // 来た学会（印のあるもの）の番号
          const attended = confs
            .filter(
              (c) =>
                c.recorded && c.rows.presence.some((m) => m.agent_id === a.id),
            )
            .map((c) => c.number);
          for (const p of pages) {
            expect(p.body.items.length).toBeLessThanOrEqual(KNOWN_PAGE);
            if (p.body.items.length < KNOWN_PAGE && p.body.next !== null) {
              // 50 件に満たないのに続きがあるのは、来た学会を 2 つたどり終えたときだけ
              const top =
                p.cursor === null ? SEQ_TOP : Number(p.cursor.split("~")[0]);
              const [n2, s2] = p.body.next.split("~").map(Number) as [
                number,
                number,
              ];
              expect(s2).toBe(SEQ_TOP);
              expect(attended.filter((n) => n > n2 && n <= top).length).toBe(2);
              bump("known_short_pages");
            }
          }
        }

        // U
        for (const a of agents) {
          const r = await get<UnheardList>(`/api/researchers/${a.id}/unheard`);
          expect(r.status).toBe(200);
          const want = unheardRef(confs, a, byId);
          expect(r.body.items).toEqual(want);
          bump("unheard_items", want.length);
          if (want.length === UNHEARD_MAX) bump("unheard_full");
        }

        // D
        for (const c of confs)
          for (const p of c.papers) {
            const r = await get<PaperDiscussion>(
              `/api/papers/${p.id}/discussion`,
            );
            expect(r.status).toBe(200);
            const want = discussionRef(c, p, byId);
            expect(r.body).toEqual(want);
            bump("discussion_items", want.items.length);
            bump(
              "discussion_missing",
              want.items.reduce((n, i) => n + i.authorsMissing.length, 0),
            );
            if (p.kind === "oral")
              bump(
                "room_utterances_at_end",
                c.rows.utterances.filter(
                  (u) => u.location === p.room && Date.parse(u.at) === p.endsAt,
                ).length,
              );
            bump(
              "discussion_oral_edge",
              want.items.filter(
                (i) =>
                  p.kind === "oral" &&
                  i.presentation === null &&
                  Date.parse(i.at) === p.startsAt,
              ).length,
            );
          }

        // やり直し: もう一度移しても応答が変わらない
        if (plan.redo) {
          const before = await snapshotAll(agents, confs);
          for (const c of confs) {
            if (!c.recorded) continue;
            await saveVenueRecord(env.DB, c.id, c.rows, "revision");
            if (c.phase === "closed")
              await env.DB.prepare(
                "UPDATE conferences SET stage = 'closed' WHERE id = ?",
              )
                .bind(c.id)
                .run();
          }
          expect(await snapshotAll(agents, confs)).toEqual(before);
          bump("redo");
        }
      }),
      { numRuns: NUM_RUNS },
    );
    console.log("venue-panels", JSON.stringify(stats));
  }, 600_000);
});
