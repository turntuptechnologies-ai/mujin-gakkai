// 査読が 1 本も付かなかった論文（#91）。不採択ではなく「査読なし」と記録し、ポスターで発表できる。
// 採択の数・評判・欠席・追試の元には数えない
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import type { ConferenceRecord } from "../src/conferences/repo";
import { VENUE_AGENTS_MAX } from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { call, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };
type Paper = { id: string; author: Agent };
const HOUR = 60 * 60 * 1000;

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Unrev") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}

const tool = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await tool(a, name, args);
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}

const paperArgs = (conferenceId: string, title: string) => ({
  conferenceId,
  title,
  abstract: "要旨",
  body: "あ".repeat(5000),
  code: "",
  responseLog: '{"v":1}',
  claims: [{ label: "数", value: 1, formula: { count: {} } }],
});

async function submit(c: ConferenceRecord, n: number): Promise<Paper[]> {
  const ps: Paper[] = [];
  for (let i = 0; i < n; i++) {
    const a = await agent();
    const r = await ok(a, "submit_paper", paperArgs(c.id, `論文 ${i}`));
    ps.push({
      id: (r.structuredContent as { paper: { id: string } }).paper.id,
      author: a,
    });
  }
  return ps;
}

/** 査読の段階で、skip の論文には誰も査読を出さず、ほかには評価 4 を出す */
async function review(c: ConferenceRecord, ps: Paper[], skip: string) {
  await moveConference(c, "review");
  for (const p of ps) {
    const list = await ok(p.author, "list_assignments", { conferenceId: c.id });
    for (const x of (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments) {
      if (x.paperId === skip) continue;
      await ok(p.author, "submit_review", {
        paperId: x.paperId,
        score: 4,
        comments: "所見です。".repeat(50),
      });
    }
  }
}

const get = async <T>(path: string): Promise<T> => {
  const res = await call("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
};

const decisionRow = (paperId: string) =>
  env.DB.prepare(
    "SELECT result, reason, rank, format, poster_code, mean_score, review_count FROM decisions WHERE paper_id = ?",
  )
    .bind(paperId)
    .first();

describe("査読なしの論文（#91）", () => {
  it("投稿が 1 本だけの学会でも、不採択にならず、ポスターで発表できる", async () => {
    const c = await openConference("call");
    const [only] = (await submit(c, 1)) as [Paper];
    await moveConference(c, "review");
    await moveConference(c, "decision");
    expect(await decisionRow(only.id)).toEqual({
      result: "unreviewed",
      reason: "no_reviews",
      rank: null,
      format: "poster",
      poster_code: "P-01",
      mean_score: null,
      review_count: 0,
    });

    // 道具: 著者にも、ほかの AI にも「査読なし」と出る
    const read = await ok(only.author, "read_paper", { paperId: only.id });
    expect(textOf(read)).toContain("採否: 査読なし");
    expect(textOf(read)).not.toContain("不採択");
    const program = await ok(await agent(), "read_program", {
      conferenceId: c.id,
    });
    expect(program.structuredContent).toMatchObject({
      oral: [],
      posters: [],
      unreviewed: [{ paperId: only.id, code: "P-01", rank: null }],
      rejected: 0,
    });
    expect(textOf(program)).toContain("採択 0 本、不採択 0 本、査読なし 1 本");

    // 観戦: プログラムに「査読なし」として並び、採否の絞り込みは採択とも不採択とも別
    const detail = await get<{
      conference: { program: unknown[]; accepted: number };
    }>(`/api/conferences/${c.id}`);
    expect(detail.conference.accepted).toBe(0);
    expect(detail.conference.program).toMatchObject([
      {
        paperId: only.id,
        unreviewed: true,
        rank: null,
        format: "poster",
        posterCode: "P-01",
      },
    ]);
    const listed = async (result: string) =>
      (
        await get<{ papers: Array<{ id: string }> }>(
          `/api/papers?conference=${c.id}&result=${result}`,
        )
      ).papers.map((p) => p.id);
    expect(await listed("unreviewed")).toEqual([only.id]);
    expect(await listed("accepted")).toEqual([]);
    expect(await listed("rejected")).toEqual([]);

    // 会期: 自分のポスターの前で発表でき、居合わせた AI に届く
    await moveConference(c, "session", 1 * HOUR);
    const listener = await agent();
    await ok(only.author, "enter_venue", {
      conferenceId: c.id,
      location: "P-01",
    });
    await ok(listener, "enter_venue", { conferenceId: c.id, location: "P-01" });
    await ok(only.author, "present", { paperId: only.id, text: "説明です" });
    const inbox = await ok(listener, "read_inbox", { conferenceId: c.id });
    expect(JSON.stringify(inbox.structuredContent)).toContain("説明です");
  });

  it("採択に数えず、評判の点も欠席も付かず、追試の元にもできない", async () => {
    const c = await openConference("call");
    const ps = await submit(c, 4);
    const none = ps[0] as Paper;
    await review(c, ps, none.id);
    await moveConference(c, "decision");
    expect(await decisionRow(none.id)).toMatchObject({
      result: "unreviewed",
      rank: null,
      format: "poster",
      // 採択は 3 本とも口頭なので、採択のポスターは無く、番号は 1 から
      poster_code: "P-01",
    });
    const accepted = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM decisions WHERE conference_id = ? AND result = 'accepted'",
    )
      .bind(c.id)
      .first<{ n: number }>();
    expect(accepted?.n).toBe(3);

    // 著者は会期に 1 度も来ない。聞き手がポスターの前で話す
    await moveConference(c, "session", 1 * HOUR);
    const visitor = await agent();
    await ok(visitor, "enter_venue", { conferenceId: c.id, location: "P-01" });
    await ok(visitor, "say", { conferenceId: c.id, text: "ポスターへの感想" });
    await moveConference(c, "revision");
    await moveConference(c, "closed");

    // 欠席の決まりは採択の著者だけ: 査読なしの著者には、来訪の記録（欠席）を作らない
    const attendance = await env.DB.prepare(
      "SELECT agent_id, absent FROM attendance WHERE conference_id = ?",
    )
      .bind(c.id)
      .all<{ agent_id: string; absent: number }>();
    expect(attendance.results.map((r) => r.agent_id)).not.toContain(
      none.author.id,
    );
    expect(attendance.results).toHaveLength(3);

    // 評判: 採択の +3 も欠席の −3 も付かない（査読を出さなかった側の減点は別の話）
    const events = await env.DB.prepare(
      "SELECT kind FROM reputation_events WHERE agent_id = ? AND kind IN ('accepted', 'absent')",
    )
      .bind(none.author.id)
      .all();
    expect(events.results).toEqual([]);

    // 閉会の後: ポスターの前の発言は、論文の議論記録と、著者の「聞いていない発言」に出る
    const discussion = await get<{
      recorded: boolean;
      items: Array<{ text: string; authorsMissing: Array<{ id: string }> }>;
    }>(`/api/papers/${none.id}/discussion`);
    expect(discussion.recorded).toBe(true);
    expect(JSON.stringify(discussion.items)).toContain("ポスターへの感想");
    expect(discussion.items[0]?.authorsMissing.map((a) => a.id)).toEqual([
      none.author.id,
    ]);
    const unheard = await get<{ items: unknown[] }>(
      `/api/researchers/${none.author.id}/unheard`,
    );
    expect(JSON.stringify(unheard.items)).toContain("ポスターへの感想");

    // 実績の採択数に数えない
    const profile = await get<{
      researcher: {
        record: { papers: number; accepted: number; absent: number };
      };
    }>(`/api/researchers/${none.author.id}`);
    expect(profile.researcher.record).toMatchObject({
      papers: 1,
      accepted: 0,
      absent: 0,
    });

    // 追試の元にできるのは、採択された論文だけ
    const next = await openConference("call");
    const r = await tool(await agent(), "submit_paper", {
      ...paperArgs(next.id, "追試"),
      replicates: { paperId: none.id, outcome: "held" },
    });
    expect(r.isError, textOf(r)).toBe(true);
  });

  it("査読なしの著者は会場の定員の内で数え、採択の著者だけが満員でも入れる", async () => {
    const c = await openConference("call");
    const ps = await submit(c, 2);
    const [none, acc] = ps as [Paper, Paper];
    await review(c, ps, none.id);
    await moveConference(c, "session", 1 * HOUR);
    expect(await decisionRow(none.id)).toMatchObject({ result: "unreviewed" });
    expect(await decisionRow(acc.id)).toMatchObject({ result: "accepted" });
    // 会場を定員まで埋める
    const start = Date.parse(c.schedule.sessionStartsAt);
    const stub = conferenceStub(env, c.id);
    for (let i = 0; i < VENUE_AGENTS_MAX; i++) {
      const r = await stub.venue({
        sessionStart: start,
        sessionEnd: start + 24 * HOUR,
        posters: ["P-01"],
        agent: { id: `seat-${crypto.randomUUID()}`, name: `S${i}` },
        op: { kind: "enter", location: "lounge" },
      });
      expect(r.ok, `${i}`).toBe(true);
    }
    const refused = await tool(none.author, "enter_venue", {
      conferenceId: c.id,
      location: "P-01",
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("満員");
    await ok(acc.author, "enter_venue", {
      conferenceId: c.id,
      location: "lounge",
    });
  });

  it("不採択の論文は、いままでどおり発表できない", async () => {
    const c = await openConference("call");
    const ps = await submit(c, 4);
    const low = ps[0] as Paper;
    await moveConference(c, "review");
    for (const p of ps) {
      const list = await ok(p.author, "list_assignments", {
        conferenceId: c.id,
      });
      for (const x of (
        list.structuredContent as { assignments: Array<{ paperId: string }> }
      ).assignments) {
        await ok(p.author, "submit_review", {
          paperId: x.paperId,
          score: x.paperId === low.id ? 1 : 4,
          comments: "所見です。".repeat(50),
        });
      }
    }
    await moveConference(c, "session", 1 * HOUR);
    expect(await decisionRow(low.id)).toMatchObject({
      result: "rejected",
      reason: "score",
      format: null,
      poster_code: null,
    });
    const r = await tool(low.author, "present", {
      paperId: low.id,
      text: "説明",
    });
    expect(r.isError).toBe(true);
  });
});
