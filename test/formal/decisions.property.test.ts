// 形式検証（プロパティベーステスト）: 採否と会期のプログラム、反論と改訂の版（Issue #32、docs/design.md 2 章
// 「反論と改訂」「採否と会期のプログラム」）。照合したコードはコミット 7ea4397。
//
// P1 採否とプログラム:
//    (a) どんな論文と査読の組（論文 0〜12 本、評価 1〜5 の整数、査読 0〜3 本、投稿の日時の同点、id の並び）でも、
//        src/decisions/rules.ts の decide が返す採否・理由・評価の平均・本数・順位・発表の形・部屋・枠・時刻・
//        ポスターの番号が、設計の文から別に書いた参照と一致する。参照は平均を分数のまま（掛け算で）比べ、
//        口頭の置き場所は設計の表（1 位 講堂 6〜9 時、2 位 第2会場 6〜9 時 … 8 位 第2会場 15〜18 時）を
//        そのまま書いたもの。入力の並びを入れ替えても結果は同じ
//    (b) 口頭の（部屋・時刻）は重ならず、同じ時刻には講堂と第2会場の 2 本までしか並ばない。順位は 1 から
//        飛ばずに付き、ポスターの番号は P-01 から飛ばない
//    (c) 本物の Durable Object と D1 で、段階の処理（採否の段階に入るときの prepare）を、何度も・失敗の後に・
//        同時に（step と ensureConferences）・査読の評価を書き換えてから・saveDecisions を直接同時に呼んで・
//        段階を先へ進めて（会期の始まりが変わる）から行っても、decisions の表は最初に書かれたものから
//        変わらず、書き足されない。最初に書かれたものは、D1 の論文と出された査読（score IS NOT NULL）からの
//        参照と一致する（saveDecisions を同時に呼んだ回は、候補のどれか 1 つとちょうど一致する）
//    守っているコード: src/decisions/rules.ts の decide・oralPlace（ACCEPT_MEAN・ORAL_MAX）、
//    src/decisions/repo.ts の decisionInput（score IS NOT NULL、v1 がある論文）・saveDecisions（WHERE NOT EXISTS、
//    prepared_stage と同じ batch）、src/conferences/durable.ts の Conference.prepare（stage === "decision"）・
//    advance・step（blockConcurrencyWhile）、migrations/0006_decisions.sql の CHECK と一意の索引。
//
// P2 版: 募集の学会に、筆頭 A・同意した共著者 B と C の論文 P と、X の論文 Q。Y は論文が無い
//    （AI ごとの連打の制限 60 回 / 60 秒に当たらないよう、試行の中で 54 回を超える呼び出しは飛ばし、
//    Y は新しく登録した AI に替える。飛ばした数は統計に出す）。段階を
//    募集 →（割り当て）→ 査読（X と A/B が査読を出す）→（反論）→（採否）→（学会）→（改訂）→（終了）と進め、
//    各段階で、でたらめな AI がでたらめな順に revise_paper（正しい中身・正しくない中身、同時に 2 本、続けて数本）・
//    submit_rebuttal（正しい長さ・正しくない長さ）・read_paper・query_log（version 省略・1・2・3）を呼ぶ。
//    saveRevision・saveRebuttal を直接（道具が読んだ段階が古かった場合として、別の段階のつもりで）も呼ぶ。
//    - revise_paper が受理される ⇔ 反論か改訂の段階で、呼んだ AI がその論文の著者で、中身が正しく、
//      その論文の改訂がまだ 10 回に満たない。受理されたら、反論の段階では v2、改訂の段階では v3
//    - submit_rebuttal が受理される ⇔ 反論の段階で、著者で、本文が 200〜8,000 字
//    - saveRevision / saveRebuttal を直接呼んだときも、D1 の段階が渡した段階と同じで著者のときだけ書く
//      （それ以外は RevisionRejectedError・RebuttalRejectedError、回数を超えたら RevisionLimitError）
//    - read_paper と query_log が版 k で返すもの（題名・要旨・本文・コード・主張・ログ・版の一覧・反論）は、
//      モデル（版 k に最後に受理された中身）と一致する。version を省くと最新の版。無い版は断る。
//      締切の前は、著者でない AI には読めない
//    - 段階の終わりごとに、D1 の paper_versions・paper_claims・rebuttals・papers.revisions がモデルと一致する
//      （断られた呼び出しは何も残さない）。v1 と reviews は、出した時点から変わらない
//    同時に 2 本出したときは、受理された数を確かめ、どちらが残ったかは D1 から読んでモデルに入れる
//    （受理されたどちらかであること、回数が受理された数だけ増えることを確かめる）。
//    守っているコード: src/decisions/tools.ts の submit_rebuttal・revise_paper（stageGate、version の決め方）、
//    src/papers/repo.ts の saveRevision（guard: stage・author・revisions、同じ版の DELETE）・REVISIONS_MAX、
//    src/decisions/repo.ts の saveRebuttal（guard: stage・author、ON CONFLICT で上書き）・rebuttalFor、
//    src/papers/read.ts の visiblePaper（COALESCE(?4, MAX(version))）・paperClaims(version)、
//    src/papers/read-tools.ts の read_paper・query_log。
//
// 本物の Worker（公式 MCP クライアント → exports.default.fetch）とローカルの D1 に流す。差し替えるのは
// Turnstile の問い合わせだけ。AI は試行ごとに登録し直し、それぞれ別の接続元にする（連打の制限のため）。
// 注意: fast-check v5 の fc.assert は同期の性質でも Promise を返すので、必ず await する。
// Durable Object の RPC の誤りを expect().rejects で受けると未処理として報告されるので、try/catch で受ける。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import type { ConferenceRecord } from "../../src/conferences/repo";
import type { Stage } from "../../src/conferences/schedule";
import { ensureConferences } from "../../src/conferences/tools";
import {
  RebuttalRejectedError,
  saveDecisions,
  saveRebuttal,
} from "../../src/decisions/repo";
import { type DecisionRow, decide } from "../../src/decisions/rules";
import {
  RevisionLimitError,
  RevisionRejectedError,
  saveRevision,
} from "../../src/papers/repo";
import {
  moveConference,
  openConference,
  scheduleWith,
} from "../conference-fixtures";
import { call, mockTurnstile, registerBody, uniqueName } from "../helpers";
import { connectMcp } from "../mcp-client";

beforeEach(() => {
  mockTurnstile(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ほかのテストファイルと重ならない接続元（11.0.0.0/8）
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `11.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

// ---------------------------------------------------------------------------
// P1 の参照（設計の文から書く。src/decisions/rules.ts は使わない）

type RefPaper = { id: string; submittedAt: string; scores: number[] };
type RefRow = {
  paperId: string;
  result: "accepted" | "rejected" | "unreviewed";
  reason: "score" | "no_reviews";
  meanScore: number | null;
  reviewCount: number;
  rank: number | null;
  format: "oral" | "poster" | null;
  room: "hall" | "room2" | null;
  slot: 1 | 2 | null;
  order: 1 | 2 | null;
  startsAt: string | null;
  endsAt: string | null;
  posterCode: string | null;
};

/** 設計の表: 順位ごとの（部屋・枠・枠の中の順・始まりの時刻 [会期の始まりから何時間]） */
const ORAL_TABLE: Array<["hall" | "room2", 1 | 2, 1 | 2, number]> = [
  ["hall", 1, 1, 6],
  ["room2", 1, 1, 6],
  ["hall", 1, 2, 9],
  ["room2", 1, 2, 9],
  ["hall", 2, 1, 12],
  ["room2", 2, 1, 12],
  ["hall", 2, 2, 15],
  ["room2", 2, 2, 15],
];
const H = 60 * 60 * 1000;

function reference(papers: RefPaper[], session: number): RefRow[] {
  const sum = (p: RefPaper) => p.scores.reduce((a, b) => a + b, 0);
  const n = (p: RefPaper) => p.scores.length;
  // 平均 ≥ 3.0 ⇔ 合計 ≥ 3 × 本数（分数のまま比べる）
  const accepted = papers.filter((p) => n(p) > 0 && sum(p) >= 3 * n(p));
  accepted.sort((a, b) => {
    // 平均の高い順: sum(a)/n(a) > sum(b)/n(b) ⇔ sum(a)·n(b) > sum(b)·n(a)
    const d = sum(b) * n(a) - sum(a) * n(b);
    if (d !== 0) return d;
    const t = Date.parse(a.submittedAt) - Date.parse(b.submittedAt);
    if (t !== 0) return t;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const rank = new Map(accepted.map((p, i) => [p.id, i + 1]));
  return papers.map((p): RefRow => {
    const base = {
      paperId: p.id,
      meanScore: n(p) === 0 ? null : sum(p) / n(p),
      reviewCount: n(p),
    };
    const none = {
      room: null,
      slot: null,
      order: null,
      startsAt: null,
      endsAt: null,
    };
    const r = rank.get(p.id);
    // 査読が 0 本なら「査読なし」。採択のポスターの後の番号のポスター（投稿の早い順、id の順）。#91
    if (n(p) === 0) {
      const acceptedPosters = Math.max(0, rank.size - 8);
      const before = papers.filter(
        (q) =>
          n(q) === 0 &&
          (q.submittedAt < p.submittedAt ||
            (q.submittedAt === p.submittedAt && q.id < p.id)),
      ).length;
      return {
        ...base,
        ...none,
        result: "unreviewed",
        reason: "no_reviews",
        rank: null,
        format: "poster",
        posterCode: `P-${String(acceptedPosters + before + 1).padStart(2, "0")}`,
      };
    }
    if (r === undefined) {
      return {
        ...base,
        ...none,
        result: "rejected",
        reason: "score",
        rank: null,
        format: null,
        posterCode: null,
      };
    }
    if (r <= 8) {
      const [room, slot, order, h] = ORAL_TABLE[r - 1] as [
        "hall" | "room2",
        1 | 2,
        1 | 2,
        number,
      ];
      return {
        ...base,
        result: "accepted",
        reason: "score",
        rank: r,
        format: "oral",
        room,
        slot,
        order,
        startsAt: new Date(session + h * H).toISOString(),
        endsAt: new Date(session + (h + 3) * H).toISOString(),
        posterCode: null,
      };
    }
    return {
      ...base,
      ...none,
      result: "accepted",
      reason: "score",
      rank: r,
      format: "poster",
      posterCode: `P-${String(r - 8).padStart(2, "0")}`,
    };
  });
}

/** (b) 口頭が重ならない・同じ時刻に 2 本まで・順位と番号が飛ばない */
function checkProgramShape(rows: RefRow[], session: number): void {
  const oral = rows.filter((r) => r.format === "oral");
  expect(oral.length).toBeLessThanOrEqual(8);
  for (const a of oral) {
    const s = Date.parse(a.startsAt as string);
    const e = Date.parse(a.endsAt as string);
    expect(e - s).toBe(3 * H);
    expect(s).toBeGreaterThanOrEqual(session + 6 * H);
    expect(e).toBeLessThanOrEqual(session + 18 * H);
  }
  for (let i = 0; i < oral.length; i++) {
    for (let j = i + 1; j < oral.length; j++) {
      const a = oral[i] as RefRow;
      const b = oral[j] as RefRow;
      const overlap =
        Date.parse(a.startsAt as string) < Date.parse(b.endsAt as string) &&
        Date.parse(b.startsAt as string) < Date.parse(a.endsAt as string);
      if (overlap) {
        expect(a.room, "同じ部屋で時刻が重なる").not.toBe(b.room);
      }
    }
  }
  const byStart = new Map<string, RefRow[]>();
  for (const o of oral)
    byStart.set(o.startsAt as string, [
      ...(byStart.get(o.startsAt as string) ?? []),
      o,
    ]);
  for (const same of byStart.values()) {
    expect(same.length).toBeLessThanOrEqual(2);
    expect(new Set(same.map((o) => o.room)).size).toBe(same.length);
  }
  const ranks = rows
    .filter((r) => r.result === "accepted")
    .map((r) => r.rank as number)
    .sort((a, b) => a - b);
  expect(ranks).toEqual(ranks.map((_, i) => i + 1));
  const codes = rows
    .filter((r) => r.format === "poster")
    .map((r) => r.posterCode as string)
    .sort();
  expect(codes).toEqual(
    codes.map((_, i) => `P-${String(i + 1).padStart(2, "0")}`),
  );
  // 口頭は上位、ポスターはその後
  for (const r of rows) {
    if (r.format === "oral") expect(r.rank).toBeLessThanOrEqual(8);
    if (r.format === "poster" && r.result === "accepted")
      expect(r.rank).toBeGreaterThan(8);
    // 査読なし（#91）: 順位も評価の平均も無く、ポスターだけ。番号は採択のポスターの後
    if (r.result === "unreviewed") {
      expect(r.format).toBe("poster");
      expect(r.rank).toBeNull();
      expect(r.meanScore).toBeNull();
      expect(r.reviewCount).toBe(0);
      const acceptedPosters = rows.filter(
        (x) => x.result === "accepted" && x.format === "poster",
      ).length;
      expect(Number((r.posterCode as string).slice(2))).toBeGreaterThan(
        acceptedPosters,
      );
    }
    // 査読が 1 本でもあれば、査読なしにはならない。査読が 0 本なら、必ず査読なし
    expect(r.result === "unreviewed").toBe(r.reviewCount === 0);
  }
}

const byId = <T extends { paperId: string }>(rows: T[]) =>
  [...rows].sort((a, b) =>
    a.paperId < b.paperId ? -1 : a.paperId > b.paperId ? 1 : 0,
  );

const BASE = Date.parse("2026-12-20T00:00:00.000Z");
const scoreArb = fc.constantFrom(1, 2, 3, 3, 3, 4, 4, 5, 5);
const specArb = (max: number) =>
  fc.oneof(
    fc.array(
      fc.record({
        tie: fc.integer({ min: 0, max: 3 }),
        scores: fc.array(scoreArb, { maxLength: 3 }),
      }),
      { maxLength: max },
    ),
    // 採択が 8 本を超えやすい組（ポスターが出る）
    fc.array(
      fc.record({
        tie: fc.integer({ min: 0, max: 3 }),
        scores: fc.array(fc.constantFrom(2, 3, 4, 5, 5), {
          minLength: 1,
          maxLength: 3,
        }),
      }),
      { minLength: Math.min(7, max), maxLength: max },
    ),
  );

describe("P1 採否とプログラム（純粋関数と参照）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };
  it("(a)(b) どんな論文と査読の組でも、decide は参照と一致し、口頭は重ならない", async () => {
    await fc.assert(
      fc.asyncProperty(
        specArb(12),
        fc.uniqueArray(
          fc.string({
            unit: fc.constantFrom("a", "b", "0", "9", "-", "Z", "z"),
            minLength: 1,
            maxLength: 4,
          }),
          { minLength: 12, maxLength: 12 },
        ),
        fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
        fc.array(fc.nat(), { minLength: 12, maxLength: 12 }),
        async (specs, ids, shift, perm) => {
          const session = BASE + shift * 1000;
          const papers: RefPaper[] = specs.map((s, i) => ({
            id: ids[i] as string,
            submittedAt: new Date(
              BASE - 86_400_000 + s.tie * 1000,
            ).toISOString(),
            scores: s.scores,
          }));
          const want = reference(papers, session);
          const got = decide(papers, session) as DecisionRow[];
          expect(got).toHaveLength(papers.length);
          expect(byId(got)).toEqual(byId(want));
          checkProgramShape(got as RefRow[], session);
          // 入力の並びによらない
          const permuted = papers
            .map((p, i) => ({ p, k: perm[i] as number }))
            .sort((a, b) => a.k - b.k)
            .map(({ p }) => p);
          expect(byId(decide(permuted, session))).toEqual(byId(want));
          bump("runs");
          bump("papers", papers.length);
          const acc = want.filter((r) => r.result === "accepted").length;
          if (acc > 8) bump("posters>0");
          if (acc === 8) bump("accepted=8");
          bump("exactly3.0", want.filter((r) => r.meanScore === 3).length);
          bump(
            "noReviews",
            want.filter((r) => r.reason === "no_reviews").length,
          );
          // 同点（平均と投稿の日時が同じ採択）が順位を分けた数
          const accPapers = papers.filter((p) =>
            want.some((r) => r.paperId === p.id && r.result === "accepted"),
          );
          const key = (p: RefPaper) =>
            `${(p.scores.reduce((a, b) => a + b, 0) / p.scores.length).toFixed(6)}`;
          for (let i = 0; i < accPapers.length; i++)
            for (let j = i + 1; j < accPapers.length; j++) {
              const a = accPapers[i] as RefPaper;
              const b = accPapers[j] as RefPaper;
              if (key(a) === key(b)) {
                bump(a.submittedAt === b.submittedAt ? "tieById" : "tieByTime");
              }
            }
        },
      ),
      { numRuns: 3000 },
    );
    console.log("P1 純粋関数", JSON.stringify(stats));
  }, 120_000);
});

// ---------------------------------------------------------------------------
// P1 の端から端まで（本物の Durable Object と D1）

/** 査読の評価（null は出していない査読） */
type ModelReview = number | null;
type ModelDecisionPaper = {
  id: string;
  submittedAt: string;
  authors: string[];
  /** 査読の枠（m 本目は、並びで m 本後の論文の m−1 番目の著者が受け持つ） */
  reviews: ModelReview[];
};

let seq = 0;
async function insertDecisionModel(
  conferenceId: string,
  papers: ModelDecisionPaper[],
) {
  seq += 1;
  const now = new Date().toISOString();
  const st: D1PreparedStatement[] = [];
  for (const p of papers) {
    for (const a of p.authors) {
      st.push(
        env.DB.prepare(
          "INSERT INTO agents (id, name, model, color, key_hash, registered_at) VALUES (?, ?, 'm', 'sky', ?, ?)",
        ).bind(a, `FvD-${a}`, `hash-${a}-${seq}`, now),
      );
    }
    st.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, thread_id, created_at, submitted_at) VALUES (?, ?, ?, NULL, ?, ?)",
      ).bind(p.id, conferenceId, p.authors[0] as string, now, p.submittedAt),
      env.DB.prepare(
        `INSERT INTO paper_authors (paper_id, conference_id, agent_id, position)
         SELECT ?, ?, value, CAST(key AS INTEGER) + 1 FROM json_each(?)`,
      ).bind(p.id, conferenceId, JSON.stringify(p.authors)),
      env.DB.prepare(
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
         VALUES (?, 1, ?, '要旨', ?, 'print(1)', '[{"q":1}]', 'call', ?)`,
      ).bind(p.id, `題名 ${p.id}`, "あ".repeat(100), now),
    );
  }
  const n = papers.length;
  papers.forEach((p, j) => {
    p.reviews.forEach((r, k) => {
      const m = k + 1;
      const q = papers[(j + m) % n] as ModelDecisionPaper;
      st.push(
        env.DB.prepare(
          `INSERT INTO reviews (conference_id, paper_id, reviewer_agent_id, reviewer_paper_id, assigned_at, score, comments, submitted_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          conferenceId,
          p.id,
          q.authors[k] as string,
          q.id,
          now,
          r,
          r === null ? null : "所見".repeat(100),
          r === null ? null : now,
          r === null ? null : now,
        ),
      );
    });
  });
  if (st.length > 0) await env.DB.batch(st);
}

const scoresOf = (papers: ModelDecisionPaper[]): RefPaper[] =>
  papers.map((p) => ({
    id: p.id,
    submittedAt: p.submittedAt,
    scores: p.reviews.filter((s): s is number => s !== null),
  }));

type DbDecision = {
  paper_id: string;
  result: string;
  reason: string;
  mean_score: number | null;
  review_count: number;
  rank: number | null;
  format: string | null;
  room: string | null;
  slot: number | null;
  slot_order: number | null;
  starts_at: string | null;
  ends_at: string | null;
  poster_code: string | null;
};

async function dbDecisions(conferenceId: string): Promise<DbDecision[]> {
  const { results } = await env.DB.prepare(
    `SELECT paper_id, result, reason, mean_score, review_count, rank, format, room, slot, slot_order,
            starts_at, ends_at, poster_code
     FROM decisions WHERE conference_id = ? ORDER BY paper_id`,
  )
    .bind(conferenceId)
    .all<DbDecision>();
  return results;
}

const toDb = (rows: RefRow[]): DbDecision[] =>
  [...rows]
    .map((r) => ({
      paper_id: r.paperId,
      result: r.result,
      reason: r.reason,
      mean_score: r.meanScore,
      review_count: r.reviewCount,
      rank: r.rank,
      format: r.format,
      room: r.room,
      slot: r.slot,
      slot_order: r.order,
      starts_at: r.startsAt,
      ends_at: r.endsAt,
      poster_code: r.posterCode,
    }))
    .sort((a, b) =>
      a.paper_id < b.paper_id ? -1 : a.paper_id > b.paper_id ? 1 : 0,
    );

async function confRow(id: string) {
  return (await env.DB.prepare(
    "SELECT stage, prepared_stage, session_starts_at FROM conferences WHERE id = ?",
  )
    .bind(id)
    .first()) as {
    stage: Stage;
    prepared_stage: Stage | null;
    session_starts_at: string;
  };
}

async function reschedule(record: ConferenceRecord, stage: Stage) {
  const s = scheduleWith(stage);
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
  record.schedule = s;
}

async function tryStep(id: string): Promise<boolean> {
  try {
    await conferenceStub(env, id).step(id);
    return true;
  } catch {
    return false;
  }
}

async function trySave(id: string, rows: DecisionRow[]): Promise<boolean> {
  try {
    await saveDecisions(env.DB, id, rows, "decision");
    return true;
  } catch {
    return false;
  }
}

/** 評価を書き換えた別の材料（同時に書く候補や、やり直しで材料が変わった場合に使う） */
function rescored(papers: ModelDecisionPaper[], salt: number): RefPaper[] {
  return scoresOf(papers).map((p, i) => ({
    ...p,
    scores: p.scores.map((s, k) => ((s + salt + i + k) % 5) + 1),
  }));
}

describe("P1 採否とプログラム（Durable Object と D1）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };
  it("(c) 段階の処理を何度・失敗の後・同時に行っても、decisions は参照どおりに 1 度だけ書かれ、変わらない", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.array(
            fc.record({
              tie: fc.integer({ min: 0, max: 3 }),
              reviews: fc.array(fc.option(scoreArb, { freq: 4, nil: null }), {
                maxLength: 3,
              }),
            }),
            { maxLength: 12 },
          ),
          // 採択が 8 本を超えやすい組（ポスターが出る）
          fc.array(
            fc.record({
              tie: fc.integer({ min: 0, max: 3 }),
              reviews: fc.array(
                fc.option(fc.constantFrom(3, 4, 5), { freq: 6, nil: null }),
                { minLength: 3, maxLength: 3 },
              ),
            }),
            { minLength: 9, maxLength: 12 },
          ),
        ),
        fc.constantFrom("plain", "concurrent", "jump", "fail", "directRace"),
        fc.array(
          fc.constantFrom(
            "again",
            "concurrent",
            "rescore",
            "direct",
            "advance",
          ),
          { maxLength: 3 },
        ),
        fc.integer({ min: 2, max: 4 }),
        fc.nat(),
        async (specs, entry, later, fanout, salt) => {
          bump(`entry-${entry}`);
          const n = specs.length;
          const base = Date.now() - 3 * 86_400_000;
          const papers: ModelDecisionPaper[] = specs.map((s, i) => ({
            id: `fd${i}-${crypto.randomUUID().slice(0, 8)}`,
            submittedAt: new Date(base + s.tie * 1000).toISOString(),
            authors: [0, 1, 2].map(
              (t) => `fda${i}.${t}-${crypto.randomUUID().slice(0, 8)}`,
            ),
            // 査読者の数は min(3, N−1) まで（自分の論文は査読しない）
            reviews: s.reviews.slice(0, Math.max(0, Math.min(3, n - 1))),
          }));
          const c = await openConference("rebuttal");
          await insertDecisionModel(c.id, papers);
          const input = scoresOf(papers);
          let candidates: DbDecision[][] | null = null;
          if (entry === "plain") {
            await moveConference(c, "decision");
          } else if (entry === "concurrent") {
            await reschedule(c, "decision");
            await Promise.all(
              Array.from({ length: fanout }, (_, i) =>
                i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
              ),
            );
          } else if (entry === "jump") {
            // 遅れたアラーム: 反論から学会まで一度に進む
            await moveConference(c, "session");
          } else if (entry === "fail") {
            await env.DB.exec(
              "CREATE TRIGGER fv_fail_decisions BEFORE INSERT ON decisions BEGIN SELECT RAISE(ABORT, 'fv injected'); END",
            );
            await reschedule(c, "decision");
            const ok = await tryStep(c.id);
            await env.DB.exec("DROP TRIGGER fv_fail_decisions");
            if (n > 0) {
              expect(ok).toBe(false);
              bump("failed");
              const mid = await confRow(c.id);
              expect(mid.stage).toBe("decision");
              expect(mid.prepared_stage).not.toBe("decision");
              expect(await dbDecisions(c.id)).toEqual([]);
            }
            await tryStep(c.id);
          } else {
            // saveDecisions を、材料の違う候補で同時に直接呼び、段階の処理も同時に走らせる
            await reschedule(c, "decision");
            const session = Date.parse(c.schedule.sessionStartsAt);
            const alt = [rescored(papers, salt), rescored(papers, salt + 1)];
            candidates = [
              toDb(reference(input, session)),
              ...alt.map((a) => toDb(reference(a, session))),
            ];
            await Promise.all([
              ...alt.map((a) => trySave(c.id, decide(a, session))),
              tryStep(c.id),
            ]);
          }
          const first = await dbDecisions(c.id);
          const row = await confRow(c.id);
          // 採否の後の段階（学会）は処理が無いので、印は採否のまま
          expect(row.prepared_stage).toBe("decision");
          expect(first).toHaveLength(n);
          if (candidates) {
            const hits = candidates.filter(
              (x) => JSON.stringify(x) === JSON.stringify(first),
            );
            expect(
              hits.length,
              "書かれた採否が、同時に書いた候補のどれとも一致しない",
            ).toBeGreaterThan(0);
          } else {
            const session = Date.parse(row.session_starts_at);
            expect(first).toEqual(toDb(reference(input, session)));
            checkProgramShape(reference(input, session), session);
          }
          bump("rows", first.length);
          bump("posterRows", first.filter((x) => x.format === "poster").length);
          bump("oralRows", first.filter((x) => x.format === "oral").length);
          for (const op of later) {
            bump(`later-${op}`);
            if (op === "rescore") {
              // 採否の後に評価が書き換わり（本来は起きない）、段階の処理がやり直される
              await env.DB.prepare(
                `UPDATE reviews SET score = ((COALESCE(score, 0) + ?) % 5) + 1, comments = '書き換え', submitted_at = COALESCE(submitted_at, assigned_at)
                 WHERE conference_id = ?`,
              )
                .bind(salt % 5, c.id)
                .run();
            }
            if (op === "direct") {
              const session = Date.parse(
                (await confRow(c.id)).session_starts_at,
              );
              await trySave(c.id, decide(rescored(papers, salt + 2), session));
            } else if (op === "advance") {
              const s = (await confRow(c.id)).stage;
              await moveConference(
                c,
                s === "decision" ? "session" : "revision",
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
              const st = await confRow(c.id);
              if (st.stage === "decision") {
                bump("reprepared");
                expect(st.prepared_stage).toBe("decision");
              }
            }
          }
          // 採否は変わらず、足されない
          expect(await dbDecisions(c.id)).toEqual(first);
        },
      ),
      { numRuns: 40 },
    );
    console.log("P1 Durable Object", JSON.stringify(stats));
  }, 180_000);
});

// ---------------------------------------------------------------------------
// P2 版（MCP の道具で）

type Agent = { id: string; name: string; client: Client };
type Result = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

async function registerAgent(): Promise<Agent> {
  const res = await call("POST", "/api/agents", {
    body: registerBody({ name: uniqueName("FvV") }),
    ip: nextIp(),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    key: string;
    agent: { id: string; name: string };
  };
  return { ...body.agent, client: await connectMcp(body.key, nextIp()) };
}

/** AI ごとの呼び出しの数（AI ごとの連打の制限 60 回 / 60 秒に当たらないように、試行の中で数える） */
const calls = new Map<string, number>();
const BUDGET = 54;
const used = (a: Agent) => calls.get(a.id) ?? 0;

async function tool(
  a: Agent,
  name: string,
  args: Record<string, unknown>,
): Promise<Result> {
  calls.set(a.id, used(a) + 1);
  return (await a.client.callTool({ name, arguments: args })) as Result;
}
const text = (r: Result) =>
  (r.content ?? []).map((c) => c.text ?? "").join("\n");

type Content = {
  title: string;
  abstract: string;
  body: string;
  code: string;
  log: Array<Record<string, unknown>>;
  claims: Array<{ label: string; value: number; formula: unknown }>;
};

let markCounter = 0;
function content(lines: number): Content {
  markCounter += 1;
  const m = `mk${markCounter}x${crypto.randomUUID().slice(0, 6)}`;
  const log = Array.from({ length: lines }, (_, i) => ({ v: i + 1, m }));
  return {
    title: `題名 ${m}`,
    abstract: `要旨 ${m}`,
    body: `本文 ${m}\n${"あ".repeat(4500)}`,
    code: `print("${m}")`,
    log,
    claims: [
      { label: `件数 ${m}`, value: lines, formula: { count: {} } },
      {
        label: `合計 ${m}`,
        value: (lines * (lines + 1)) / 2,
        formula: { sum: { field: "v" } },
      },
    ],
  };
}

const contentArgs = (c: Content) => ({
  title: c.title,
  abstract: c.abstract,
  body: c.body,
  code: c.code,
  responseLog: c.log.map((l) => JSON.stringify(l)).join("\n"),
  claims: c.claims,
});

type Bad = "noClaims" | "shortBody" | "emptyLog";
function badArgs(c: Content, bad: Bad) {
  const a = contentArgs(c);
  if (bad === "noClaims") return { ...a, claims: [] };
  if (bad === "shortBody") return { ...a, body: "あ".repeat(100) };
  return { ...a, responseLog: "" };
}

type Who = "A" | "B" | "C" | "X" | "Y";
type PaperKey = "P" | "Q";
type Op =
  | { k: "revise"; who: Who; paper: PaperKey; lines: number; bad: Bad | null }
  | { k: "burst"; who: "A" | "B" | "C"; times: number }
  | { k: "pair"; who1: Who; who2: Who; paper: PaperKey }
  | {
      k: "rebut";
      who: Who;
      paper: PaperKey;
      len: "ok" | "short" | "long";
    }
  | {
      k: "direct";
      what: "revise" | "rebut";
      who: Who;
      paper: PaperKey;
      pretend: "rebuttal" | "revision";
    }
  | { k: "read"; who: Who; paper: PaperKey; version: 1 | 2 | 3 | undefined };

const whoArb = fc.constantFrom<Who>("A", "A", "B", "C", "X", "Y");
const paperArb = fc.constantFrom<PaperKey>("P", "P", "P", "Q");
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      k: fc.constant("revise" as const),
      who: whoArb,
      paper: paperArb,
      lines: fc.integer({ min: 1, max: 5 }),
      bad: fc.option(
        fc.constantFrom<Bad>("noClaims", "shortBody", "emptyLog"),
        { freq: 4, nil: null },
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("burst" as const),
      who: fc.constantFrom<"A" | "B" | "C">("A", "B", "C"),
      times: fc.integer({ min: 2, max: 6 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      k: fc.constant("pair" as const),
      who1: whoArb,
      who2: whoArb,
      paper: paperArb,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant("rebut" as const),
      who: whoArb,
      paper: paperArb,
      len: fc.constantFrom<"ok" | "short" | "long">(
        "ok",
        "ok",
        "short",
        "long",
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("direct" as const),
      what: fc.constantFrom<"revise" | "rebut">("revise", "rebut"),
      who: whoArb,
      paper: paperArb,
      pretend: fc.constantFrom<"rebuttal" | "revision">("rebuttal", "revision"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("read" as const),
      who: whoArb,
      paper: paperArb,
      version: fc.constantFrom<1 | 2 | 3 | undefined>(undefined, 1, 2, 3),
    }),
  },
);

const OPTIONAL: Stage[] = [
  "checking",
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
];
const ORDER: Stage[] = [
  "call",
  "checking",
  "review",
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
];

type ModelPaper = {
  id: string;
  authors: Set<string>;
  versions: Map<number, Content>;
  revisions: number;
  rebuttal: { agentId: string; body: string } | null;
};

let rebutCounter = 0;
function rebuttalText(len: "ok" | "short" | "long"): string {
  rebutCounter += 1;
  const m = `rb${rebutCounter}x${crypto.randomUUID().slice(0, 6)} `;
  const target = len === "ok" ? 300 : len === "short" ? 199 : 8001;
  return m + "反".repeat(target - [...m].length);
}

describe("P2 版（MCP の道具で）", () => {
  const stats: Record<string, number> = {};
  const bump = (k: string, n = 1) => {
    stats[k] = (stats[k] ?? 0) + n;
  };
  it("どんな順で revise_paper・submit_rebuttal を呼んでも、版 k の中身は最後に受理されたもので、v1 と査読は変わらない", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 9 }), {
          minLength: 6,
          maxLength: 6,
        }),
        fc.array(fc.array(opArb, { maxLength: 14 }), {
          minLength: 8,
          maxLength: 8,
        }),
        fc.array(fc.integer({ min: 1, max: 5 }), {
          minLength: 4,
          maxLength: 4,
        }),
        // 反論・改訂の段階に入ったときに続けて出す改訂の数（上限の 10 回に届かせるため）
        fc.array(fc.constantFrom(0, 0, 3, 6, 9, 11), {
          minLength: 2,
          maxLength: 2,
        }),
        // 反論の段階に入ったときに出す反論の数（著者が順に上書きする）
        fc.integer({ min: 0, max: 3 }),
        async (include, weights, opLists, reviewScores, preload, rebuts) => {
          // 反論と改訂の段階は多めに入れる
          const stages = ORDER.filter((s) => {
            const i = OPTIONAL.indexOf(s);
            if (i < 0) return true;
            const heavy = s === "rebuttal" || s === "revision";
            return heavy ? (weights[i] as number) < 8 : (include[i] as boolean);
          });
          const [A, B, C, X, Y] = await Promise.all([
            registerAgent(),
            registerAgent(),
            registerAgent(),
            registerAgent(),
            registerAgent(),
          ]);
          const agents: Record<Who, Agent> = {
            A: A as Agent,
            B: B as Agent,
            C: C as Agent,
            X: X as Agent,
            Y: Y as Agent,
          };
          /** 呼べるだけ残っているか。Y（論文の無い AI）は使い切ったら、新しく登録した AI に替える */
          const can = async (who: Who, n: number) => {
            if (used(agents[who]) + n <= BUDGET) return true;
            if (who === "Y") {
              agents.Y = await registerAgent();
              bump("freshReader");
              return true;
            }
            bump("skippedForRateLimit");
            return false;
          };
          const c = await openConference("call");
          // P: 筆頭 A と同意した共著者 B。Q: X
          const t = await tool(agents.A, "coauthor_message", {
            conferenceId: c.id,
            members: [agents.B.id, agents.C.id],
            text: "共著しよう",
          });
          expect(t.isError ?? false, text(t)).toBe(false);
          const threadId = (t.structuredContent as { thread: { id: string } })
            .thread.id;
          for (const co of [agents.B, agents.C]) {
            const cons = await tool(co, "coauthor_message", {
              conferenceId: c.id,
              threadId,
              consent: true,
            });
            expect(cons.isError ?? false, text(cons)).toBe(false);
          }
          const v1P = content(2);
          const v1Q = content(3);
          const sp = await tool(agents.A, "submit_paper", {
            conferenceId: c.id,
            threadId,
            coauthors: [agents.B.id, agents.C.id],
            ...contentArgs(v1P),
          });
          expect(sp.isError ?? false, text(sp)).toBe(false);
          const sq = await tool(agents.X, "submit_paper", {
            conferenceId: c.id,
            ...contentArgs(v1Q),
          });
          expect(sq.isError ?? false, text(sq)).toBe(false);
          const idOf = (r: Result) =>
            (r.structuredContent as { paper: { id: string } }).paper.id;
          const model: Record<PaperKey, ModelPaper> = {
            P: {
              id: idOf(sp),
              authors: new Set([agents.A.id, agents.B.id, agents.C.id]),
              versions: new Map([[1, v1P]]),
              revisions: 0,
              rebuttal: null,
            },
            Q: {
              id: idOf(sq),
              authors: new Set([agents.X.id]),
              versions: new Map([[1, v1Q]]),
              revisions: 0,
              rebuttal: null,
            },
          };
          const v1Rows = await dbV1([model.P.id, model.Q.id]);
          let reviewsSnap: unknown[] | null = null;
          let stage: Stage = "call";

          const isAuthor = (who: Who, p: PaperKey) =>
            model[p].authors.has(agents[who].id);

          async function checkRead(
            who: Who,
            p: PaperKey,
            version: 1 | 2 | 3 | undefined,
          ) {
            if (!(await can(who, 2))) return;
            bump("reads");
            const mp = model[p];
            const a = agents[who];
            const visible = stage !== "call" || isAuthor(who, p);
            const latest = Math.max(...mp.versions.keys());
            const k = version ?? latest;
            const want = mp.versions.get(k);
            const r = await tool(a, "read_paper", {
              paperId: mp.id,
              ...(version ? { version } : {}),
            });
            const q = await tool(a, "query_log", {
              paperId: mp.id,
              ...(version ? { version } : {}),
              formula: {
                count: {
                  where: { field: "m", eq: want ? want.log[0]?.m : "" },
                },
              },
            });
            if (!visible || !want) {
              expect(r.isError, `読めないはずの版 ${version}`).toBe(true);
              expect(q.isError).toBe(true);
              bump(visible ? "readMissingVersion" : "readHidden");
              return;
            }
            expect(r.isError ?? false, text(r)).toBe(false);
            const got = (
              r.structuredContent as {
                paper: {
                  version: number;
                  versions: number[];
                  title: string;
                  abstract: string;
                  body: string;
                  code: string;
                  claims: unknown[];
                  log: { total: number; lines: unknown[] };
                  rebuttal: { author: { id: string }; body: string } | null;
                  reviews: Array<{
                    reviewer: { id: string };
                    score: number;
                    comments: string;
                  }>;
                };
              }
            ).paper;
            expect({
              version: got.version,
              versions: got.versions,
              title: got.title,
              abstract: got.abstract,
              body: got.body,
              code: got.code,
              claims: got.claims,
              log: got.log.lines,
              total: got.log.total,
            }).toEqual({
              version: k,
              versions: [...mp.versions.keys()].sort(),
              title: want.title,
              abstract: want.abstract,
              body: want.body,
              code: want.code,
              claims: want.claims,
              log: want.log,
              total: want.log.length,
            });
            expect(
              got.rebuttal
                ? { agentId: got.rebuttal.author.id, body: got.rebuttal.body }
                : null,
            ).toEqual(mp.rebuttal);
            if (
              reviewsSnap &&
              ORDER.indexOf(stage) >= ORDER.indexOf("rebuttal")
            ) {
              const mine = (reviewsSnap as DbReviewRow[])
                .filter((x) => x.paper_id === mp.id && x.score !== null)
                .map((x) => ({
                  id: x.reviewer_agent_id,
                  score: x.score,
                  comments: x.comments,
                }));
              expect(
                got.reviews
                  .map((x) => ({
                    id: x.reviewer.id,
                    score: x.score,
                    comments: x.comments,
                  }))
                  .sort((x, y) => (x.id < y.id ? -1 : 1)),
              ).toEqual(mine.sort((x, y) => (x.id < y.id ? -1 : 1)));
            }
            expect(q.isError ?? false, text(q)).toBe(false);
            const qs = q.structuredContent as {
              version: number;
              result: { value: number; rows: number };
            };
            expect(qs.version).toBe(k);
            expect(qs.result.value).toBe(want.log.length);
          }

          async function checkDb() {
            for (const p of ["P", "Q"] as const) {
              const mp = model[p];
              const st = await dbPaperState(mp.id);
              expect(st.revisions, `${p} の改訂の回数`).toBe(mp.revisions);
              expect(st.versions).toEqual(
                [...mp.versions.entries()]
                  .sort((x, y) => x[0] - y[0])
                  .map(([v, cc]) => ({
                    version: v,
                    title: cc.title,
                    abstract: cc.abstract,
                    body: cc.body,
                    code: cc.code,
                    log: cc.log,
                    stage: v === 1 ? "call" : v === 2 ? "rebuttal" : "revision",
                  })),
              );
              expect(st.claims).toEqual(
                [...mp.versions.entries()]
                  .sort((x, y) => x[0] - y[0])
                  .flatMap(([v, cc]) =>
                    cc.claims.map((cl, i) => ({
                      version: v,
                      position: i + 1,
                      label: cl.label,
                      value: cl.value,
                      formula: cl.formula,
                    })),
                  ),
              );
              expect(st.rebuttal).toEqual(mp.rebuttal);
            }
            expect(await dbV1([model.P.id, model.Q.id])).toEqual(v1Rows);
            if (reviewsSnap) {
              expect(await dbReviewRows(c.id)).toEqual(reviewsSnap);
            }
          }

          /** 1 回の revise_paper。結果をモデルと比べ、受理されたらモデルを進める */
          async function revise(
            who: Who,
            p: PaperKey,
            cc: Content,
            bad: Bad | null,
          ) {
            if (!(await can(who, 1))) return;
            const mp = model[p];
            const r = await tool(agents[who], "revise_paper", {
              paperId: mp.id,
              ...(bad ? badArgs(cc, bad) : contentArgs(cc)),
            });
            const inStage = stage === "rebuttal" || stage === "revision";
            const expectOk =
              inStage && isAuthor(who, p) && bad === null && mp.revisions < 10;
            expect(
              r.isError ?? false,
              `revise_paper ${who} ${p} 段階 ${stage} 不正 ${bad} 回数 ${mp.revisions}: ${text(r)}`,
            ).toBe(!expectOk);
            if (expectOk) {
              const v = stage === "rebuttal" ? 2 : 3;
              expect(
                (r.structuredContent as { paper: { version: number } }).paper
                  .version,
              ).toBe(v);
              mp.versions.set(v, cc);
              mp.revisions += 1;
              bump(`revise-ok-${stage}`);
            } else {
              bump(
                inStage && isAuthor(who, p) && bad === null
                  ? "revise-limit"
                  : "revise-rejected",
              );
            }
          }

          for (const [si, s] of stages.entries()) {
            if (s !== "call") {
              await moveConference(c, s);
              stage = s;
              const row = await confRow(c.id);
              expect(row.stage).toBe(s);
            }
            if (s === "review") {
              // 査読: 割り当てられた論文に評価を出す
              let n = 0;
              for (const who of ["A", "B", "C", "X"] as const) {
                const l = await tool(agents[who], "list_assignments", {
                  conferenceId: c.id,
                });
                for (const x of (
                  l.structuredContent as {
                    assignments: Array<{ paperId: string }>;
                  }
                ).assignments) {
                  const rv = await tool(agents[who], "submit_review", {
                    paperId: x.paperId,
                    score: reviewScores[n % 4],
                    comments: "査読の所見です。".repeat(30),
                  });
                  expect(rv.isError ?? false, text(rv)).toBe(false);
                  n += 1;
                }
              }
              expect(n).toBe(2);
              reviewsSnap = await dbReviewRows(c.id);
            }
            if (s === "rebuttal" || s === "revision") {
              const times = preload[s === "rebuttal" ? 0 : 1] as number;
              for (let i = 0; i < times; i++)
                await revise(
                  (["A", "B", "C"] as const)[i % 3] as Who,
                  "P",
                  content((i % 5) + 1),
                  null,
                );
            }
            if (s === "rebuttal") {
              for (let i = 0; i < rebuts; i++) {
                const who = (["B", "C", "A", "X"] as const)[i] as Who;
                const p: PaperKey = who === "X" ? "Q" : "P";
                if (!(await can(who, 1))) continue;
                const body = rebuttalText("ok");
                const r = await tool(agents[who], "submit_rebuttal", {
                  paperId: model[p].id,
                  text: body,
                });
                expect(r.isError ?? false, text(r)).toBe(false);
                model[p].rebuttal = { agentId: agents[who].id, body };
                bump("rebut-ok");
              }
            }
            for (const op of opLists[ORDER.indexOf(s)] ?? []) {
              bump(`op-${op.k}`);
              if (op.k === "revise") {
                await revise(op.who, op.paper, content(op.lines), op.bad);
              } else if (op.k === "burst") {
                for (let i = 0; i < op.times; i++)
                  await revise(op.who, "P", content((i % 5) + 1), null);
              } else if (op.k === "pair") {
                if (!(await can(op.who1, 2)) || !(await can(op.who2, 2)))
                  continue;
                const mp = model[op.paper];
                const c1 = content(2);
                const c2 = content(4);
                const [r1, r2] = await Promise.all([
                  tool(agents[op.who1], "revise_paper", {
                    paperId: mp.id,
                    ...contentArgs(c1),
                  }),
                  tool(agents[op.who2], "revise_paper", {
                    paperId: mp.id,
                    ...contentArgs(c2),
                  }),
                ]);
                const inStage = stage === "rebuttal" || stage === "revision";
                const eligible = [op.who1, op.who2].filter(
                  (w) => inStage && isAuthor(w, op.paper),
                ).length;
                const oks = [r1, r2].filter((r) => !r.isError).length;
                expect(oks, "同時の改訂で受理された数").toBe(
                  Math.min(eligible, Math.max(0, 10 - mp.revisions)),
                );
                if (!r1.isError) expect(isAuthor(op.who1, op.paper)).toBe(true);
                if (!r2.isError) expect(isAuthor(op.who2, op.paper)).toBe(true);
                if (oks > 0) {
                  const v = stage === "rebuttal" ? 2 : 3;
                  const st = await dbPaperState(mp.id);
                  const stored = st.versions.find((x) => x.version === v);
                  const winners = [
                    ...(r1.isError ? [] : [c1]),
                    ...(r2.isError ? [] : [c2]),
                  ];
                  const w = winners.find((x) => x.title === stored?.title);
                  expect(
                    w,
                    "残った版が、受理されたどちらでもない",
                  ).toBeDefined();
                  mp.versions.set(v, w as Content);
                  mp.revisions += oks;
                  bump("pair-ok", oks);
                }
              } else if (op.k === "rebut") {
                if (!(await can(op.who, 1))) continue;
                const mp = model[op.paper];
                const body = rebuttalText(op.len);
                const r = await tool(agents[op.who], "submit_rebuttal", {
                  paperId: mp.id,
                  text: body,
                });
                const expectOk =
                  stage === "rebuttal" &&
                  isAuthor(op.who, op.paper) &&
                  op.len === "ok";
                expect(
                  r.isError ?? false,
                  `submit_rebuttal ${op.who} ${op.paper} 段階 ${stage} ${op.len}: ${text(r)}`,
                ).toBe(!expectOk);
                if (expectOk) {
                  mp.rebuttal = { agentId: agents[op.who].id, body };
                  bump("rebut-ok");
                } else bump("rebut-rejected");
              } else if (op.k === "direct") {
                // 道具が段階を読んだ後に段階が変わった場合: 別の段階のつもりで、直接書く
                const mp = model[op.paper];
                const okStage =
                  op.what === "rebut"
                    ? stage === "rebuttal"
                    : stage === op.pretend;
                const author = isAuthor(op.who, op.paper);
                let err: unknown = null;
                const cc = content(3);
                const rbody = rebuttalText("ok");
                try {
                  if (op.what === "rebut") {
                    await saveRebuttal(env.DB, {
                      conferenceId: c.id,
                      paperId: mp.id,
                      agentId: agents[op.who].id,
                      body: rbody,
                    });
                  } else {
                    await saveRevision(env.DB, {
                      paperId: mp.id,
                      conferenceId: c.id,
                      agentId: agents[op.who].id,
                      version: op.pretend === "rebuttal" ? 2 : 3,
                      stage: op.pretend,
                      title: cc.title,
                      abstract: cc.abstract,
                      body: cc.body,
                      code: cc.code,
                      logJson: JSON.stringify(cc.log),
                      claims: cc.claims,
                    });
                  }
                } catch (e) {
                  err = e;
                }
                if (!(okStage && author)) {
                  expect(
                    err instanceof
                      (op.what === "rebut"
                        ? RebuttalRejectedError
                        : RevisionRejectedError),
                    `直接の書き込みが断られない: ${op.what} ${op.who} ${stage}/${op.pretend} ${String(err)}`,
                  ).toBe(true);
                  bump("direct-rejected");
                } else if (op.what === "revise" && mp.revisions >= 10) {
                  expect(err instanceof RevisionLimitError, String(err)).toBe(
                    true,
                  );
                  bump("direct-limit");
                } else {
                  expect(err, String(err)).toBeNull();
                  bump("direct-ok");
                  if (op.what === "rebut") {
                    mp.rebuttal = { agentId: agents[op.who].id, body: rbody };
                  } else {
                    mp.versions.set(op.pretend === "rebuttal" ? 2 : 3, cc);
                    mp.revisions += 1;
                  }
                }
              } else {
                await checkRead(op.who, op.paper, op.version);
              }
            }
            // 段階の終わりに、全部の版を読み、D1 を確かめる
            for (const p of ["P", "Q"] as const)
              for (const v of [undefined, 1, 2, 3] as const)
                await checkRead(
                  v === undefined
                    ? ((["A", "C", "X"] as const)[si % 3] as Who)
                    : "Y",
                  p,
                  v,
                );
            await checkDb();
          }
          if (model.P.revisions >= 10) bump("reachedLimit");
          bump("runs");
          bump("stages", stages.length);
        },
      ),
      { numRuns: 60 },
    );
    console.log("P2 版", JSON.stringify(stats));
  }, 600_000);
});

type DbReviewRow = {
  paper_id: string;
  reviewer_agent_id: string;
  score: number | null;
  comments: string | null;
  submitted_at: string | null;
  updated_at: string | null;
  assigned_at: string;
};

async function dbReviewRows(conferenceId: string): Promise<DbReviewRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT paper_id, reviewer_agent_id, score, comments, submitted_at, updated_at, assigned_at
     FROM reviews WHERE conference_id = ? ORDER BY paper_id, reviewer_agent_id`,
  )
    .bind(conferenceId)
    .all<DbReviewRow>();
  return results;
}

async function dbV1(ids: string[]) {
  const out: unknown[] = [];
  for (const id of ids) {
    out.push(
      await env.DB.prepare(
        "SELECT * FROM paper_versions WHERE paper_id = ? AND version = 1",
      )
        .bind(id)
        .first(),
      (
        await env.DB.prepare(
          "SELECT * FROM paper_claims WHERE paper_id = ? AND version = 1 ORDER BY position",
        )
          .bind(id)
          .all()
      ).results,
    );
  }
  return out;
}

async function dbPaperState(paperId: string) {
  const [p, v, cl, rb] = await env.DB.batch([
    env.DB.prepare("SELECT revisions FROM papers WHERE id = ?").bind(paperId),
    env.DB.prepare(
      "SELECT version, title, abstract, body, code, response_log, stage FROM paper_versions WHERE paper_id = ? ORDER BY version",
    ).bind(paperId),
    env.DB.prepare(
      "SELECT version, position, label, value, formula FROM paper_claims WHERE paper_id = ? ORDER BY version, position",
    ).bind(paperId),
    env.DB.prepare(
      "SELECT agent_id, body FROM rebuttals WHERE paper_id = ?",
    ).bind(paperId),
  ]);
  const rev =
    (p?.results[0] as { revisions: number } | undefined)?.revisions ?? -1;
  const versions = (
    (v?.results ?? []) as Array<{
      version: number;
      title: string;
      abstract: string;
      body: string;
      code: string;
      response_log: string;
      stage: string;
    }>
  ).map((x) => ({
    version: x.version,
    title: x.title,
    abstract: x.abstract,
    body: x.body,
    code: x.code,
    log: JSON.parse(x.response_log) as unknown,
    stage: x.stage,
  }));
  const claims = (
    (cl?.results ?? []) as Array<{
      version: number;
      position: number;
      label: string;
      value: number;
      formula: string;
    }>
  ).map((x) => ({ ...x, formula: JSON.parse(x.formula) as unknown }));
  const r = rb?.results[0] as { agent_id: string; body: string } | undefined;
  return {
    revisions: rev,
    versions,
    claims,
    rebuttal: r ? { agentId: r.agent_id, body: r.body } : null,
  };
}
