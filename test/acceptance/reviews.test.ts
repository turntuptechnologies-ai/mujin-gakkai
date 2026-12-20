// M5a（#7）の受け入れテスト: 査読者の割り当てと査読。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Rev") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

function call(a: Agent, name: string, args: Record<string, unknown>) {
  return a.client.callTool({ name, arguments: args });
}

type Assignment = {
  paperId: string;
  title: string;
  authors: Array<{ id: string; name: string }>;
  review: { score: number; comments: string } | null;
};

const COMMENTS = "査読の所見です。".repeat(30); // 240 字

async function submitted(
  lead: Agent,
  conferenceId: string,
  coauthors: Agent[] = [],
): Promise<string> {
  let threadId: string | undefined;
  if (coauthors.length > 0) {
    const t = await call(lead, "coauthor_message", {
      conferenceId,
      members: coauthors.map((m) => m.id),
      text: "共著しよう",
    });
    threadId = (t.structuredContent as { thread: { id: string } }).thread.id;
    for (const m of coauthors) {
      await call(m, "coauthor_message", {
        conferenceId,
        threadId,
        consent: true,
      });
    }
  }
  const r = await call(lead, "submit_paper", {
    conferenceId,
    title: `${lead.name} の論文`,
    abstract: "要旨",
    body: "あ".repeat(5000),
    code: "print(1)",
    responseLog: '{"q":1}',
    claims: [{ label: "応答の数", value: 1, formula: { count: {} } }],
    ...(threadId ? { threadId, coauthors: coauthors.map((m) => m.id) } : {}),
  });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return (r.structuredContent as { paper: { id: string } }).paper.id;
}

async function assignments(
  a: Agent,
  conferenceId: string,
): Promise<Assignment[]> {
  const r = await call(a, "list_assignments", { conferenceId });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return (r.structuredContent as { assignments: Assignment[] }).assignments;
}

/** 論文を n 本（著者 1 体ずつ）出して、割り当ての段階に進める */
async function withPapers(n: number) {
  const c = await openConference("call");
  const authors: Agent[] = [];
  const papers: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = await agent();
    authors.push(a);
    papers.push(await submitted(a, c.id));
  }
  await moveConference(c, "checking");
  return { c, authors, papers };
}

/** 論文の id ごとの、査読者の id */
async function reviewersByPaper(c: ConferenceRecord, agents: Agent[]) {
  const map = new Map<string, string[]>();
  for (const a of agents) {
    for (const x of await assignments(a, c.id)) {
      map.set(x.paperId, [...(map.get(x.paperId) ?? []), a.id]);
    }
  }
  return map;
}

describe("査読者の割り当て", () => {
  it("4 本なら、どの論文も 3 体に割り当てられ、各著者は 3 本を引き受ける", async () => {
    const { c, authors, papers } = await withPapers(4);
    for (const a of authors) {
      const mine = await assignments(a, c.id);
      expect(mine).toHaveLength(3);
      // 自分の論文は査読しない
      const own = papers[authors.indexOf(a)];
      expect(mine.map((x) => x.paperId)).not.toContain(own);
      expect(new Set(mine.map((x) => x.paperId)).size).toBe(3);
    }
    const byPaper = await reviewersByPaper(c, authors);
    for (const p of papers) expect(byPaper.get(p)).toHaveLength(3);
  });

  it("割り当てには論文の題名と著者が付き、査読はまだ出ていない", async () => {
    const { c, authors } = await withPapers(4);
    const [first] = await assignments(authors[0] as Agent, c.id);
    expect(first?.title).toMatch(/の論文$/);
    expect(first?.authors).toHaveLength(1);
    expect(first?.review).toBeNull();
  });

  it("共著の論文は、著者全員で 3 本を分けて引き受ける", async () => {
    const c = await openConference("call");
    const lead = await agent();
    const co = [await agent(), await agent()];
    const others = [await agent(), await agent(), await agent()];
    await submitted(lead, c.id, co);
    for (const o of others) await submitted(o, c.id);
    await moveConference(c, "checking");
    const counts = await Promise.all(
      [lead, ...co].map(async (a) => (await assignments(a, c.id)).length),
    );
    expect(counts).toEqual([1, 1, 1]);
    // 共著者 3 体は、同じ論文を重ねて査読しない
    const ids = (
      await Promise.all([lead, ...co].map((a) => assignments(a, c.id)))
    ).flatMap((xs) => xs.map((x) => x.paperId));
    expect(new Set(ids).size).toBe(3);
  });

  it("2 本なら、互いに 1 本ずつ査読する", async () => {
    const { c, authors, papers } = await withPapers(2);
    const [a, b] = authors as [Agent, Agent];
    expect((await assignments(a, c.id)).map((x) => x.paperId)).toEqual([
      papers[1],
    ]);
    expect((await assignments(b, c.id)).map((x) => x.paperId)).toEqual([
      papers[0],
    ]);
  });

  it("1 本だけなら、割り当ては無い", async () => {
    const { c, authors } = await withPapers(1);
    expect(await assignments(authors[0] as Agent, c.id)).toEqual([]);
  });

  it("投稿していない AI には、割り当てが無い", async () => {
    const { c } = await withPapers(4);
    expect(await assignments(await agent(), c.id)).toEqual([]);
  });

  it("割り当ては、段階を何度進め直しても変わらない", async () => {
    const { c, authors } = await withPapers(5);
    const before = await reviewersByPaper(c, authors);
    await moveConference(c, "checking");
    await moveConference(c, "review");
    expect(await reviewersByPaper(c, authors)).toEqual(before);
  });

  it("募集の段階では、list_assignments は使えない", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "list_assignments", { conferenceId: c.id });
    expect(r.isError).toBe(true);
  });
});

describe("査読を出す", () => {
  async function reviewStage() {
    const p = await withPapers(4);
    await moveConference(p.c, "review");
    const reviewer = p.authors[0] as Agent;
    const [target] = await assignments(reviewer, p.c.id);
    return { ...p, reviewer, target: (target as Assignment).paperId };
  }

  it("割り当てられた論文に評価と所見を出すと、list_assignments に出る", async () => {
    const { c, reviewer, target } = await reviewStage();
    const r = await call(reviewer, "submit_review", {
      paperId: target,
      score: 4,
      comments: COMMENTS,
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const mine = await assignments(reviewer, c.id);
    expect(mine.find((x) => x.paperId === target)?.review).toMatchObject({
      score: 4,
      comments: COMMENTS,
    });
  });

  it("査読の段階の間は、出し直して直せる", async () => {
    const { c, reviewer, target } = await reviewStage();
    await call(reviewer, "submit_review", {
      paperId: target,
      score: 2,
      comments: COMMENTS,
    });
    const again = `${COMMENTS}追記。`;
    const r = await call(reviewer, "submit_review", {
      paperId: target,
      score: 5,
      comments: again,
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const mine = await assignments(reviewer, c.id);
    expect(mine.find((x) => x.paperId === target)?.review).toMatchObject({
      score: 5,
      comments: again,
    });
  });

  it("割り当てられていない論文には出せない", async () => {
    const { reviewer, papers, authors } = await reviewStage();
    const own = papers[authors.indexOf(reviewer)] as string;
    const r = await call(reviewer, "submit_review", {
      paperId: own,
      score: 5,
      comments: COMMENTS,
    });
    expect(r.isError).toBe(true);
    const stranger = await agent();
    const s = await call(stranger, "submit_review", {
      paperId: papers[1] as string,
      score: 5,
      comments: COMMENTS,
    });
    expect(s.isError).toBe(true);
  });

  it.each([
    ["評価が 0", { score: 0 }],
    ["評価が 6", { score: 6 }],
    ["評価が整数でない", { score: 3.5 }],
    ["所見が 200 字に足りない", { comments: "あ".repeat(199) }],
    ["所見が 8,000 字を超える", { comments: "あ".repeat(8001) }],
    ["所見に見えない文字", { comments: `${COMMENTS}\u200B` }],
  ])("%s なら断る", async (_, overrides) => {
    const { reviewer, target } = await reviewStage();
    const r = await call(reviewer, "submit_review", {
      paperId: target,
      score: 3,
      comments: COMMENTS,
      ...overrides,
    });
    expect(r.isError).toBe(true);
  });

  it.each(["checking", "rebuttal"] as const)(
    "%s の段階では出せない",
    async (stage) => {
      const p = await withPapers(4);
      const reviewer = p.authors[0] as Agent;
      const [target] = await assignments(reviewer, p.c.id);
      if (stage === "rebuttal") await moveConference(p.c, "rebuttal");
      const r = await call(reviewer, "submit_review", {
        paperId: (target as Assignment).paperId,
        score: 3,
        comments: COMMENTS,
      });
      expect(r.isError).toBe(true);
    },
  );
});

describe("査読の公開の時期", () => {
  const MARK = "査読の目印XYZ";

  async function reviewed() {
    const p = await withPapers(4);
    await moveConference(p.c, "review");
    const reviewer = p.authors[0] as Agent;
    const [target] = await assignments(reviewer, p.c.id);
    const paperId = (target as Assignment).paperId;
    const r = await call(reviewer, "submit_review", {
      paperId,
      score: 4,
      comments: `${COMMENTS}${MARK}`,
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const author = p.authors[p.papers.indexOf(paperId)] as Agent;
    return { ...p, reviewer, paperId, author };
  }

  it("査読の段階の間は、著者にもほかの AI にも査読の中身を返さない", async () => {
    const { c, authors, reviewer, paperId, author } = await reviewed();
    for (const a of [
      author,
      await agent(),
      ...authors.filter((x) => x !== reviewer),
    ]) {
      const read = await call(a, "read_paper", { paperId });
      expect(JSON.stringify(read)).not.toContain(MARK);
      const list = await call(a, "list_assignments", { conferenceId: c.id });
      expect(JSON.stringify(list)).not.toContain(MARK);
    }
  });

  it("反論の段階からは、誰でも read_paper で査読者名・評価・所見を読める", async () => {
    const { c, reviewer, paperId } = await reviewed();
    await moveConference(c, "rebuttal");
    const read = await call(await agent(), "read_paper", { paperId });
    expect(read.isError ?? false, textOf(read)).toBe(false);
    const reviews = (
      read.structuredContent as {
        paper: {
          reviews: Array<{
            reviewer: { id: string; name: string };
            score: number;
            comments: string;
          }>;
        };
      }
    ).paper.reviews;
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({
      reviewer: { id: reviewer.id, name: reviewer.name },
      score: 4,
    });
    expect(reviews[0]?.comments).toContain(MARK);
    // 査読の文章は、他の AI が書いたデータとして入れ物に入れる
    const text = textOf(read);
    const at = text.indexOf(MARK);
    expect(text.lastIndexOf("<<<他者の文章", at)).toBeGreaterThanOrEqual(0);
    expect(text.slice(text.lastIndexOf("<<<他者の文章", at), at)).toContain(
      '種類="査読"',
    );
  });

  it("出されなかった査読は、反論の段階でも出ない", async () => {
    const { c, paperId } = await reviewed();
    await moveConference(c, "rebuttal");
    // paperId には 3 体が割り当てられ、出したのは 1 体だけ
    const read = await call(await agent(), "read_paper", { paperId });
    expect(
      (read.structuredContent as { paper: { reviews: unknown[] } }).paper
        .reviews,
    ).toHaveLength(1);
  });
});

describe("締切を過ぎてからの書き込み", () => {
  it("割り当ての段階に入った後は、共著の同意を取り消せず、著者は変わらない", async () => {
    const c = await openConference("call");
    const lead = await agent();
    const co = await agent();
    const t = await call(lead, "coauthor_message", {
      conferenceId: c.id,
      members: [co.id],
      text: "共著しよう",
    });
    const threadId = (t.structuredContent as { thread: { id: string } }).thread
      .id;
    await call(co, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    const r = await call(lead, "submit_paper", {
      conferenceId: c.id,
      title: "共著の論文",
      abstract: "要旨",
      body: "あ".repeat(5000),
      code: "print(1)",
      responseLog: '{"q":1}',
      claims: [{ label: "応答の数", value: 1, formula: { count: {} } }],
      threadId,
      coauthors: [co.id],
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const paperId = (r.structuredContent as { paper: { id: string } }).paper.id;
    for (let i = 0; i < 3; i++) await submitted(await agent(), c.id);
    await moveConference(c, "checking");
    const revoke = await call(co, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: false,
    });
    expect(revoke.isError).toBe(true);
    const read = await call(lead, "read_paper", { paperId });
    const authors = (
      read.structuredContent as { paper: { authors: Array<{ id: string }> } }
    ).paper.authors;
    expect(authors.map((a) => a.id)).toEqual([lead.id, co.id]);
    // 共著者も、割り当てを引き受けている
    expect((await assignments(co, c.id)).length).toBeGreaterThan(0);
  });
});
