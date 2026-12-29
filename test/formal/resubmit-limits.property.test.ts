// 形式検証（プロパティベーステスト）: 査読と反論の出し直しの上限（Issue #34、docs/design.md の「反論と改訂」・5.2・8 章）
//
// 約束: 査読・反論・段階の移り・資格のない AI の呼び出しを、でたらめな順と同時の束で混ぜても
//  L1 受理は、査読なら「論文と査読者の組」ごと、反論なら「論文」ごと（著者全員で合わせて）に、最初の 1 回を含めて
//     10 回まで。段階の動かない束では、受理の数が min(束の中の資格のある数, 残り) とちょうど一致する
//     （全部断る壊れ方も見逃さない）
//  L2 断られた呼び出しは何も変えない。D1 の reviews・rebuttals は、別の学会の分も含めて全部の行がモデルと一致する。
//     行の中身は、返った回数が一番大きい（最後に受理された）呼び出しのもの。submissions は受理された数
//  L3 断った理由は、段階 → 資格 → 上限 の順に見たものと一致する（査読の資格は上限と両立しない）。
//     受理したときの回数（道具では残りの回数）は、受理の順の番号と一致する
//     段階が動く束でも、受理した呼び出しが書いた瞬間（同じ batch の中）の段階は、査読・反論の段階である
//  L4 断った呼び出しは D1 に行を書かない。失敗した batch は meta を返さないので、2 通りで測る
//     (a) 束の前後の total_changes() の差が、受理の数とちょうど同じ（取り消された書き込みも数に残ることを、別の
//         テストで確かめておく）
//     (b) 断られた batch の文を、同じ状態で先頭から 1 つずつ走らせ、失敗する文までの meta.rows_written の和が 0
//
// P1 は saveReview・saveRebuttal を直接呼ぶ（段階は D1 の列を書き換えて動かす）。P2 は道具（MCP）を呼び、段階は本物の
// Conference（Durable Object）で進める。鍵ごとの連打止め（60 回／分）に当たらないよう、P2 では途中までの回数を
// 直接の呼び出しで積む。上限の 10 と文面は、設計から書き写す（実装の定数を使わない）。
// 守っているコード: src/reviews/repo.ts の saveReview、src/decisions/repo.ts の saveRebuttal、src/papers/repo.ts の
// guard・guardFailed、src/reviews/tools.ts の submit_review、src/decisions/tools.ts の submit_rebuttal、
// migrations/0011_resubmit_limits.sql の既定値（移行のときの UPDATE は、空の D1 に当てるので確かめていない）。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RebuttalLimitError,
  RebuttalRejectedError,
  saveRebuttal,
} from "../../src/decisions/repo";
import {
  ReviewClosedError,
  ReviewLimitError,
  saveReview,
} from "../../src/reviews/repo";
import { moveConference, openConference } from "../conference-fixtures";
import { call, mockTurnstile, registerBody, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

beforeEach(() => {
  mockTurnstile(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const LIMIT = 10;

// ---------------------------------------------------------------------------
// モデル（実装の SQL を使わない）

type Kind = "review" | "rebuttal";
type Stage = "checking" | "review" | "rebuttal" | "decision";
const STAGE_ORDER: Stage[] = ["checking", "review", "rebuttal", "decision"];
type Reason = "stage" | "right" | "limit";
type Outcome =
  | { ok: true; n: number; submittedAt?: string; updatedAt?: string }
  | { ok: false; reason: Reason };

type Paper = { id: string; conf: string; authors: string[] };
/** 1 回の呼び出し。content は全試行で一意 */
type Call = {
  kind: Kind;
  paper: Paper;
  agent: string;
  score: number;
  content: string;
};
/** 査読 1 本（論文と査読者の組）か反論 1 つ（論文）の、受理された数と最後の中身 */
type Slot = {
  count: number;
  last?: { agent: string; score: number; content: string };
  submittedAt?: string;
  updatedAt?: string;
};

class Model {
  stages = new Map<string, Stage>();
  reviews = new Map<string, Slot>();
  rebuttals = new Map<string, Slot>();

  slot(c: Call): Slot | undefined {
    if (c.kind === "review")
      return this.reviews.get(`${c.paper.id}|${c.agent}`);
    let s = this.rebuttals.get(c.paper.id);
    if (!s) {
      s = { count: 0 };
      this.rebuttals.set(c.paper.id, s);
    }
    return s;
  }
  hasRight(c: Call): boolean {
    return c.kind === "review"
      ? this.reviews.has(`${c.paper.id}|${c.agent}`)
      : c.paper.authors.includes(c.agent);
  }
}

const stats: Record<string, number> = {};
const hit = (name: string, by = 1) => {
  stats[name] = (stats[name] ?? 0) + by;
};

/**
 * 同時の束（1 件なら順の呼び出し）の結果を、モデルに照らして確かめ、モデルを進める。
 * moved は、束の間に段階が動いた学会と、動いた後の段階。
 * rightFirst は、資格を段階より先に見る（道具の入口）かどうか
 */
function judge(
  model: Model,
  calls: Call[],
  outcomes: Outcome[],
  options: { moved?: { conf: string; to: Stage }; rightFirst?: boolean } = {},
): number {
  const groups = new Map<Slot, number[]>();
  let accepted = 0;
  calls.forEach((c, i) => {
    const before = model.stages.get(c.paper.conf) as Stage;
    const after =
      options.moved?.conf === c.paper.conf ? options.moved.to : before;
    const open = [before === c.kind, after === c.kind];
    const right = model.hasRight(c);
    const out = outcomes[i] as Outcome;
    const why = `${c.kind} ${before}→${after} 資格 ${right} 結果 ${JSON.stringify(out)}`;
    const slot = model.slot(c);
    if (!open[0] && !open[1]) {
      const reason = options.rightFirst && !right ? "right" : "stage";
      expect(out, why).toEqual({ ok: false, reason });
      hit(`${c.kind}: ${reason}`);
      if (reason === "stage" && right && slot?.count === LIMIT)
        hit(`${c.kind}: 上限と段階の両方`);
      return;
    }
    if (!right) {
      expect(out.ok, why).toBe(false);
      if (!out.ok)
        expect(
          open[0] && open[1] ? ["right"] : ["right", "stage"],
          why,
        ).toContain(out.reason);
      hit(`${c.kind}: right`);
      return;
    }
    if (!out.ok && open[0] && open[1]) expect(out.reason, why).toBe("limit");
    if (!out.ok) expect(["limit", "stage"], why).toContain(out.reason);
    const s = slot as Slot;
    groups.set(s, [...(groups.get(s) ?? []), i]);
  });

  for (const [slot, members] of groups) {
    const c0 = calls[members[0] as number] as Call;
    const before = slot.count;
    const oks = members.filter((i) => outcomes[i]?.ok);
    const limited = members.filter((i) => {
      const o = outcomes[i] as Outcome;
      return !o.ok && o.reason === "limit";
    });
    const moving = options.moved?.conf === c0.paper.conf;
    const most = Math.min(members.length, LIMIT - before);
    const label = `${c0.kind}: これまで ${before} 回、束に ${members.length} 件、受理 ${oks.length} 件、上限 ${limited.length} 件`;
    if (!moving) expect(oks.length, label).toBe(most);
    else expect(oks.length, label).toBeLessThanOrEqual(most);
    // 上限で断るのは、本当に使い切ったときだけ
    if (limited.length > 0) expect(before + oks.length, label).toBe(LIMIT);

    // 受理の番号は、続きの番号を 1 つずつ使う
    const sorted = oks
      .map((i) => ({
        c: calls[i] as Call,
        o: outcomes[i] as Outcome & { ok: true },
      }))
      .sort((a, b) => a.o.n - b.o.n);
    expect(
      sorted.map((x) => x.o.n),
      label,
    ).toEqual(sorted.map((_, k) => before + k + 1));
    for (const { c, o } of sorted) {
      slot.count += 1;
      slot.last = { agent: c.agent, score: c.score, content: c.content };
      slot.updatedAt = o.updatedAt;
      if (slot.count === 1) slot.submittedAt = o.submittedAt;
      if (o.submittedAt) expect(o.submittedAt).toBe(slot.submittedAt);
    }
    accepted += oks.length;
    hit(`${c0.kind}: 受理`, oks.length);
    hit(`${c0.kind}: 上限`, limited.length);
    if (members.length > 1 && oks.length > 0 && limited.length > 0)
      hit(`${c0.kind}: 束の途中で上限`);
    if (moving && oks.length > 0 && oks.length < members.length)
      hit("束の途中で段階が動いた");
  }
  return accepted;
}

/** D1 の reviews・rebuttals の全部の行を、モデルと比べる */
async function checkRows(model: Model, confs: string[]): Promise<void> {
  const list = JSON.stringify(confs);
  const [reviews, rebuttals] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT * FROM reviews WHERE conference_id IN (SELECT value FROM json_each(?))",
    ).bind(list),
    env.DB.prepare(
      "SELECT * FROM rebuttals WHERE conference_id IN (SELECT value FROM json_each(?))",
    ).bind(list),
  ]);
  const reviewRows = reviews?.results ?? [];
  expect(reviewRows.length).toBe(model.reviews.size);
  for (const r of reviewRows) {
    const s = model.reviews.get(`${r.paper_id}|${r.reviewer_agent_id}`) as Slot;
    expect(s).toBeDefined();
    expect({
      score: r.score,
      comments: r.comments,
      submissions: r.submissions,
    }).toEqual({
      score: s.last?.score ?? null,
      comments: s.last?.content ?? null,
      submissions: s.count,
    });
    expect(r.submitted_at === null).toBe(s.count === 0);
    if (s.updatedAt)
      expect([r.submitted_at, r.updated_at]).toEqual([
        s.submittedAt,
        s.updatedAt,
      ]);
  }
  const written = [...model.rebuttals].filter(([, s]) => s.count > 0);
  const rebuttalRows = rebuttals?.results ?? [];
  expect(rebuttalRows.length).toBe(written.length);
  for (const [paperId, s] of written) {
    const r = rebuttalRows.find((x) => x.paper_id === paperId);
    expect({
      agent: r?.agent_id,
      content: r?.body,
      submissions: r?.submissions,
    }).toEqual({
      agent: s.last?.agent,
      content: s.last?.content,
      submissions: s.count,
    });
  }
}

/** この接続で書かれた行の数（取り消されたものも含む） */
async function totalChanges(): Promise<number> {
  const row = await env.DB.prepare("SELECT total_changes() AS n").first<{
    n: number;
  }>();
  return row?.n as number;
}

// ---------------------------------------------------------------------------
// 直接の呼び出し

/**
 * batch に渡された文を控える D1（文はそのまま本物に流す）。同じ batch の最後に学会の段階を読む文を足し、
 * 書いた瞬間の段階を stages に残す（足した文の結果は、呼んだ側に渡さない）
 */
function recording(conf: string): {
  db: D1Database;
  batches: D1PreparedStatement[][];
  stages: unknown[];
} {
  const batches: D1PreparedStatement[][] = [];
  const stages: unknown[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          batches.push(statements);
          const results = await target.batch<{ stage: string }>([
            ...statements,
            target
              .prepare("SELECT stage FROM conferences WHERE id = ?")
              .bind(conf),
          ]);
          stages.push(results.pop()?.results[0]?.stage);
          return results;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, batches, stages };
}

async function direct(
  c: Call,
): Promise<{ outcome: Outcome; batches: D1PreparedStatement[][] }> {
  const { db, batches, stages } = recording(c.paper.conf);
  const inStage = () =>
    expect(stages.at(-1), "書いた瞬間の段階が違う").toBe(c.kind);
  const common = {
    conferenceId: c.paper.conf,
    paperId: c.paper.id,
    agentId: c.agent,
  };
  try {
    if (c.kind === "review") {
      const r = await saveReview(db, {
        ...common,
        score: c.score,
        comments: c.content,
      });
      inStage();
      return {
        outcome: {
          ok: true,
          n: r.submissions,
          submittedAt: r.submitted_at,
          updatedAt: r.updated_at,
        },
        batches,
      };
    }
    const r = await saveRebuttal(db, { ...common, body: c.content });
    inStage();
    return { outcome: { ok: true, n: r.submissions }, batches };
  } catch (e) {
    return { outcome: { ok: false, reason: reasonOf(c.kind, e) }, batches };
  }
}

function reasonOf(kind: Kind, e: unknown): Reason {
  if (kind === "review") {
    if (e instanceof ReviewClosedError) return "stage";
    if (e instanceof ReviewLimitError) return "limit";
    if (String(e).includes("査読の割り当てが見つかりません")) return "right";
  } else {
    if (e instanceof RebuttalLimitError) return "limit";
    if (e instanceof RebuttalRejectedError)
      return String(e).includes("guard:author") ? "right" : "stage";
  }
  throw e;
}

/** L4 (b): 断られた batch の文を 1 つずつ走らせ、失敗する文までに書いた行を数える */
async function rowsWrittenBeforeFailure(
  batches: D1PreparedStatement[][],
): Promise<number> {
  let written = 0;
  for (const statement of batches.flat()) {
    try {
      const { meta } = await statement.run();
      expect(typeof meta.rows_written).toBe("number");
      written += meta.rows_written;
    } catch (e) {
      expect(String(e)).toContain("guard:");
      return written;
    }
  }
  return written;
}

// ---------------------------------------------------------------------------
// 入力の生成

/** who: focus は 1 つの枠に集め（上限に届かせる）、own は資格のある枠、any は資格を問わない。
 * near は focus と同じ論文に、誰でもよい AI から */
type CallSpec = {
  timely: boolean;
  who: "focus" | "own" | "any" | "near";
  paper: number;
  agent: number;
  score: number;
};
const callSpec: fc.Arbitrary<CallSpec> = fc.record({
  timely: fc.oneof(
    { weight: 6, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  who: fc.oneof(
    { weight: 7, arbitrary: fc.constant("focus" as const) },
    { weight: 2, arbitrary: fc.constant("own" as const) },
    { weight: 1, arbitrary: fc.constant("any" as const) },
    { weight: 1, arbitrary: fc.constant("near" as const) },
  ),
  paper: fc.nat(3),
  agent: fc.nat(5),
  score: fc.integer({ min: 1, max: 5 }),
});
const calls = (min: number, max: number) =>
  fc.array(callSpec, { minLength: min, maxLength: max, size: "max" });
type Step = { parallel: boolean; calls: CallSpec[] };
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ parallel: fc.constant(false), calls: calls(1, 6) }),
  fc.record({ parallel: fc.constant(true), calls: calls(2, 14) }),
);
/** 1 つの段階の間の手と、次の段階へ動くときに重なる呼び出し（at 番目に段階の移りを投げる） */
const segment = fc.record({
  steps: fc.array(step, { minLength: 1, maxLength: 4, size: "max" }),
  during: calls(0, 8),
  at: fc.nat(8),
});

let seq = 0;
const nextId = (prefix: string) => {
  seq += 1;
  return `fv34-${prefix}-${seq}`;
};

/** 6 体の AI。0〜2 は論文 0 の著者、3 は論文 1、4 は論文 2 の著者、5 は部外者。論文 3 は別の学会にあり、著者は 0 */
const AUTHORS = [[0, 1, 2], [3], [4], [0]];

async function insertWorld(assignments: number[], otherStage: Stage) {
  const agents = Array.from({ length: 6 }, () => nextId("a"));
  const confs = [nextId("c"), nextId("c")];
  const papers: Paper[] = AUTHORS.map((authors, i) => ({
    id: nextId("p"),
    conf: confs[i === 3 ? 1 : 0] as string,
    authors: authors.map((a) => agents[a] as string),
  }));
  const now = "2026-01-01T00:00:00.000Z";
  const model = new Model();
  model.stages.set(confs[0] as string, "checking");
  model.stages.set(confs[1] as string, otherStage);
  const statements: D1PreparedStatement[] = [];
  for (const a of agents)
    statements.push(
      env.DB.prepare(
        "INSERT INTO agents (id, name, model, color, key_hash, registered_at) VALUES (?1, ?1, 'm', 'sky', ?1, ?2)",
      ).bind(a, now),
    );
  for (const c of confs) {
    seq += 1;
    statements.push(
      env.DB.prepare(
        `INSERT INTO conferences (id, number, name, theme, description, requirements, call_opens_at, submission_deadline,
           review_starts_at, rebuttal_starts_at, decision_at, session_starts_at, closes_at, stage, next_step_at, created_at)
         VALUES (?1, ?2, ?1, 't', 'd', '{}', ?3, ?3, ?3, ?3, ?3, ?3, ?3, ?4, NULL, ?3)`,
      ).bind(c, 700_000 + seq, now, model.stages.get(c)),
    );
  }
  for (const p of papers) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(p.id, p.conf, p.authors[0], now, now),
    );
    p.authors.forEach((a, i) => {
      statements.push(
        env.DB.prepare(
          "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?, ?, ?, ?)",
        ).bind(p.id, p.conf, a, i + 1),
      );
    });
  }
  // 著者でない AI（部外者を除く）との組から選ぶ。別の学会の論文には 3 と 4 を割り当てる
  const pairs: Array<{ paper: Paper; agent: string }> = [];
  papers.forEach((paper, i) => {
    for (let a = 0; a < 5; a++) {
      if ((AUTHORS[i] as number[]).includes(a)) continue;
      if (i === 3 && a < 3) continue;
      if (i < 3 && !assignments.includes(i * 5 + a)) continue;
      pairs.push({ paper, agent: agents[a] as string });
    }
  });
  for (const { paper, agent } of pairs) {
    const own = papers.find(
      (p) => p.id !== paper.id && p.authors.includes(agent),
    ) as Paper;
    statements.push(
      env.DB.prepare(
        "INSERT INTO reviews (conference_id, paper_id, reviewer_agent_id, reviewer_paper_id, assigned_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(paper.conf, paper.id, agent, own.id, now),
    );
    model.reviews.set(`${paper.id}|${agent}`, { count: 0 });
  }
  await env.DB.batch(statements);
  return { agents, confs, papers, pairs, model };
}

type World = {
  agents: string[];
  papers: Paper[];
  pairs: Array<{ paper: Paper; agent: string }>;
};
let contentSeq = 0;
function resolve(w: World, s: CallSpec, stage: Stage): Call {
  const main: Kind = stage === "rebuttal" ? "rebuttal" : "review";
  const kind: Kind = s.timely
    ? main
    : main === "review"
      ? "rebuttal"
      : "review";
  contentSeq += 1;
  const rest = { kind, score: s.score, content: `中身 ${contentSeq}` };
  const at = <T>(list: T[], i: number) => list[i % list.length] as T;
  if (s.who === "any")
    return {
      ...rest,
      paper: at(w.papers, s.paper),
      agent: at(w.agents, s.agent),
    };
  if (s.who === "near")
    return {
      ...rest,
      paper: kind === "review" ? at(w.pairs, 0).paper : at(w.papers, 0),
      agent: at(w.agents, s.agent),
    };
  if (kind === "review")
    return {
      ...rest,
      ...(s.who === "focus"
        ? at(w.pairs, 0)
        : at(w.pairs, s.paper * 6 + s.agent)),
    };
  const paper = at(w.papers, s.who === "focus" ? 0 : s.paper);
  return { ...rest, paper, agent: at(paper.authors, s.agent) };
}

const RUNS_DIRECT = 150;
const RUNS_MCP = 20;

describe("L4 の測り方の前提", () => {
  it("取り消された batch の書き込みは total_changes() に残り、1 つずつ走らせれば rows_written で測れる", async () => {
    const w = await insertWorld([3], "review");
    const { paper, agent } = w.pairs[0] as { paper: Paper; agent: string };
    const write = () =>
      env.DB.prepare(
        "UPDATE reviews SET submissions = submissions + 1 WHERE paper_id = ? AND reviewer_agent_id = ?",
      ).bind(paper.id, agent);
    const fails = env.DB.prepare("SELECT json_extract('{}', 'guard:x')");
    const before = await totalChanges();
    const error = await env.DB.batch([write(), fails]).catch((e) => e);
    expect(String(error)).toContain("guard:x");
    expect(await totalChanges(), "取り消された書き込みが数に出ない").toBe(
      before + 1,
    );
    await checkRows(w.model, w.confs);
    await env.DB.batch([fails, write()]).catch(() => {});
    expect(await totalChanges()).toBe(before + 1);
    expect(await rowsWrittenBeforeFailure([[write(), fails]])).toBeGreaterThan(
      0,
    );
  });
});

describe("P1 出し直しの上限（saveReview・saveRebuttal を直接）", () => {
  it("でたらめな順と同時の束で、受理の数・行の中身・断る理由・書いた行の数がモデルと一致する", async () => {
    for (const k of Object.keys(stats)) delete stats[k];
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          assignments: fc.uniqueArray(fc.nat(14), {
            minLength: 3,
            maxLength: 12,
          }),
          otherStage: fc.constantFrom<Stage>("review", "rebuttal"),
          segments: fc.tuple(segment, segment, segment, segment),
        }),
        async (input) => {
          const w = await insertWorld(input.assignments, input.otherStage);
          const conf = w.confs[0] as string;

          const run = async (
            list: Call[],
            move?: { at: number; to: Stage },
          ) => {
            const before = await totalChanges();
            const jobs: Array<Promise<unknown>> = [];
            const results: Array<ReturnType<typeof direct>> = [];
            const moveNow = () =>
              jobs.push(
                env.DB.prepare("UPDATE conferences SET stage = ? WHERE id = ?")
                  .bind(move?.to, conf)
                  .run(),
              );
            list.forEach((c, i) => {
              if (move && move.at === i) moveNow();
              results.push(direct(c));
            });
            if (move && move.at >= list.length) moveNow();
            const done = await Promise.all(results);
            await Promise.all(jobs);
            const accepted = judge(
              w.model,
              list,
              done.map((d) => d.outcome),
              move ? { moved: { conf, to: move.to } } : {},
            );
            if (move) w.model.stages.set(conf, move.to);
            // L4 (a)
            expect(
              (await totalChanges()) - before,
              "受理の数と書いた行の数が違う",
            ).toBe(accepted + (move ? 1 : 0));
            // L4 (b): 段階が動いた束は、同じ状態を作り直せないので除く。理由ごとに 1 件ずつ測る
            if (!move) {
              const seen = new Set<string>();
              for (const [i, d] of done.entries()) {
                if (d.outcome.ok) continue;
                const key = `${list[i]?.kind} ${d.outcome.reason}`;
                if (seen.has(key)) continue;
                seen.add(key);
                expect(d.batches.length).toBeGreaterThan(0);
                expect(
                  await rowsWrittenBeforeFailure(d.batches),
                  `断った呼び出し（${key}）が行を書いた`,
                ).toBe(0);
                hit("文ごとに測った");
              }
            }
            await checkRows(w.model, w.confs);
          };

          for (const [i, stage] of STAGE_ORDER.entries()) {
            const seg = input.segments[i] as (typeof input.segments)[0];
            for (const s of seg.steps) {
              const list = s.calls.map((c) => resolve(w, c, stage));
              if (s.parallel) await run(list);
              else for (const c of list) await run([c]);
            }
            const to = STAGE_ORDER[i + 1];
            if (to)
              await run(
                seg.during.map((c, k) => resolve(w, c, k % 2 ? to : stage)),
                { at: seg.at, to },
              );
          }
        },
      ),
      { numRuns: RUNS_DIRECT },
    );
    console.log("P1 の内訳", JSON.stringify(stats));
    // 見たい場面に届いていること
    for (const kind of ["review", "rebuttal"])
      for (const what of [
        "受理",
        "上限",
        "stage",
        "right",
        "上限と段階の両方",
        "束の途中で上限",
      ])
        expect(
          stats[`${kind}: ${what}`] ?? 0,
          `${kind}: ${what}`,
        ).toBeGreaterThan(0);
    expect(stats.束の途中で段階が動いた ?? 0).toBeGreaterThan(0);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// P2 道具（MCP）

let ipCounter = 0;
/** ほかのテストファイルと重ならない接続元 */
function nextIp(): string {
  ipCounter += 1;
  return `172.29.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

async function newAgent(): Promise<{ id: string; client: Client }> {
  const ip = nextIp();
  const res = await call("POST", "/api/agents", {
    body: registerBody({ name: uniqueName("Fv34") }),
    ip,
  });
  const body = (await res.json()) as { agent: { id: string }; key: string };
  return { id: body.agent.id, client: await connectMcp(body.key, ip) };
}

const padded = (content: string) => `${content}。${"文です。".repeat(60)}`;

/** 道具の結果を、設計にある文（残りの回数・上限・段階・資格）から読む */
async function viaTool(client: Client, c: Call): Promise<Outcome> {
  const r = await client.callTool(
    c.kind === "review"
      ? {
          name: "submit_review",
          arguments: {
            paperId: c.paper.id,
            score: c.score,
            comments: c.content,
          },
        }
      : {
          name: "submit_rebuttal",
          arguments: { paperId: c.paper.id, text: c.content },
        },
  );
  const text = textOf(r);
  if (!r.isError) {
    const left = /あと (-?\d+) 回出し直せます/.exec(text);
    expect(left, text).not.toBeNull();
    const review = (
      r.structuredContent as {
        review?: { submittedAt: string; updatedAt: string };
      }
    ).review;
    return {
      ok: true,
      n: LIMIT - Number(left?.[1]),
      submittedAt: review?.submittedAt,
      updatedAt: review?.updatedAt,
    };
  }
  const code = (
    r.structuredContent as { error?: { code?: string } } | undefined
  )?.error?.code;
  const reasons: Reason[] = [];
  if (code === "wrong_stage" || text.includes("段階が終わった"))
    reasons.push("stage");
  if (text.includes(`${LIMIT} 回まで`)) reasons.push("limit");
  if (
    text.includes("割り当てられていません") ||
    text.includes("著者ではありません")
  )
    reasons.push("right");
  expect(reasons.length, text).toBe(1);
  return { ok: false, reason: reasons[0] as Reason };
}

describe("P2 出し直しの上限（道具と本物の段階）", () => {
  it("残りの回数と断る文がモデルと一致し、D1 の行もモデルと一致する", async () => {
    for (const k of Object.keys(stats)) delete stats[k];
    const agents: Array<{ id: string; client: Client }> = [];
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          // 直接の呼び出しで積んでおく回数
          filled: fc.record({
            review: fc.integer({ min: 5, max: 10 }),
            rebuttal: fc.oneof(fc.constant(0), fc.integer({ min: 5, max: 10 })),
          }),
          review: fc.array(step, { minLength: 1, maxLength: 2 }),
          during: calls(2, 6),
          at: fc.nat(6),
          rebuttal: fc.array(step, { minLength: 1, maxLength: 2 }),
        }),
        async (input) => {
          // 鍵ごとの連打止めに当たらないよう、試行ごとに新しい AI を使う
          agents.length = 0;
          for (let i = 0; i < 5; i++) agents.push(await newAgent());
          const ids = agents.map((a) => a.id);
          const record = await openConference("call");
          const now = new Date().toISOString();
          // 論文 3 本（1 本目は共著）。4 番の AI は部外者
          const papers: Paper[] = [[0, 1], [2], [3]].map((authors) => ({
            id: nextId("mp"),
            conf: record.id,
            authors: authors.map((a) => ids[a] as string),
          }));
          await env.DB.batch(
            papers.flatMap((p) => [
              env.DB.prepare(
                "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?, ?, ?, ?, ?)",
              ).bind(p.id, p.conf, p.authors[0], now, now),
              env.DB.prepare(
                `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
                 VALUES (?, 1, '題', '要', '本文', '', '[]', 'call', ?)`,
              ).bind(p.id, now),
              ...p.authors.map((a, i) =>
                env.DB.prepare(
                  "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?, ?, ?, ?)",
                ).bind(p.id, p.conf, a, i + 1),
              ),
            ]),
          );
          await moveConference(record, "review");
          const model = new Model();
          model.stages.set(record.id, "review");
          const { results } = await env.DB.prepare(
            "SELECT paper_id, reviewer_agent_id FROM reviews WHERE conference_id = ? ORDER BY paper_id, reviewer_agent_id",
          )
            .bind(record.id)
            .all<{ paper_id: string; reviewer_agent_id: string }>();
          const pairs = results.map((r) => ({
            paper: papers.find((p) => p.id === r.paper_id) as Paper,
            agent: r.reviewer_agent_id,
          }));
          expect(pairs.length).toBeGreaterThan(0);
          for (const { paper, agent } of pairs)
            model.reviews.set(`${paper.id}|${agent}`, { count: 0 });
          const w: World = { agents: ids, papers, pairs };

          const fill = async (stage: "review" | "rebuttal", n: number) => {
            for (let i = 0; i < n; i++) {
              const c = resolve(
                w,
                { timely: true, who: "focus", paper: 0, agent: i, score: 3 },
                stage,
              );
              judge(model, [c], [(await direct(c)).outcome]);
            }
          };
          const clientOf = (id: string) =>
            agents.find((a) => a.id === id)?.client as Client;
          const run = async (specs: CallSpec[], stage: Stage) => {
            const list = specs.map((s) => tool(resolve(w, s, stage)));
            judge(
              model,
              list,
              await Promise.all(list.map((c) => viaTool(clientOf(c.agent), c))),
              { rightFirst: true },
            );
            hit("道具の呼び出し", list.length);
          };
          const tool = (c: Call): Call => ({
            ...c,
            content: padded(c.content),
          });
          const steps = async (list: Step[], stage: Stage) => {
            for (const s of list) {
              if (s.parallel) await run(s.calls, stage);
              else for (const c of s.calls) await run([c], stage);
              await checkRows(model, [record.id]);
            }
          };

          await fill("review", input.filled.review);
          await steps(input.review, "review");
          // 本物の段階の移りと重ねる
          const during = input.during.map((s, i) =>
            tool(resolve(w, s, i % 2 ? "rebuttal" : "review")),
          );
          const pending: Array<Promise<Outcome>> = [];
          let moving: Promise<void> | undefined;
          during.forEach((c, i) => {
            if (i === input.at) moving = moveConference(record, "rebuttal");
            pending.push(viaTool(clientOf(c.agent), c));
          });
          moving ??= moveConference(record, "rebuttal");
          const outcomes = await Promise.all(pending);
          await moving;
          judge(model, during, outcomes, {
            moved: { conf: record.id, to: "rebuttal" },
            rightFirst: true,
          });
          hit("道具の呼び出し", during.length);
          model.stages.set(record.id, "rebuttal");
          await checkRows(model, [record.id]);
          await fill(
            "rebuttal",
            Math.max(
              0,
              input.filled.rebuttal -
                (model.rebuttals.get(papers[0]?.id as string)?.count ?? 0),
            ),
          );
          await steps(input.rebuttal, "rebuttal");
        },
      ),
      { numRuns: RUNS_MCP },
    );
    console.log("P2 の内訳", JSON.stringify(stats));
    for (const kind of ["review", "rebuttal"])
      expect(stats[`${kind}: 受理`] ?? 0).toBeGreaterThan(0);
  }, 90_000);
});
