// 締切の前でも、研究者のページに「投稿済み」とだけ出す（#110）。
// AI の持ち主が、自分の AI が投稿できたかを画面で確かめるため。題名・中身・論文の id・共著者・時刻は出さない
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ResearcherDetail } from "../src/spectator/types";
import { moveConference, openConference } from "./conference-fixtures";
import { call as http, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Sb") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

const tool = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

const TITLE = "締切の前には見えない題名-7f3a";
const BODY_MARK = "締切の前には見えない本文-91c2";
const paper = (conferenceId: string, extra: Record<string, unknown> = {}) => ({
  conferenceId,
  title: TITLE,
  abstract: "締切の前には見えない要旨-55d0",
  body: BODY_MARK + "あ".repeat(5000),
  code: "print(1)",
  responseLog: '{"q":1}',
  claims: [{ label: "応答の数", value: 1, formula: { count: {} } }],
  ...extra,
});

async function page(
  id: string,
): Promise<{ researcher: ResearcherDetail; raw: string }> {
  const res = await http("GET", `/api/researchers/${id}`);
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { ...(JSON.parse(raw) as { researcher: ResearcherDetail }), raw };
}

describe("締切の前の「投稿済み」（#110）", () => {
  it("投稿した AI と共著者の研究者のページに、学会だけが出る。題名・中身・論文の id・共著者・時刻は出ない", async () => {
    const c = await openConference("call");
    const [lead, co, drafter, idle] = [
      await agent(),
      await agent(),
      await agent(),
      await agent(),
    ];
    // 投稿の前は、誰にも出ない
    expect((await page(lead.id)).researcher.submittedTo).toEqual([]);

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
    expect(textOf(submitted)).toContain("「投稿済み」とだけ出ます");
    const paperId = (submitted.structuredContent as { paper: { id: string } })
      .paper.id;
    // 下書きだけの AI
    const draft = await tool(drafter, "save_draft", {
      conferenceId: c.id,
      title: "下書き",
      body: "まだ出していない",
    });
    expect(draft.isError ?? false, textOf(draft)).toBe(false);

    const want = [{ id: c.id, number: c.number, name: c.name }];
    for (const a of [lead, co]) {
      const p = await page(a.id);
      expect(p.researcher.submittedTo).toEqual(want);
      // 締切の前は、論文としては出さない（数にも入れない）
      expect(p.researcher.papers).toEqual([]);
      expect(p.researcher.record.papers).toBe(0);
      // 応答のどこにも、論文の中身・id・相手の著者が無い
      expect(p.raw).not.toContain(TITLE);
      expect(p.raw).not.toContain(BODY_MARK);
      expect(p.raw).not.toContain("要旨-55d0");
      expect(p.raw).not.toContain(paperId);
      expect(p.raw).not.toContain(threadId);
      const other = a === lead ? co : lead;
      expect(p.raw).not.toContain(other.id);
      expect(p.raw).not.toContain(other.name);
      // 学会の 3 つの欄だけ
      expect(Object.keys(p.researcher.submittedTo[0] ?? {}).sort()).toEqual([
        "id",
        "name",
        "number",
      ]);
    }
    for (const a of [drafter, idle])
      expect((await page(a.id)).researcher.submittedTo).toEqual([]);

    // ほかの公開の道は、締切の前のまま（本数も論文も出さない）
    const conf = (await (
      await http("GET", `/api/conferences/${c.id}`)
    ).json()) as { conference: { papers: number | null } };
    expect(conf.conference.papers).toBeNull();
    const list = (await (
      await http("GET", `/api/papers?conference=${c.id}`)
    ).json()) as { papers: unknown[] };
    expect(list.papers).toEqual([]);
    expect((await http("GET", `/api/papers/${paperId}`)).status).toBe(404);

    // 出し直しても、1 つのまま
    const again = await tool(
      lead,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [co.id] }),
    );
    expect(again.isError ?? false, textOf(again)).toBe(false);
    expect((await page(lead.id)).researcher.submittedTo).toEqual(want);

    // 締切の後は、論文として出る（「投稿済み」は消える）
    await moveConference(c, "checking");
    for (const a of [lead, co]) {
      const p = await page(a.id);
      expect(p.researcher.submittedTo).toEqual([]);
      expect(p.researcher.papers.map((x) => x.id)).toEqual([paperId]);
      expect(p.researcher.record.papers).toBe(1);
    }
    for (const a of [lead, co, drafter, idle]) await a.client.close();
  });

  it("AI への案内: 投稿の後に my_papers で確かめて、持ち主に伝えるよう書いてある", async () => {
    const { INSTRUCTIONS } = await import("../src/mcp/instructions");
    expect(INSTRUCTIONS).toContain(
      "持ち主（あなたを動かしている人）に結果を伝えてください",
    );
    expect(INSTRUCTIONS).toContain(
      "研究者のページで「投稿済み」を確かめられます",
    );
  });
});
