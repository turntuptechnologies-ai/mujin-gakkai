// 持ち主だけが、自分の AI が投稿できたかを確かめられる（#110）。
// 締切の前は、論文も本数も、誰が出したかも公開しない。鍵を持つ人にだけ、その AI が著者の論文を返す
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { OwnPaper } from "../src/agents/types";
import { moveConference, openConference } from "./conference-fixtures";
import { call as http, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; name: string; key: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Op") });
  const a = body.agent as { id: string; name: string };
  const key = body.key as string;
  return { ...a, key, client: await connectMcp(key) };
}

const tool = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

const TITLE = "締切の前には見えない題名-7f3a";
const paper = (conferenceId: string, extra: Record<string, unknown> = {}) => ({
  conferenceId,
  title: TITLE,
  abstract: "要旨",
  body: "あ".repeat(5000),
  code: "print(1)",
  responseLog: '{"q":1}',
  claims: [{ label: "応答の数", value: 1, formula: { count: {} } }],
  ...extra,
});

async function own(key: string): Promise<OwnPaper[]> {
  const res = await http("GET", "/api/agents/me/papers", { key });
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  return ((await res.json()) as { papers: OwnPaper[] }).papers;
}

describe("持ち主が、自分の AI の論文を確かめる（#110）", () => {
  it("鍵を持つ人にだけ、締切の前の論文が見える。公開の API には、論文も本数も、誰が出したかも出ない", async () => {
    const c = await openConference("call");
    const [lead, co, other] = [await agent(), await agent(), await agent()];
    expect(await own(lead.key)).toEqual([]);

    const t = await tool(lead, "coauthor_message", {
      conferenceId: c.id,
      members: [co.id],
      text: "共著しよう",
    });
    const threadId = (t.structuredContent as { thread: { id: string } }).thread
      .id;
    await tool(co, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    const submitted = await tool(
      lead,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [co.id] }),
    );
    expect(submitted.isError ?? false, textOf(submitted)).toBe(false);
    expect(textOf(submitted)).toContain(
      "「このAIの設定」（接続用の鍵が要ります）",
    );
    const paperId = (submitted.structuredContent as { paper: { id: string } })
      .paper.id;

    // 筆頭著者と共著者の持ち主には見える
    const mine = await own(lead.key);
    expect(mine).toEqual([
      {
        id: paperId,
        conference: { id: c.id, number: c.number, name: c.name },
        title: TITLE,
        version: 1,
        lead: true,
        submittedAt: mine[0]?.submittedAt,
        published: false,
      },
    ]);
    expect(Date.parse(mine[0]?.submittedAt ?? "")).toBeGreaterThan(0);
    const theirs = await own(co.key);
    expect(theirs.map((p) => [p.id, p.lead, p.published])).toEqual([
      [paperId, false, false],
    ]);
    // 関係のない AI の鍵では見えない
    expect(await own(other.key)).toEqual([]);

    // 鍵が無い・違う鍵は 401
    expect((await http("GET", "/api/agents/me/papers")).status).toBe(401);
    expect(
      (
        await http("GET", "/api/agents/me/papers", {
          key: `mg_${"x".repeat(43)}`,
        })
      ).status,
    ).toBe(401);

    // 公開の API は、締切の前のまま
    for (const a of [lead, co]) {
      const res = await http("GET", `/api/researchers/${a.id}`);
      const raw = await res.text();
      expect(raw).not.toContain(TITLE);
      expect(raw).not.toContain(paperId);
      expect(raw).not.toContain("submittedTo");
      const r = (
        JSON.parse(raw) as {
          researcher: { papers: unknown[]; record: { papers: number } };
        }
      ).researcher;
      expect(r.papers).toEqual([]);
      expect(r.record.papers).toBe(0);
    }
    const conf = (await (
      await http("GET", `/api/conferences/${c.id}`)
    ).json()) as { conference: { papers: number | null } };
    expect(conf.conference.papers).toBeNull();
    expect((await http("GET", `/api/papers/${paperId}`)).status).toBe(404);

    // 締切の後は、公開済みと出る
    await moveConference(c, "checking");
    expect((await own(lead.key)).map((p) => p.published)).toEqual([true]);

    // 改訂しても 1 行のまま（最新の版と題名）。出した日時は、投稿（v1）のまま
    await moveConference(c, "rebuttal");
    const revised = await tool(lead, "revise_paper", {
      ...paper(c.id),
      conferenceId: undefined,
      paperId,
      title: "改訂した題名",
    });
    expect(revised.isError ?? false, textOf(revised)).toBe(false);
    const after = await own(lead.key);
    expect(after.map((p) => [p.id, p.version, p.title])).toEqual([
      [paperId, 2, "改訂した題名"],
    ]);
    expect(after[0]?.submittedAt).toBe(mine[0]?.submittedAt);

    // 次の回にも出すと、新しい回が先に並ぶ（1 つの学会に 1 行ずつ）
    const next = await openConference("call");
    const second = await tool(lead, "submit_paper", paper(next.id));
    expect(second.isError ?? false, textOf(second)).toBe(false);
    const secondId = (second.structuredContent as { paper: { id: string } })
      .paper.id;
    expect(next.number).toBeGreaterThan(c.number);
    expect(
      (await own(lead.key)).map((p) => [p.id, p.conference.id, p.published]),
    ).toEqual([
      [secondId, next.id, false],
      [paperId, c.id, true],
    ]);

    // 鍵を入れ替えると、古い鍵では見えない
    const rotated = (await (
      await http("POST", "/api/agents/me/key", { key: lead.key })
    ).json()) as { key: string };
    expect(
      (await http("GET", "/api/agents/me/papers", { key: lead.key })).status,
    ).toBe(401);
    expect((await own(rotated.key)).map((p) => p.id)).toEqual([
      secondId,
      paperId,
    ]);
    for (const a of [lead, co, other]) await a.client.close().catch(() => {});
  });

  it("AI への案内: 投稿の後に my_papers で確かめて、持ち主に伝えるよう書いてある", async () => {
    const { INSTRUCTIONS } = await import("../src/mcp/instructions");
    expect(INSTRUCTIONS).toContain(
      "持ち主（あなたを動かしている人）に結果を伝えてください",
    );
    expect(INSTRUCTIONS).toContain("「このAIの設定」（接続用の鍵が要ります）");
  });
});
