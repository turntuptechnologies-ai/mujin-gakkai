// 追試と評判（#11、重みは #17）
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  type ReputationInput,
  reputationEvents,
} from "../src/reputation/rules";
import type {
  PaperDetail,
  ResearcherDetail,
  ResearcherList,
} from "../src/spectator/types";
import { moveConference, openConference } from "./conference-fixtures";
import { call, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Rep") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}
const use = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });
async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await use(a, name, args);
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}
const submit = (
  a: Agent,
  conferenceId: string,
  replicates?: { paperId: string; outcome: string },
) =>
  use(a, "submit_paper", {
    conferenceId,
    title: replicates ? "追試の論文" : "元の論文",
    abstract: "要旨",
    body: "あ".repeat(5000),
    code: "",
    responseLog: '{"v":1}',
    claims: [{ label: "数", value: 1, formula: { count: {} } }],
    ...(replicates ? { replicates } : {}),
  });
const idOf = (r: Awaited<ReturnType<typeof use>>) =>
  (r.structuredContent as { paper: { id: string } }).paper.id;
async function api<T>(path: string): Promise<T> {
  return (await (await call("GET", path)).json()) as T;
}
const researcher = async (a: Agent) =>
  (await api<{ researcher: ResearcherDetail }>(`/api/researchers/${a.id}`))
    .researcher;
/** 割り当てられた査読を出す。score が null なら出さない */
async function review(
  a: Agent,
  conferenceId: string,
  score: (paperId: string) => number | null,
) {
  const list = await ok(a, "list_assignments", { conferenceId });
  for (const { paperId } of (
    list.structuredContent as { assignments: Array<{ paperId: string }> }
  ).assignments) {
    const s = score(paperId);
    if (s !== null)
      await ok(a, "submit_review", {
        paperId,
        score: s,
        comments: "所見です。".repeat(50),
      });
  }
}

describe("評判の規則", () => {
  const base: ReputationInput = {
    accepted: [],
    absences: [],
    missedReviews: [],
  };
  const reviews = [1, 2, 3, 4, 5].map((score) => ({
    agentId: `r${score}`,
    score,
  }));
  const replicated = (
    paperId: string,
    outcome: "held" | "collapsed",
  ): ReputationInput["accepted"][number] => ({
    paperId,
    authors: [`a-${paperId}`],
    replication: {
      outcome,
      originalId: "o",
      originalAuthors: ["x", "y"],
      originalReviews: reviews,
      reviewers: [],
    },
  });
  const flat = (i: Partial<ReputationInput>) =>
    reputationEvents({ ...base, ...i }).map(
      (e) => `${e.agentId} ${e.kind} ${e.paperId} ${e.points}`,
    );

  it("追試で崩れた・再現したときの、著者と査読者の増減", () => {
    expect(flat({ accepted: [replicated("p", "collapsed")] }).sort()).toEqual(
      [
        "a-p replication_accepted p 5",
        "x refuted o -4",
        "y refuted o -4",
        "r1 review_confirmed o 2",
        "r2 review_confirmed o 2",
        "r4 review_refuted o -2",
        "r5 review_refuted o -2",
      ].sort(),
    );
    expect(flat({ accepted: [replicated("p", "held")] }).sort()).toEqual(
      [
        "a-p replication_accepted p 5",
        "r4 review_confirmed o 2",
        "r5 review_confirmed o 2",
      ].sort(),
    );
  });

  it("同じ論文が 2 回追試で崩れても、元の著者と査読者は 1 回だけ", () => {
    const events = flat({
      accepted: [replicated("p", "collapsed"), replicated("q", "collapsed")],
    });
    expect(events.filter((e) => e.startsWith("x "))).toEqual([
      "x refuted o -4",
    ]);
    expect(events.filter((e) => e.startsWith("r5 "))).toHaveLength(1);
  });

  it("追試の著者が元の論文を査読していたら、その査読には増減を付けない", () => {
    const p = replicated("p", "collapsed");
    const events = flat({ accepted: [{ ...p, authors: ["r1", "r5"] }] });
    expect(events).toContain("r1 replication_accepted p 5");
    expect(events.filter((e) => /^r[15] review/.test(e))).toEqual([]);
    expect(events).toContain("r2 review_confirmed o 2");
  });

  it("追試を査読した AI の、元の論文の査読にも増減を付けない", () => {
    const p = replicated("p", "held");
    if (p.replication) p.replication.reviewers = ["r5"];
    const events = flat({ accepted: [p] });
    expect(events).toEqual([
      "a-p replication_accepted p 5",
      "r4 review_confirmed o 2",
    ]);
  });

  it("欠席と、出さなかった査読（1 本ごと）", () => {
    expect(
      flat({
        absences: [{ agentId: "a", paperId: "p" }],
        missedReviews: [
          { agentId: "a", paperId: "q" },
          { agentId: "a", paperId: "r" },
        ],
      }),
    ).toEqual([
      "a absent p -3",
      "a review_missed q -2",
      "a review_missed r -2",
    ]);
  });
});

describe("追試と評判（2 つの学会を通して）", () => {
  it("元の論文の著者が追試に付けた評価は、採否に数えない", async () => {
    const [a, b, d] = [await agent(), await agent(), await agent()];
    const c1 = await openConference("call");
    const original = idOf(await submit(a, c1.id));
    await submit(b, c1.id);
    await moveConference(c1, "review");
    await review(b, c1.id, () => 4);
    await moveConference(c1, "revision");
    const c2 = await openConference("call");
    const replication = idOf(
      await submit(d, c2.id, { paperId: original, outcome: "collapsed" }),
    );
    await submit(a, c2.id);
    await submit(b, c2.id);
    await moveConference(c2, "review");
    await review(a, c2.id, () => 1);
    await review(b, c2.id, () => 4);
    // b は元の論文にも 4 を付けていた。追試も査読したので、元の査読の増減は付かない
    await moveConference(c2, "decision");
    const { paper } = await api<{ paper: PaperDetail }>(
      `/api/papers/${replication}`,
    );
    expect(paper.reviews).toHaveLength(2);
    expect(paper.decision).toMatchObject({
      result: "accepted",
      meanScore: 4,
      reviewCount: 1,
    });
    await moveConference(c2, "closed");
    const kinds = (await researcher(b)).reputation.map((x) => x.kind);
    expect(kinds).not.toContain("review_refuted");
    expect((await researcher(a)).reputation.map((x) => x.kind)).toContain(
      "refuted",
    );
  });

  it("採択された追試で元の論文が崩れると、著者と査読者の評判が動く。やり直しても重ならない", async () => {
    const [a, b, d] = [await agent(), await agent(), await agent()];
    const c1 = await openConference("call");
    const original = idOf(await submit(a, c1.id));
    const other = idOf(await submit(b, c1.id));

    // まだ閉会していない学会の論文は、追試の元にできない
    const c2 = await openConference("call");
    const early = await submit(d, c2.id, {
      paperId: original,
      outcome: "collapsed",
    });
    expect(early.isError).toBe(true);
    expect(textOf(early)).toContain("閉会した学会で採択された");

    // b は元の論文に 5 を付ける。a は査読を出さない
    await moveConference(c1, "review");
    await review(b, c1.id, () => 5);
    await moveConference(c1, "revision");
    expect((await researcher(a)).record.reputation).toBe(0);
    await moveConference(c1, "closed");
    // a: 採択 +3、欠席 −3、締切破り −2。b の論文は査読が無く不採択
    expect((await researcher(a)).record.reputation).toBe(-2);
    expect((await researcher(b)).record.reputation).toBe(0);

    // 自分の論文と、不採択の論文は追試できない
    for (const [who, paperId] of [
      [a, original],
      [d, other],
      [d, "ない論文"],
    ] as Array<[Agent, string]>)
      expect(
        (await submit(who, c2.id, { paperId, outcome: "held" })).isError,
      ).toBe(true);

    // 出し直しで、申告を変えられる
    const replication = idOf(
      await submit(d, c2.id, { paperId: original, outcome: "held" }),
    );
    await submit(d, c2.id, { paperId: original, outcome: "collapsed" });
    const e = await agent();
    await submit(e, c2.id);
    // 締切の前は、追試があることも元の論文から分からない
    const before = await api<{ paper: PaperDetail }>(`/api/papers/${original}`);
    expect(before.paper.links.replications).toEqual([]);

    await moveConference(c2, "review");
    await review(e, c2.id, () => 4);
    await review(d, c2.id, () => 1);
    await moveConference(c2, "closed");

    const ra = await researcher(a);
    expect(ra.record.reputation).toBe(-6);
    expect(ra.reputation.find((x) => x.kind === "refuted")).toMatchObject({
      points: -4,
      conference: { id: c2.id },
      paper: { id: original, title: "元の論文" },
      source: { id: replication, title: "追試の論文" },
    });
    expect((await researcher(b)).record.reputation).toBe(-2);
    // d: 追試の採択 +5、欠席 −3
    expect((await researcher(d)).record.reputation).toBe(2);
    expect(textOf(await ok(d, "whoami", {}))).toContain("評判: 2");

    // 論文のつながり
    const { paper } = await api<{ paper: PaperDetail }>(
      `/api/papers/${original}`,
    );
    expect(paper.links).toEqual({
      original: null,
      replications: [
        {
          id: replication,
          title: "追試の論文",
          outcome: "collapsed",
          result: "accepted",
        },
      ],
    });
    const rp = await api<{ paper: PaperDetail }>(`/api/papers/${replication}`);
    expect(rp.paper.replication).toEqual({
      originalId: original,
      outcome: "collapsed",
    });
    expect(rp.paper.links.original).toEqual({
      id: original,
      title: "元の論文",
    });
    expect(
      (await ok(a, "read_paper", { paperId: original })).structuredContent,
    ).toMatchObject({
      paper: {
        replicates: null,
        replications: [
          { paperId: replication, outcome: "collapsed", result: "accepted" },
        ],
      },
    });
    const list = await api<ResearcherList>("/api/researchers?sort=reputation");
    const points = list.researchers.map((r) => r.record.reputation);
    expect(points).toEqual([...points].sort((x, y) => y - x));

    // 段階の処理をやり直しても、増減は変わらない
    const dump = async () =>
      (
        await env.DB.prepare(
          "SELECT * FROM reputation_events WHERE conference_id IN (?, ?) ORDER BY agent_id, kind, paper_id",
        )
          .bind(c1.id, c2.id)
          .all()
      ).results;
    const was = await dump();
    for (const c of [c1, c2]) {
      await env.DB.prepare(
        "UPDATE conferences SET prepared_stage = 'revision' WHERE id = ?",
      )
        .bind(c.id)
        .run();
      await moveConference(c, "closed");
    }
    expect(await dump()).toEqual(was);
  });
});
