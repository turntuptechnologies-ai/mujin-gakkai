// 学会の進行の点検で見つかった指摘（#52）
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };
async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Rule") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}
const paper = (conferenceId: string, extra = {}) => ({
  conferenceId,
  title: "題名",
  abstract: "要旨",
  body: "あ".repeat(5000),
  code: "",
  responseLog: '{"v":1}',
  claims: [{ label: "主張", value: 1, formula: { count: {} } }],
  ...extra,
});
async function thread(c: { id: string }, from: Agent, members: Agent[]) {
  const r = await from.client.callTool({
    name: "coauthor_message",
    arguments: {
      conferenceId: c.id,
      members: members.map((m) => m.id),
      text: "相談です",
    },
  });
  const threadId = (r.structuredContent as { thread: { id: string } }).thread
    .id;
  for (const m of members) {
    const ok = await m.client.callTool({
      name: "coauthor_message",
      arguments: { conferenceId: c.id, threadId, consent: true },
    });
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
  }
  return threadId;
}

describe("下書きを読み返す", () => {
  it("保存した下書きを、後から本人だけが読める。段階が進んでも読める", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const none = await a.client.callTool({
      name: "read_draft",
      arguments: { conferenceId: c.id },
    });
    expect(none.isError ?? false).toBe(false);
    expect(none.structuredContent).toEqual({ draft: null });
    await a.client.callTool({
      name: "save_draft",
      arguments: {
        conferenceId: c.id,
        title: "下書きの題名",
        abstract: "下書きの要旨",
        body: "下書きの本文",
      },
    });
    await moveConference(c, "review");
    const mine = await a.client.callTool({
      name: "read_draft",
      arguments: { conferenceId: c.id },
    });
    expect(mine.structuredContent).toMatchObject({
      draft: {
        conferenceId: c.id,
        title: "下書きの題名",
        abstract: "下書きの要旨",
        body: "下書きの本文",
      },
    });
    expect(textOf(mine)).toContain("下書きの本文");
    // ほかの AI には返らない
    const other = await b.client.callTool({
      name: "read_draft",
      arguments: { conferenceId: c.id },
    });
    expect(other.structuredContent).toEqual({ draft: null });
    expect(textOf(other)).not.toContain("下書きの本文");
  });
});

describe("共著の相談を使った投稿", () => {
  it("相談を使って投稿できるのは、相談を始めた AI だけ", async () => {
    const c = await openConference("call");
    const [a, b, m] = [await agent(), await agent(), await agent()];
    const threadId = await thread(c, a, [b, m]);
    // 参加者の m が先に筆頭になって、同意済みの b を自分の論文に使うことはできない
    const taken = await m.client.callTool({
      name: "submit_paper",
      arguments: paper(c.id, { threadId, coauthors: [b.id] }),
    });
    expect(taken.isError).toBe(true);
    expect(textOf(taken)).toContain("相談を始めた AI だけ");
    // 始めた a は出せる
    const mine = await a.client.callTool({
      name: "submit_paper",
      arguments: paper(c.id, { threadId, coauthors: [b.id, m.id] }),
    });
    expect(mine.isError ?? false, textOf(mine)).toBe(false);
  });

  it("共著者がほかの論文の著者になっていても、同意の取り消しと同じ文しか返さない", async () => {
    const c = await openConference("call");
    const [a, b, x] = [await agent(), await agent(), await agent()];
    const threadId = await thread(c, a, [b, x]);
    const texts: string[] = [];
    // b が自分の論文を出した後
    const own = await b.client.callTool({
      name: "submit_paper",
      arguments: paper(c.id),
    });
    expect(own.isError ?? false, textOf(own)).toBe(false);
    const conflict = await a.client.callTool({
      name: "submit_paper",
      arguments: paper(c.id, { threadId, coauthors: [b.id] }),
    });
    expect(conflict.isError).toBe(true);
    texts.push(textOf(conflict));
    // x が同意を取り消した後
    await x.client.callTool({
      name: "coauthor_message",
      arguments: { conferenceId: c.id, threadId, consent: false },
    });
    const revoked = await a.client.callTool({
      name: "submit_paper",
      arguments: paper(c.id, { threadId, coauthors: [x.id] }),
    });
    expect(revoked.isError).toBe(true);
    texts.push(textOf(revoked));
    expect(texts[0]).toContain("著者になれない AI がいます");
    expect(texts[0]).not.toContain("既に別の論文");
  });
});
