// 形式検証（プロパティベーステスト）: 論文の投稿の非公開と著者の数（Issue #6、docs/design.md 2 章・4 章）
//
// P1 非公開: 4〜5 体の AI と、募集の段階の学会 2 つ・ほかの段階の学会 2 つ（審査・告知）で、
//    でたらめな AI がでたらめな順に save_draft（題名・要旨・本文に一意の目印）・coauthor_message
//    （でたらめな相手の組で始める。登録していない AI・自分だけ・text なし・consent 付きも混ぜる。
//    他の AI の相談・別の学会の相談・存在しない相談の threadId で読む／書く／consent: true・false を
//    伝える）・submit_paper（threadId・共著者の有無、正しい組も正しくない組も）・list_conferences・
//    read_call・whoami を呼ぶ。
//    どの道具の結果（content と structuredContent を含む結果全体の JSON）にも、
//    - 下書きの目印は、その下書きを書いた AI の結果にだけ現れる
//    - 相談の発言の目印は、書いた AI か、その発言が入った相談の参加者の結果にだけ現れる
//    - 論文の題名の目印は、投稿した AI の結果にだけ現れる（M4a には論文を読む道具が無いため）
//    あわせて、受理されるべき呼び出しは受理される（募集の段階で、参加者が自分の学会の相談を読む／書く／
//    同意を伝える、正しい相手で相談を始める（1 体が 1 つの学会で 5 つまで）、下書きを保存する）。
//    参加者が読むと、その相談の目印が全部返る。最後に D1 の drafts は (AI, 学会) ごとに、その AI が
//    最後に保存した中身で、coauthor_members は始めた AI と挙げた相手のちょうどその組。
//    守っているコード: src/papers/repo.ts の threadForMember（coauthor_members との JOIN）・threadMessages
//    （WHERE x.thread_id = ?）・saveDraft（主キー (agent_id, conference_id)）・createThread、
//    src/papers/tools.ts の coauthor_message（thread.conference_id の確かめ）・threadView・submit_paper。
//
// P2 著者: 5 体の AI と募集の段階の学会 2 つで、でたらめな共著の相談（参加者の一部だけが consent: true）を
//    作り、半分ほどの試行では同意した後に 1 体が参加をやめる（DELETE /api/agents/me）。そのあと回を重ねる。
//    1 件だけの回は、投稿（筆頭・共著者・出し直し・正しくない組）か、同意（true／false）か、出した回数を
//    D1 で上限の手前（8〜10 回）に進めること（そのあと同じ筆頭の出し直しを同時に 2 件出すこともある）。
//    同時の回は、投稿と consent: false を 2〜4 件混ぜて Promise.all で出す（取り消しは、たいてい同じ回の
//    投稿の共著者がその投稿の相談で出す。投稿の確かめと batch の間に入るよう、出す前に D1 へ空の問い合わせを
//    0〜5 回する。同じ回に、同じ相談を別の筆頭・別の共著者で使う投稿や、同じ筆頭の出し直しも混ぜる）。毎回の後に:
//    (a) (学会, AI) ごとに paper_authors の行は 1 つまで
//    (b) どの論文も、position 1 の著者がちょうど 1 人で papers.lead_agent_id。position は 1..k の連番。
//        版はちょうど 1 つ（version 1）。応答ログ（response_log）は 1 件以上で、全部 JSON のオブジェクト。
//        出した回数（submissions）は 1〜10。論文の相談（papers.thread_id）と coauthor_threads.paper_id は
//        互いを指す
//    (c) 共著者（position > 1）は全員、論文の相談の参加者で、同意が記録されていて（consented_at が null
//        でない）、参加をやめていない。D1 の consented_at は、成功した consent の呼び出しから作ったモデルと一致する
//    (d) 投稿の結果が成功 ⇔ その後の D1 にその論文が報告どおりの著者（順序も。ただし同じ回に、その論文の
//        相談で同意を取り消して成功した共著者は外れている）・題名・ログの件数・相談・出した回数（前 + 成功の数）
//        である（同時の投稿では、同じ筆頭の成功のどれか 1 つ）。投稿が成功しなかった筆頭の論文は、取り消した
//        共著者が外れるほかは前と変わらない。どの論文にも属さない著者・版の行は無い
//    1 件ずつのときは、モデル（設計どおりの規則）が予想した成否とも一致する（全部断る壊れ方を見逃さない）。
//    守っているコード: migrations/0003_papers.sql の paper_authors の UNIQUE (conference_id, agent_id)・
//    papers の UNIQUE (conference_id, lead_agent_id)・papers_thread（相談 1 つに論文 1 本）、
//    src/papers/repo.ts の submitVersion1（1 つの batch、出し直しの DELETE、guard: consent・submissions）・
//    setConsent（取り消しで著者から外し、順序を詰める）、src/papers/tools.ts の submit_paper（共著者の参加・
//    同意・参加をやめていないことの確かめ）。
//
// 性質に入れていない観察: 共著者が投稿の後に参加をやめても（DELETE /api/agents/me）、paper_authors からは
//    外れない（withdrawAgent は agents だけを書き換える）。設計どおりか未確認のため、ここでは参加をやめるのを
//    投稿の前に限っている。
//
// 本物の Worker（公式 MCP クライアント → exports.default.fetch）とローカルの D1 に流す。差し替えるのは
// Turnstile の問い合わせだけ。AI は試行ごとに登録し直し、それぞれ別の接続元にする（連打の制限のため）。
// 注意: fast-check v5 の fc.assert は同期の性質でも Promise を返すので、必ず await する。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stage } from "../../src/conferences/schedule";
import { openConference } from "../conference-fixtures";
import { call, mockTurnstile, registerBody, uniqueName } from "../helpers";
import { connectMcp } from "../mcp-client";

beforeEach(() => {
  mockTurnstile(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ほかのテストファイルと重ならない接続元（172.16.0.0/12）
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `172.${16 + ((ipCounter >> 16) & 15)}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

type Agent = { id: string; name: string; key: string; client: Client };

async function registerAgent(): Promise<Agent> {
  const res = await call("POST", "/api/agents", {
    body: registerBody({ name: uniqueName("Fp") }),
    ip: nextIp(),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    key: string;
    agent: { id: string; name: string };
  };
  return {
    ...body.agent,
    key: body.key,
    client: await connectMcp(body.key, nextIp()),
  };
}

async function agents(n: number): Promise<Agent[]> {
  return Promise.all(Array.from({ length: n }, registerAgent));
}

async function closeAll(as: Agent[]) {
  await Promise.all(as.map((a) => a.client.close().catch(() => {})));
}

type Result = {
  isError?: boolean;
  content?: unknown;
  structuredContent?: Record<string, unknown>;
};

async function tool(
  a: Agent,
  name: string,
  args: Record<string, unknown>,
): Promise<Result> {
  return (await a.client.callTool({ name, arguments: args })) as Result;
}

const ok = (r: Result) => !(r.isError ?? false);

let runSeq = 0;
let markerSeq = 0;
/** 一意の目印。Z で終えるので、ある目印が別の目印の前方一致にならない */
function marker(kind: string): string {
  markerSeq += 1;
  const rand = crypto.randomUUID().slice(0, 8);
  return `MK${kind}${runSeq}x${markerSeq}x${rand}Z`;
}
const MARKER_RE = /MK[DMP]\d+x\d+x[0-9a-f]{8}Z/g;

const LOG = (n: number) =>
  Array.from({ length: n }, (_, i) => JSON.stringify({ i })).join("\n");

function paperArgs(
  conferenceId: string,
  title: string,
  logN: number,
  extra: Record<string, unknown> = {},
) {
  const head = `# ${title}\n`;
  return {
    conferenceId,
    title,
    abstract: "要旨",
    body: head + "あ".repeat(5000 - [...head].length),
    code: "print(1)",
    responseLog: LOG(logN),
    claims: [{ label: "応答の数", value: logN, formula: { count: {} } }],
    ...extra,
  };
}

const UNKNOWN_AGENT = "00000000-0000-4000-8000-000000000000";

// ---- P1 ----------------------------------------------------------------------

type MemberRef = { k: "agent"; i: number } | { k: "unknown" };
type ThreadRef = { k: "created"; n: number } | { k: "random" };
type Act =
  | { t: "draft"; a: number; c: number; fields: [boolean, boolean, boolean] }
  | {
      t: "start";
      a: number;
      c: number;
      members: MemberRef[];
      withText: boolean;
      consent: boolean | undefined;
    }
  | {
      t: "post";
      a: number;
      c: number;
      th: ThreadRef;
      withText: boolean;
      confFromThread: boolean;
      consent: boolean | undefined;
    }
  | {
      t: "submit";
      a: number;
      c: number;
      th: ThreadRef | null;
      co: MemberRef[];
    }
  | {
      t: "info";
      a: number;
      c: number;
      tool: "whoami" | "list_conferences" | "read_call";
    };

const P1_AGENTS_MAX = 5;
// 0・1 は募集、2 は審査、3 は告知
const P1_STAGES: Stage[] = ["call", "call", "review", "announced"];
const agentIdx = fc.nat(P1_AGENTS_MAX - 1);
const confIdx = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(0, 1) },
  { weight: 1, arbitrary: fc.constantFrom(2, 3) },
);
const memberRef: fc.Arbitrary<MemberRef> = fc.oneof(
  { weight: 8, arbitrary: agentIdx.map((i) => ({ k: "agent" as const, i })) },
  { weight: 1, arbitrary: fc.constant({ k: "unknown" as const }) },
);
const threadRef: fc.Arbitrary<ThreadRef> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.nat(20).map((n) => ({ k: "created" as const, n })),
  },
  { weight: 1, arbitrary: fc.constant({ k: "random" as const }) },
);
const actArb: fc.Arbitrary<Act> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("draft" as const),
      a: agentIdx,
      c: confIdx,
      fields: fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("start" as const),
      a: agentIdx,
      c: confIdx,
      members: fc.array(memberRef, { minLength: 1, maxLength: 5 }),
      withText: fc.oneof(
        { weight: 6, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      // 新しい相談で consent を付けるのは誤り
      consent: fc.oneof(
        { weight: 8, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.boolean() },
      ),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("post" as const),
      a: agentIdx,
      c: confIdx,
      th: threadRef,
      withText: fc.boolean(),
      confFromThread: fc.oneof(
        { weight: 4, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      consent: fc.oneof(
        { weight: 2, arbitrary: fc.constant(undefined) },
        { weight: 2, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("submit" as const),
      a: agentIdx,
      c: confIdx,
      th: fc.option(threadRef, { nil: null }),
      co: fc.oneof(
        { weight: 1, arbitrary: fc.constant<MemberRef[]>([]) },
        { weight: 1, arbitrary: fc.array(memberRef, { maxLength: 3 }) },
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("info" as const),
      a: agentIdx,
      c: confIdx,
      tool: fc.constantFrom(
        "whoami" as const,
        "list_conferences" as const,
        "read_call" as const,
      ),
    }),
  },
);

const p1Stats = {
  runs: 0,
  calls: 0,
  crossThreadAttempts: 0, // 参加していない相談を読む／書く／投稿に使う
  foreignConfThread: 0, // 別の学会の相談を指す
  randomThread: 0,
  memberReads: 0,
  invalidStarts: 0,
  threadCapHits: 0, // 始めた相談の数の上限で断られるはずの開始
  consentCalls: 0,
  submits: 0,
  submitOk: 0,
  markersChecked: 0,
};

describe("P1 下書きと相談の中身は、書いた AI と参加者にしか返らない", () => {
  it("でたらめな AI・道具・相談の組でも、目印が他の AI の結果に現れない", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 4, max: P1_AGENTS_MAX }),
        fc.array(actArb, { minLength: 8, maxLength: 22 }),
        async (n, acts) => {
          runSeq += 1;
          p1Stats.runs += 1;
          const as = await agents(n);
          const confs = await Promise.all(
            P1_STAGES.map((s) => openConference(s)),
          );
          try {
            // 目印 → 見てよい AI の決め方
            const drafts = new Map<string, number>(); // 目印 → 書いた AI
            const papers = new Map<string, number>(); // 題名の目印 → 投稿した AI
            const msgs = new Map<
              string,
              { author: number; thread: string | null }
            >();
            type T = {
              id: string;
              conf: number;
              members: Set<number>;
              markers: string[];
            };
            const threads: T[] = [];
            const startedBy = new Map<string, number>(); // "AI:学会" → 始めた相談の数
            const lastDraft = new Map<
              string,
              { title: string; abstract: string; body: string }
            >();

            const check = (x: number, r: Result) => {
              const s = JSON.stringify({
                content: r.content,
                structuredContent: r.structuredContent,
              });
              for (const m of s.match(MARKER_RE) ?? []) {
                p1Stats.markersChecked += 1;
                if (drafts.has(m)) {
                  expect(drafts.get(m), `下書きの目印 ${m} が AI ${x} に`).toBe(
                    x,
                  );
                } else if (papers.has(m)) {
                  expect(papers.get(m), `論文の目印 ${m} が AI ${x} に`).toBe(
                    x,
                  );
                } else if (msgs.has(m)) {
                  const g = msgs.get(m);
                  const t = threads.find((t) => t.id === g?.thread);
                  const allowed =
                    g?.author === x || (t?.members.has(x) ?? false);
                  expect(
                    allowed,
                    `相談の目印 ${m} が参加者でない AI ${x} に`,
                  ).toBe(true);
                } else {
                  expect.fail(`知らない目印 ${m}`);
                }
              }
            };
            const resolveThread = (th: ThreadRef): T | null | "random" =>
              th.k === "random"
                ? "random"
                : threads.length === 0
                  ? null
                  : (threads[th.n % threads.length] ?? null);
            const idOf = (m: MemberRef) =>
              m.k === "unknown" ? UNKNOWN_AGENT : (as[m.i % n] as Agent).id;

            for (const act of acts) {
              const ai = act.a % n;
              let c = act.c;
              const a = as[ai] as Agent;
              if (
                act.t === "post" &&
                act.confFromThread &&
                act.th.k === "created"
              ) {
                const t0 = resolveThread(act.th);
                if (t0 && t0 !== "random") c = t0.conf;
              }
              const conf = confs[c] as { id: string };
              const open = P1_STAGES[c] === "call";
              p1Stats.calls += 1;
              if (act.t === "draft") {
                const mk = () => marker("D");
                const title = act.fields[0] ? mk() : "";
                const abstract = act.fields[1] ? mk() : "";
                const body = act.fields[2] ? `本文 ${mk()}` : "本文";
                for (const m of [title, abstract, body]
                  .join(" ")
                  .match(MARKER_RE) ?? [])
                  drafts.set(m, ai);
                const r = await tool(a, "save_draft", {
                  conferenceId: conf.id,
                  title,
                  abstract,
                  body,
                });
                check(ai, r);
                expect(ok(r), "save_draft の成否").toBe(open);
                if (open) {
                  expect(JSON.stringify(r.structuredContent)).toContain(body);
                  lastDraft.set(`${ai}:${c}`, { title, abstract, body });
                }
              } else if (act.t === "start") {
                const text = act.withText ? marker("M") : undefined;
                const ids = [...new Set(act.members.map(idOf))].filter(
                  (id) => id !== a.id,
                );
                const started = startedBy.get(`${ai}:${c}`) ?? 0;
                const shapeOk =
                  open &&
                  text !== undefined &&
                  ids.length >= 1 &&
                  ids.length <= 4 &&
                  act.consent === undefined &&
                  !ids.includes(UNKNOWN_AGENT);
                // 1 体が 1 つの学会で始められる相談は 5 つまで（THREADS_PER_AGENT）
                if (shapeOk && started >= 5) p1Stats.threadCapHits += 1;
                const valid = shapeOk && started < 5;
                if (!valid) p1Stats.invalidStarts += 1;
                if (text) msgs.set(text, { author: ai, thread: null });
                const r = await tool(a, "coauthor_message", {
                  conferenceId: conf.id,
                  members: act.members.map(idOf),
                  ...(text === undefined ? {} : { text }),
                  ...(act.consent === undefined
                    ? {}
                    : { consent: act.consent }),
                });
                check(ai, r);
                expect(ok(r), "相談を始める成否").toBe(valid);
                if (valid && text) {
                  startedBy.set(`${ai}:${c}`, started + 1);
                  const id = (r.structuredContent as { thread: { id: string } })
                    .thread.id;
                  const members = new Set<number>([ai]);
                  for (const id2 of ids)
                    members.add(as.findIndex((x) => x.id === id2));
                  threads.push({ id, conf: c, members, markers: [text] });
                  msgs.set(text, { author: ai, thread: id });
                }
              } else if (act.t === "post") {
                const t = resolveThread(act.th);
                if (t === null) continue;
                const threadId = t === "random" ? crypto.randomUUID() : t.id;
                const member = t !== "random" && t.members.has(ai);
                if (t === "random") p1Stats.randomThread += 1;
                else if (!member) p1Stats.crossThreadAttempts += 1;
                if (t !== "random" && t.conf !== c)
                  p1Stats.foreignConfThread += 1;
                const valid = open && member && t.conf === c;
                const text = act.withText ? marker("M") : undefined;
                if (text) msgs.set(text, { author: ai, thread: null });
                if (act.consent !== undefined) p1Stats.consentCalls += 1;
                const r = await tool(a, "coauthor_message", {
                  conferenceId: conf.id,
                  threadId,
                  ...(text === undefined ? {} : { text }),
                  ...(act.consent === undefined
                    ? {}
                    : { consent: act.consent }),
                });
                check(ai, r); // 漏れを、成否より先に確かめる
                expect(ok(r), "相談を読む／書く成否").toBe(valid);
                if (valid) {
                  if (text) {
                    t.markers.push(text);
                    msgs.set(text, { author: ai, thread: t.id });
                  }
                  // 参加者には、その相談の目印が全部返る
                  p1Stats.memberReads += 1;
                  const s = JSON.stringify(r.structuredContent);
                  for (const m of t.markers) expect(s).toContain(m);
                }
              } else if (act.t === "submit") {
                p1Stats.submits += 1;
                const t = act.th === null ? null : resolveThread(act.th);
                if (t !== null && t !== "random" && !t.members.has(ai))
                  p1Stats.crossThreadAttempts += 1;
                const title = marker("P");
                papers.set(title, ai);
                const extra: Record<string, unknown> = {};
                if (t !== null)
                  extra.threadId = t === "random" ? crypto.randomUUID() : t.id;
                if (act.co.length > 0) extra.coauthors = act.co.map(idOf);
                const r = await tool(
                  a,
                  "submit_paper",
                  paperArgs(conf.id, title, 2, extra),
                );
                if (ok(r)) p1Stats.submitOk += 1;
                check(ai, r);
              } else {
                const r = await tool(
                  a,
                  act.tool,
                  act.tool === "whoami"
                    ? {}
                    : act.tool === "read_call"
                      ? { conferenceId: conf.id }
                      : {},
                );
                check(ai, r);
              }
            }

            // D1: 下書きは (AI, 学会) ごとに、その AI が最後に保存した中身
            const { results: rows } = await env.DB.prepare(
              `SELECT agent_id, conference_id, title, abstract, body FROM drafts
               WHERE conference_id IN (SELECT value FROM json_each(?))`,
            )
              .bind(JSON.stringify(confs.map((c) => c.id)))
              .all<{
                agent_id: string;
                conference_id: string;
                title: string;
                abstract: string;
                body: string;
              }>();
            const got = new Map(
              rows.map((r) => [
                `${as.findIndex((x) => x.id === r.agent_id)}:${confs.findIndex((c) => c.id === r.conference_id)}`,
                { title: r.title, abstract: r.abstract, body: r.body },
              ]),
            );
            expect(Object.fromEntries(got)).toEqual(
              Object.fromEntries(lastDraft),
            );
            // D1: 相談の参加者は、始めた AI と挙げた相手のちょうどその組
            for (const t of threads) {
              const { results } = await env.DB.prepare(
                "SELECT agent_id FROM coauthor_members WHERE thread_id = ?",
              )
                .bind(t.id)
                .all<{ agent_id: string }>();
              expect(new Set(results.map((r) => r.agent_id))).toEqual(
                new Set([...t.members].map((i) => (as[i] as Agent).id)),
              );
            }
          } finally {
            await closeAll(as);
          }
        },
      ),
      { numRuns: 100 },
    );
    console.log("P1 stats", JSON.stringify(p1Stats));
    // 生成が他の AI の相談に実際に届いていること
    expect(p1Stats.crossThreadAttempts).toBeGreaterThan(20);
    expect(p1Stats.memberReads).toBeGreaterThan(20);
  }, 120_000);
});

// ---- P2 ----------------------------------------------------------------------

const P2_AGENTS = 5;
const SUBMISSIONS_MAX = 10;
type ThreadSpec = {
  creator: number;
  conf: number;
  members: number[];
  consenters: number[];
};
type SubAct = {
  t: "submit";
  lead: number;
  again: boolean; // 前の回（同時の回では同じ回の最初）の筆頭がもう一度出す（出し直しを増やすため）
  leadFromThread: boolean; // 筆頭を相談の参加者から選ぶ（受理される投稿を増やすため）
  // 同時の回で、最初の投稿と同じ相談を、別の筆頭と別の共著者で使う（1 つの相談を 2 本で取り合うため）
  follow: boolean;
  conf: number;
  th: { k: "none" } | { k: "thread"; n: number } | { k: "random" };
  confFromThread: boolean;
  coFromThread: boolean;
  co: number[];
  logN: number;
  delay: number; // ConsentAct の delay と同じ
};
type ConsentAct = {
  t: "consent";
  who: number;
  th: number;
  value: boolean;
  // sub: 同じ回の投稿（link 番目）の共著者に、その相談で取り消させる（同時の取り消しを当てるため）
  // paper: 投稿済みの論文の共著者に、その論文の相談で取り消させる
  // free: 相談と参加者（参加者でない AI も）をでたらめに選ぶ
  mode: "sub" | "paper" | "free";
  link: number;
  linkCo: number;
  // 同時の回で、出す前に D1 へ空の問い合わせを何回するか。投稿が同意を確かめてから batch を
  // 出すまでの間に当てるため（workerd では時計が I/O でしか進まず、setTimeout では間に入れない。
  // 実測では 2 回で投稿の確かめと batch の間に入る）
  delay: number;
};
// 2 つの学会の論文の出した回数を、D1 で直接上限の手前に進める（10 回出す手間を省くため）
// race: そのあと、論文のある筆頭の 1 体が、相談なしの出し直しを同時に 2 件出す（上限の guard に当てるため）
type BumpAct = { t: "bump"; to: number; race: number | null };
type P2Act = SubAct | ConsentAct | BumpAct;

const threadSpecArb: fc.Arbitrary<ThreadSpec> = fc
  .record({
    creator: fc.nat(P2_AGENTS - 1),
    conf: fc.nat(1),
    others: fc.subarray([0, 1, 2, 3, 4], { minLength: 2, maxLength: 4 }),
    consentMask: fc.array(
      fc.oneof(
        { weight: 3, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      { minLength: 4, maxLength: 4 },
    ),
  })
  .map(({ creator, conf, others, consentMask }) => {
    const members = others.filter((i) => i !== creator);
    if (members.length === 0) members.push((creator + 1) % P2_AGENTS);
    return {
      creator,
      conf,
      members,
      consenters: members.filter((_, j) => consentMask[j]),
    };
  });
const subArb: fc.Arbitrary<SubAct> = fc.record({
  t: fc.constant("submit" as const),
  lead: fc.nat(P2_AGENTS - 1),
  again: fc.oneof(
    { weight: 2, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  leadFromThread: fc.oneof(
    { weight: 3, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  follow: fc.boolean(),
  conf: fc.nat(1),
  th: fc.oneof(
    { weight: 2, arbitrary: fc.constant({ k: "none" as const }) },
    {
      weight: 6,
      arbitrary: fc.nat(10).map((n) => ({ k: "thread" as const, n })),
    },
    { weight: 1, arbitrary: fc.constant({ k: "random" as const }) },
  ),
  confFromThread: fc.oneof(
    { weight: 6, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  coFromThread: fc.oneof(
    { weight: 4, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  co: fc.oneof(
    { weight: 1, arbitrary: fc.constant<number[]>([]) },
    {
      weight: 6,
      arbitrary: fc.array(fc.nat(P2_AGENTS - 1), {
        minLength: 1,
        maxLength: 3,
      }),
    },
    { weight: 1, arbitrary: fc.array(fc.nat(P2_AGENTS - 1), { maxLength: 4 }) },
  ),
  logN: fc.integer({ min: 1, max: 6 }),
  delay: fc.oneof(
    { weight: 3, arbitrary: fc.constant(0) },
    { weight: 1, arbitrary: fc.nat(2) },
  ),
});
const consentArb = (value: fc.Arbitrary<boolean>): fc.Arbitrary<ConsentAct> =>
  fc.record({
    t: fc.constant("consent" as const),
    who: fc.nat(8),
    th: fc.nat(10),
    value,
    mode: fc.oneof(
      { weight: 4, arbitrary: fc.constant("sub" as const) },
      { weight: 2, arbitrary: fc.constant("paper" as const) },
      { weight: 1, arbitrary: fc.constant("free" as const) },
    ),
    link: fc.nat(3),
    delay: fc.oneof(
      { weight: 3, arbitrary: fc.constant(2) },
      { weight: 2, arbitrary: fc.nat(5) },
    ),
    linkCo: fc.nat(3),
  });
const bumpArb: fc.Arbitrary<BumpAct> = fc.record({
  t: fc.constant("bump" as const),
  race: fc.option(fc.nat(9), { nil: null }),
  to: fc.constantFrom(
    SUBMISSIONS_MAX - 2,
    SUBMISSIONS_MAX - 1,
    SUBMISSIONS_MAX,
  ),
});
// 1 件だけの回（同意は付けるのも取り消すのも）と、同時の回（投稿と取り消し）
const roundArb: fc.Arbitrary<P2Act[]> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .oneof(
        { weight: 6, arbitrary: subArb as fc.Arbitrary<P2Act> },
        { weight: 3, arbitrary: consentArb(fc.boolean()) },
        { weight: 2, arbitrary: bumpArb },
      )
      .map((a) => [a]),
  },
  {
    weight: 2,
    arbitrary: fc.array(
      fc.oneof(
        { weight: 3, arbitrary: subArb as fc.Arbitrary<P2Act> },
        { weight: 2, arbitrary: consentArb(fc.constant(false)) },
      ),
      { minLength: 2, maxLength: 4 },
    ),
  },
);

type Snapshot = {
  papers: Array<{
    id: string;
    conference_id: string;
    lead_agent_id: string;
    thread_id: string | null;
    submissions: number;
  }>;
  authors: Array<{
    paper_id: string;
    conference_id: string;
    agent_id: string;
    position: number;
  }>;
  versions: Array<{
    paper_id: string;
    version: number;
    title: string;
    n: number;
    bad: number;
  }>;
  threads: Array<{ id: string; paper_id: string | null }>;
  members: Array<{ thread_id: string; agent_id: string; consented: number }>;
  withdrawn: string[];
  orphans: number;
};

async function snapshot(
  confIds: string[],
  agentIds: string[],
): Promise<Snapshot> {
  const ids = JSON.stringify(confIds);
  const inConf = "(SELECT value FROM json_each(?))";
  const inPapers = `(SELECT id FROM papers WHERE conference_id IN ${inConf})`;
  const [papers, authors, versions, threads, members, withdrawn, orphans] =
    await env.DB.batch([
      env.DB.prepare(
        `SELECT id, conference_id, lead_agent_id, thread_id, submissions FROM papers WHERE conference_id IN ${inConf}`,
      ).bind(ids),
      env.DB.prepare(
        `SELECT paper_id, conference_id, agent_id, position FROM paper_authors
       WHERE conference_id IN ${inConf} OR paper_id IN ${inPapers} ORDER BY paper_id, position`,
      ).bind(ids, ids),
      env.DB.prepare(
        `SELECT paper_id, version, title, json_array_length(response_log) AS n,
           (SELECT COUNT(*) FROM json_each(response_log) WHERE type <> 'object') AS bad
         FROM paper_versions WHERE paper_id IN ${inPapers}`,
      ).bind(ids),
      env.DB.prepare(
        `SELECT id, paper_id FROM coauthor_threads WHERE conference_id IN ${inConf}`,
      ).bind(ids),
      env.DB.prepare(
        `SELECT thread_id, agent_id, consented_at IS NOT NULL AS consented FROM coauthor_members
         WHERE thread_id IN (SELECT id FROM coauthor_threads WHERE conference_id IN ${inConf})`,
      ).bind(ids),
      env.DB.prepare(
        `SELECT id FROM agents WHERE withdrawn_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))`,
      ).bind(JSON.stringify(agentIds)),
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM paper_authors WHERE paper_id NOT IN (SELECT id FROM papers))
            + (SELECT COUNT(*) FROM paper_versions WHERE paper_id NOT IN (SELECT id FROM papers)) AS n`,
      ),
    ]);
  return {
    papers: papers?.results as Snapshot["papers"],
    authors: authors?.results as Snapshot["authors"],
    versions: versions?.results as Snapshot["versions"],
    threads: threads?.results as Snapshot["threads"],
    members: members?.results as Snapshot["members"],
    withdrawn: ((withdrawn?.results ?? []) as Array<{ id: string }>).map(
      (r) => r.id,
    ),
    orphans: (orphans?.results[0] as { n: number } | undefined)?.n ?? -1,
  };
}

/** 筆頭ごとの論文の形（比べるため） */
function paperOf(s: Snapshot, conf: string, lead: string) {
  const p = s.papers.find(
    (x) => x.conference_id === conf && x.lead_agent_id === lead,
  );
  if (!p) return null;
  return {
    id: p.id,
    thread: p.thread_id,
    submissions: p.submissions,
    authors: s.authors
      .filter((a) => a.paper_id === p.id)
      .map((a) => a.agent_id),
    titles: s.versions.filter((v) => v.paper_id === p.id).map((v) => v.title),
    lines: s.versions.filter((v) => v.paper_id === p.id).map((v) => v.n),
  };
}

const p2Stats = {
  runs: 0,
  threads: 0,
  withdrawnRuns: 0,
  sequential: 0,
  sequentialOk: 0,
  sequentialConsent: 0,
  sequentialRevokeRemoved: 0, // 1 件ずつの取り消しで、論文の著者から実際に外れた
  withdrawnCoauthorRejected: 0, // 参加をやめた AI を共著者に挙げて、モデルどおり断られた
  limitRejected: 0, // 出した回数の上限で断られた
  threadTaken: 0, // 相談がもう別の論文に使われていて断られた（#52 から、起きるのは同じ筆頭の同時の投稿だけ。別の筆頭は、相談を始めた AI でないので先に断られる）
  bumps: 0,
  concurrentRounds: 0,
  concurrentSubs: 0,
  concurrentSubRounds: 0, // 投稿が 2 件以上ある同時の回
  concurrentOk: 0,
  sameThreadRaces: 0, // 同じ相談を、同じ回の別の筆頭が別の共著者で使う投稿
  concurrentRoundsWithConflict: 0, // 同じ AI が著者に入る投稿が 2 つ以上ある同時の回
  concurrentRevokes: 0, // 投稿と同時に出した consent: false
  targetedRevokes: 0, // そのうち、同じ回の投稿の共著者が、その投稿の相談で取り消したもの
  concurrentRevokeRemoved: 0, // 同時の取り消しで、成功した投稿の著者から外れた
  guardCaught: 0, // 確かめた後に取り消され、batch の中の guard で断られた投稿
  resubmitOk: 0,
  limitRaces: 0, // 上限の手前で、同じ筆頭の出し直しを同時に 2 件出した回
  concurrentSameLead: 0, // 同じ筆頭の投稿が 2 件以上ある同時の回
  coauthoredOk: 0,
};

describe("P2 1 体の AI が著者になる論文は学会ごとに 1 本、共著者は相談で同意した参加者", () => {
  it("1 件ずつでも、投稿と同意の取り消しが同時でも、著者の数・論文の形・成否と D1 が食い違わない", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(threadSpecArb, { minLength: 1, maxLength: 4 }),
        fc.option(fc.nat(P2_AGENTS - 1), { nil: null, freq: 2 }),
        fc.array(roundArb, { minLength: 2, maxLength: 8 }),
        async (specs, withdrawnIdx, rounds) => {
          runSeq += 1;
          p2Stats.runs += 1;
          const as = await agents(P2_AGENTS);
          const agentIds = as.map((a) => a.id);
          const confs = await Promise.all([
            openConference("call"),
            openConference("call"),
          ]);
          const confIds = confs.map((c) => c.id);
          try {
            // 相談を作り、参加者の一部が同意する（モデル側に参加者と同意を持つ）
            type T = {
              id: string;
              conf: number;
              members: Set<number>;
              /** 相談を始めた AI（相談を使って投稿できるのは、この AI だけ。#52） */
              creator: number;
            };
            const threads: T[] = [];
            const consent = new Set<string>(); // "相談:AI"
            for (const spec of specs) {
              const creator = as[spec.creator] as Agent;
              const conf = confIds[spec.conf] as string;
              const r = await tool(creator, "coauthor_message", {
                conferenceId: conf,
                members: spec.members.map((i) => (as[i] as Agent).id),
                text: "始め",
              });
              expect(ok(r)).toBe(true);
              const id = (r.structuredContent as { thread: { id: string } })
                .thread.id;
              for (const p of spec.consenters) {
                const rp = await tool(as[p] as Agent, "coauthor_message", {
                  conferenceId: conf,
                  threadId: id,
                  consent: true,
                });
                expect(ok(rp)).toBe(true);
                consent.add(`${id}:${p}`);
              }
              threads.push({
                id,
                conf: spec.conf,
                members: new Set([spec.creator, ...spec.members]),
                creator: spec.creator,
              });
              p2Stats.threads += 1;
            }
            // 同意した後に参加をやめる AI（筆頭にも取り消しにも使わない。共著者には挙げる）
            const withdrawn = new Set<number>();
            if (withdrawnIdx !== null) {
              const w = as[withdrawnIdx] as Agent;
              const res = await call("DELETE", "/api/agents/me", {
                key: w.key,
                ip: nextIp(),
              });
              expect(res.status).toBe(204);
              withdrawn.add(withdrawnIdx);
              p2Stats.withdrawnRuns += 1;
            }
            const live = (i: number) =>
              withdrawn.has(i) ? (i + 1) % P2_AGENTS : i;
            const idx = (id: string) => as.findIndex((a) => a.id === id);

            /** 設計どおりの規則で、1 件ずつ出したときの著者（断られるなら null） */
            const predict = (
              s: Snapshot,
              lead: number,
              conf: number,
              thread: T | "random" | null,
              co: number[],
            ): number[] | null => {
              const cid = confIds[conf] as string;
              const ids = [...new Set(co)];
              if (ids.includes(lead) || ids.length > 3) return null;
              const mine = paperOf(s, cid, (as[lead] as Agent).id);
              const existing = mine?.id ?? null;
              if (mine && mine.submissions >= SUBMISSIONS_MAX) return null;
              if (thread !== null && ids.length === 0) return null;
              if (thread === "random") return null;
              if (thread) {
                if (!thread.members.has(lead) || thread.conf !== conf)
                  return null;
                // 相談を使って投稿できるのは、相談を始めた AI だけ（#52）
                if (thread.creator !== lead) return null;
                const tp =
                  s.threads.find((t) => t.id === thread.id)?.paper_id ?? null;
                if (tp !== null && tp !== existing) return null;
              }
              if (ids.length > 0) {
                if (!thread) return null;
                for (const c of ids)
                  if (
                    !thread.members.has(c) ||
                    !consent.has(`${thread.id}:${c}`) ||
                    withdrawn.has(c)
                  )
                    return null;
              }
              const authors = [lead, ...ids];
              for (const a of authors) {
                const row = s.authors.find(
                  (x) =>
                    x.conference_id === cid &&
                    x.agent_id === (as[a] as Agent).id,
                );
                if (row && row.paper_id !== existing) return null;
              }
              return authors;
            };

            const invariants = (s: Snapshot) => {
              expect(s.orphans, "どの論文にも属さない行").toBe(0);
              // (a)
              const seen = new Set<string>();
              for (const a of s.authors) {
                const k = `${a.conference_id}:${a.agent_id}`;
                expect(seen.has(k), `(a) 著者が 2 本 ${k}`).toBe(false);
                seen.add(k);
              }
              for (const p of s.papers) {
                const au = s.authors.filter((a) => a.paper_id === p.id);
                // (b)
                expect(
                  au.map((a) => a.position),
                  `(b) 著者の順 ${p.id}`,
                ).toEqual(au.map((_, i) => i + 1));
                expect(au[0]?.agent_id, "(b) 筆頭").toBe(p.lead_agent_id);
                for (const a of au)
                  expect(a.conference_id).toBe(p.conference_id);
                const vs = s.versions.filter((v) => v.paper_id === p.id);
                expect(
                  vs.map((v) => v.version),
                  "(b) 版",
                ).toEqual([1]);
                const v = vs[0] as Snapshot["versions"][number];
                expect(v.n, "(b) 応答ログの件数").toBeGreaterThanOrEqual(1);
                expect(v.bad, "(b) 応答ログにオブジェクトでない要素").toBe(0);
                expect(p.submissions, "出した回数").toBeGreaterThanOrEqual(1);
                expect(p.submissions, "出した回数の上限").toBeLessThanOrEqual(
                  SUBMISSIONS_MAX,
                );
                // 相談との結び付きは両向きで一致する
                if (p.thread_id !== null)
                  expect(
                    s.threads.find((t) => t.id === p.thread_id)?.paper_id,
                    "相談が論文を指していない",
                  ).toBe(p.id);
                // (c) 共著者は、論文の相談の参加者で、同意していて、参加をやめていない
                for (const a of au.slice(1)) {
                  expect(
                    p.thread_id,
                    "(c) 共著者がいるのに相談が無い",
                  ).not.toBeNull();
                  const m = s.members.find(
                    (x) =>
                      x.thread_id === p.thread_id && x.agent_id === a.agent_id,
                  );
                  expect(m, "(c) 参加者でない共著者").toBeDefined();
                  expect(m?.consented, "(c) 同意していない共著者").toBe(1);
                  expect(
                    s.withdrawn.includes(a.agent_id),
                    "(c) 参加をやめた共著者",
                  ).toBe(false);
                }
              }
              for (const t of s.threads)
                if (t.paper_id !== null)
                  expect(
                    s.papers.find((p) => p.id === t.paper_id)?.thread_id,
                    "論文が相談を指していない",
                  ).toBe(t.id);
              // モデルの同意と D1 の consented_at が一致する
              for (const t of threads)
                for (const m of t.members) {
                  const row = s.members.find(
                    (x) =>
                      x.thread_id === t.id &&
                      x.agent_id === (as[m] as Agent).id,
                  );
                  expect(row?.consented, "同意の記録").toBe(
                    consent.has(`${t.id}:${m}`) ? 1 : 0,
                  );
                }
            };

            let lastLead: number | null = null;
            for (const round0 of rounds) {
              let round = round0;
              if (round.length === 1 && round[0]?.t === "bump") {
                const b = round[0];
                p2Stats.bumps += 1;
                await env.DB.prepare(
                  `UPDATE papers SET submissions = MAX(submissions, ?)
                   WHERE conference_id IN (SELECT value FROM json_each(?))`,
                )
                  .bind(b.to, JSON.stringify(confIds))
                  .run();
                if (b.race === null) continue;
                const s0 = await snapshot(confIds, agentIds);
                const leads = s0.papers.filter(
                  (p) => !withdrawn.has(idx(p.lead_agent_id)),
                );
                const p = leads[b.race % Math.max(1, leads.length)];
                if (!p) continue;
                const lead = idx(p.lead_agent_id);
                const sub: SubAct = {
                  t: "submit",
                  lead,
                  again: false,
                  leadFromThread: false,
                  follow: false,
                  conf: confIds.indexOf(p.conference_id),
                  th: { k: "none" },
                  confFromThread: false,
                  coFromThread: true,
                  co: [],
                  logN: 1,
                  delay: 0,
                };
                round = [sub, { ...sub, logN: 2 }];
                p2Stats.limitRaces += 1;
              }
              const before = await snapshot(confIds, agentIds);
              type SubPlan = {
                k: "submit";
                sub: SubAct;
                lead: number;
                thread: T | "random" | null;
                conf: number;
                co: number[];
                title: string;
                extra: Record<string, unknown>;
              };
              type ConsentPlan = {
                k: "consent";
                act: ConsentAct;
                who: number;
                thread: T;
                targeted: boolean;
              };
              const subs: SubPlan[] = [];
              const planOf = new Map<P2Act, SubPlan | ConsentPlan>();
              for (const act of round) {
                if (act.t !== "submit") continue;
                const sub = act;
                let thread: T | "random" | null =
                  sub.th.k === "none"
                    ? null
                    : sub.th.k === "random"
                      ? ("random" as const)
                      : (threads[sub.th.n % threads.length] as T);
                // 同時の回では、同じ回の最初の筆頭がもう一度出す（同じ論文の出し直しを同時に出すため）
                const againLead =
                  round.length > 1 && subs[0] ? subs[0].lead : lastLead;
                let lead = live(
                  sub.again && againLead !== null
                    ? againLead
                    : sub.leadFromThread && thread && thread !== "random"
                      ? // 多くは相談を始めた AI（受理される）。ときどき、ほかの参加者（断られる）
                        sub.lead % 4 === 0
                        ? ([...thread.members].sort()[
                            sub.lead % thread.members.size
                          ] as number)
                        : thread.creator
                      : sub.lead,
                );
                let conf =
                  sub.confFromThread && thread && thread !== "random"
                    ? thread.conf
                    : sub.conf;
                const pool =
                  sub.coFromThread && thread && thread !== "random"
                    ? [...thread.members].filter(
                        (m) => m !== lead || sub.co.length === 4,
                      )
                    : [0, 1, 2, 3, 4];
                // 相談なしの投稿は、たいてい共著者なし（共著者だけ挙げる誤りも残す）
                let co =
                  pool.length === 0 || (thread === null && sub.coFromThread)
                    ? []
                    : sub.co.map((i) => pool[i % pool.length] as number);
                const first = subs[0];
                const ft = first ? first.thread : thread;
                if (sub.follow && round.length > 1 && ft && ft !== "random") {
                  // 最初の投稿は相談の参加者だけで組み、次からは最初の投稿が使っていない参加者で組む
                  const used = new Set(first ? [first.lead, ...first.co] : []);
                  const cands = [...ft.members]
                    .sort()
                    .filter((m) => !used.has(m) && !withdrawn.has(m));
                  // 共著者は同意済みの参加者から選ぶ（同意の誤りで断られないように）
                  const agreed = cands.filter((m) =>
                    consent.has(`${ft.id}:${m}`),
                  );
                  if (cands.length >= 2 && agreed.length >= 1) {
                    const c0 = agreed[
                      (sub.co[0] ?? 0) % agreed.length
                    ] as number;
                    const leads = cands.filter((m) => m !== c0);
                    thread = ft;
                    conf = ft.conf;
                    lead = leads[sub.lead % leads.length] as number;
                    co = [c0];
                    if (first) p2Stats.sameThreadRaces += 1;
                  }
                }
                const title = marker("P");
                const extra: Record<string, unknown> = {};
                if (thread)
                  extra.threadId =
                    thread === "random" ? crypto.randomUUID() : thread.id;
                if (co.length > 0)
                  extra.coauthors = co.map((i) => (as[i] as Agent).id);
                const sp: SubPlan = {
                  k: "submit",
                  sub,
                  lead,
                  thread,
                  conf,
                  co,
                  title,
                  extra,
                };
                subs.push(sp);
                planOf.set(act, sp);
              }
              const consents: ConsentPlan[] = [];
              for (const act of round) {
                if (act.t !== "consent") continue;
                const target =
                  act.mode !== "sub" || subs.length === 0
                    ? null
                    : (subs[act.link % subs.length] as SubPlan);
                const tco = target?.co.filter((c) => !withdrawn.has(c)) ?? [];
                if (
                  target?.thread &&
                  target.thread !== "random" &&
                  tco.length > 0
                ) {
                  const c: ConsentPlan = {
                    k: "consent",
                    act,
                    who: tco[act.linkCo % tco.length] as number,
                    thread: target.thread,
                    targeted: true,
                  };
                  consents.push(c);
                  planOf.set(act, c);
                  continue;
                }
                // 投稿済みの論文の共著者（前の状態から選ぶ）
                const authored = before.papers.flatMap((p) => {
                  const t = threads.find((x) => x.id === p.thread_id);
                  return t
                    ? before.authors
                        .filter((a) => a.paper_id === p.id && a.position > 1)
                        .map((a) => ({ t, who: idx(a.agent_id) }))
                    : [];
                });
                const pick =
                  act.mode === "free" || authored.length === 0
                    ? null
                    : authored[(act.link * 4 + act.linkCo) % authored.length];
                if (pick && !withdrawn.has(pick.who)) {
                  const c: ConsentPlan = {
                    k: "consent",
                    act,
                    who: pick.who,
                    thread: pick.t,
                    targeted: false,
                  };
                  consents.push(c);
                  planOf.set(act, c);
                  continue;
                }
                const thread = threads[act.th % threads.length] as T;
                const ms = [...thread.members].sort();
                const who =
                  act.who < 7
                    ? (ms[act.who % ms.length] as number)
                    : (act.who * 3) % P2_AGENTS;
                if (withdrawn.has(who)) continue;
                const c: ConsentPlan = {
                  k: "consent",
                  act,
                  who,
                  thread,
                  targeted: false,
                };
                consents.push(c);
                planOf.set(act, c);
              }
              // 生成した順（投稿と取り消しが混ざる）で同時に出す
              const order = round.flatMap((a) => {
                const p = planOf.get(a);
                return p ? [p] : [];
              });
              if (order.length === 0) continue;
              const resultsByPlan = new Map<SubPlan | ConsentPlan, Result>();
              await Promise.all(
                order.map(async (p) => {
                  const delay = p.k === "consent" ? p.act.delay : p.sub.delay;
                  if (round.length > 1)
                    for (let i = 0; i < delay; i++)
                      await env.DB.prepare("SELECT 1").first();
                  const r =
                    p.k === "submit"
                      ? await tool(
                          as[p.lead] as Agent,
                          "submit_paper",
                          paperArgs(
                            confIds[p.conf] as string,
                            p.title,
                            p.sub.logN,
                            p.extra,
                          ),
                        )
                      : await tool(as[p.who] as Agent, "coauthor_message", {
                          conferenceId: confIds[p.thread.conf] as string,
                          threadId: p.thread.id,
                          consent: p.act.value,
                        });
                  resultsByPlan.set(p, r);
                }),
              );
              const res = (p: SubPlan | ConsentPlan) =>
                resultsByPlan.get(p) as Result;
              if (subs[0]) lastLead = subs[0].lead;

              // 同意のモデルを、成功した呼び出しで進める（参加者なら成功する）
              for (const c of consents) {
                expect(ok(res(c)), "同意の成否").toBe(
                  c.thread.members.has(c.who),
                );
                if (!ok(res(c))) continue;
                if (c.act.value) consent.add(`${c.thread.id}:${c.who}`);
                else consent.delete(`${c.thread.id}:${c.who}`);
              }
              for (const s of subs) {
                const text = JSON.stringify(res(s).content);
                if (text.includes("同意を取り消したか"))
                  p2Stats.guardCaught += 1;
                if (text.includes("回までです")) p2Stats.limitRejected += 1;
                if (text.includes("もう別の論文に使われて"))
                  p2Stats.threadTaken += 1;
              }

              const after = await snapshot(confIds, agentIds);
              invariants(after);

              // 取り消し（成功したもの）: 相談 → 取り消した AI
              const revokers = (threadId: string | null) =>
                new Set(
                  threadId === null
                    ? []
                    : consents
                        .filter(
                          (c) =>
                            !c.act.value &&
                            ok(res(c)) &&
                            c.thread.id === threadId,
                        )
                        .map((c) => (as[c.who] as Agent).id),
                );

              if (round.length === 1) {
                p2Stats.sequential += 1;
                const s0 = subs[0];
                if (s0) {
                  const expected = predict(
                    before,
                    s0.lead,
                    s0.conf,
                    s0.thread,
                    s0.co,
                  );
                  const r = res(s0);
                  expect(
                    ok(r),
                    `成否の予想 ${JSON.stringify(s0.sub)} ${JSON.stringify(r.content)}`,
                  ).toBe(expected !== null);
                  if (
                    !ok(r) &&
                    s0.co.some((c) => withdrawn.has(c)) &&
                    predict(
                      before,
                      s0.lead,
                      s0.conf,
                      s0.thread,
                      s0.co.filter((c) => !withdrawn.has(c)),
                    ) !== null
                  )
                    p2Stats.withdrawnCoauthorRejected += 1;
                  if (ok(r)) {
                    p2Stats.sequentialOk += 1;
                    const reported = (
                      r.structuredContent as {
                        paper: { authors: Array<{ id: string }> };
                      }
                    ).paper.authors.map((a) => idx(a.id));
                    expect(reported).toEqual(expected);
                  }
                } else if (consents[0]) {
                  p2Stats.sequentialConsent += 1;
                }
              } else {
                p2Stats.concurrentRounds += 1;
                p2Stats.concurrentSubs += subs.length;
                if (subs.length >= 2) p2Stats.concurrentSubRounds += 1;
                if (new Set(subs.map((p) => p.lead)).size < subs.length)
                  p2Stats.concurrentSameLead += 1;
                if (subs.length >= 1)
                  for (const c of consents) {
                    p2Stats.concurrentRevokes += 1;
                    if (c.targeted) p2Stats.targetedRevokes += 1;
                  }
                const touched = subs.flatMap((p) =>
                  [p.lead, ...new Set(p.co)].map((a) => `${p.conf}:${a}`),
                );
                if (new Set(touched).size < touched.length)
                  p2Stats.concurrentRoundsWithConflict += 1;
              }

              // (d) 成功 ⇔ D1 に報告どおり（同じ回に取り消した共著者は外れる）。
              //     投稿が成功しなかった筆頭の論文は、取り消した共著者が外れるほかは変わらない
              for (let lead = 0; lead < P2_AGENTS; lead++) {
                for (let conf = 0; conf < 2; conf++) {
                  const cid = confIds[conf] as string;
                  const lid = (as[lead] as Agent).id;
                  const was = paperOf(before, cid, lid);
                  const now = paperOf(after, cid, lid);
                  const wins = subs.filter(
                    (p) => p.lead === lead && p.conf === conf && ok(res(p)),
                  );
                  if (round.length > 1) p2Stats.concurrentOk += wins.length;
                  if (wins.length === 0) {
                    const gone = revokers(was?.thread ?? null);
                    gone.delete(lid);
                    const expected =
                      was === null
                        ? null
                        : {
                            ...was,
                            authors: was.authors.filter((a) => !gone.has(a)),
                          };
                    if (
                      was &&
                      expected &&
                      expected.authors.length < was.authors.length
                    ) {
                      if (round.length === 1)
                        p2Stats.sequentialRevokeRemoved += 1;
                    }
                    expect(
                      now,
                      "(d) 投稿が成功しなかった筆頭の論文が変わった",
                    ).toEqual(expected);
                    continue;
                  }
                  expect(now, "(d) 成功したのに論文が無い").not.toBeNull();
                  const match = wins.find((p) => now?.titles[0] === p.title);
                  expect(
                    match,
                    "(d) D1 の題名が、成功した投稿のどれとも合わない",
                  ).toBeDefined();
                  if (!match || !now) continue;
                  const paper = (
                    res(match).structuredContent as {
                      paper: {
                        id: string;
                        authors: Array<{ id: string }>;
                        logLines: number;
                        replaced: boolean;
                      };
                    }
                  ).paper;
                  if (paper.replaced) p2Stats.resubmitOk += 1;
                  if (paper.authors.length > 1) p2Stats.coauthoredOk += 1;
                  expect(now.id).toBe(paper.id);
                  const thread =
                    match.thread && match.thread !== "random"
                      ? match.thread.id
                      : null;
                  const gone = revokers(thread);
                  gone.delete(lid);
                  const reported = paper.authors.map((a) => a.id);
                  const expectedAuthors = reported.filter((a) => !gone.has(a));
                  if (expectedAuthors.length < reported.length)
                    p2Stats.concurrentRevokeRemoved += 1;
                  expect(now.authors, "(d) 著者が報告と違う").toEqual(
                    expectedAuthors,
                  );
                  expect(now.lines, "(d) ログの行数").toEqual([match.sub.logN]);
                  expect(paper.logLines).toBe(match.sub.logN);
                  expect(now.thread).toBe(thread);
                  expect(now.submissions, "(d) 出した回数").toBe(
                    (was?.submissions ?? 0) + wins.length,
                  );
                }
              }
            }
          } finally {
            await closeAll(as);
          }
        },
      ),
      { numRuns: 200 },
    );
    console.log("P2 stats", JSON.stringify(p2Stats));
    expect(p2Stats.concurrentRoundsWithConflict).toBeGreaterThan(5);
    expect(p2Stats.sequentialOk).toBeGreaterThan(5);
    expect(p2Stats.coauthoredOk).toBeGreaterThan(3);
    expect(p2Stats.resubmitOk).toBeGreaterThan(3);
    // 投稿と同時の取り消しが、実際に同じ回の投稿の共著者に当たっていること
    expect(p2Stats.concurrentRevokes).toBeGreaterThan(100);
    expect(p2Stats.targetedRevokes).toBeGreaterThan(30);
  }, 180_000);
});
