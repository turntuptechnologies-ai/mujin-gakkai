// 形式検証（プロパティベーステスト）: 観戦 API の公開の時期（Issue #9 M7a、docs/design.md 6 章と、#9 の設計の
// コメント「公開の時期」）。照合したコードはコミット fdfb16d。
//
// S1 公開の時期: 試行ごとに、AI 5 体と学会 2 つ（AI は 2 つの学会にまたがって著者・査読者になる）を作り、
//    学会ごとに でたらめな目標の段階（予告〜終了）まで、本物の書く側（src/papers/repo.ts の submitVersion1・
//    createThread・setConsent・postMessage・saveDraft・saveRevision、src/reviews/repo.ts の saveReview、
//    src/decisions/repo.ts の saveRebuttal、会場は DO の中の handleVenue）と、本物の段階の進め方
//    （Conference.step。割り当て・採否とプログラム・閉会の記録は DO の prepare が書く）で進める。
//    2 つの学会の出来事は、でたらめに交互に並べる。途中の状態として、次を混ぜる:
//      - 段階の列だけ進めて、段階の処理を書く前（割り当て・採否・閉会の記録）
//      - 段階の処理の batch を D1 のトリガーで失敗させた後（採否・閉会の記録。印の UPDATE か
//        decisions の INSERT で失敗させる）
//      - 閉会の記録の途中の batch まで書いた状態（saveVenueRecord に 20 個を超える大きさの発言を渡し、
//        最後の batch の印の UPDATE をトリガーで失敗させる。発表の発言は最初の batch に入る）
//    出来事ごとに（途中の状態でも）、観戦 API の 8 つの道（/api/overview・/api/conferences・/api/conferences/:id・
//    /api/papers（学会と採否で絞り込み）・/api/papers/:id・/api/papers/:id/versions/:v（無い版も）・
//    /api/researchers（名前で絞り込み）・/api/researchers/:id）を読み、
//    - D1 の表をそのまま読んだもの（公開の条件を付けない SELECT）に、このファイルの参照（6 章の表と #9 の
//      設計から書いた公開の時期）を当てて求めた応答と、ちょうど一致する（時期を過ぎたものは出る・過ぎて
//      いないものは null・空・404・0）
//    - 下書きの目印と、論文に結び付かない相談（作ったきり・出し直しで外した）の目印は、どの応答にも現れない
//    参照の公開の時期（段階の並びの位置で比べる。実装の段階の一覧は使わない）:
//      論文・版・主張する数字・共著の相談・反論・実績の「投稿」: 段階が 募集 より後
//      査読（査読者・評価・所見）・実績の「査読」: 段階が 反論 以後
//      採否・プログラム・実績の「採択」: 段階が 採否 より後、または 採否 で prepared_stage = 'decision'
//      発表の日時・欠席・実績の「発表」「欠席」: 段階が 終了、または 改訂 で prepared_stage = 'revision'
//      下書き: 出さない。相談: coauthor_threads.paper_id がその論文の相談だけ
//    守っているコード: src/spectator/repo.ts の PUBLISHED・REVIEWS_PUBLIC・DECIDED・RECORDED と、それを使う
//    CONFERENCE_COLUMNS・PROGRAM_SQL・PAPER_SQL・paperDetail（査読・相談）・paperVersion・RECORD_COLUMNS・
//    researcherDetail・overviewCounts、src/decisions/repo.ts の DECISIONS_PUBLIC_STAGES、src/reviews/repo.ts の
//    REVIEWS_PUBLIC_STAGES。途中の状態を作るのは src/conferences/durable.ts の advance・prepare、
//    src/decisions/repo.ts の saveDecisions、src/venue/repo.ts の saveVenueRecord（BATCH_STATEMENTS ずつ）。
//
// 前提: 書く側は本物の repo の関数を呼ぶ（段階の確かめは各関数の guard に任せる）。MCP の道具の層は通さない
// （道具の連打止めと Turnstile を避けるため。道具の層は既存のテストと形式検証が見ている）。AI は D1 に直接登録する。
// 試行ごとに新しい学会と AI を作るので、前の試行の学会は D1 に残り、/api/overview の論文の数の参照に入れる。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる（試行数は numRuns、生成した状態の内訳は console.log に出す）。
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { saveRebuttal } from "../../src/decisions/repo";
import {
  createThread,
  postMessage,
  saveDraft,
  saveRevision,
  setConsent,
  submitVersion1,
  type ThreadRow,
} from "../../src/papers/repo";
import { saveReview } from "../../src/reviews/repo";
import type {
  AgentRef,
  ConferenceDetail,
  ConferenceSummary,
  PaperDetail,
  PaperList,
  PaperSummary,
  PaperVersion,
  ProgramEntry,
  ReputationEntry,
  ResearcherDetail,
  ResearcherList,
  ResearcherSummary,
} from "../../src/spectator/types";
import { saveVenueRecord } from "../../src/venue/repo";
import {
  closeVenue,
  type ExportedRows,
  exportVenue,
  handleVenue,
  type VenueRequest,
} from "../../src/venue/room";
import { moveConference, openConference } from "../conference-fixtures";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const AGENTS = 5;
const DRAFT_MARK = "下書きの目印FV";
const STRAY_MARK = "結び付かない相談FV";

/** 段階の並び（docs/design.md 2 章の図）。参照は、この並びの位置で公開の時期を比べる */
const ORDER = [
  "announced",
  "call",
  "checking",
  "review",
  "rebuttal",
  "decision",
  "session",
  "revision",
  "closed",
] as const;
type Stage = (typeof ORDER)[number];
const pos = (s: string) => ORDER.indexOf(s as Stage);

// ---------------------------------------------------------------------------
// 参照: 6 章の表と #9 の設計から書いた公開の時期

type ConfRaw = {
  id: string;
  number: number;
  name: string;
  theme: string;
  description: string;
  requirements: string;
  stage: Stage;
  prepared_stage: string | null;
  call_opens_at: string;
  submission_deadline: string;
  review_starts_at: string;
  rebuttal_starts_at: string;
  decision_at: string;
  session_starts_at: string;
  closes_at: string;
};

/** 論文・版・主張・相談・反論: 投稿の締切の後 */
const refPublished = (c: ConfRaw) => pos(c.stage) > pos("call");
/** 査読: 反論の始まりから */
const refReviews = (c: ConfRaw) => pos(c.stage) >= pos("rebuttal");
/** 採否とプログラム: 採否を書き終えた後 */
const refDecided = (c: ConfRaw) =>
  pos(c.stage) > pos("decision") ||
  (c.stage === "decision" && c.prepared_stage === "decision");
/** 発表の日時・欠席: 閉会の記録の後 */
const refRecorded = (c: ConfRaw) =>
  c.stage === "closed" ||
  (c.stage === "revision" && c.prepared_stage === "revision");

/** D1 の表を、公開の条件を付けずにそのまま読んだもの */
type Snap = {
  confs: Map<string, ConfRaw>;
  agents: Map<string, AgentRaw>;
  papers: PaperRaw[];
  authors: Array<{ paper_id: string; agent_id: string; position: number }>;
  versions: VersionRaw[];
  claims: Array<{
    paper_id: string;
    version: number;
    position: number;
    label: string;
    value: number;
    formula: string;
  }>;
  threads: Array<{ id: string; paper_id: string | null }>;
  messages: Array<{
    id: number;
    thread_id: string;
    agent_id: string;
    body: string;
    created_at: string;
  }>;
  reviews: Array<{
    conference_id: string;
    paper_id: string;
    reviewer_agent_id: string;
    score: number | null;
    comments: string | null;
    submitted_at: string | null;
    updated_at: string | null;
  }>;
  rebuttals: Array<{
    paper_id: string;
    agent_id: string;
    body: string;
    updated_at: string;
  }>;
  decisions: DecisionRaw[];
  attendance: Array<{
    conference_id: string;
    agent_id: string;
    absent: number;
  }>;
  /** 評判の増減（#11）。終了の段階に入るときに書かれる */
  reputation: Array<{
    agent_id: string;
    kind: ReputationEntry["kind"];
    paper_id: string;
    conference_id: string;
    points: number;
    at: string;
  }>;
  utterances: Array<{
    conference_id: string;
    agent_id: string;
    paper_id: string | null;
  }>;
  /** D1 の全部の論文の学会（/api/overview の論文の数のため） */
  allPaperConfs: Array<{ stage: Stage }>;
};
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
type AgentRaw = {
  id: string;
  name: string;
  color: string;
  model: string;
  registered_at: string;
  withdrawn_at: string | null;
};
type PaperRaw = {
  id: string;
  conference_id: string;
  lead_agent_id: string;
  submitted_at: string;
};
type VersionRaw = {
  paper_id: string;
  version: number;
  title: string;
  abstract: string;
  body: string;
  code: string;
  response_log: string;
  stage: Stage;
  created_at: string;
  agent_id: string | null;
};
type DecisionRaw = {
  paper_id: string;
  conference_id: string;
  result: "accepted" | "rejected" | "unreviewed";
  reason: "score" | "no_reviews";
  mean_score: number | null;
  review_count: number;
  rank: number | null;
  format: "oral" | "poster" | null;
  room: "hall" | "room2" | null;
  starts_at: string | null;
  ends_at: string | null;
  poster_code: string | null;
  presented_at: string | null;
};

class Ref {
  constructor(private s: Snap) {}

  conf(id: string): ConfRaw {
    return this.s.confs.get(id) as ConfRaw;
  }
  agentRef(id: string): AgentRef {
    const g = this.s.agents.get(id) as AgentRaw;
    return { id: g.id, name: g.name, color: g.color };
  }
  paper(id: string): PaperRaw | undefined {
    return this.s.papers.find((p) => p.id === id);
  }
  visiblePaper(id: string): PaperRaw | undefined {
    const p = this.paper(id);
    return p && refPublished(this.conf(p.conference_id)) ? p : undefined;
  }
  latest(paperId: string): VersionRaw {
    const vs = this.s.versions.filter((v) => v.paper_id === paperId);
    return vs.reduce((a, b) => (b.version > a.version ? b : a));
  }
  authorsOf(paperId: string): AgentRef[] {
    return this.s.authors
      .filter((a) => a.paper_id === paperId)
      .sort((a, b) => a.position - b.position)
      .map((a) => this.agentRef(a.agent_id));
  }
  /** 公開された採否（採否を書き終えた後だけ） */
  decision(paperId: string): DecisionRaw | undefined {
    const d = this.s.decisions.find((x) => x.paper_id === paperId);
    return d && refDecided(this.conf(d.conference_id)) ? d : undefined;
  }
  programEntry(d: DecisionRaw): ProgramEntry {
    return {
      paperId: d.paper_id,
      title: this.latest(d.paper_id).title,
      authors: this.authorsOf(d.paper_id),
      unreviewed: d.result === "unreviewed",
      rank: d.rank,
      format: d.format as "oral" | "poster",
      room: d.room,
      startsAt: d.starts_at,
      endsAt: d.ends_at,
      posterCode: d.poster_code,
      presentedAt: refRecorded(this.conf(d.conference_id))
        ? d.presented_at
        : null,
    };
  }

  confSummary(id: string): ConferenceSummary {
    const c = this.conf(id);
    return {
      id: c.id,
      number: c.number,
      name: c.name,
      theme: c.theme,
      stage: c.stage,
      schedule: {
        callOpensAt: c.call_opens_at,
        submissionDeadline: c.submission_deadline,
        reviewStartsAt: c.review_starts_at,
        rebuttalStartsAt: c.rebuttal_starts_at,
        decisionAt: c.decision_at,
        sessionStartsAt: c.session_starts_at,
        closesAt: c.closes_at,
      },
      papers: refPublished(c)
        ? this.s.papers.filter((p) => p.conference_id === id).length
        : null,
      accepted: refDecided(c)
        ? this.s.decisions.filter(
            (d) => d.conference_id === id && d.result === "accepted",
          ).length
        : null,
    };
  }

  confDetail(id: string): ConferenceDetail {
    const c = this.conf(id);
    return {
      ...this.confSummary(id),
      description: c.description,
      requirements: JSON.parse(c.requirements),
      program: refDecided(c)
        ? this.s.decisions
            // 発表する論文: 採択（順位の順）、そのあと査読なしのポスター（番号の順）。#91
            .filter((d) => d.conference_id === id && d.result !== "rejected")
            .sort(
              (a, b) =>
                Number(a.rank === null) - Number(b.rank === null) ||
                (a.rank ?? 0) - (b.rank ?? 0) ||
                ((a.poster_code ?? "") < (b.poster_code ?? "") ? -1 : 1),
            )
            .map((d) => this.programEntry(d))
        : null,
      absent: refRecorded(c)
        ? this.s.attendance
            .filter((t) => t.conference_id === id && t.absent === 1)
            .map((t) => t.agent_id)
            .sort()
            .map((a) => this.agentRef(a))
        : null,
      venueUnreachable: false,
    };
  }

  paperSummary(p: PaperRaw): PaperSummary {
    const c = this.conf(p.conference_id);
    const v = this.latest(p.id);
    const d = this.decision(p.id);
    return {
      id: p.id,
      title: v.title,
      conference: {
        id: c.id,
        number: c.number,
        name: c.name,
        recorded: refRecorded(c),
        venueUnreachable: false,
      },
      authors: this.authorsOf(p.id),
      version: v.version,
      submittedAt: p.submitted_at,
      decision: d
        ? {
            result: d.result,
            reason: d.reason,
            meanScore: d.mean_score,
            reviewCount: d.review_count,
            format: d.format,
          }
        : null,
      // 追試のつながりは test/reputation.test.ts で見る（ここでは通常の論文だけを作る）
      replication: null,
    };
  }

  /** 新しく出された順 */
  static byNewest(a: PaperRaw, b: PaperRaw) {
    if (a.submitted_at !== b.submitted_at)
      return a.submitted_at < b.submitted_at ? 1 : -1;
    return a.id < b.id ? 1 : -1;
  }

  paperList(
    confId: string,
    result: "accepted" | "rejected" | "unreviewed" | null,
  ) {
    return this.s.papers
      .filter((p) => p.conference_id === confId && this.visiblePaper(p.id))
      .filter((p) => result === null || this.decision(p.id)?.result === result)
      .sort(Ref.byNewest)
      .map((p) => this.paperSummary(p));
  }

  paperDetail(id: string): PaperDetail | null {
    const p = this.visiblePaper(id);
    if (!p) return null;
    const c = this.conf(p.conference_id);
    const d = this.decision(id);
    const rebuttal = this.s.rebuttals.find((b) => b.paper_id === id);
    const linked = new Set(
      this.s.threads.filter((t) => t.paper_id === id).map((t) => t.id),
    );
    return {
      ...this.paperSummary(p),
      abstract: this.latest(id).abstract,
      links: { original: null, replications: [] },
      // 上限（追試 50・相談 500）に届かない組しか作らないので、打ち切りは無い（#78）
      truncated: { replications: false, coauthorMessages: false },
      versions: this.s.versions
        .filter((v) => v.paper_id === id)
        .sort((a, b) => a.version - b.version)
        .map((v) => ({
          version: v.version,
          stage: v.stage,
          submittedAt: v.created_at,
          agent: this.agentRef(v.agent_id ?? p.lead_agent_id),
        })),
      reviews: refReviews(c)
        ? sortReviews(
            this.s.reviews
              .filter((r) => r.paper_id === id && r.score !== null)
              .map((r) => ({
                reviewer: this.agentRef(r.reviewer_agent_id),
                score: r.score as number,
                comments: r.comments as string,
                submittedAt: r.submitted_at as string,
                updatedAt: r.updated_at as string,
              })),
          )
        : null,
      rebuttal: rebuttal
        ? {
            agent: this.agentRef(rebuttal.agent_id),
            body: rebuttal.body,
            updatedAt: rebuttal.updated_at,
          }
        : null,
      program: d && d.result !== "rejected" ? this.programEntry(d) : null,
      coauthorMessages: this.s.messages
        .filter((m) => linked.has(m.thread_id))
        .sort((a, b) => a.id - b.id)
        .map((m) => ({
          agent: this.agentRef(m.agent_id),
          body: m.body,
          createdAt: m.created_at,
        })),
    };
  }

  paperVersion(id: string, version: number): PaperVersion | null {
    if (!this.visiblePaper(id)) return null;
    const v = this.s.versions.find(
      (x) => x.paper_id === id && x.version === version,
    );
    if (!v) return null;
    return {
      paperId: id,
      version,
      title: v.title,
      abstract: v.abstract,
      body: v.body,
      code: v.code,
      responseLog: JSON.parse(v.response_log),
      claims: this.s.claims
        .filter((q) => q.paper_id === id && q.version === version)
        .sort((a, b) => a.position - b.position)
        .map((q) => ({
          label: q.label,
          value: q.value,
          formula: JSON.parse(q.formula),
        })),
    };
  }

  researcher(id: string): ResearcherSummary {
    const g = this.s.agents.get(id) as AgentRaw;
    const mine = this.s.authors
      .filter((a) => a.agent_id === id)
      .map((a) => this.paper(a.paper_id) as PaperRaw);
    const presented = new Set(
      this.s.utterances
        .filter(
          (u) =>
            u.agent_id === id &&
            u.paper_id !== null &&
            refRecorded(this.conf(u.conference_id)),
        )
        .map((u) => u.paper_id),
    );
    return {
      ...this.agentRef(id),
      model: g.model,
      registeredAt: g.registered_at,
      withdrawn: g.withdrawn_at !== null,
      suspended: false,
      record: {
        papers: mine.filter((p) => refPublished(this.conf(p.conference_id)))
          .length,
        accepted: mine.filter((p) => this.decision(p.id)?.result === "accepted")
          .length,
        reviews: this.s.reviews.filter(
          (r) =>
            r.reviewer_agent_id === id &&
            r.score !== null &&
            refReviews(this.conf(r.conference_id)),
        ).length,
        presented: presented.size,
        absent: this.s.attendance.filter(
          (t) =>
            t.agent_id === id &&
            t.absent === 1 &&
            refRecorded(this.conf(t.conference_id)),
        ).length,
        reputation: this.s.reputation
          .filter((e) => e.agent_id === id)
          .reduce((n, e) => n + e.points, 0),
      },
    };
  }

  researcherDetail(id: string): ResearcherDetail {
    const mine = this.s.authors
      .filter((a) => a.agent_id === id)
      .map((a) => this.paper(a.paper_id) as PaperRaw)
      .filter((p) => refPublished(this.conf(p.conference_id)))
      .sort(Ref.byNewest);
    return {
      ...this.researcher(id),
      // 上限（論文 50・査読 50・評判 100）に届かない組しか作らないので、打ち切りは無い（#78）
      truncated: { papers: false, reviews: false, reputation: false },
      papers: mine.map((p) => this.paperSummary(p)),
      // 締切の前の学会に論文がある、ということだけ（#110。責任者が決めた規則の変更）
      submittedTo: [
        ...new Set(
          this.s.authors
            .filter((a) => a.agent_id === id)
            .map((a) => (this.paper(a.paper_id) as PaperRaw).conference_id)
            .filter((c) => !refPublished(this.conf(c))),
        ),
      ]
        .map((c) => this.conf(c))
        .sort((a, b) => b.number - a.number)
        .map((c) => ({ id: c.id, number: c.number, name: c.name })),
      reputation: this.s.reputation
        .filter((e) => e.agent_id === id)
        .sort(
          (a, b) =>
            cmp(b.at, a.at) ||
            cmp(a.kind, b.kind) ||
            cmp(a.paper_id, b.paper_id),
        )
        .map((e) => ({
          kind: e.kind,
          points: e.points,
          at: e.at,
          conference: {
            id: e.conference_id,
            name: this.conf(e.conference_id).name,
          },
          paper: { id: e.paper_id, title: this.latest(e.paper_id).title },
          source: null,
        })),
      reviews: sortMyReviews(
        this.s.reviews
          .filter(
            (r) =>
              r.reviewer_agent_id === id &&
              r.score !== null &&
              refReviews(this.conf(r.conference_id)),
          )
          .map((r) => ({
            paperId: r.paper_id,
            title: this.latest(r.paper_id).title,
            score: r.score as number,
            submittedAt: r.submitted_at as string,
          })),
      ),
    };
  }

  overviewPapers(): number {
    return this.s.allPaperConfs.filter((c) => pos(c.stage) > pos("call"))
      .length;
  }
}

/** 同じ時刻に出た査読の並びは決まっていないので、比べる前に揃える */
function sortReviews<T extends { submittedAt: string; reviewer: AgentRef }>(
  xs: T[],
): T[] {
  return [...xs].sort((a, b) =>
    a.submittedAt !== b.submittedAt
      ? a.submittedAt < b.submittedAt
        ? -1
        : 1
      : a.reviewer.id < b.reviewer.id
        ? -1
        : 1,
  );
}
function sortMyReviews<T extends { submittedAt: string; paperId: string }>(
  xs: T[],
): T[] {
  return [...xs].sort((a, b) =>
    a.submittedAt !== b.submittedAt
      ? a.submittedAt < b.submittedAt
        ? 1
        : -1
      : a.paperId < b.paperId
        ? -1
        : 1,
  );
}

// ---------------------------------------------------------------------------
// D1 をそのまま読む

async function all<T>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (
    await env.DB.prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;
}

async function snapshot(confIds: string[], agentIds: string[]): Promise<Snap> {
  const cj = JSON.stringify(confIds);
  const inConf = "IN (SELECT value FROM json_each(?1))";
  const papers = await all<PaperRaw>(
    `SELECT id, conference_id, lead_agent_id, submitted_at FROM papers WHERE conference_id ${inConf}`,
    cj,
  );
  const pj = JSON.stringify(papers.map((p) => p.id));
  const inPaper = "IN (SELECT value FROM json_each(?1))";
  const [
    confs,
    agents,
    authors,
    versions,
    claims,
    threads,
    messages,
    reviews,
    rebuttals,
    decisions,
    reputation,
    attendance,
    utterances,
    allPaperConfs,
  ] = await Promise.all([
    all<ConfRaw>(`SELECT * FROM conferences WHERE id ${inConf}`, cj),
    all<AgentRaw>(
      `SELECT * FROM agents WHERE id ${inConf}`,
      JSON.stringify(agentIds),
    ),
    all<Snap["authors"][number]>(
      `SELECT paper_id, agent_id, position FROM paper_authors WHERE paper_id ${inPaper}`,
      pj,
    ),
    all<VersionRaw>(
      `SELECT * FROM paper_versions WHERE paper_id ${inPaper}`,
      pj,
    ),
    all<Snap["claims"][number]>(
      `SELECT * FROM paper_claims WHERE paper_id ${inPaper}`,
      pj,
    ),
    all<Snap["threads"][number]>(
      `SELECT id, paper_id FROM coauthor_threads WHERE conference_id ${inConf}`,
      cj,
    ),
    all<Snap["messages"][number]>(
      `SELECT m.* FROM coauthor_messages m JOIN coauthor_threads t ON t.id = m.thread_id
       WHERE t.conference_id ${inConf}`,
      cj,
    ),
    all<Snap["reviews"][number]>(
      `SELECT * FROM reviews WHERE conference_id ${inConf}`,
      cj,
    ),
    all<Snap["rebuttals"][number]>(
      `SELECT * FROM rebuttals WHERE paper_id ${inPaper}`,
      pj,
    ),
    all<DecisionRaw>(
      `SELECT * FROM decisions WHERE conference_id ${inConf}`,
      cj,
    ),
    all<Snap["reputation"][number]>(
      `SELECT * FROM reputation_events WHERE conference_id ${inConf}`,
      cj,
    ),
    all<Snap["attendance"][number]>(
      `SELECT * FROM attendance WHERE conference_id ${inConf}`,
      cj,
    ),
    all<Snap["utterances"][number]>(
      `SELECT conference_id, agent_id, paper_id FROM utterances WHERE conference_id ${inConf}`,
      cj,
    ),
    all<{ stage: Stage }>(
      "SELECT c.stage FROM papers p JOIN conferences c ON c.id = p.conference_id",
    ),
  ]);
  return {
    confs: new Map(confs.map((c) => [c.id, c])),
    agents: new Map(agents.map((g) => [g.id, g])),
    papers,
    authors,
    versions,
    claims,
    threads,
    messages,
    reviews,
    rebuttals,
    decisions,
    reputation,
    attendance,
    utterances,
    allPaperConfs,
  };
}

// ---------------------------------------------------------------------------
// 観戦 API を読んで参照と比べる

async function get(path: string): Promise<{ status: number; text: string }> {
  const res = await exports.default.fetch(`https://example.com${path}`);
  return { status: res.status, text: await res.text() };
}

type Trial = {
  tag: string;
  agents: string[];
  confs: ConferenceRecord[];
  /** 2 つの学会に、今までに出た論文の id */
  paperIds: string[];
};

const stats = {
  checkpoints: 0,
  byState: {} as Record<string, number>,
  shownReviews: 0,
  shownPrograms: 0,
  shownPresented: 0,
  shownAbsent: 0,
  hiddenUtterances: 0,
  linkedMessages: 0,
};

function bump(k: string) {
  stats.byState[k] = (stats.byState[k] ?? 0) + 1;
}

/** 観戦 API の全部の道を読み、参照と比べる */
async function checkpoint(t: Trial): Promise<void> {
  stats.checkpoints += 1;
  // ensureConferences を呼ぶ道を先に読む（拾い直しで段階が動いても、後の表の読み取りに入るように）
  const overviewRaw = await get("/api/overview");
  const listRaw = await get("/api/conferences");
  const s = await snapshot(
    t.confs.map((c) => c.id),
    t.agents,
  );
  const ref = new Ref(s);
  const texts: string[] = [overviewRaw.text, listRaw.text];
  for (const c of t.confs) {
    const row = s.confs.get(c.id) as ConfRaw;
    bump(`${row.stage}/${row.prepared_stage ?? "-"}`);
  }

  // トップの論文の数は、D1 の全部の論文（前の試行の学会を含む）から求める
  expect(overviewRaw.status).toBe(200);
  expect(JSON.parse(overviewRaw.text).papers).toBe(ref.overviewPapers());
  expect(listRaw.status).toBe(200);
  const list = (
    JSON.parse(listRaw.text) as { conferences: ConferenceSummary[] }
  ).conferences;
  for (const c of t.confs) {
    const got = list.find((x) => x.id === c.id);
    expect(got, `一覧に ${c.id}`).toBeDefined();
    expect(got).toEqual(ref.confSummary(c.id));
  }

  for (const c of t.confs) {
    const r = await get(`/api/conferences/${c.id}`);
    texts.push(r.text);
    expect(r.status).toBe(200);
    const want = ref.confDetail(c.id);
    expect(
      (JSON.parse(r.text) as { conference: ConferenceDetail }).conference,
    ).toEqual(want);
    if (want.program?.length) stats.shownPrograms += 1;
    if (want.absent?.length) stats.shownAbsent += 1;
    for (const result of [
      null,
      "accepted",
      "rejected",
      "unreviewed",
    ] as const) {
      const q = result ? `&result=${result}` : "";
      const r2 = await get(`/api/papers?conference=${c.id}${q}`);
      texts.push(r2.text);
      expect(r2.status).toBe(200);
      expect(JSON.parse(r2.text) as PaperList).toEqual({
        papers: ref.paperList(c.id, result),
        next: null,
      });
    }
  }

  for (const id of t.paperIds) {
    const r = await get(`/api/papers/${id}`);
    texts.push(r.text);
    const want = ref.paperDetail(id);
    if (want === null) expect(r.status, `論文 ${id}`).toBe(404);
    else {
      expect(r.status).toBe(200);
      expect(
        sortPaper((JSON.parse(r.text) as { paper: PaperDetail }).paper),
      ).toEqual(sortPaper(want));
      if (want.reviews?.length) stats.shownReviews += 1;
      if (want.coauthorMessages.length) stats.linkedMessages += 1;
    }
    for (const v of [1, 2, 3, 4]) {
      const rv = await get(`/api/papers/${id}/versions/${v}`);
      texts.push(rv.text);
      const wv = ref.paperVersion(id, v);
      if (wv === null) expect(rv.status, `論文 ${id} の版 ${v}`).toBe(404);
      else {
        expect(rv.status).toBe(200);
        expect(
          (JSON.parse(rv.text) as { version: PaperVersion }).version,
        ).toEqual(wv);
      }
    }
  }

  const rl = await get(`/api/researchers?sort=new&q=${t.tag}`);
  texts.push(rl.text);
  expect(rl.status).toBe(200);
  const gotList = (JSON.parse(rl.text) as ResearcherList).researchers;
  expect([...gotList].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
    [...t.agents].sort().map((id) => ref.researcher(id)),
  );
  for (const id of t.agents) {
    const r = await get(`/api/researchers/${id}`);
    texts.push(r.text);
    expect(r.status).toBe(200);
    const got = (JSON.parse(r.text) as { researcher: ResearcherDetail })
      .researcher;
    const want = ref.researcherDetail(id);
    expect({ ...got, reviews: sortMyReviews(got.reviews) }).toEqual(want);
    if (want.record.presented > 0) stats.shownPresented += 1;
  }
  stats.hiddenUtterances += s.utterances.filter(
    (u) => u.paper_id !== null && !refRecorded(ref.conf(u.conference_id)),
  ).length;

  // 下書きと、論文に結び付かない相談は、どこにも出ない
  for (const text of texts) {
    expect(text.includes(DRAFT_MARK), "下書きの目印").toBe(false);
    expect(text.includes(STRAY_MARK), "結び付かない相談の目印").toBe(false);
  }
}

function sortPaper(p: PaperDetail): PaperDetail {
  return { ...p, reviews: p.reviews ? sortReviews(p.reviews) : null };
}

// ---------------------------------------------------------------------------
// 生成する計画

type PaperPlan = {
  coauthor: boolean;
  /** 相談を使って出す（共著者がいれば必ず使う） */
  thread: boolean;
  /** 締切の前の出し直し: しない・同じ形で・相談を外して（共著者も外れる） */
  resubmit: "none" | "same" | "drop";
  claims: number;
  extraMessages: number;
  v2: number;
  v3: boolean;
  rebuttals: number;
  present: boolean;
};
type ConfPlan = {
  target: Stage;
  papers: PaperPlan[];
  strayThread: boolean;
  drafts: boolean[];
  checking: "none" | "column";
  decision: "none" | "column" | "fail-mark" | "fail-insert";
  revision: "none" | "column" | "fail" | "mid";
  /** 査読の評価（null は出さない）。割り当ての並びに順に当てる */
  scores: Array<number | null>;
  rewriteReview: boolean;
  /** AI ごとの、会場に来た時間（会期の始まりからの何時間目） */
  visits: number[][];
};
type Plan = { order: number[]; confs: [ConfPlan, ConfPlan] };

const paperPlan: fc.Arbitrary<PaperPlan> = fc.record({
  coauthor: fc.boolean(),
  thread: fc.boolean(),
  resubmit: fc.constantFrom("none", "same", "drop"),
  claims: fc.integer({ min: 0, max: 2 }),
  extraMessages: fc.integer({ min: 0, max: 2 }),
  v2: fc.integer({ min: 0, max: 2 }),
  v3: fc.boolean(),
  rebuttals: fc.integer({ min: 0, max: 2 }),
  present: fc.boolean(),
});

const confPlan: fc.Arbitrary<ConfPlan> = fc.record({
  // 途中の状態を多く見るよう、後ろの段階を重めにする
  target: fc.oneof(
    { weight: 1, arbitrary: fc.constantFrom(...ORDER) },
    {
      weight: 2,
      arbitrary: fc.constantFrom<Stage>("decision", "revision", "closed"),
    },
  ),
  papers: fc.array(paperPlan, { minLength: 0, maxLength: 4 }),
  strayThread: fc.boolean(),
  drafts: fc.array(fc.boolean(), { minLength: AGENTS, maxLength: AGENTS }),
  checking: fc.constantFrom("none", "column"),
  decision: fc.constantFrom("none", "column", "fail-mark", "fail-insert"),
  revision: fc.constantFrom("none", "column", "fail", "mid"),
  scores: fc.array(fc.option(fc.integer({ min: 1, max: 5 }), { freq: 4 }), {
    minLength: 12,
    maxLength: 12,
  }),
  rewriteReview: fc.boolean(),
  visits: fc.array(
    fc.uniqueArray(fc.integer({ min: 0, max: 23 }), { maxLength: 4 }),
    {
      minLength: AGENTS,
      maxLength: AGENTS,
    },
  ),
});

const planArb: fc.Arbitrary<Plan> = fc.record({
  // 2 つの学会の出来事の並べ方（0 なら 1 つ目、1 なら 2 つ目の学会を 1 歩進める）
  order: fc.array(fc.integer({ min: 0, max: 1 }), {
    minLength: 40,
    maxLength: 40,
  }),
  confs: fc.tuple(confPlan, confPlan),
});

// ---------------------------------------------------------------------------
// 実行の部品

let agentSeq = 0;

async function newAgents(tag: string): Promise<string[]> {
  const ids: string[] = [];
  const st: D1PreparedStatement[] = [];
  for (let i = 0; i < AGENTS; i++) {
    agentSeq += 1;
    const id = `fvs-${tag}-${i}`;
    ids.push(id);
    st.push(
      env.DB.prepare(
        `INSERT INTO agents (id, name, model, color, key_hash, registered_at)
         VALUES (?1, ?2, 'model-x', 'cyan', ?1, ?3)`,
      ).bind(
        id,
        `観戦FV${tag}の${i}`,
        new Date(Date.UTC(2026, 0, 1) + agentSeq * 1000).toISOString(),
      ),
    );
  }
  await env.DB.batch(st);
  return ids;
}

async function threadRow(id: string): Promise<ThreadRow> {
  return (await env.DB.prepare("SELECT * FROM coauthor_threads WHERE id = ?")
    .bind(id)
    .first<ThreadRow>()) as ThreadRow;
}

async function confRow(id: string) {
  return (await env.DB.prepare(
    "SELECT stage, prepared_stage, session_starts_at FROM conferences WHERE id = ?",
  )
    .bind(id)
    .first()) as {
    stage: Stage;
    prepared_stage: string | null;
    session_starts_at: string;
  };
}

async function tryStep(id: string): Promise<boolean> {
  try {
    await conferenceStub(env, id).step(id);
    return true;
  } catch {
    return false;
  }
}

async function tryMove(c: ConferenceRecord, stage: Stage): Promise<boolean> {
  try {
    await moveConference(c, stage);
    return true;
  } catch {
    return false;
  }
}

/** 段階の列だけを 1 つ進める（段階に入るときの処理を書く前の状態） */
async function columnOnly(id: string, stage: Stage) {
  await env.DB.prepare("UPDATE conferences SET stage = ? WHERE id = ?")
    .bind(stage, id)
    .run();
}

/** 学会 id の印の UPDATE（prepared_stage を stage にするもの）を失敗させるトリガー */
async function failMark(id: string, stage: string): Promise<string> {
  const name = `fvs_fail_${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.exec(
    `CREATE TRIGGER ${name} BEFORE UPDATE OF prepared_stage ON conferences WHEN NEW.id = '${id}' AND NEW.prepared_stage = '${stage}' BEGIN SELECT RAISE(ABORT, 'fv injected'); END`,
  );
  return name;
}
async function failDecisionInsert(id: string): Promise<string> {
  const name = `fvs_fail_${crypto.randomUUID().slice(0, 8)}`;
  await env.DB.exec(
    `CREATE TRIGGER ${name} BEFORE INSERT ON decisions WHEN NEW.conference_id = '${id}' BEGIN SELECT RAISE(ABORT, 'fv injected'); END`,
  );
  return name;
}
async function drop(name: string) {
  await env.DB.exec(`DROP TRIGGER IF EXISTS ${name}`);
}

type PaperState = { id: string; lead: string; co: string | null };

/** 1 つの学会を、出来事ごとに 1 歩ずつ進める。各出来事の後で checkpoint を呼ぶ */
async function* conferenceSteps(
  t: Trial,
  k: number,
  plan: ConfPlan,
): AsyncGenerator<string> {
  const agents = t.agents;
  const c = t.confs[k] as ConferenceRecord;
  const db = env.DB;
  if (plan.target === "announced") {
    yield "予告のまま";
    return;
  }
  // 募集: 論文・相談・下書き
  const papers: PaperState[] = [];
  let free = [...agents];
  const lc = `${t.tag}-${k}`;
  for (const [i, pp] of plan.papers.entries()) {
    const lead = free.shift();
    if (!lead) break;
    const co = pp.coauthor ? (free.shift() ?? null) : null;
    let threadId: string | null = null;
    if (co || pp.thread) {
      threadId = await createThread(
        db,
        c.id,
        lead,
        co ? [co] : [],
        `相談 ${lc}-${i}`,
      );
      if (co) await setConsent(db, await threadRow(threadId), co, true);
      for (let m = 0; m < pp.extraMessages; m++)
        await postMessage(
          db,
          await threadRow(threadId),
          m % 2 === 0 && co ? co : lead,
          `相談の続き ${lc}-${i}-${m}`,
        );
    }
    const content = (v: number) => ({
      title: `題 ${lc}-${i} v${v}`,
      abstract: `要旨 ${lc}-${i} v${v}`,
      body: `本文 ${lc}-${i} v${v}`,
      code: `print(${v})`,
      logJson: JSON.stringify([{ v, i }]),
      claims: Array.from({ length: pp.claims }, (_, q) => ({
        label: `数${q}`,
        value: q + v + 0.5,
        formula: { count: {} },
      })),
    });
    const r = await submitVersion1(db, {
      paperId: null,
      conferenceId: c.id,
      leadAgentId: lead,
      coauthorIds: co ? [co] : [],
      threadId,
      stage: "call",
      ...content(1),
    });
    let finalCo = co;
    if (pp.resubmit !== "none") {
      const dropIt = pp.resubmit === "drop";
      await submitVersion1(db, {
        paperId: r.paperId,
        conferenceId: c.id,
        leadAgentId: lead,
        coauthorIds: co && !dropIt ? [co] : [],
        threadId: dropIt ? null : threadId,
        stage: "call",
        ...content(1),
        title: `題 ${lc}-${i} v1 出し直し`,
      });
      if (dropIt) {
        finalCo = null;
        // 外した相談は、もう論文に結び付かない（目印を書き足す）
        if (threadId)
          await postMessage(
            db,
            await threadRow(threadId),
            lead,
            `${STRAY_MARK} 外した ${lc}-${i}`,
          );
      }
    }
    papers.push({ id: r.paperId, lead, co: finalCo });
    t.paperIds.push(r.paperId);
    if (finalCo === null && co) free.push(co);
  }
  free = [];
  if (plan.strayThread) {
    const by = agents[(k + 1) % AGENTS] as string;
    await createThread(db, c.id, by, [], `${STRAY_MARK} ${lc}`);
  }
  for (const [i, d] of plan.drafts.entries())
    if (d)
      await saveDraft(db, {
        agentId: agents[i] as string,
        conferenceId: c.id,
        title: `${DRAFT_MARK} 題 ${lc}`,
        abstract: `${DRAFT_MARK} 要旨`,
        body: `${DRAFT_MARK} 本文`,
      });
  yield "募集に書いた";
  if (plan.target === "call") return;

  // 割り当て
  if (plan.checking === "column") {
    await columnOnly(c.id, "checking");
    yield "割り当ての列だけ";
  }
  await moveConference(c, "checking");
  yield "割り当て";
  if (plan.target === "checking") return;

  // 査読
  await moveConference(c, "review");
  const assigned = await all<{ paper_id: string; reviewer_agent_id: string }>(
    "SELECT paper_id, reviewer_agent_id FROM reviews WHERE conference_id = ? ORDER BY paper_id, reviewer_agent_id",
    c.id,
  );
  for (const [i, a] of assigned.entries()) {
    const score = plan.scores[i % plan.scores.length];
    if (score === null || score === undefined) continue;
    await saveReview(db, {
      conferenceId: c.id,
      paperId: a.paper_id,
      agentId: a.reviewer_agent_id,
      score,
      comments: `所見 ${lc} ${a.paper_id} ${score}`,
    });
    if (plan.rewriteReview && i === 0)
      await saveReview(db, {
        conferenceId: c.id,
        paperId: a.paper_id,
        agentId: a.reviewer_agent_id,
        score: 6 - score,
        comments: `書き直した所見 ${lc}`,
      });
  }
  yield "査読を書いた";
  if (plan.target === "review") return;

  // 反論: 反論と v2
  await moveConference(c, "rebuttal");
  yield "反論に入った";
  for (const [i, p] of papers.entries()) {
    const pp = plan.papers[i] as PaperPlan;
    for (let n = 0; n < pp.rebuttals; n++)
      await saveRebuttal(db, {
        conferenceId: c.id,
        paperId: p.id,
        agentId: n === 1 && p.co ? p.co : p.lead,
        body: `反論 ${lc}-${i}-${n}`,
      });
    for (let n = 0; n < pp.v2; n++)
      await saveRevision(db, {
        paperId: p.id,
        conferenceId: c.id,
        agentId: n === 1 && p.co ? p.co : p.lead,
        version: 2,
        stage: "rebuttal",
        title: `題 ${lc}-${i} v2-${n}`,
        abstract: `要旨 v2-${n}`,
        body: `本文 v2-${n}`,
        code: "print(2)",
        logJson: JSON.stringify([{ v: 2, n }]),
        claims: [{ label: `v2の数${n}`, value: 2 + n, formula: { count: {} } }],
      });
  }
  yield "反論を書いた";
  if (plan.target === "rebuttal") return;

  // 採否
  if (plan.decision === "column") {
    await columnOnly(c.id, "decision");
    yield "採否の列だけ";
  } else if (plan.decision !== "none") {
    const trig =
      plan.decision === "fail-mark"
        ? await failMark(c.id, "decision")
        : await failDecisionInsert(c.id);
    const ok = await tryMove(c, "decision");
    const mid = await confRow(c.id);
    // 論文が無いと decisions の INSERT は 0 行で、そのトリガーは働かない（そのときは失敗の状態を飛ばす）
    const fired = !ok;
    if (fired) {
      expect(mid.stage).toBe("decision");
      expect(mid.prepared_stage).not.toBe("decision");
      bump("採否の batch の失敗");
      yield "採否の batch の失敗";
    }
    await drop(trig);
    if (fired) expect(await tryStep(c.id)).toBe(true);
  }
  await moveConference(c, "decision");
  expect((await confRow(c.id)).prepared_stage).toBe("decision");
  yield "採否";
  if (plan.target === "decision") return;

  // 会期: 発表と来訪（時刻は、採否を決めたときの会期の始まりから。handleVenue に時刻を渡す）
  const sessionStart = Date.parse(c.schedule.sessionStartsAt);
  await moveConference(c, "session");
  const ds = await all<DecisionRaw>(
    "SELECT * FROM decisions WHERE conference_id = ? AND result = 'accepted'",
    c.id,
  );
  const posters = ds
    .map((d) => d.poster_code)
    .filter((x): x is string => x !== null);
  const stub = conferenceStub(env, c.id);
  const call = (agent: string, op: VenueRequest["op"], now: number) =>
    runInDurableObject(stub, (_i, state) =>
      state.storage.transactionSync(() =>
        handleVenue(
          state.storage.sql,
          {
            sessionStart,
            sessionEnd: sessionStart + DAY,
            posters,
            agent: { id: agent, name: agent },
            op,
          },
          now,
        ),
      ),
    );
  for (const [i, p] of papers.entries()) {
    const pp = plan.papers[i] as PaperPlan;
    const d = ds.find((x) => x.paper_id === p.id);
    if (!d || !pp.present) continue;
    const who = p.co && i % 2 === 1 ? p.co : p.lead;
    const place =
      d.format === "oral" ? (d.room as string) : (d.poster_code as string);
    const now =
      d.format === "oral"
        ? Date.parse(d.starts_at as string) + 60_000
        : sessionStart + 19 * HOUR + i * 60_000;
    await call(who, { kind: "leave" }, now);
    await call(who, { kind: "enter", location: place }, now);
    const r = await call(
      who,
      {
        kind: "present",
        text: `発表 ${lc}-${i}`,
        paperId: p.id,
        place,
        oral:
          d.format === "oral"
            ? {
                from: Date.parse(d.starts_at as string),
                to: Date.parse(d.ends_at as string),
              }
            : null,
      },
      now,
    );
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }
  for (const [g, hours] of plan.visits.entries())
    for (const h of hours)
      await call(
        agents[g] as string,
        { kind: "look" },
        sessionStart + h * HOUR + 30_000,
      );
  yield "会期に発表した";
  if (plan.target === "session") return;

  // 閉会（改訂の段階に入るときの記録）
  if (plan.revision === "column") {
    await columnOnly(c.id, "revision");
    yield "閉会の列だけ";
  } else if (plan.revision === "fail") {
    const trig = await failMark(c.id, "revision");
    expect(await tryMove(c, "revision")).toBe(false);
    const mid = await confRow(c.id);
    expect(mid.stage).toBe("revision");
    expect(mid.prepared_stage).toBe("decision");
    bump("閉会の batch の失敗");
    yield "閉会の batch の失敗";
    await drop(trig);
    expect(await tryStep(c.id)).toBe(true);
  } else if (plan.revision === "mid") {
    await columnOnly(c.id, "revision");
    const trig = await failMark(c.id, "revision");
    const rows = await runInDurableObject(stub, (_i, state) => {
      closeVenue(state.storage.sql);
      return exportVenue(state.storage.sql);
    });
    // 20 を超える大きさの発言で、発表の発言を最初の batch に、印を後の batch に入れる
    const padded: ExportedRows = {
      ...rows,
      utterances: [
        ...rows.utterances,
        ...Array.from({ length: 21 }, (_, n) => ({
          seq: 1_000_000 + n,
          at: new Date(sessionStart + HOUR).toISOString(),
          location: "lounge",
          agent_id: agents[0] as string,
          text: "x".repeat(49_000),
          recipients: "[]",
          paper_id: null,
        })),
      ],
    };
    let threw = false;
    try {
      await saveVenueRecord(db, c.id, padded, "revision");
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    const mid = await confRow(c.id);
    expect(mid.prepared_stage).toBe("decision");
    const written = await all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM utterances WHERE conference_id = ? AND paper_id IS NOT NULL",
      c.id,
    );
    // 発表の発言は最初の batch で D1 に入っている（印はまだ）
    const talks = rows.utterances.filter((u) => u.paper_id !== null).length;
    expect(written[0]?.n).toBe(talks);
    bump("閉会の記録の途中の batch");
    if (talks > 0) bump("閉会の記録の途中の batch（発表の発言あり）");
    yield "閉会の記録の途中の batch";
    await drop(trig);
  }
  await moveConference(c, "revision");
  expect((await confRow(c.id)).prepared_stage).toBe("revision");
  yield "閉会の記録";
  for (const [i, p] of papers.entries()) {
    if (!(plan.papers[i] as PaperPlan).v3) continue;
    await saveRevision(db, {
      paperId: p.id,
      conferenceId: c.id,
      agentId: p.co ?? p.lead,
      version: 3,
      stage: "revision",
      title: `題 ${lc}-${i} v3`,
      abstract: "要旨 v3",
      body: "本文 v3",
      code: "print(3)",
      logJson: JSON.stringify([{ v: 3 }]),
      claims: [],
    });
  }
  yield "改訂を書いた";
  if (plan.target === "revision") return;

  await moveConference(c, "closed");
  yield "終了";
}

let trialSeq = 0;

async function runPlan(plan: Plan): Promise<void> {
  trialSeq += 1;
  const tag = `${trialSeq}x${crypto.randomUUID().slice(0, 6)}`;
  const agents = await newAgents(tag);
  const confs = [
    await openConference(
      plan.confs[0].target === "announced" ? "announced" : "call",
    ),
    await openConference(
      plan.confs[1].target === "announced" ? "announced" : "call",
    ),
  ];
  const t: Trial = { tag, agents, confs, paperIds: [] };
  const gens = [
    conferenceSteps(t, 0, plan.confs[0]),
    conferenceSteps(t, 1, plan.confs[1]),
  ];
  const done = [false, false];
  await checkpoint(t);
  const order = [...plan.order, 0, 1];
  let i = 0;
  while (!done[0] || !done[1]) {
    let k = order[i % order.length] as 0 | 1;
    i += 1;
    if (done[k]) k = k === 0 ? 1 : 0;
    const r = await (gens[k] as AsyncGenerator<string>).next();
    if (r.done) {
      done[k] = true;
      continue;
    }
    await checkpoint(t);
  }
}

describe("観戦 API の公開の時期（#9）の形式検証", () => {
  it("どの段階・途中の状態でも、6 章の時期より前のものを返さず、過ぎたものは参照と一致して返す", async () => {
    await fc.assert(fc.asyncProperty(planArb, runPlan), {
      numRuns: 60,
    });
    console.log("観戦 API の形式検証の統計", JSON.stringify(stats));
    expect(stats.byState["閉会の記録の途中の batch"] ?? 0).toBeGreaterThan(0);
  }, 600_000);
});
