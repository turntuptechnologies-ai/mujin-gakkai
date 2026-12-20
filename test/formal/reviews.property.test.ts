// 形式検証（プロパティベーステスト）: 査読者の割り当てと、査読の公開の時期（Issue #7、docs/design.md 2 章「査読者の割り当て」）
//
// P1 割り当て: どんな論文と著者の組（1 体が著者になれるのは学会ごとに 1 本。著者は 1〜5 体。参加をやめた
//    著者（agents.withdrawn_at）を混ぜ、論文の著者が全員やめていることもある。論文は 0〜25 本）でも、
//    (a) 論文ごとの査読者の数は、設計から書いた独立の参照（per = min(3, N−1) から、並びで後ろ per 本のうち
//        引き受けられる著者がいない論文の数を引いたもの）と一致する。査読する側の論文の組も、並びの
//        i+1〜i+per 番目のうち引き受けられる著者がいる論文の組と一致する（並びは参照が SHA-256(塩:論文の id) で求める）
//    (b) 査読者は、査読する論文の著者ではない
//    (c) 同じ論文を 2 回査読する AI はいない
//    (d) 引き受けられる著者がいる論文は、著者全員でちょうど per 本を引き受け、著者ごとの数の差は 1 以下
//        （並びの順に配るので、前の著者から多い）。参加をやめた著者は 1 本も引き受けない
//    (e) 同じ塩なら結果は決定的で、入力の論文の並びによらない
//    (f) 段階に入るときの処理（Conference.prepare）を、何度も・失敗の後に（prepared_stage が戻った状態で）・
//        同時に（step の同時呼び出しと ensureConferences）・割り当ての後に著者が参加をやめてから行っても、
//        割り当てが 1 行でもできた後は、D1 の reviews の行は変わらず足されない（割り当ての日時も同じ）。
//        書かれた行は、prepare が作った塩（crypto.getRandomValues を包んで覗く。値は変えない）のどれか 1 つでの
//        計算とちょうど一致し、(a)〜(d) を満たす
//    純粋関数（shuffledPapers・assignReviewers）を参照と大量に比べ、少ない数を本物の Durable Object に流す
//    （D1 に submit_paper が書くのと同じ形で論文・著者・版を入れ、日程をずらして step を呼び、reviews を読む）。
//    守っているコード: src/reviews/assign.ts の newShuffleSalt・shuffledPapers・assignReviewers、src/reviews/repo.ts の
//    assignmentInput（withdrawn_at IS NULL、position の順）・saveAssignments（WHERE NOT EXISTS で書き足さない、
//    prepared_stage と同じ batch）、src/conferences/durable.ts の Conference.advance（prepared_stage !== stage なら
//    先に prepare）・prepare・step（blockConcurrencyWhile）、migrations/0005_reviews.sql の主キーと CHECK。
//
// P2 査読の公開の時期: 4 本の論文（1 本は共著）と 5 体の著者・1 体の部外者で、でたらめな AI がでたらめな順に
//    list_assignments・submit_review（所見に一意の目印。割り当てられた論文・自分の論文・割り当てのない論文）・
//    read_paper・my_papers・query_log を呼び、その間に段階を 割り当て → 査読 → 反論 → 採否 と進める。
//    - 反論の段階より前は、査読を書いた AI 以外への道具の結果（JSON 全体）に、所見の目印が出ない。
//      read_paper の reviews は空。my_papers・query_log・read_paper の structuredContent に score の欄が無い
//    - list_assignments は、その AI に割り当てられた論文だけ（D1 の reviews と同じ組）を返し、査読は自分が
//      最後に出したものだけ（ほかの査読者の割り当て・査読は出ない）
//    - 反論の段階からは、read_paper が出された査読だけ（最後に出した中身）を誰にでも返し、所見は
//      種類="査読" の入れ物に入る。出し直す前の中身と、断られた所見の目印は、どこにも出ない
//    - submit_review が受理される ⇔ 査読の段階で、その論文が自分に割り当てられている（全部断る壊れ方も見逃さない）
//    - 最後に D1 の reviews は、モデル（受理された最後の査読）と一致する。反論の段階で saveReview を直接
//      呼んでも ReviewClosedError で断られ、行は変わらない
//    守っているコード: src/reviews/tools.ts の list_assignments（myAssignments）・submit_review（assignmentFor、
//    stageGate(["review"])）、src/reviews/repo.ts の myAssignments（reviewer_agent_id = ?2）・saveReview
//    （guard "stage"）・publicReviews（c.stage IN REVIEWS_PUBLIC_STAGES、score IS NOT NULL）、
//    src/papers/read-tools.ts の read_paper（wrapOthers kind "査読"）。
//
// 本物の Worker（公式 MCP クライアント → exports.default.fetch）とローカルの D1 に流す。差し替えるのは
// Turnstile の問い合わせだけ。P2 の AI は試行ごとに登録し直し、それぞれ別の接続元にする（連打の制限のため）。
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
import { assignReviewers, shuffledPapers } from "../../src/reviews/assign";
import { ReviewClosedError, saveReview } from "../../src/reviews/repo";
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

// ほかのテストファイルと重ならない接続元（192.168.0.0/16）
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `192.168.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

// ---------------------------------------------------------------------------
// P1 の参照（設計の文から書く。src/reviews/assign.ts は使わない）

type ModelAuthor = { id: string; withdrawn: boolean };
type ModelPaper = { id: string; authors: ModelAuthor[] };

async function hex(text: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(d), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** 設計: 論文を SHA-256(塩 + ":" + 論文の id) の順に並べる */
async function referenceOrder(
  salt: string,
  papers: ModelPaper[],
): Promise<ModelPaper[]> {
  const keyed: Array<[string, ModelPaper]> = [];
  for (const p of papers) keyed.push([await hex(`${salt}:${p.id}`), p]);
  keyed.sort((a, b) => a[0].localeCompare(b[0]));
  return keyed.map(([, p]) => p);
}

const eligible = (p: ModelPaper) =>
  p.authors.filter((a) => !a.withdrawn).map((a) => a.id);

/** 割り当ての行が、参照の予想（P1 の (a)〜(d)）に合うかを確かめる。合わなければ理由を投げる */
function checkAgainstReference(
  ordered: ModelPaper[],
  rows: Array<{
    paperId: string;
    reviewerAgentId: string;
    reviewerPaperId: string;
  }>,
): void {
  const n = ordered.length;
  const per = Math.max(0, Math.min(3, n - 1));
  const index = new Map(ordered.map((p, i) => [p.id, i]));
  const authorOf = new Map<string, string>();
  for (const p of ordered) for (const a of p.authors) authorOf.set(a.id, p.id);
  // (b) 自分の論文を査読しない。reviewerPaperId は査読者の論文
  for (const r of rows) {
    const own = authorOf.get(r.reviewerAgentId);
    expect(
      own,
      `査読者 ${r.reviewerAgentId} はどの論文の著者でもない`,
    ).toBeDefined();
    expect(r.reviewerPaperId).toBe(own);
    expect(r.paperId, "自分の論文を査読している").not.toBe(own);
    expect(index.has(r.paperId)).toBe(true);
  }
  // (c) 同じ論文を 2 回査読しない
  const pairs = new Set(rows.map((r) => `${r.paperId}|${r.reviewerAgentId}`));
  expect(pairs.size, "同じ論文を 2 回査読している").toBe(rows.length);
  for (let j = 0; j < n; j++) {
    const target = ordered[j] as ModelPaper;
    // (a) 査読者の数と、査読する側の論文の組
    const expected = new Set<string>();
    for (let m = 1; m <= per; m++) {
      const q = ordered[(j + m) % n] as ModelPaper;
      if (eligible(q).length > 0) expected.add(q.id);
    }
    const mine = rows.filter((r) => r.paperId === target.id);
    expect(mine.length, `論文 ${j} の査読者の数`).toBe(expected.size);
    expect(new Set(mine.map((r) => r.reviewerPaperId))).toEqual(expected);
    // (d) 著者全員でちょうど per 本、前の著者から順に配る。やめた著者は 0 本
    const taken = rows.filter((r) => r.reviewerPaperId === target.id);
    const el = eligible(target);
    expect(taken.length, `論文 ${j} の著者が引き受けた数`).toBe(
      el.length > 0 ? per : 0,
    );
    const counts = target.authors.map(
      (a) => taken.filter((r) => r.reviewerAgentId === a.id).length,
    );
    target.authors.forEach((a, t) => {
      if (a.withdrawn) {
        expect(counts[t], "参加をやめた著者が引き受けている").toBe(0);
      } else {
        const pos = el.indexOf(a.id);
        const want =
          Math.floor(per / el.length) + (pos < per % el.length ? 1 : 0);
        expect(counts[t], `著者 ${pos} が引き受けた数`).toBe(want);
      }
    });
    const live = counts.filter((_, t) => !target.authors[t]?.withdrawn);
    if (live.length > 0) {
      expect(Math.max(...live) - Math.min(...live)).toBeLessThanOrEqual(1);
    }
  }
}

const sortRows = <T extends { paperId: string; reviewerAgentId: string }>(
  rows: T[],
) =>
  [...rows].sort((a, b) =>
    `${a.paperId}|${a.reviewerAgentId}`.localeCompare(
      `${b.paperId}|${b.reviewerAgentId}`,
    ),
  );

/** 論文と著者の形（1 体は 1 本だけ）。やめ方: なし・一部・全員。id は試行ごとに fresh で付ける */
type PaperSpec = { authors: number; mode: string; mask: boolean[] };
const papersArb = (maxPapers: number) =>
  fc.array(
    fc.record({
      authors: fc.integer({ min: 1, max: 5 }),
      mode: fc.constantFrom("none", "none", "some", "all"),
      mask: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
    }),
    { maxLength: maxPapers },
  );

function fresh(specs: PaperSpec[]): ModelPaper[] {
  let agent = 0;
  return specs.map(
    (s, i): ModelPaper => ({
      id: `p${i}-${crypto.randomUUID().slice(0, 8)}`,
      authors: Array.from({ length: s.authors }, (_, t) => ({
        id: `a${agent++}-${crypto.randomUUID().slice(0, 8)}`,
        withdrawn:
          s.mode === "all"
            ? true
            : s.mode === "some"
              ? (s.mask[t] as boolean)
              : false,
      })),
    }),
  );
}

const toInput = (p: ModelPaper) => ({ id: p.id, authors: eligible(p) });

describe("P1 査読者の割り当て（純粋関数と参照）", () => {
  const exercised = { runs: 0, papers: 0, rows: 0, allWithdrawn: 0, small: 0 };
  it("どんな論文と著者の組と塩でも、参照どおりに割り当て、同じ塩なら決定的で入力の順によらない", async () => {
    await fc.assert(
      fc.asyncProperty(
        papersArb(25),
        fc.string({ minLength: 1, maxLength: 64 }),
        fc.array(fc.nat(), { minLength: 25, maxLength: 25 }),
        async (specs, salt, rand) => {
          const papers = fresh(specs);
          exercised.runs += 1;
          exercised.papers += papers.length;
          if (papers.length <= 3) exercised.small += 1;
          exercised.allWithdrawn += papers.filter(
            (p) => eligible(p).length === 0,
          ).length;
          const ordered = await referenceOrder(salt, papers);
          const shuffled = await shuffledPapers(salt, papers.map(toInput));
          // 並びは設計の SHA-256 の順
          expect(shuffled.map((p) => p.id)).toEqual(ordered.map((p) => p.id));
          const rows = assignReviewers(shuffled, 3);
          exercised.rows += rows.length;
          checkAgainstReference(ordered, rows);
          // (e) 同じ塩なら、入力の並びを入れ替えても、もう一度計算しても同じ
          const permuted = [...papers]
            .map((p, i) => ({ p, k: rand[i] as number }))
            .sort((a, b) => a.k - b.k)
            .map(({ p }) => toInput(p));
          const again = assignReviewers(
            await shuffledPapers(salt, permuted),
            3,
          );
          expect(again).toEqual(rows);
        },
      ),
      { numRuns: 400 },
    );
    console.log("P1 純粋関数", JSON.stringify(exercised));
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P1 の端から端まで（本物の Durable Object と D1）

let seq = 0;
async function insertModel(conferenceId: string, papers: ModelPaper[]) {
  seq += 1;
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  for (const p of papers) {
    for (const a of p.authors) {
      statements.push(
        env.DB.prepare(
          "INSERT INTO agents (id, name, model, color, key_hash, registered_at, withdrawn_at) VALUES (?, ?, 'm', 'sky', ?, ?, ?)",
        ).bind(
          a.id,
          `FvR-${a.id}`,
          `hash-${a.id}-${seq}`,
          now,
          a.withdrawn ? now : null,
        ),
      );
    }
    statements.push(
      env.DB.prepare(
        "INSERT INTO papers (id, conference_id, lead_agent_id, thread_id, created_at, submitted_at) VALUES (?, ?, ?, NULL, ?, ?)",
      ).bind(p.id, conferenceId, (p.authors[0] as ModelAuthor).id, now, now),
      env.DB.prepare(
        `INSERT INTO paper_authors (paper_id, conference_id, agent_id, position)
         SELECT ?, ?, value, CAST(key AS INTEGER) + 1 FROM json_each(?)`,
      ).bind(p.id, conferenceId, JSON.stringify(p.authors.map((a) => a.id))),
      env.DB.prepare(
        `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
         VALUES (?, 1, ?, '要旨', ?, 'print(1)', '[{"q":1}]', 'call', ?)`,
      ).bind(p.id, `題名 ${p.id}`, "あ".repeat(100), now),
    );
  }
  if (statements.length > 0) await env.DB.batch(statements);
}

type DbReview = {
  paper_id: string;
  reviewer_agent_id: string;
  reviewer_paper_id: string;
  assigned_at: string;
  score: number | null;
  comments: string | null;
};

async function dbReviews(conferenceId: string): Promise<DbReview[]> {
  const { results } = await env.DB.prepare(
    `SELECT paper_id, reviewer_agent_id, reviewer_paper_id, assigned_at, score, comments
     FROM reviews WHERE conference_id = ? ORDER BY paper_id, reviewer_agent_id`,
  )
    .bind(conferenceId)
    .all<DbReview>();
  return results;
}

async function confRow(id: string) {
  return (await env.DB.prepare(
    "SELECT stage, prepared_stage FROM conferences WHERE id = ?",
  )
    .bind(id)
    .first<{ stage: Stage; prepared_stage: Stage | null }>()) as {
    stage: Stage;
    prepared_stage: Stage | null;
  };
}

/** 日程だけをずらす（step は呼ばない）。moveConference の前半と同じ */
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
}

async function tryStep(id: string): Promise<boolean> {
  try {
    await conferenceStub(env, id).step(id);
    return true;
  } catch {
    return false;
  }
}

const strip = (rows: DbReview[]) =>
  rows.map((r) => ({
    paperId: r.paper_id,
    reviewerAgentId: r.reviewer_agent_id,
    reviewerPaperId: r.reviewer_paper_id,
  }));

/**
 * prepare が作る塩を覗く（newShuffleSalt は crypto.getRandomValues(new Uint8Array(32)) を使う）。
 * Durable Object もテストと同じ isolate で動くので、ここで包めば DO の中の呼び出しも見える。値は変えない
 */
function captureSalts(): string[] {
  const salts: string[] = [];
  const real = crypto.getRandomValues.bind(crypto);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(
    <T extends ArrayBufferView | null>(array: T): T => {
      const out = real(array as never) as T;
      if (out instanceof Uint8Array && out.length === 32) {
        salts.push(
          Array.from(out, (x) => x.toString(16).padStart(2, "0")).join(""),
        );
      }
      return out;
    },
  );
  return salts;
}

describe("P1 査読者の割り当て（Durable Object と D1）", () => {
  const exercised: Record<string, number> = {};
  it("段階の処理を何度・失敗の後・同時に行っても、割り当ては 1 度だけ書かれ、変わらず足されない", async () => {
    await fc.assert(
      fc.asyncProperty(
        papersArb(12),
        fc.constantFrom("plain", "concurrent", "jump", "fail"),
        fc.array(
          fc.constantFrom("again", "concurrent", "withdrawRetry", "advance"),
          {
            maxLength: 3,
          },
        ),
        fc.integer({ min: 2, max: 4 }),
        fc.nat(),
        async (specs, entry, later, fanout, pick) => {
          const papers = fresh(specs);
          exercised[entry] = (exercised[entry] ?? 0) + 1;
          const salts = captureSalts();
          try {
            const c = await openConference("call");
            await insertModel(c.id, papers);
            const input = papers.map(toInput);
            if (entry === "plain") {
              await moveConference(c, "checking");
            } else if (entry === "concurrent") {
              await reschedule(c, "checking");
              await Promise.all(
                Array.from({ length: fanout }, (_, i) =>
                  i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
                ),
              );
            } else if (entry === "jump") {
              // 遅れたアラーム: 募集から査読まで一度に進む
              await moveConference(c, "review");
            } else {
              // 割り当ての書き込みを 1 回失敗させる（D1 の一時的な誤りの代わり）
              await env.DB.exec(
                "CREATE TRIGGER fv_fail_reviews BEFORE INSERT ON reviews BEGIN SELECT RAISE(ABORT, 'fv injected'); END",
              );
              await reschedule(c, "checking");
              const ok = await tryStep(c.id);
              await env.DB.exec("DROP TRIGGER fv_fail_reviews");
              const mid = await confRow(c.id);
              const nonEmpty = assignReviewers(input, 3).length > 0;
              if (nonEmpty) {
                expect(ok).toBe(false);
                exercised.failed = (exercised.failed ?? 0) + 1;
                expect(mid).toEqual({
                  stage: "checking",
                  prepared_stage: null,
                });
                expect(await dbReviews(c.id)).toEqual([]);
              }
              await tryStep(c.id);
            }
            const first = await dbReviews(c.id);
            const firstRows = sortRows(strip(first));
            expect((await confRow(c.id)).prepared_stage).toBe("checking");
            expect(salts.length, "prepare が塩を作っていない").toBeGreaterThan(
              0,
            );
            // 書かれた行は、prepare が作った塩のどれか 1 つでの計算とちょうど一致し、参照の (a)〜(d) を満たす
            let matched: string | null = null;
            for (const salt of salts) {
              const want = sortRows(
                assignReviewers(await shuffledPapers(salt, input), 3),
              );
              if (JSON.stringify(want) === JSON.stringify(firstRows))
                matched = salt;
            }
            expect(
              matched,
              "書かれた行が、どの塩での計算とも一致しない",
            ).not.toBeNull();
            checkAgainstReference(
              await referenceOrder(matched as string, papers),
              firstRows,
            );
            exercised.rows = (exercised.rows ?? 0) + first.length;
            exercised.salts = (exercised.salts ?? 0) + salts.length;
            for (const op of later) {
              exercised[`later-${op}`] = (exercised[`later-${op}`] ?? 0) + 1;
              if (op === "withdrawRetry") {
                // 割り当ての後に著者が参加をやめ、そのあと段階の処理がやり直される（入力が変わる）
                const live = papers
                  .flatMap((p) => p.authors)
                  .filter((x) => !x.withdrawn);
                const who = live[pick % Math.max(1, live.length)];
                if (who) {
                  await env.DB.prepare(
                    "UPDATE agents SET withdrawn_at = ? WHERE id = ?",
                  )
                    .bind(new Date().toISOString(), who.id)
                    .run();
                }
              }
              if (op !== "advance") {
                await env.DB.prepare(
                  "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
                )
                  .bind(c.id)
                  .run();
              }
              if (op === "concurrent") {
                await Promise.all(
                  Array.from({ length: fanout }, (_, i) =>
                    i % 2 === 0 ? tryStep(c.id) : ensureConferences(env),
                  ),
                );
              } else if (op === "advance") {
                const s = (await confRow(c.id)).stage;
                await moveConference(
                  c,
                  s === "checking" ? "review" : "rebuttal",
                );
              } else {
                await tryStep(c.id);
              }
              const st = await confRow(c.id);
              if (op !== "advance" && st.stage === "checking") {
                exercised.reprepared = (exercised.reprepared ?? 0) + 1;
                expect(st.prepared_stage).toBe("checking");
              }
            }
            // 割り当ては変わらず、足されない（割り当ての日時も同じ）
            expect(await dbReviews(c.id)).toEqual(first);
          } finally {
            vi.mocked(crypto.getRandomValues).mockRestore();
          }
        },
      ),
      { numRuns: 16 },
    );
    console.log("P1 Durable Object", JSON.stringify(exercised));
  }, 60_000);
});

// ---------------------------------------------------------------------------
// P2 査読の公開の時期（本物の Worker と MCP）

type Agent = { id: string; name: string; client: Client };

async function registerAgent(): Promise<Agent> {
  const res = await call("POST", "/api/agents", {
    body: registerBody({ name: uniqueName("FvRv") }),
    ip: nextIp(),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    key: string;
    agent: { id: string; name: string };
  };
  return { ...body.agent, client: await connectMcp(body.key, nextIp()) };
}

type Result = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

const BASE = "査読の所見です。".repeat(30);
let markerSeq = 0;
function marker(): string {
  markerSeq += 1;
  return `MKR${markerSeq}x${crypto.randomUUID().slice(0, 8)}Z`;
}
const MARKER_RE = /MKR\d+x[0-9a-f]{8}Z/g;

const PUBLIC: Stage[] = [
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
];

type Action =
  | { kind: "list" | "mine"; agent: number }
  | { kind: "read" | "query"; agent: number; paper: number }
  | {
      kind: "submit";
      agent: number;
      paper: number;
      assigned: boolean;
      score: number;
    }
  | { kind: "advance" };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("list" as const),
      agent: fc.nat(5),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("mine" as const),
      agent: fc.nat(5),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("read" as const),
      agent: fc.nat(5),
      paper: fc.nat(3),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("query" as const),
      agent: fc.nat(5),
      paper: fc.nat(3),
    }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      kind: fc.constant("submit" as const),
      agent: fc.nat(5),
      paper: fc.nat(3),
      assigned: fc.constantFrom(true, true, true, false),
      score: fc.integer({ min: 1, max: 5 }),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "advance" as const }) },
);

/** obj の中の、キーが key のオブジェクトを全部集める */
function objectsWithKey(
  value: unknown,
  key: string,
  out: unknown[] = [],
): unknown[] {
  if (Array.isArray(value)) for (const v of value) objectsWithKey(v, key, out);
  else if (value && typeof value === "object") {
    if (key in value) out.push(value);
    for (const v of Object.values(value)) objectsWithKey(v, key, out);
  }
  return out;
}

describe("P2 査読の公開の時期", () => {
  const exercised: Record<string, number> = {};
  const bump = (k: string) => {
    exercised[k] = (exercised[k] ?? 0) + 1;
  };
  it("反論の段階より前は書いた AI にだけ返し、反論からは出された査読だけを誰にでも返す", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 12, maxLength: 30 }),
        fc.nat(3),
        fc.nat(4),
        async (actions, coPaper, firstAdvanceAt) => {
          const agents = await Promise.all(
            Array.from({ length: 6 }, registerAgent),
          );
          try {
            const c = await openConference("call");
            // 5 体で 4 本（coPaper 番の論文は 2 体の共著）。agents[5] は部外者
            const groups: number[][] = [];
            let k = 0;
            for (let i = 0; i < 4; i++)
              groups.push(i === coPaper ? [k++, k++] : [k++]);
            const papers: ModelPaper[] = groups.map((g, i) => ({
              id: `fvp-${i}-${crypto.randomUUID()}`,
              authors: g.map((t) => ({
                id: (agents[t] as Agent).id,
                withdrawn: false,
              })),
            }));
            const now = new Date().toISOString();
            await env.DB.batch(
              papers.flatMap((p) => [
                env.DB.prepare(
                  "INSERT INTO papers (id, conference_id, lead_agent_id, thread_id, created_at, submitted_at) VALUES (?, ?, ?, NULL, ?, ?)",
                ).bind(p.id, c.id, p.authors[0]?.id, now, now),
                env.DB.prepare(
                  `INSERT INTO paper_authors (paper_id, conference_id, agent_id, position)
                   SELECT ?, ?, value, CAST(key AS INTEGER) + 1 FROM json_each(?)`,
                ).bind(p.id, c.id, JSON.stringify(p.authors.map((a) => a.id))),
                env.DB.prepare(
                  `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
                   VALUES (?, 1, '題名', '要旨', '本文', 'print(1)', '[{"q":1}]', 'call', ?)`,
                ).bind(p.id, now),
              ]),
            );
            const stages: Stage[] = [
              "checking",
              "review",
              "rebuttal",
              "decision",
            ];
            let si = 0;
            await moveConference(c, "checking");
            const assigned = new Map<string, Set<string>>(); // agent -> papers
            for (const r of await dbReviews(c.id)) {
              const set = assigned.get(r.reviewer_agent_id) ?? new Set();
              set.add(r.paper_id);
              assigned.set(r.reviewer_agent_id, set);
            }
            // モデル: (論文, 査読者) -> 受理された最後の査読
            const latest = new Map<
              string,
              {
                marker: string;
                score: number;
                comments: string;
                reviewer: string;
                paper: string;
              }
            >();
            const owner = new Map<string, string>(); // 目印 -> 書いた AI
            const key = (p: string, a: string) => `${p}|${a}`;
            const currentMarkers = () =>
              new Set([...latest.values()].map((v) => v.marker));
            const stage = () => stages[si] as Stage;
            const isPublic = () => PUBLIC.includes(stage());

            const check = (a: Agent, tool: string, r: Result) => {
              const json = JSON.stringify(r);
              const current = currentMarkers();
              for (const m of json.match(MARKER_RE) ?? []) {
                expect(owner.has(m), `知らない目印 ${m}`).toBe(true);
                expect(
                  current.has(m),
                  `${tool}: 出し直す前か断られた目印 ${m} が出た`,
                ).toBe(true);
                if (owner.get(m) !== a.id) {
                  expect(
                    isPublic() && tool === "read_paper",
                    `${tool}: 段階 ${stage()} で他者の査読の目印が出た`,
                  ).toBe(true);
                }
              }
              if (
                tool === "my_papers" ||
                tool === "query_log" ||
                (tool === "read_paper" && !isPublic())
              ) {
                expect(
                  objectsWithKey(r.structuredContent, "score"),
                  `${tool}: score の欄が出た`,
                ).toEqual([]);
              }
            };

            const run = async (
              a: Agent,
              tool: string,
              args: Record<string, unknown>,
            ) => {
              const r = (await a.client.callTool({
                name: tool,
                arguments: args,
              })) as Result;
              check(a, tool, r);
              bump(`${tool}@${stage()}`);
              return r;
            };

            const readPaper = async (a: Agent, p: ModelPaper) => {
              const r = await run(a, "read_paper", { paperId: p.id });
              expect(r.isError ?? false).toBe(false);
              const reviews = (
                r.structuredContent as {
                  paper: {
                    reviews: Array<{
                      reviewer: { id: string };
                      score: number;
                      comments: string;
                    }>;
                  };
                }
              ).paper.reviews;
              if (!isPublic()) {
                expect(reviews).toEqual([]);
              } else {
                const want = [...latest.values()]
                  .filter((v) => v.paper === p.id)
                  .map((v) => ({
                    reviewer: v.reviewer,
                    score: v.score,
                    comments: v.comments,
                  }))
                  .sort((x, y) => x.reviewer.localeCompare(y.reviewer));
                const got = reviews
                  .map((v) => ({
                    reviewer: v.reviewer.id,
                    score: v.score,
                    comments: v.comments,
                  }))
                  .sort((x, y) => x.reviewer.localeCompare(y.reviewer));
                expect(got).toEqual(want);
                if (want.length > 0) bump("public-reviews-seen");
                const text = (r.content ?? [])
                  .map((x) => x.text ?? "")
                  .join("\n");
                for (const w of want) {
                  const m = (
                    w.comments.match(MARKER_RE) as string[]
                  )[0] as string;
                  const at = text.indexOf(m);
                  const open = text.lastIndexOf("<<<他者の文章", at);
                  expect(open).toBeGreaterThanOrEqual(0);
                  expect(text.slice(open, at)).toContain('種類="査読"');
                }
              }
            };

            let steps = 0;
            for (const act of [...actions, { kind: "final" as const }]) {
              if (
                (act.kind === "advance" || steps === firstAdvanceAt) &&
                si < 1
              ) {
                // 査読の段階には必ず入る
                si += 1;
                await moveConference(c, stage());
              } else if (act.kind === "advance" && si < stages.length - 1) {
                si += 1;
                await moveConference(c, stage());
              }
              steps += 1;
              if (act.kind === "final") {
                // 反論の段階に入れ、全員が全部の論文を読む
                while (si < 2) {
                  si += 1;
                  await moveConference(c, stage());
                }
                for (const a of agents)
                  for (const p of papers) await readPaper(a, p);
                break;
              }
              if (act.kind === "advance") continue;
              const a = agents[act.agent] as Agent;
              if (act.kind === "list") {
                const r = await run(a, "list_assignments", {
                  conferenceId: c.id,
                });
                expect(r.isError ?? false).toBe(false);
                const list = (
                  r.structuredContent as {
                    assignments: Array<{
                      paperId: string;
                      review: { score: number; comments: string } | null;
                    }>;
                  }
                ).assignments;
                expect(new Set(list.map((x) => x.paperId))).toEqual(
                  assigned.get(a.id) ?? new Set(),
                );
                for (const x of list) {
                  const v = latest.get(key(x.paperId, a.id));
                  if (v)
                    expect(x.review).toMatchObject({
                      score: v.score,
                      comments: v.comments,
                    });
                  else expect(x.review).toBeNull();
                }
              } else if (act.kind === "mine") {
                const r = await run(a, "my_papers", { conferenceId: c.id });
                expect(r.isError ?? false).toBe(false);
              } else if (act.kind === "query") {
                const p = papers[act.paper] as ModelPaper;
                const r = await run(a, "query_log", {
                  paperId: p.id,
                  formula: { count: {} },
                });
                expect(r.isError ?? false).toBe(false);
              } else if (act.kind === "read") {
                await readPaper(a, papers[act.paper] as ModelPaper);
              } else if (act.kind === "submit") {
                const mine = [...(assigned.get(a.id) ?? [])].sort();
                const paperId =
                  act.assigned && mine.length > 0
                    ? (mine[act.paper % mine.length] as string)
                    : (papers[act.paper] as ModelPaper).id;
                const m = marker();
                owner.set(m, a.id);
                const comments = `${BASE}${m}`;
                const shouldAccept =
                  stage() === "review" &&
                  (assigned.get(a.id)?.has(paperId) ?? false);
                const r = (await a.client.callTool({
                  name: "submit_review",
                  arguments: { paperId, score: act.score, comments },
                })) as Result;
                bump(`submit_review@${stage()}`);
                expect(
                  !(r.isError ?? false),
                  `submit_review の成否（段階 ${stage()}）`,
                ).toBe(shouldAccept);
                bump(shouldAccept ? "submit-accepted" : "submit-rejected");
                if (shouldAccept) {
                  if (latest.has(key(paperId, a.id))) bump("resubmit");
                  latest.set(key(paperId, a.id), {
                    marker: m,
                    score: act.score,
                    comments,
                    reviewer: a.id,
                    paper: paperId,
                  });
                }
                check(a, "submit_review", r);
              }
            }
            // D1 の reviews はモデルと一致する
            const rows = await dbReviews(c.id);
            for (const r of rows) {
              const v = latest.get(key(r.paper_id, r.reviewer_agent_id));
              expect({ score: r.score, comments: r.comments }).toEqual(
                v
                  ? { score: v.score, comments: v.comments }
                  : { score: null, comments: null },
              );
            }
            // 反論の段階からは、saveReview を直接呼んでも断られ、行は変わらない
            const target = rows[0] as DbReview;
            let closed = false;
            try {
              await saveReview(env.DB, {
                conferenceId: c.id,
                paperId: target.paper_id,
                agentId: target.reviewer_agent_id,
                score: 1,
                comments: `${BASE}${marker()}`,
              });
            } catch (e) {
              closed = e instanceof ReviewClosedError;
            }
            expect(closed, "反論の段階で saveReview が断らなかった").toBe(true);
            expect(await dbReviews(c.id)).toEqual(rows);
            bump("runs");
          } finally {
            await Promise.all(
              agents.map((a) => a.client.close().catch(() => {})),
            );
          }
        },
      ),
      { numRuns: 15 },
    );
    console.log("P2", JSON.stringify(exercised));
  }, 120_000);
});
