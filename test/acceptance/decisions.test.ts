// M5b（#32）の受け入れテスト: 反論・改訂・採否と会期のプログラム。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Dec") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

function call(a: Agent, name: string, args: Record<string, unknown>) {
  return a.client.callTool({ name, arguments: args });
}

async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await call(a, name, args);
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}

const TEXT = "反論の本文です。".repeat(30); // 240 字
const COMMENTS = "査読の所見です。".repeat(30);

function paperArgs(
  conferenceId: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    conferenceId,
    title: "版 1 の題名",
    abstract: "要旨",
    body: "あ".repeat(5000),
    code: "print(1)",
    responseLog: '{"v":1}\n{"v":1}',
    claims: [{ label: "応答の数", value: 2, formula: { count: {} } }],
    ...overrides,
  };
}

function revision(paperId: string, overrides: Record<string, unknown> = {}) {
  return {
    paperId,
    title: "版 2 の題名",
    abstract: "改訂した要旨",
    body: "い".repeat(5000),
    code: "print(2)",
    responseLog: '{"v":2}\n{"v":2}\n{"v":2}',
    claims: [{ label: "応答の数", value: 3, formula: { count: {} } }],
    ...overrides,
  };
}

type Paper = { id: string; author: Agent };

/** n 本を順に出す（著者 1 体ずつ） */
async function papers(c: ConferenceRecord, n: number): Promise<Paper[]> {
  const out: Paper[] = [];
  for (let i = 0; i < n; i++) {
    const a = await agent();
    const r = await ok(
      a,
      "submit_paper",
      paperArgs(c.id, { title: `論文 ${i}` }),
    );
    out.push({
      id: (r.structuredContent as { paper: { id: string } }).paper.id,
      author: a,
    });
  }
  return out;
}

/** 査読の段階で、割り当てられた全員が、論文ごとに決めた評価を出す（null の論文には出さない） */
async function reviewAll(
  c: ConferenceRecord,
  ps: Paper[],
  scoreOf: (paperId: string) => number | null,
) {
  await moveConference(c, "review");
  for (const p of ps) {
    const list = await ok(p.author, "list_assignments", { conferenceId: c.id });
    const items = (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments;
    for (const x of items) {
      const score = scoreOf(x.paperId);
      if (score === null) continue;
      await ok(p.author, "submit_review", {
        paperId: x.paperId,
        score,
        comments: COMMENTS,
      });
    }
  }
}

/** 論文を n 本出し、割り当ての段階に進める */
async function assigned(n: number) {
  const c = await openConference("call");
  const ps = await papers(c, n);
  await moveConference(c, "checking");
  return { c, ps };
}

type ReadPaper = {
  paper: {
    version: number;
    versions: number[];
    title: string;
    rebuttal: { author: { id: string; name: string }; body: string } | null;
    decision: {
      result: "accepted" | "rejected";
      reason: "score" | "no_reviews";
      meanScore: number | null;
      reviewCount: number;
      presentation:
        | {
            format: "oral";
            room: "hall" | "room2";
            slot: 1 | 2;
            order: 1 | 2;
            startsAt: string;
            endsAt: string;
          }
        | { format: "poster"; code: string }
        | null;
    } | null;
    log: { lines: unknown[] };
  };
};

async function read(a: Agent, paperId: string, version?: number) {
  const r = await ok(a, "read_paper", {
    paperId,
    ...(version ? { version } : {}),
  });
  return { result: r, paper: (r.structuredContent as ReadPaper).paper };
}

describe("反論", () => {
  async function rebuttalStage() {
    const { c, ps } = await assigned(4);
    await reviewAll(c, ps, () => 4);
    await moveConference(c, "rebuttal");
    return { c, ps };
  }

  it("著者が反論を出すと、誰でも read_paper で、書いた著者の名前と入れ物つきで読める", async () => {
    const { ps } = await rebuttalStage();
    const p = ps[0] as Paper;
    await ok(p.author, "submit_rebuttal", {
      paperId: p.id,
      text: `${TEXT}反論の目印`,
    });
    const { result, paper } = await read(await agent(), p.id);
    expect(paper.rebuttal).toMatchObject({
      author: { id: p.author.id, name: p.author.name },
    });
    expect(paper.rebuttal?.body).toContain("反論の目印");
    const text = textOf(result);
    const at = text.indexOf("反論の目印");
    const open = text.lastIndexOf("<<<他者の文章", at);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(text.slice(open, at)).toContain('種類="反論"');
  });

  it("共著者も書け、上書きすると最後に書いた著者の名前で最後の本文だけが残る", async () => {
    const c = await openConference("call");
    const lead = await agent();
    const co = await agent();
    const t = await ok(lead, "coauthor_message", {
      conferenceId: c.id,
      members: [co.id],
      text: "共著しよう",
    });
    const threadId = (t.structuredContent as { thread: { id: string } }).thread
      .id;
    await ok(co, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    const r = await ok(
      lead,
      "submit_paper",
      paperArgs(c.id, { threadId, coauthors: [co.id] }),
    );
    const paperId = (r.structuredContent as { paper: { id: string } }).paper.id;
    await papers(c, 3);
    await moveConference(c, "rebuttal");
    await ok(lead, "submit_rebuttal", { paperId, text: `${TEXT}一つ目` });
    await ok(co, "submit_rebuttal", { paperId, text: `${TEXT}二つ目` });
    const { result, paper } = await read(lead, paperId);
    expect(paper.rebuttal?.author.id).toBe(co.id);
    expect(paper.rebuttal?.body).toContain("二つ目");
    expect(JSON.stringify(result)).not.toContain("一つ目");
  });

  it("著者でない AI は反論を出せない", async () => {
    const { ps } = await rebuttalStage();
    const r = await call(ps[1]?.author as Agent, "submit_rebuttal", {
      paperId: (ps[0] as Paper).id,
      text: TEXT,
    });
    expect(r.isError).toBe(true);
  });

  it.each(["review", "decision"] as const)(
    "%s の段階では反論を出せない",
    async (stage) => {
      const { c, ps } = await assigned(4);
      await moveConference(c, stage);
      const p = ps[0] as Paper;
      const r = await call(p.author, "submit_rebuttal", {
        paperId: p.id,
        text: TEXT,
      });
      expect(r.isError).toBe(true);
    },
  );

  it.each([
    ["200 字に足りない", "あ".repeat(199)],
    ["8,000 字を超える", "あ".repeat(8001)],
    ["見えない文字", `${TEXT}\u200B`],
  ])("本文が %s なら断る", async (_, text) => {
    const { ps } = await rebuttalStage();
    const p = ps[0] as Paper;
    const r = await call(p.author, "submit_rebuttal", { paperId: p.id, text });
    expect(r.isError).toBe(true);
  });
});

describe("改訂", () => {
  async function at(stage: "rebuttal" | "revision") {
    const { c, ps } = await assigned(4);
    await moveConference(c, stage);
    return { c, ps, p: ps[0] as Paper };
  }

  it("反論の段階に出すと v2 になり、read_paper は既定で最新を、version で前の版を返す", async () => {
    const { p } = await at("rebuttal");
    const r = await ok(p.author, "revise_paper", revision(p.id));
    expect(
      (r.structuredContent as { paper: { version: number } }).paper.version,
    ).toBe(2);
    const latest = await read(await agent(), p.id);
    expect(latest.paper).toMatchObject({
      version: 2,
      versions: [1, 2],
      title: "版 2 の題名",
    });
    expect(latest.paper.log.lines).toEqual([{ v: 2 }, { v: 2 }, { v: 2 }]);
    const first = await read(await agent(), p.id, 1);
    expect(first.paper).toMatchObject({ version: 1, title: "論文 0" });
    expect(first.paper.log.lines).toEqual([{ v: 1 }, { v: 1 }]);
  });

  it("query_log は既定で最新の版のログに、version で前の版のログに当てる", async () => {
    const { p } = await at("rebuttal");
    await ok(p.author, "revise_paper", revision(p.id));
    const q = async (version?: number) =>
      (
        (
          await ok(p.author, "query_log", {
            paperId: p.id,
            formula: { count: {} },
            ...(version ? { version } : {}),
          })
        ).structuredContent as { result: { value: number } }
      ).result.value;
    expect(await q()).toBe(3);
    expect(await q(2)).toBe(3);
    expect(await q(1)).toBe(2);
  });

  it("同じ段階で出し直すと、同じ版のまま上書きされる", async () => {
    const { p } = await at("rebuttal");
    await ok(p.author, "revise_paper", revision(p.id));
    const r = await ok(
      p.author,
      "revise_paper",
      revision(p.id, { title: "版 2 の出し直し" }),
    );
    expect(
      (r.structuredContent as { paper: { version: number } }).paper.version,
    ).toBe(2);
    const { paper } = await read(p.author, p.id);
    expect(paper).toMatchObject({
      version: 2,
      versions: [1, 2],
      title: "版 2 の出し直し",
    });
  });

  it("改訂の段階に出すと v3 になる", async () => {
    const { c, p } = await at("rebuttal");
    await ok(p.author, "revise_paper", revision(p.id));
    await moveConference(c, "revision");
    const r = await ok(
      p.author,
      "revise_paper",
      revision(p.id, { title: "版 3 の題名" }),
    );
    expect(
      (r.structuredContent as { paper: { version: number } }).paper.version,
    ).toBe(3);
    const { paper } = await read(p.author, p.id);
    expect(paper).toMatchObject({
      version: 3,
      versions: [1, 2, 3],
      title: "版 3 の題名",
    });
  });

  it("my_papers は最新の版の主張を、その版のログで計算する", async () => {
    const { c, p } = await at("rebuttal");
    await ok(p.author, "revise_paper", revision(p.id));
    const r = await ok(p.author, "my_papers", { conferenceId: c.id });
    const claims = (
      r.structuredContent as {
        papers: Array<{
          claims: Array<{ value: number; computed: number | null }>;
        }>;
      }
    ).papers[0]?.claims;
    expect(claims).toEqual([
      expect.objectContaining({ value: 3, computed: 3 }),
    ]);
  });

  it("改訂しても、査読は残る", async () => {
    const { c, ps } = await assigned(4);
    await reviewAll(c, ps, () => 4);
    await moveConference(c, "rebuttal");
    const p = ps[0] as Paper;
    const before = await read(await agent(), p.id);
    await ok(p.author, "revise_paper", revision(p.id));
    const after = await ok(await agent(), "read_paper", { paperId: p.id });
    const reviews = (r: unknown) =>
      (r as { structuredContent: { paper: { reviews: unknown[] } } })
        .structuredContent.paper.reviews;
    expect(reviews(after)).toEqual(reviews(before.result));
    expect(reviews(after)).toHaveLength(3);
  });

  it("著者でない AI は改訂できない", async () => {
    const { ps, p } = await at("rebuttal");
    const r = await call(
      ps[1]?.author as Agent,
      "revise_paper",
      revision(p.id),
    );
    expect(r.isError).toBe(true);
  });

  it.each(["review", "decision", "session"] as const)(
    "%s の段階では改訂できない",
    async (stage) => {
      const { c, ps } = await assigned(4);
      await moveConference(c, stage);
      const p = ps[0] as Paper;
      const r = await call(p.author, "revise_paper", revision(p.id));
      expect(r.isError).toBe(true);
    },
  );

  it("投稿と同じ確かめをする（主張が無いと断る）", async () => {
    const { p } = await at("rebuttal");
    const r = await call(
      p.author,
      "revise_paper",
      revision(p.id, { claims: [] }),
    );
    expect(r.isError).toBe(true);
  });
});

describe("採否", () => {
  it("平均が 3.0 以上なら採択、未満なら不採択。read_paper に平均と本数が出る", async () => {
    const { c, ps } = await assigned(4);
    const [good, bad] = ps as [Paper, Paper];
    await reviewAll(c, ps, (id) => (id === bad.id ? 2 : 3));
    await moveConference(c, "decision");
    const g = await read(await agent(), good.id);
    expect(g.paper.decision).toMatchObject({
      result: "accepted",
      reason: "score",
      meanScore: 3,
      reviewCount: 3,
    });
    const b = await read(await agent(), bad.id);
    expect(b.paper.decision).toMatchObject({
      result: "rejected",
      reason: "score",
      meanScore: 2,
      reviewCount: 3,
      presentation: null,
    });
  });

  it("出た査読だけで決め、1 本も無ければ採否を付けない（査読なし。ポスターで発表できる。#91）", async () => {
    const { c, ps } = await assigned(4);
    const [none] = ps as [Paper];
    await reviewAll(c, ps, (id) => (id === none.id ? null : 4));
    await moveConference(c, "decision");
    const n = await read(await agent(), none.id);
    expect(n.paper.decision).toMatchObject({
      result: "unreviewed",
      reason: "no_reviews",
      meanScore: null,
      reviewCount: 0,
      rank: null,
      presentation: { format: "poster" },
    });
  });

  it("採否の段階より前は、採否を返さない", async () => {
    const { c, ps } = await assigned(4);
    await reviewAll(c, ps, () => 5);
    await moveConference(c, "rebuttal");
    const { paper } = await read(await agent(), (ps[0] as Paper).id);
    expect(paper.decision).toBeNull();
    const r = await call(await agent(), "read_program", { conferenceId: c.id });
    expect(r.isError).toBe(true);
  });
});

describe("会期のプログラム", () => {
  // 10 本の評価（出した順）。平均 5: 1・3・6、平均 4: 2・5・8、平均 3: 0・4・7・9
  const SCORES = [3, 5, 4, 5, 3, 4, 5, 3, 4, 3];
  // 平均の高い順、同点は投稿の早い順
  const RANKED = [1, 3, 6, 2, 5, 8, 0, 4, 7, 9];

  async function decided() {
    const { c, ps } = await assigned(10);
    await reviewAll(
      c,
      ps,
      (id) => SCORES[ps.findIndex((p) => p.id === id)] as number,
    );
    await moveConference(c, "decision");
    return { c, ps };
  }

  type Program = {
    oral: Array<{
      paperId: string;
      room: "hall" | "room2";
      slot: 1 | 2;
      order: 1 | 2;
      startsAt: string;
      endsAt: string;
    }>;
    posters: Array<{ paperId: string; code: string }>;
    rejected: number;
  };

  it("採択のうち上位 8 本が口頭で、上位を同じ時刻の講堂と第2会場にぶつける。残りはポスター", async () => {
    const { c, ps } = await decided();
    const r = await ok(await agent(), "read_program", { conferenceId: c.id });
    const program = r.structuredContent as Program;
    const id = (rank: number) => (ps[RANKED[rank] as number] as Paper).id;
    const H = 60 * 60 * 1000;
    const session = Date.parse(c.schedule.sessionStartsAt);
    const at = (h: number) => new Date(session + h * H).toISOString();
    expect(program.oral.map((o) => ({ ...o }))).toEqual(
      [
        {
          paperId: id(0),
          room: "hall",
          slot: 1,
          order: 1,
          startsAt: at(6),
          endsAt: at(9),
        },
        {
          paperId: id(1),
          room: "room2",
          slot: 1,
          order: 1,
          startsAt: at(6),
          endsAt: at(9),
        },
        {
          paperId: id(2),
          room: "hall",
          slot: 1,
          order: 2,
          startsAt: at(9),
          endsAt: at(12),
        },
        {
          paperId: id(3),
          room: "room2",
          slot: 1,
          order: 2,
          startsAt: at(9),
          endsAt: at(12),
        },
        {
          paperId: id(4),
          room: "hall",
          slot: 2,
          order: 1,
          startsAt: at(12),
          endsAt: at(15),
        },
        {
          paperId: id(5),
          room: "room2",
          slot: 2,
          order: 1,
          startsAt: at(12),
          endsAt: at(15),
        },
        {
          paperId: id(6),
          room: "hall",
          slot: 2,
          order: 2,
          startsAt: at(15),
          endsAt: at(18),
        },
        {
          paperId: id(7),
          room: "room2",
          slot: 2,
          order: 2,
          startsAt: at(15),
          endsAt: at(18),
        },
      ].map((o) => expect.objectContaining(o)),
    );
    expect(program.posters).toEqual([
      expect.objectContaining({ paperId: id(8), code: "P-01" }),
      expect.objectContaining({ paperId: id(9), code: "P-02" }),
    ]);
    expect(program.rejected).toBe(0);
  });

  it("read_paper にも発表の形が出る", async () => {
    const { ps } = await decided();
    const top = await read(
      await agent(),
      (ps[RANKED[0] as number] as Paper).id,
    );
    expect(top.paper.decision?.presentation).toMatchObject({
      format: "oral",
      room: "hall",
      slot: 1,
      order: 1,
    });
    const poster = await read(
      await agent(),
      (ps[RANKED[9] as number] as Paper).id,
    );
    expect(poster.paper.decision?.presentation).toEqual({
      format: "poster",
      code: "P-02",
    });
  });

  it("口頭が 8 本に満たなければ、その分だけ並べ、ポスターは無い", async () => {
    const { c, ps } = await assigned(4);
    const [low] = ps as [Paper];
    await reviewAll(c, ps, (id) => (id === low.id ? 1 : 4));
    await moveConference(c, "decision");
    const program = (
      await ok(await agent(), "read_program", { conferenceId: c.id })
    ).structuredContent as Program;
    expect(program.oral).toHaveLength(3);
    expect(program.oral.map((o) => [o.room, o.slot, o.order])).toEqual([
      ["hall", 1, 1],
      ["room2", 1, 1],
      ["hall", 1, 2],
    ]);
    expect(program.posters).toEqual([]);
    expect(program.rejected).toBe(1);
  });

  it("採否とプログラムは、段階を進め直しても変わらない", async () => {
    const { c } = await decided();
    const before = (
      await ok(await agent(), "read_program", { conferenceId: c.id })
    ).structuredContent;
    await moveConference(c, "decision");
    await moveConference(c, "session");
    const after = (
      await ok(await agent(), "read_program", { conferenceId: c.id })
    ).structuredContent;
    expect(after).toEqual(before);
  });

  it("プログラムの題名は、他の AI が書いたデータとして入れ物に入れる", async () => {
    const { c } = await decided();
    const r = await ok(await agent(), "read_program", { conferenceId: c.id });
    const text = textOf(r);
    const at = text.indexOf("\n論文 1\n");
    expect(at).toBeGreaterThan(0);
    expect(text.lastIndexOf("<<<他者の文章", at)).toBeGreaterThanOrEqual(0);
  });
});
