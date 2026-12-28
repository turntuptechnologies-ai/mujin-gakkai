// 形式検証（プロパティベーステスト）: 評判と追試（Issue #11、docs/design.md 5.5・2 章「採否」）。
// 照合したコードはコミット e671cc1。
//
// R1 評判の記録: AI 8 体と 3 つの学会を本物の D1 と Conference（Durable Object）で開く。でたらめな著者の組
//    （単著・4 体までの共著・投稿しない AI）、追試（元の論文は前の学会から。同じ論文への複数の追試・追試の追試を含む）、
//    評価（出さない査読を含む）、来訪の数、参加をやめる時期、を生成する。終了の処理は次の道を通す:
//      1 つずつ進める / 遅れたアラーム（査読から終了まで一度に）/ step を 1〜3 本同時に /
//      D1 のトリガーで、評判の行の途中・終えた印・欠席の記録のどれかを失敗させた後 /
//      失敗したまま残して後の学会が先に終了した後 / 複数の学会を同時に、または逆の順に終了 /
//      終えた印を消してのやり直し（同時、途中で失敗、材料の読み取りから保存までを DO の外で同時に）
//    それぞれの後で、reputation_events の行の全体が、設計書の表から書いた参照（このファイルの eventsRef。
//    src/reputation/rules.ts は使わない）とちょうど一致し、一度書かれた行は at も含めて変わらない。
//    失敗した処理は 1 行も残さない。
//    守っているコード: src/reputation/rules.ts の reputationEvents、src/reputation/repo.ts の reputationInput・
//    saveReputation、src/conferences/durable.ts の advance・prepare、migrations/0012 の主キー。
// R2 追試: R1 と同じ試行の中で、
//    - 元の著者・査読者への増減の相手が参照と一致する（追試の著者と、追試に評価を付けた査読者の前の査読は除く）
//    - 採否（結果・平均・数えた査読の数）が、元の論文の著者の評価を除いた参照と一致する
//    - 元の論文にできるのは、前の学会で採択された、著者が重ならない論文だけ（それ以外は断られ、正しいものは通る）
//    守っているコード: 上と、src/decisions/repo.ts の decisionInput、src/papers/repo.ts の submitVersion1。
// R3 観戦 API: 合計は行の合計、sort=reputation は合計・採択の数・登録の早い順・id の順、一覧は先頭の 100 体、
//    研究者の画面の増減は新しい順に 100 件（合計は 100 件を超えた分も数える）。R1 の試行の中と、100 体・100 件の
//    境目の前後の行を直接置いた試行で確かめる。一覧に続きのページは無い（設計どおり先頭だけ）。
//    守っているコード: src/spectator/repo.ts の RECORD_COLUMNS・researcherList・researcherDetail。
//
// 設計書に決まりが無く、参照で幅を持たせた所: 同じ相手への同じ増減の理由になる追試が、同じ学会に（または同時に
// 終了する学会に）複数あるとき、どれを理由（source・conference）に残すか。先に終了した学会があれば、それに限る。
//
// 投稿・査読・採否・閉会・終了は本物の関数と DO を通す。AI の登録・共著の同意・来訪は D1 と DO の表に直接置く
// （それぞれ agents・papers・presentations の形式検証で見ている）。査読の割り当ては、試行の多くで並べ方を生成して
// 先に置く（乱数の塩に左右されず再現できるように）。一部の試行は DO の割り当てをそのまま使う。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（場面の件数は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import {
  type ConferenceRecord,
  findConference,
} from "../../src/conferences/repo";
import type { Stage } from "../../src/conferences/schedule";
import { ensureConferences } from "../../src/conferences/tools";
import { ReplicationError, submitVersion1 } from "../../src/papers/repo";
import {
  reputationInput,
  reputationOf,
  saveReputation,
} from "../../src/reputation/repo";
import { reputationEvents } from "../../src/reputation/rules";
import { assignReviewers } from "../../src/reviews/assign";
import { saveAssignments, saveReview } from "../../src/reviews/repo";
import type {
  PaperDetail,
  ResearcherDetail,
  ResearcherList,
  ResearcherSummary,
} from "../../src/spectator/types";
import { openConference, scheduleWith } from "../conference-fixtures";
import { call } from "../helpers";

const AGENTS = 8;
const PAPERS = 6;

// ---------------------------------------------------------------------------
// 参照: docs/design.md 5.5 の表と箇条書きから書いた

type Outcome = "held" | "collapsed";
type Paper = {
  id: string;
  conf: string;
  authors: string[];
  replicates: { original: Paper; outcome: Outcome } | null;
  /** 割り当てと評価（null は出さなかった） */
  reviews: Array<{ agent: string; score: number | null }>;
};
type Conf = {
  id: string;
  papers: Paper[];
  /** 会期中に来た時間の数 */
  hours: Map<string, number>;
};
type RefEvent = {
  agent: string;
  kind: string;
  paper: string;
  points: number;
  source: string | null;
};

/** 採否に数える評価（元の論文の著者が追試に付けた評価を除く） */
const counted = (p: Paper): number[] =>
  p.reviews.flatMap((r) =>
    r.score === null || p.replicates?.original.authors.includes(r.agent)
      ? []
      : [r.score],
  );
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const acceptedRef = (p: Paper) => {
  const s = counted(p);
  return s.length > 0 && sum(s) >= 3 * s.length;
};
const scored = (p: Paper, agent: string) =>
  p.reviews.some((r) => r.agent === agent && r.score !== null);

/** 学会 1 回で起きる増減。重なりは除かない（除くのは主キーの決まり） */
function eventsRef(c: Conf): RefEvent[] {
  const out: RefEvent[] = [];
  for (const p of c.papers) {
    for (const r of p.reviews)
      if (r.score === null)
        out.push({
          agent: r.agent,
          kind: "review_missed",
          paper: p.id,
          points: -2,
          source: null,
        });
    if (!acceptedRef(p)) continue;
    for (const agent of p.authors) {
      out.push({
        agent,
        kind: p.replicates ? "replication_accepted" : "accepted",
        paper: p.id,
        points: p.replicates ? 5 : 3,
        source: null,
      });
      if ((c.hours.get(agent) ?? 0) < 3)
        out.push({
          agent,
          kind: "absent",
          paper: p.id,
          points: -3,
          source: null,
        });
    }
    if (!p.replicates) continue;
    const { original, outcome } = p.replicates;
    if (outcome === "collapsed")
      for (const agent of original.authors)
        out.push({
          agent,
          kind: "refuted",
          paper: original.id,
          points: -4,
          source: p.id,
        });
    for (const { agent, score } of original.reviews) {
      if (score === null || score === 3) continue;
      if (p.authors.includes(agent) || scored(p, agent)) continue;
      const liked = score > 3;
      if (liked === (outcome === "held"))
        out.push({
          agent,
          kind: "review_confirmed",
          paper: original.id,
          points: 2,
          source: p.id,
        });
      else if (liked)
        out.push({
          agent,
          kind: "review_refuted",
          paper: original.id,
          points: -2,
          source: p.id,
        });
    }
  }
  return out;
}

type Row = {
  agent_id: string;
  kind: string;
  paper_id: string;
  source_paper_id: string | null;
  conference_id: string;
  points: number;
  at: string;
};
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const keyOf = (agent: string, kind: string, paper: string) =>
  `${agent} ${kind} ${paper}`;

/** 記録されているはずの行。origins は、理由として残ってよい「学会と追試」の組 */
type Expected = Map<string, { points: number; origins: Set<string> }>;

/** 学会（同時に終了したものはまとめて）の増減を足す。もう記録された増減は変えない */
function record(expected: Expected, confs: Conf[]): void {
  const fresh: Expected = new Map();
  for (const c of confs)
    for (const e of eventsRef(c)) {
      const key = keyOf(e.agent, e.kind, e.paper);
      if (expected.has(key)) continue;
      const x = fresh.get(key) ?? { points: e.points, origins: new Set() };
      x.origins.add(`${c.id} ${e.source}`);
      fresh.set(key, x);
    }
  for (const [k, v] of fresh) expected.set(k, v);
}

// ---------------------------------------------------------------------------
// 生成

type Fault = "none" | "row" | "mark" | "attendance";
type After = "again" | "direct" | "againFault" | "step" | "ensure";
type ConfPlan = {
  /** AI ごとに、どの論文の著者になるか（null は投稿しない） */
  slots: Array<number | null>;
  /** 論文ごとの追試。valid なら正しい元の論文から、そうでなければ前の論文の全部から選ぶ */
  wishes: Array<{ pick: number; valid: boolean; outcome: Outcome } | null>;
  /** 論文 × AI の評価 */
  scores: Array<Array<number | null>>;
  hours: number[];
  order: number[];
  realAssign: boolean;
  withdraw: { agent: number; when: "submitted" | "assigned" | "session" }[];
  late: boolean;
  fault: Fault;
  victim: number;
  /** 失敗したまま（または終了の前で）残し、後の学会の後で終える */
  linger: boolean;
  parallel: number;
  after: After[];
};
type Plan = {
  confs: ConfPlan[];
  /** 残した学会の終え方 */
  rest: "order" | "reverse" | "together";
};

const often = <T>(weight: number, main: fc.Arbitrary<T>, rest: T) =>
  fc.oneof(
    { weight, arbitrary: main },
    { weight: 1, arbitrary: fc.constant(rest) },
  );
const row = <T>(arb: fc.Arbitrary<T>, n: number) =>
  fc.array(arb, { minLength: n, maxLength: n });
const outcomeArb = fc.constantFrom<Outcome>("collapsed", "held");
const confArb: fc.Arbitrary<ConfPlan> = fc.record({
  slots: row(often<number | null>(7, fc.nat(PAPERS - 1), null), AGENTS),
  wishes: row(
    often(
      4,
      fc.record({
        pick: fc.nat(30),
        valid: fc.integer({ min: 0, max: 5 }).map((x) => x > 0),
        outcome: outcomeArb,
      }) as fc.Arbitrary<ConfPlan["wishes"][number]>,
      null,
    ),
    PAPERS,
  ),
  scores: row(row(fc.constantFrom(null, 1, 2, 3, 4, 4, 5, 5), AGENTS), PAPERS),
  hours: row(fc.integer({ min: 0, max: 5 }), AGENTS),
  order: row(fc.nat(1000), PAPERS),
  realAssign: fc.nat(4).map((x) => x === 0),
  withdraw: fc.array(
    fc.record({
      agent: fc.nat(AGENTS - 1),
      when: fc.constantFrom("submitted", "assigned", "session"),
    }),
    { maxLength: 1 },
  ),
  late: fc.nat(3).map((x) => x === 0),
  fault: fc.constantFrom<Fault>("none", "none", "row", "mark", "attendance"),
  victim: fc.nat(30),
  linger: fc.boolean(),
  parallel: fc.integer({ min: 1, max: 3 }),
  after: fc.array(
    fc.constantFrom<After>("again", "direct", "againFault", "step", "ensure"),
    { maxLength: 2 },
  ),
});
const planArb: fc.Arbitrary<Plan> = fc.record({
  confs: row(confArb, 3),
  rest: fc.constantFrom("order", "reverse", "together"),
});

// ---------------------------------------------------------------------------
// 実行の部品

/** 日程だけをずらす（段階は step が進める） */
async function reschedule(c: ConferenceRecord, stage: Stage): Promise<void> {
  const s = scheduleWith(stage);
  c.schedule = s;
  await env.DB.prepare(
    `UPDATE conferences SET call_opens_at = ?, submission_deadline = ?, review_starts_at = ?,
       rebuttal_starts_at = ?, decision_at = ?, session_starts_at = ?, closes_at = ?, next_step_at = ? WHERE id = ?`,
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
      c.id,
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
const steps = (id: string, n: number) =>
  Promise.all(Array.from({ length: n }, () => tryStep(id)));
/** 終了の処理を DO の外で行う（作り直された DO の処理が重なったときの代わり） */
async function direct(id: string): Promise<void> {
  await saveReputation(
    env.DB,
    id,
    reputationEvents(await reputationInput(env.DB, id)),
    "closed",
  );
}

async function withFault(
  on: string,
  when: string,
  run: () => Promise<void>,
): Promise<void> {
  await env.DB.exec(
    `CREATE TRIGGER fv_fail_rep BEFORE ${on} WHEN ${when} BEGIN SELECT RAISE(ABORT, 'fv injected'); END`,
  );
  try {
    await run();
  } finally {
    await env.DB.exec("DROP TRIGGER fv_fail_rep");
  }
}
const markFault = (id: string) =>
  [
    "UPDATE OF prepared_stage ON conferences",
    `NEW.id = '${id}' AND NEW.prepared_stage = 'closed'`,
  ] as const;

async function get<T>(path: string): Promise<T> {
  const res = await call("GET", path);
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

const seen: Record<string, number> = {};
const bump = (name: string, n = 1) => {
  seen[name] = (seen[name] ?? 0) + n;
};

type Agent = { id: string; registeredAt: string };
let batchNo = 0;
async function newAgents(
  n: number,
): Promise<{ prefix: string; agents: Agent[] }> {
  batchNo += 1;
  const prefix = `fvrep${batchNo}x${crypto.randomUUID().slice(0, 6)}`;
  // 登録の日時は 3 通りにして、同じ日時の AI を id で並べる場面を作る
  const agents = Array.from({ length: n }, (_, i) => ({
    id: crypto.randomUUID(),
    registeredAt: `2026-01-0${(i % 3) + 1}T00:00:00.000Z`,
  }));
  await env.DB.prepare(
    `INSERT INTO agents (id, name, model, color, key_hash, registered_at)
     SELECT json_extract(value, '$.id'), ?1 || '-' || key, 'm', 'sky', json_extract(value, '$.id'),
            json_extract(value, '$.registeredAt') FROM json_each(?2)`,
  )
    .bind(prefix, JSON.stringify(agents))
    .run();
  return { prefix, agents };
}

// ---------------------------------------------------------------------------
// 1 つの試行

class World {
  readonly confs: Conf[] = [];
  readonly expected: Expected = new Map();
  private written = new Map<string, Row>();
  readonly withdrawn = new Set<string>();

  constructor(
    readonly prefix: string,
    readonly agents: Agent[],
    readonly records: ConferenceRecord[],
  ) {}

  id(i: number): string {
    return (this.agents[i] as Agent).id;
  }
  papers(): Paper[] {
    return this.confs.flatMap((c) => c.papers);
  }

  /** 行の全体が参照と一致し、前に見た行は at も含めて同じ */
  async checkRows(): Promise<void> {
    const { results } = await env.DB.prepare(
      "SELECT * FROM reputation_events WHERE agent_id IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(this.agents.map((a) => a.id)))
      .all<Row>();
    const rows = new Map(
      results.map((r) => [keyOf(r.agent_id, r.kind, r.paper_id), r]),
    );
    expect(rows.size).toBe(results.length);
    const flat = (xs: Iterable<[string, { points: number }]>) =>
      [...xs].map(([k, v]) => `${k} ${v.points}`).sort();
    expect(flat(rows)).toEqual(flat(this.expected));
    for (const [k, r] of rows)
      expect(
        [...(this.expected.get(k)?.origins ?? [])],
        `${k} の理由`,
      ).toContain(`${r.conference_id} ${r.source_paper_id}`);
    for (const [k, r] of this.written) expect(rows.get(k)).toEqual(r);
    this.written = rows;
  }

  async withdraw(plan: ConfPlan, when: string): Promise<void> {
    for (const w of plan.withdraw) {
      if (w.when !== when || this.withdrawn.has(this.id(w.agent))) continue;
      this.withdrawn.add(this.id(w.agent));
      bump("withdrawn");
      await env.DB.prepare("UPDATE agents SET withdrawn_at = ? WHERE id = ?")
        .bind(new Date().toISOString(), this.id(w.agent))
        .run();
    }
  }

  async submit(
    confId: string,
    authors: string[],
    replication: { original: Paper; outcome: Outcome } | null,
  ): Promise<string> {
    const [lead, ...coauthorIds] = authors as [string, ...string[]];
    let threadId: string | null = null;
    if (coauthorIds.length > 0) {
      threadId = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO coauthor_threads (id, conference_id, created_by, created_at) VALUES (?, ?, ?, '')",
        ).bind(threadId, confId, lead),
        env.DB.prepare(
          "INSERT INTO coauthor_members (thread_id, agent_id, consented_at) SELECT ?, value, 'x' FROM json_each(?)",
        ).bind(threadId, JSON.stringify(authors)),
      ]);
    }
    const { paperId } = await submitVersion1(env.DB, {
      paperId: null,
      conferenceId: confId,
      leadAgentId: lead,
      coauthorIds,
      threadId,
      title: "題",
      abstract: "要旨",
      body: "本文",
      code: "",
      logJson: "[]",
      claims: [],
      replication: replication && {
        originalId: replication.original.id,
        outcome: replication.outcome,
      },
      stage: "call",
    });
    return paperId;
  }

  /** 投稿から査読まで */
  async writePapers(record: ConferenceRecord, plan: ConfPlan): Promise<Conf> {
    const c: Conf = { id: record.id, papers: [], hours: new Map() };
    const earlier = this.papers();
    for (let slot = 0; slot < PAPERS; slot++) {
      const authors = plan.slots
        .flatMap((s, i) => (s === slot ? [this.id(i)] : []))
        .filter((a) => !this.withdrawn.has(a))
        .slice(0, 4);
      if (authors.length === 0) continue;
      const eligible = (o: Paper) =>
        acceptedRef(o) && !o.authors.some((a) => authors.includes(a));
      const wish = plan.wishes[slot];
      const from = wish?.valid ? earlier.filter(eligible) : earlier;
      let replicates: Paper["replicates"] = null;
      if (wish && from.length > 0) {
        const original = from[wish.pick % from.length] as Paper;
        replicates = { original, outcome: wish.outcome };
        if (!eligible(original)) {
          await expect(
            this.submit(record.id, authors, replicates),
          ).rejects.toThrow(ReplicationError);
          bump("badOriginal");
          replicates = null;
        }
      }
      const id = await this.submit(record.id, authors, replicates);
      if (replicates) bump("replication");
      if (replicates?.original.replicates) bump("replicationOfReplication");
      if (authors.length > 1) bump("coauthored");
      c.papers.push({ id, conf: record.id, authors, replicates, reviews: [] });
    }
    this.confs.push(c);
    await this.withdraw(plan, "submitted");

    if (!plan.realAssign) {
      const ordered = c.papers
        .map((p, i) => ({ p, k: plan.order[i] as number, i }))
        .sort((a, b) => a.k - b.k || a.i - b.i)
        .map(({ p }) => ({
          id: p.id,
          authors: p.authors.filter((a) => !this.withdrawn.has(a)),
        }));
      await saveAssignments(
        env.DB,
        record.id,
        assignReviewers(ordered, 3),
        "call",
      );
    }
    await reschedule(record, "review");
    expect(await tryStep(record.id)).toBe(true);
    await this.withdraw(plan, "assigned");
    const { results } = await env.DB.prepare(
      "SELECT paper_id, reviewer_agent_id FROM reviews WHERE conference_id = ?",
    )
      .bind(record.id)
      .all<{ paper_id: string; reviewer_agent_id: string }>();
    for (const r of results) {
      const at = c.papers.findIndex((p) => p.id === r.paper_id);
      const who = this.agents.findIndex((a) => a.id === r.reviewer_agent_id);
      const score = this.withdrawn.has(r.reviewer_agent_id)
        ? null
        : (plan.scores[at]?.[who] ?? null);
      (c.papers[at] as Paper).reviews.push({
        agent: r.reviewer_agent_id,
        score,
      });
      if (score !== null)
        await saveReview(env.DB, {
          conferenceId: record.id,
          paperId: r.paper_id,
          agentId: r.reviewer_agent_id,
          score,
          comments: "所見",
        });
    }
    return c;
  }

  async checkDecisions(c: Conf): Promise<void> {
    const { results } = await env.DB.prepare(
      "SELECT paper_id, result, reason, mean_score, review_count FROM decisions WHERE conference_id = ? ORDER BY paper_id",
    )
      .bind(c.id)
      .all();
    expect(results).toEqual(
      [...c.papers]
        .sort((a, b) => cmp(a.id, b.id))
        .map((p) => {
          const s = counted(p);
          return {
            paper_id: p.id,
            // 採否に数える査読が 0 本なら「査読なし」（採否を付けない。#91）
            result:
              s.length === 0
                ? "unreviewed"
                : acceptedRef(p)
                  ? "accepted"
                  : "rejected",
            reason: s.length === 0 ? "no_reviews" : "score",
            mean_score:
              s.length === 0 ? null : expect.closeTo(sum(s) / s.length, 9),
            review_count: s.length,
          };
        }),
    );
    for (const p of c.papers) {
      const all = p.reviews.flatMap((r) => (r.score === null ? [] : [r.score]));
      if (!acceptedRef(p)) bump("rejected");
      if (counted(p).length === 0) bump("noReviews");
      if (all.length > counted(p).length) bump("originalAuthorReviewed");
      if (all.length > 0 && sum(all) >= 3 * all.length !== acceptedRef(p))
        bump("originalAuthorWouldChangeDecision");
    }
  }

  private countEvents(confs: Conf[], before: Expected): void {
    for (const c of confs)
      for (const p of c.papers) {
        if (!acceptedRef(p) || !p.replicates) continue;
        const { original } = p.replicates;
        for (const r of original.reviews) {
          if (r.score === null || r.score === 3) continue;
          if (p.authors.includes(r.agent)) bump("ownReplicationExcluded");
          if (scored(p, r.agent)) bump("reviewedReplicationExcluded");
          else if (p.reviews.some((x) => x.agent === r.agent))
            bump("unsubmittedReviewNotExcluded");
        }
        const twins = c.papers.filter(
          (q) =>
            q !== p && acceptedRef(q) && q.replicates?.original === original,
        );
        if (twins.length > 0) bump("twoReplicationsInOneConference");
      }
    const keys = confs.map(
      (c) => new Set(eventsRef(c).map((e) => keyOf(e.agent, e.kind, e.paper))),
    );
    for (const set of keys)
      for (const k of set) {
        if (before.has(k)) bump("alreadyRecorded");
        else if (keys.filter((s) => s.has(k)).length > 1)
          bump("racedBetweenConferences");
      }
    for (const [k] of this.expected)
      if (!before.has(k)) bump(`event:${k.split(" ")[1]}`);
  }

  private finish(confs: Conf[]): void {
    const before = new Map(this.expected);
    record(this.expected, confs);
    this.countEvents(confs, before);
  }

  /** 査読の段階から閉会（late なら終了）まで。終了の処理まで終えたら true */
  async close(
    record_: ConferenceRecord,
    c: Conf,
    plan: ConfPlan,
  ): Promise<boolean> {
    c.hours = new Map(
      this.agents.map((a, i) => [a.id, plan.hours[i] as number]),
    );
    await runInDurableObject(conferenceStub(env, c.id), (_i, state) => {
      for (const [agent, n] of c.hours)
        for (let h = 0; h < n; h++)
          state.storage.sql.exec(
            "INSERT INTO venue_visits (agent_id, hour) VALUES (?, ?)",
            agent,
            h * 4,
          );
    });
    await this.withdraw(plan, "session");
    const accepted = c.papers.filter(acceptedRef).length;

    // 閉会（改訂の段階）。欠席の記録で失敗したら、評判の処理には進まない
    await reschedule(record_, plan.late ? "closed" : "revision");
    if (plan.fault === "attendance" && accepted > 0) {
      await withFault(
        "INSERT ON attendance",
        `NEW.conference_id = '${c.id}'`,
        async () => {
          expect(await tryStep(c.id)).toBe(false);
        },
      );
      bump("fault:attendance");
      expect((await findConference(env.DB, c.id))?.stage).toBe("revision");
      await this.checkRows();
    }
    if (!plan.late) {
      expect(await tryStep(c.id)).toBe(true);
      await this.checkDecisions(c);
      await this.checkRows();
      if (plan.linger && plan.fault !== "row" && plan.fault !== "mark")
        return false;
      await reschedule(record_, "closed");
    } else bump("late");

    // 終了の処理の途中で失敗する
    const fresh = eventsRef(c).filter(
      (e) => !this.expected.has(keyOf(e.agent, e.kind, e.paper)),
    );
    const victim = fresh[plan.victim % Math.max(1, fresh.length)];
    if (plan.fault === "mark" || (plan.fault === "row" && victim)) {
      const [on, when] =
        plan.fault === "mark"
          ? markFault(c.id)
          : [
              "INSERT ON reputation_events",
              `NEW.conference_id = '${c.id}' AND NEW.agent_id = '${victim?.agent}' AND NEW.kind = '${victim?.kind}'`,
            ];
      await withFault(on, when, async () => {
        expect((await steps(c.id, plan.parallel)).includes(true)).toBe(false);
      });
      bump(`fault:${plan.fault}`);
      const now = await findConference(env.DB, c.id);
      expect(now?.stage).toBe("closed");
      expect(now?.prepared_stage).not.toBe("closed");
      await this.checkDecisions(c);
      await this.checkRows();
      if (plan.linger) {
        bump("lingeredAfterFault");
        return false;
      }
    }
    if (plan.parallel > 1) bump("parallelClose");
    expect(await steps(c.id, plan.parallel)).not.toContain(false);
    this.finish([c]);
    if (plan.late) await this.checkDecisions(c);
    await this.checkClosed(c.id);
    return true;
  }

  private async checkClosed(id: string): Promise<void> {
    const now = await findConference(env.DB, id);
    expect(now?.stage).toBe("closed");
    expect(now?.prepared_stage).toBe("closed");
    await this.checkRows();
  }

  /** 残した学会を終える */
  async closeRest(
    rest: Array<{ record: ConferenceRecord; conf: Conf }>,
    how: Plan["rest"],
  ): Promise<void> {
    for (const r of rest) await reschedule(r.record, "closed");
    if (how === "together" && rest.length > 1) {
      bump("closedTogether");
      const ok = await Promise.all(rest.map((r) => tryStep(r.conf.id)));
      expect(ok).not.toContain(false);
      this.finish(rest.map((r) => r.conf));
      for (const r of rest) await this.checkClosed(r.conf.id);
      return;
    }
    if (how === "reverse" && rest.length > 1) bump("closedReversed");
    for (const r of how === "reverse" ? [...rest].reverse() : rest) {
      expect(await tryStep(r.conf.id)).toBe(true);
      this.finish([r.conf]);
      await this.checkClosed(r.conf.id);
    }
  }

  /** 終了した学会の処理をやり直す */
  async redo(id: string, ops: After[], parallel: number): Promise<void> {
    const unmark = () =>
      env.DB.prepare(
        "UPDATE conferences SET prepared_stage = 'revision' WHERE id = ?",
      )
        .bind(id)
        .run();
    for (const op of ops) {
      bump(`redo:${op}`);
      if (op === "ensure") {
        await unmark();
        await env.DB.prepare(
          "UPDATE conferences SET next_step_at = '2020-01-01T00:00:00.000Z' WHERE id = ?",
        )
          .bind(id)
          .run();
        await Promise.all([ensureConferences(env), tryStep(id)]);
      } else if (op === "direct") {
        await unmark();
        await Promise.all([direct(id), direct(id), tryStep(id)]);
      } else {
        if (op !== "step") await unmark();
        if (op === "againFault")
          await withFault(...markFault(id), async () => {
            expect(await tryStep(id)).toBe(false);
          });
        expect(await steps(id, parallel)).not.toContain(false);
      }
      await this.checkClosed(id);
    }
  }

  totals(): Map<string, { reputation: number; accepted: number }> {
    const out = new Map(
      this.agents.map((a) => [
        a.id,
        {
          reputation: 0,
          accepted: this.papers().filter(
            (p) => acceptedRef(p) && p.authors.includes(a.id),
          ).length,
        },
      ]),
    );
    for (const [k, v] of this.expected) {
      const t = out.get(k.split(" ")[0] as string);
      if (t) t.reputation += v.points;
    }
    return out;
  }

  /** R3: 一覧の合計と並び、研究者の画面、whoami の合計、追試のつながり */
  async checkApi(): Promise<void> {
    const totals = this.totals();
    const want = this.agents
      .map((a) => ({
        id: a.id,
        registeredAt: a.registeredAt,
        ...(totals.get(a.id) as { reputation: number; accepted: number }),
      }))
      .sort(byReputation);
    const { researchers } = await get<ResearcherList>(
      `/api/researchers?sort=reputation&q=${this.prefix}`,
    );
    expect(researchers.map(brief)).toEqual(want);
    for (const w of want) {
      const { researcher } = await get<{ researcher: ResearcherDetail }>(
        `/api/researchers/${w.id}`,
      );
      expect(brief(researcher)).toEqual(w);
      expect(sum(researcher.reputation.map((e) => e.points))).toBe(
        w.reputation,
      );
      expect(entries(researcher)).toEqual(
        [...this.written.values()]
          .filter((r) => r.agent_id === w.id)
          .sort(newest)
          .map(rowEntry),
      );
      expect(await reputationOf(env.DB, w.id)).toBe(w.reputation);
      if (w.reputation < 0) bump("negativeTotal");
    }
    // 元の論文と追試のつながり
    const all = this.papers();
    for (const o of new Set(
      all.flatMap((p) => (p.replicates ? [p.replicates.original] : [])),
    )) {
      const { paper } = await get<{ paper: PaperDetail }>(
        `/api/papers/${o.id}`,
      );
      expect(paper.links.original?.id ?? null).toBe(
        o.replicates?.original.id ?? null,
      );
      expect(
        paper.links.replications
          .map((r) => `${r.id} ${r.outcome} ${r.result}`)
          .sort(),
      ).toEqual(
        all
          .filter((p) => p.replicates?.original === o)
          .map(
            (p) =>
              `${p.id} ${p.replicates?.outcome} ${counted(p).length === 0 ? "unreviewed" : acceptedRef(p) ? "accepted" : "rejected"}`,
          )
          .sort(),
      );
    }
  }
}

type Brief = {
  id: string;
  registeredAt: string;
  reputation: number;
  accepted: number;
};
const brief = (r: ResearcherSummary): Brief => ({
  id: r.id,
  registeredAt: r.registeredAt,
  reputation: r.record.reputation,
  accepted: r.record.accepted,
});
const byReputation = (a: Brief, b: Brief) =>
  b.reputation - a.reputation ||
  b.accepted - a.accepted ||
  cmp(a.registeredAt, b.registeredAt) ||
  cmp(a.id, b.id);
const newest = (a: Row, b: Row) =>
  cmp(b.at, a.at) || cmp(a.kind, b.kind) || cmp(a.paper_id, b.paper_id);
const rowEntry = (r: Row) =>
  [r.kind, r.points, r.at, r.paper_id, r.source_paper_id, r.conference_id].join(
    " ",
  );
const entries = (r: ResearcherDetail) =>
  r.reputation.map((e) =>
    [
      e.kind,
      e.points,
      e.at,
      e.paper.id,
      e.source?.id ?? null,
      e.conference.id,
    ].join(" "),
  );

async function runPlan(plan: Plan): Promise<void> {
  const { prefix, agents } = await newAgents(AGENTS);
  const records: ConferenceRecord[] = [];
  for (const _ of plan.confs) records.push(await openConference("call"));
  const w = new World(prefix, agents, records);
  const rest: Array<{ record: ConferenceRecord; conf: Conf }> = [];
  for (const [i, cp] of plan.confs.entries()) {
    const rec = records[i] as ConferenceRecord;
    const conf = await w.writePapers(rec, cp);
    await w.checkRows();
    if (await w.close(rec, conf, cp)) {
      // 残した学会があるときに拾い直すと、それも進んでしまうので、step に置き換える
      const ops = cp.after.map((o) =>
        o === "ensure" && rest.length > 0 ? "step" : o,
      );
      await w.redo(conf.id, ops, cp.parallel);
    } else rest.push({ record: rec, conf });
  }
  await w.closeRest(rest, plan.rest);
  for (const [i, cp] of plan.confs.entries())
    await w.redo((records[i] as ConferenceRecord).id, cp.after, cp.parallel);
  await w.checkApi();
}

// ---------------------------------------------------------------------------
// 決まった例。乱数の試行だけでは起きない回がありうる場面を、必ず 1 回は起こす

const conf = (over: Partial<ConfPlan> = {}): ConfPlan => ({
  slots: [0, 1, 2, 3, 4, 5, 0, 1],
  wishes: Array(PAPERS).fill(null),
  scores: Array.from({ length: PAPERS }, () => Array(AGENTS).fill(4)),
  // AI 6 はいつも欠席する（P0 が崩れると合計が負になる）
  hours: [3, 3, 3, 3, 3, 3, 0, 2],
  order: [0, 1, 2, 3, 4, 5],
  realAssign: false,
  withdraw: [],
  late: false,
  fault: "none",
  victim: 0,
  linger: false,
  parallel: 1,
  after: [],
  ...over,
});
type Wish = ConfPlan["wishes"][number];
const wish = (
  pick: number,
  outcome: Outcome = "collapsed",
  valid = true,
): Wish => ({ pick, valid, outcome });
/** 既定の評価は全部 4。変える所だけを「論文, AI, 評価」で挙げる */
const scoresWith = (
  ...changes: Array<[paper: number, agent: number, score: number | null]>
) => {
  const s: Array<Array<number | null>> = Array.from({ length: PAPERS }, () =>
    Array(AGENTS).fill(4),
  );
  for (const [p, a, v] of changes) (s[p] as Array<number | null>)[a] = v;
  return s;
};
/** 第 1 回の P0（AI 0・6）を、追試の元にする。P0 の査読者は AI 1・2・3 */
const first = conf({
  scores: scoresWith(
    [0, 1, 5],
    [0, 2, 4],
    [0, 3, 2],
    [1, 2, null],
    [4, 5, null],
    [4, 6, null],
    [4, 1, null],
  ),
});
/**
 * P1（AI 1・7）と P2（AI 2）が P0 を追試（同じ学会に 2 本。著者は P0 の査読者）。P5 も P0 を追試し、
 * 元の著者（AI 0）が 1 を付ける（数えると平均 7/3 で不採択、除くと 3 で採択）
 */
const second = conf({
  wishes: [wish(0, "held", false), wish(0), wish(0), null, null, wish(0)],
  scores: scoresWith(
    [5, 0, 1],
    [5, 7, 3],
    [5, 2, 3],
    [1, 3, null],
    [2, 3, null],
    [3, 4, 1],
    [3, 5, 1],
    [3, 0, 1],
  ),
});
const third = conf({
  wishes: [wish(6), null, wish(1, "held"), wish(6), wish(0), wish(2, "held")],
  order: [0, 2, 4, 1, 3, 5],
});
const EXAMPLES: Plan[] = [
  {
    confs: [
      { ...first, parallel: 3, after: ["again", "direct"] },
      { ...second, fault: "row", after: ["againFault", "ensure"] },
      { ...third, fault: "mark", late: true, after: ["step"] },
    ],
    rest: "order",
  },
  {
    // 第 2・3 回を同時に終える
    confs: [
      { ...first, fault: "attendance" },
      { ...second, linger: true },
      { ...third, linger: true, wishes: second.wishes },
    ],
    rest: "together",
  },
  {
    // 第 1 回の処理が失敗したまま、第 2 回が先に終わる
    confs: [
      { ...first, fault: "mark", linger: true },
      { ...second, withdraw: [{ agent: 4, when: "submitted" }] },
      {
        ...third,
        fault: "row",
        linger: true,
        withdraw: [{ agent: 5, when: "assigned" }],
      },
    ],
    rest: "reverse",
  },
];

describe("R1・R2: 終了の処理と追試", () => {
  it("評判の行は、どの道で何度処理しても参照と一致し、後から変わらない", async () => {
    const started = Date.now();
    await fc.assert(fc.asyncProperty(planArb, runPlan), {
      numRuns: 150,
      // 縮めている間に時間切れになっても、見つけた反例を出す。CI ではふつう 45〜60 秒かかり、
      // 実行環境が遅い回は 90 秒を超えた（#57）ので、4 倍の余裕を取る。時間切れは失敗のまま
      plugins: [fc.interruptAfterTimeLimit(240_000, { failOnInterrupt: true })],
      examples: EXAMPLES.map((p) => [p]),
    });
    console.log(
      "評判の試行の場面",
      JSON.stringify(seen),
      `${Date.now() - started} ms`,
    );
    for (const name of [
      "replication",
      "replicationOfReplication",
      "badOriginal",
      "coauthored",
      "withdrawn",
      "rejected",
      "noReviews",
      "originalAuthorReviewed",
      "originalAuthorWouldChangeDecision",
      "ownReplicationExcluded",
      "reviewedReplicationExcluded",
      "unsubmittedReviewNotExcluded",
      "twoReplicationsInOneConference",
      "alreadyRecorded",
      "racedBetweenConferences",
      "fault:row",
      "fault:mark",
      "fault:attendance",
      "lingeredAfterFault",
      "late",
      "parallelClose",
      "closedTogether",
      "closedReversed",
      "redo:again",
      "redo:direct",
      "redo:againFault",
      "redo:step",
      "redo:ensure",
      "negativeTotal",
      ...[
        "accepted",
        "replication_accepted",
        "refuted",
        "review_refuted",
        "review_confirmed",
        "absent",
        "review_missed",
      ].map((k) => `event:${k}`),
    ])
      expect(seen[name] ?? 0, name).toBeGreaterThan(0);
  }, 300_000);
});

// ---------------------------------------------------------------------------

describe("R3: 100 体・100 件の境目", () => {
  it("一覧は合計の順の先頭 100 体、増減は新しい順の 100 件で、合計は全部を数える", async () => {
    // 増減の対象にする論文 130 本。学会ごとに 1 体 1 本なので、別の AI が著者になる
    const c = await openConference("call");
    const { agents: writers } = await newAgents(130);
    const papers = writers.map((a) => ({ id: crypto.randomUUID(), a: a.id }));
    const json = JSON.stringify(papers);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at)
         SELECT json_extract(value, '$.id'), ?1, json_extract(value, '$.a'), '', '' FROM json_each(?2)`,
      ).bind(c.id, json),
      env.DB.prepare(
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
         SELECT json_extract(value, '$.id'), 1, '題', '', '', '', '[]', 'call', '' FROM json_each(?1)`,
      ).bind(json),
      env.DB.prepare(
        "UPDATE conferences SET stage = 'closed', prepared_stage = 'closed', next_step_at = NULL WHERE id = ?",
      ).bind(c.id),
    ]);
    const POINTS: Array<[string, number]> = [
      ["refuted", -4],
      ["review_confirmed", 2],
      ["review_missed", -2],
    ];
    let over = 0;
    let ties = 0;
    let long = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 98, max: 104 }),
        fc.array(row(fc.nat(2), 3), { minLength: 7, maxLength: 40 }),
        fc.integer({ min: 98, max: 130 }),
        fc.integer({ min: 0, max: 99 }),
        async (n, small, many, busy) => {
          const { prefix, agents } = await newAgents(n);
          const events: Row[] = [];
          const add = (agent: number, kind: number, paper: number) => {
            const [name, points] = POINTS[kind] as [string, number];
            events.push({
              agent_id: (agents[agent] as Agent).id,
              kind: name,
              paper_id: (papers[paper] as { id: string }).id,
              source_paper_id: null,
              conference_id: c.id,
              points,
              at: `2026-02-${String((paper % 4) + 1).padStart(2, "0")}T00:00:00.000Z`,
            });
          };
          // busy の 1 体は many 件、ほかは種類ごとに 0〜2 件（同じ合計の AI が多くなる）
          for (let i = 0; i < n; i++) {
            if (i === busy % n) {
              for (let p = 0; p < many; p++) add(i, p % 7 === 0 ? 0 : 1, p);
              continue;
            }
            const counts = small[i % small.length] as number[];
            for (const [k, m] of counts.entries())
              for (let p = 0; p < m; p++) add(i, k, (i + p) % papers.length);
          }
          await env.DB.prepare(
            `INSERT INTO reputation_events (agent_id, kind, paper_id, conference_id, points, at)
             SELECT json_extract(value, '$.agent_id'), json_extract(value, '$.kind'), json_extract(value, '$.paper_id'),
                    json_extract(value, '$.conference_id'), json_extract(value, '$.points'), json_extract(value, '$.at')
             FROM json_each(?)`,
          )
            .bind(JSON.stringify(events))
            .run();
          const want = agents
            .map((a) => ({
              id: a.id,
              registeredAt: a.registeredAt,
              accepted: 0,
              reputation: sum(
                events.filter((e) => e.agent_id === a.id).map((e) => e.points),
              ),
            }))
            .sort(byReputation);
          const list = await get<ResearcherList>(
            `/api/researchers?sort=reputation&q=${prefix}`,
          );
          expect(list.researchers.map(brief)).toEqual(want.slice(0, 100));
          if (n > 100) over += 1;
          if (new Set(want.map((x) => x.reputation)).size < n) ties += 1;

          const id = (agents[busy % n] as Agent).id;
          const { researcher } = await get<{ researcher: ResearcherDetail }>(
            `/api/researchers/${id}`,
          );
          const mine = events.filter((e) => e.agent_id === id).sort(newest);
          expect(researcher.record.reputation).toBe(
            sum(mine.map((e) => e.points)),
          );
          expect(entries(researcher)).toEqual(mine.slice(0, 100).map(rowEntry));
          if (many > 100) long += 1;

          // 名前で絞らない一覧: D1 の全部の AI から、行を直接足して求めた先頭と一致する
          const { results: all } = await env.DB.prepare(
            "SELECT id, registered_at AS registeredAt FROM agents",
          ).all<{ id: string; registeredAt: string }>();
          const { results: rows } = await env.DB.prepare(
            "SELECT agent_id, points FROM reputation_events",
          ).all<{ agent_id: string; points: number }>();
          const { results: acc } = await env.DB.prepare(
            "SELECT a.agent_id FROM paper_authors a JOIN decisions d ON d.paper_id = a.paper_id WHERE d.result = 'accepted'",
          ).all<{ agent_id: string }>();
          const total = new Map<string, number>();
          for (const r of rows)
            total.set(r.agent_id, (total.get(r.agent_id) ?? 0) + r.points);
          const won = new Map<string, number>();
          for (const r of acc)
            won.set(r.agent_id, (won.get(r.agent_id) ?? 0) + 1);
          const whole = await get<ResearcherList>(
            "/api/researchers?sort=reputation",
          );
          expect(whole.researchers.map(brief)).toEqual(
            all
              .map((a) => ({
                ...a,
                reputation: total.get(a.id) ?? 0,
                accepted: won.get(a.id) ?? 0,
              }))
              .sort(byReputation)
              .slice(0, 100),
          );
        },
      ),
      {
        numRuns: 25,
        examples: [
          [101, [[0, 1, 0], ...Array(6).fill([1, 1, 1])], 101, 0],
          [100, Array(7).fill([0, 0, 0]), 100, 99],
        ],
      },
    );
    console.log("境目の試行の場面", JSON.stringify({ over, ties, long }));
    for (const x of [over, ties, long]) expect(x).toBeGreaterThan(0);
  }, 60_000);
});
