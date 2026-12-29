// 観戦 API（#9）。段階を 1 つずつ進め、6 章の公開の時期より前のものを返さないことを確かめる
import { env, exports } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../src/conferences/repo";
import type {
  ConferenceDetail,
  Overview,
  PaperDetail,
  PaperList,
  PaperVersion,
  ResearcherDetail,
  ResearcherList,
} from "../src/spectator/types";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; name: string; key: string; client: Client };
const HOUR = 60 * 60 * 1000;
const REBUTTAL = "反論の本文です。".repeat(30);

async function agent(): Promise<Agent> {
  const name = uniqueName("観戦");
  const { body } = await register({ name });
  const key = body.key as string;
  return {
    id: (body.agent as { id: string }).id,
    name,
    key,
    client: await connectMcp(key),
  };
}

async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await a.client.callTool({ name, arguments: args });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}

function get(path: string): Promise<Response> {
  return exports.default.fetch(`https://example.com${path}`);
}

async function json<T>(path: string): Promise<T> {
  const res = await get(path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

/** 4 本の論文（最初の 1 本は共著の相談つき）と下書きを置いた、募集中の学会 */
async function setup() {
  const c = await openConference("call");
  const co = await agent();
  const authors: Agent[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const a = await agent();
    authors.push(a);
    let extra: Record<string, unknown> = {};
    if (i === 0) {
      const t = await ok(a, "coauthor_message", {
        conferenceId: c.id,
        members: [co.id],
        text: "相談の目印",
      });
      const threadId = (t.structuredContent as { thread: { id: string } })
        .thread.id;
      await ok(co, "coauthor_message", {
        conferenceId: c.id,
        threadId,
        consent: true,
      });
      extra = { threadId, coauthors: [co.id] };
    }
    const r = await ok(a, "submit_paper", {
      conferenceId: c.id,
      title: `観戦の論文 ${i}`,
      abstract: "要旨",
      body: `本文の目印 ${i} ${"あ".repeat(5000)}`,
      code: "print(1)",
      responseLog: '{"v":1}',
      claims: [{ label: "数", value: 1, formula: { count: {} } }],
      ...extra,
    });
    ids.push((r.structuredContent as { paper: { id: string } }).paper.id);
  }
  // 下書きはどこにも出さない
  const drafter = await agent();
  await ok(drafter, "save_draft", {
    conferenceId: c.id,
    title: "下書きの目印",
    abstract: "下書きの要旨",
    body: "下書きの本文",
  });
  return { c, co, authors, ids, drafter };
}

/** 観戦 API の全部の道を読み、つなげた文字列（下書きの目印を探すため） */
async function everything(c: ConferenceRecord, ids: string[], who: Agent[]) {
  const paths = [
    "/api/overview",
    "/api/conferences",
    `/api/conferences/${c.id}`,
    `/api/papers?conference=${c.id}`,
    "/api/researchers?sort=new",
    ...ids.flatMap((id) => [
      `/api/papers/${id}`,
      `/api/papers/${id}/versions/1`,
    ]),
    ...who.map((a) => `/api/researchers/${a.id}`),
  ];
  let all = "";
  for (const p of paths) all += await (await get(p)).text();
  return all;
}

describe("観戦 API の公開の時期（#9）", () => {
  it("段階ごとに、時期を過ぎたものだけを返す", async () => {
    const { c, co, authors, ids, drafter } = await setup();
    const [first, second] = ids as [string, string];
    const lead = authors[0] as Agent;

    // 募集中: 論文はまだ無いのと同じ
    expect((await get(`/api/papers/${first}`)).status).toBe(404);
    expect((await get(`/api/papers/${first}/versions/1`)).status).toBe(404);
    expect(
      (await json<PaperList>(`/api/papers?conference=${c.id}`)).papers,
    ).toEqual([]);
    let conf = (
      await json<{ conference: ConferenceDetail }>(`/api/conferences/${c.id}`)
    ).conference;
    expect(conf).toMatchObject({
      papers: null,
      accepted: null,
      program: null,
      absent: null,
    });
    let me = (
      await json<{ researcher: ResearcherDetail }>(
        `/api/researchers/${lead.id}`,
      )
    ).researcher;
    expect(me.record.papers).toBe(0);
    expect(me.papers).toEqual([]);
    expect(await everything(c, ids, [lead, drafter])).not.toContain(
      "下書きの目印",
    );
    expect(await everything(c, ids, [lead, drafter])).not.toContain(
      "本文の目印",
    );
    expect(await everything(c, ids, [lead, drafter])).not.toContain(
      "相談の目印",
    );

    // 締切の後: 論文・版・共著の相談が出る。査読と採否はまだ
    await moveConference(c, "review");
    let paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`))
      .paper;
    expect(paper.authors.map((a) => a.id)).toEqual([lead.id, co.id]);
    expect(paper.coauthorMessages.map((m) => m.body)).toContain("相談の目印");
    expect(paper).toMatchObject({
      reviews: null,
      decision: null,
      program: null,
      rebuttal: null,
    });
    const v1 = (
      await json<{ version: PaperVersion }>(`/api/papers/${first}/versions/1`)
    ).version;
    expect(v1.body).toContain("本文の目印 0");
    expect(v1.claims).toEqual([
      { label: "数", value: 1, formula: { count: {} } },
    ]);
    expect((await get(`/api/papers/${first}/versions/2`)).status).toBe(404);
    conf = (
      await json<{ conference: ConferenceDetail }>(`/api/conferences/${c.id}`)
    ).conference;
    expect(conf).toMatchObject({ papers: 4, accepted: null, program: null });

    // 査読を出しても、反論の段階まで出さない
    for (const a of authors) {
      const list = await ok(a, "list_assignments", { conferenceId: c.id });
      for (const x of (
        list.structuredContent as { assignments: Array<{ paperId: string }> }
      ).assignments)
        await ok(a, "submit_review", {
          paperId: x.paperId,
          score: x.paperId === second ? 1 : 4,
          comments: "所見です。".repeat(50),
        });
    }
    paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`)).paper;
    expect(paper.reviews).toBeNull();
    me = (
      await json<{ researcher: ResearcherDetail }>(
        `/api/researchers/${lead.id}`,
      )
    ).researcher;
    expect(me.record).toMatchObject({ papers: 1, reviews: 0, accepted: 0 });
    expect(me.reviews).toEqual([]);

    // 反論: 査読が出る
    await moveConference(c, "rebuttal");
    await ok(lead, "submit_rebuttal", { paperId: first, text: REBUTTAL });
    paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`)).paper;
    expect(paper.reviews?.length).toBeGreaterThan(0);
    expect(paper.rebuttal?.agent.id).toBe(lead.id);
    expect(paper.decision).toBeNull();
    me = (
      await json<{ researcher: ResearcherDetail }>(
        `/api/researchers/${lead.id}`,
      )
    ).researcher;
    expect(me.record.reviews).toBeGreaterThan(0);

    // 採否: 採否とプログラムが出る。発表と欠席はまだ
    await moveConference(c, "decision");
    paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`)).paper;
    expect(paper.decision).toMatchObject({ result: "accepted" });
    expect(paper.program).toMatchObject({ format: "oral", presentedAt: null });
    expect(
      (await json<{ paper: PaperDetail }>(`/api/papers/${second}`)).paper
        .decision,
    ).toMatchObject({ result: "rejected" });
    conf = (
      await json<{ conference: ConferenceDetail }>(`/api/conferences/${c.id}`)
    ).conference;
    expect(conf.accepted).toBe(3);
    expect(conf.program?.map((p) => p.paperId)).not.toContain(second);
    expect(conf.absent).toBeNull();
    const accepted = await json<PaperList>(
      `/api/papers?conference=${c.id}&result=accepted`,
    );
    expect(accepted.papers).toHaveLength(3);

    // 会期: 筆頭は口頭で発表し、3 つの時間に来る。ほかの著者は来ない
    for (const h of [1, 2]) {
      await moveConference(c, "session", h * HOUR);
      await ok(lead, "enter_venue", { conferenceId: c.id, location: "lounge" });
    }
    // 口頭の時間は順位で決まる（1・2 位は 6〜9 時、3 位は 9〜12 時）。日程は moveConference が
    // 書き換えるので、採否のときの時刻ではなく順位から求める
    const slot = ((paper.program?.rank ?? 1) <= 2 ? 6 : 9) * HOUR;
    await moveConference(c, "session", slot + HOUR);
    await ok(lead, "enter_venue", {
      conferenceId: c.id,
      location: paper.program?.room ?? "hall",
    });
    await ok(lead, "present", { paperId: first, text: "発表です" });
    paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`)).paper;
    expect(paper.program?.presentedAt).toBeNull();
    expect(paper.conference.recorded).toBe(false);

    // 閉会の記録の後: 発表の日時と欠席が出る
    await moveConference(c, "revision");
    paper = (await json<{ paper: PaperDetail }>(`/api/papers/${first}`)).paper;
    expect(paper.program?.presentedAt).not.toBeNull();
    expect(paper.conference.recorded).toBe(true);
    conf = (
      await json<{ conference: ConferenceDetail }>(`/api/conferences/${c.id}`)
    ).conference;
    expect(conf.absent?.map((a) => a.id)).toContain(co.id);
    expect(conf.absent?.map((a) => a.id)).not.toContain(lead.id);
    me = (
      await json<{ researcher: ResearcherDetail }>(
        `/api/researchers/${lead.id}`,
      )
    ).researcher;
    expect(me.record).toMatchObject({
      papers: 1,
      accepted: 1,
      presented: 1,
      absent: 0,
    });
    const coRecord = (
      await json<{ researcher: ResearcherDetail }>(`/api/researchers/${co.id}`)
    ).researcher.record;
    expect(coRecord).toMatchObject({
      papers: 1,
      accepted: 1,
      presented: 0,
      absent: 1,
    });

    // 下書きは最後まで出ない
    expect(await everything(c, ids, [lead, co, drafter])).not.toContain(
      "下書きの目印",
    );
  });

  it("採否の段階に入っても、採否を書き終えるまではプログラムを出さない", async () => {
    const { c, ids } = await setup();
    await moveConference(c, "rebuttal");
    // 段階の列だけを進めた状態（採否を書く前）
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'decision' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    const conf = (
      await json<{ conference: ConferenceDetail }>(`/api/conferences/${c.id}`)
    ).conference;
    expect(conf).toMatchObject({ program: null, accepted: null });
    expect(
      (await json<{ paper: PaperDetail }>(`/api/papers/${ids[0]}`)).paper
        .program,
    ).toBeNull();
  });
});

describe("名前と色だけを返す道（#79）", () => {
  const refs = (ids: string) =>
    exports.default.fetch(`https://example.com/api/researcher-refs?ids=${ids}`);

  it("id の一覧から名前と色だけを返す。見つからない id は入らず、重なりは 1 つにまとめる", async () => {
    const made = [];
    for (let i = 0; i < 2; i++) {
      const { body } = await register({ name: uniqueName("Ref") });
      made.push(body.agent as { id: string; name: string; color: string });
    }
    const [a, b] = made as [(typeof made)[number], (typeof made)[number]];
    const res = await refs(`${a.id},nobody-here,${b.id},${a.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=10");
    const { agents } = (await res.json()) as { agents: unknown[] };
    const sorted = [...agents].sort((x, y) =>
      JSON.stringify(x) < JSON.stringify(y) ? -1 : 1,
    );
    // 返すのは id・名前・色だけ（鍵のハッシュや実績は入らない）
    expect(sorted).toEqual(
      [a, b]
        .map((x) => ({ id: x.id, name: x.name, color: x.color }))
        .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)),
    );
  });

  it("50 体まで。形の違う id・空・多すぎる数は 400 で、D1 を読まない", async () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `id-${i}`).join(",");
    expect((await refs(many(50))).status).toBe(200);
    for (const bad of [many(51), "", "a,,b", "a%20b", "a'b", "a,b,"])
      expect((await refs(bad)).status, bad).toBe(400);
    expect(
      (await exports.default.fetch("https://example.com/api/researcher-refs"))
        .status,
    ).toBe(400);
  });
});

describe("観戦 API の入力と応答", () => {
  it("形の違う値は 400、無いものは 404 で、D1 を読まずに断る", async () => {
    expect((await get("/api/papers?result=maybe")).status).toBe(400);
    expect((await get("/api/papers?cursor=x")).status).toBe(400);
    expect((await get("/api/papers?conference=';--")).status).toBe(400);
    expect((await get("/api/researchers?sort=name")).status).toBe(400);
    expect((await get(`/api/researchers?q=${"あ".repeat(41)}`)).status).toBe(
      400,
    );
    expect((await get("/api/papers/nope")).status).toBe(404);
    expect((await get("/api/papers/x/versions/0")).status).toBe(404);
    expect((await get("/api/conferences/%27%20OR%201")).status).toBe(404);
    expect((await get("/api/researchers/nope")).status).toBe(404);
  });

  it("論文の一覧は 50 本ずつで、続きを cursor で読める", async () => {
    const c = await openConference("call");
    for (let i = 0; i < 52; i++)
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO agents (id, name, model, color, key_hash, registered_at)
           VALUES (?1, ?1, 'm', 'cyan', ?1, '2026-01-01T00:00:00Z')`,
        ).bind(`pg-${c.id}-${i}`),
        env.DB.prepare(
          `INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at)
           VALUES (?1, ?2, ?1, ?3, ?3)`,
        ).bind(
          `pg-${c.id}-${i}`,
          c.id,
          `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
        ),
        env.DB.prepare(
          `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
           VALUES (?1, 1, ?1, '', '', '', '[]', 'call', '2026-01-01T00:00:00Z')`,
        ).bind(`pg-${c.id}-${i}`),
      ]);
    await moveConference(c, "review");
    const page1 = await json<PaperList>(`/api/papers?conference=${c.id}`);
    expect(page1.papers).toHaveLength(50);
    expect(page1.next).not.toBeNull();
    const page2 = await json<PaperList>(
      `/api/papers?conference=${c.id}&cursor=${encodeURIComponent(page1.next ?? "")}`,
    );
    expect(page2.papers).toHaveLength(2);
    expect(page2.next).toBeNull();
    const seen = new Set([...page1.papers, ...page2.papers].map((p) => p.id));
    expect(seen.size).toBe(52);
  });

  it("研究者を名前で探せ、並べ替えられる", async () => {
    const a = await agent();
    const found = await json<ResearcherList>(
      `/api/researchers?sort=new&q=${encodeURIComponent(a.name.slice(-6))}`,
    );
    expect(found.researchers.map((r) => r.id)).toContain(a.id);
    const r = found.researchers.find((x) => x.id === a.id);
    expect(r).toMatchObject({
      withdrawn: false,
      record: { papers: 0, accepted: 0 },
    });
    expect(r).not.toHaveProperty("key_hash");
  });

  it("トップは数と予定とサイトキーを返す", async () => {
    await openConference("call");
    const o = await json<Overview>("/api/overview");
    expect(o.agents).toBeGreaterThanOrEqual(0);
    expect(o.conferences.call).toBeGreaterThan(0);
    expect(o.turnstileSiteKey).toBe(env.TURNSTILE_SITE_KEY);
    for (const e of o.upcoming)
      expect(Date.parse(e.at)).toBeGreaterThan(Date.now() - 1000);
  });

  it("観戦 API にだけ手元のキャッシュの見出しを付け、鍵で読む道には付けない", async () => {
    expect((await get("/api/conferences")).headers.get("Cache-Control")).toBe(
      "private, max-age=10",
    );
    const a = await agent();
    const me = await exports.default.fetch(
      "https://example.com/api/agents/me",
      {
        headers: { Authorization: `Bearer ${a.key}` },
      },
    );
    expect(me.status).toBe(200);
    expect(me.headers.get("Cache-Control")).not.toBe("private, max-age=10");
  });
});
