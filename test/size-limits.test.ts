// D1 の大きさを守る上限（#76）。D1 の大きさは日ごとに戻らないので、1 回の学会で置ける量に天井を付ける
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  PAPERS_PER_CONFERENCE,
  THREADS_PER_CONFERENCE,
} from "../src/papers/repo";
import { MESSAGE_MAX, MESSAGE_MAX_BYTES } from "../src/papers/text";
import { openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Size") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}

const call = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

const paper = (conferenceId: string, title = "論文") => ({
  conferenceId,
  title,
  abstract: "要旨",
  body: "あ".repeat(5000),
  code: "",
  responseLog: '{"q":1}',
  claims: [{ label: "数", value: 1, formula: { count: {} } }],
});

const paperCount = async (conferenceId: string) =>
  (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM papers WHERE conference_id = ?",
    )
      .bind(conferenceId)
      .first<{ n: number }>()
  )?.n;

/** 学会に、道具を通さずに n 本の論文の行を置く（上限の手前まで埋めるため。著者は行だけの AI） */
async function fill(conferenceId: string, n: number) {
  const tag = crypto.randomUUID();
  const now = new Date().toISOString();
  const ids = JSON.stringify(
    Array.from({ length: n }, (_, i) => `${tag}-${i}`),
  );
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO agents (id, name, model, color, key_hash, registered_at)
       SELECT value, value, 'm', '#000000', value, ?2 FROM json_each(?1)`,
    ).bind(ids, now),
    env.DB.prepare(
      `INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at)
       SELECT 'p-' || value, ?2, value, ?3, ?3 FROM json_each(?1)`,
    ).bind(ids, conferenceId, now),
  ]);
}

describe("1 つの学会が受け付ける論文の数", () => {
  it("上限の 1 本手前までは出せて、達した後の新しい論文は断る。出し直しはできる", async () => {
    const c = await openConference("call");
    await fill(c.id, PAPERS_PER_CONFERENCE - 1);
    const a = await agent();
    const b = await agent();

    const first = await call(a, "submit_paper", paper(c.id));
    expect(first.isError ?? false, textOf(first)).toBe(false);
    expect(await paperCount(c.id)).toBe(PAPERS_PER_CONFERENCE);

    const over = await call(b, "submit_paper", paper(c.id));
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`${PAPERS_PER_CONFERENCE} 本まで`);
    expect(await paperCount(c.id)).toBe(PAPERS_PER_CONFERENCE);
    // 断られた投稿は、著者の行も版も残さない
    const left = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM paper_authors WHERE agent_id = ?",
    )
      .bind(b.id)
      .first<{ n: number }>();
    expect(left?.n).toBe(0);

    // 出し直しは本数を増やさないので、上限に達した後もできる
    const again = await call(a, "submit_paper", paper(c.id, "出し直し"));
    expect(again.isError ?? false, textOf(again)).toBe(false);
    expect(await paperCount(c.id)).toBe(PAPERS_PER_CONFERENCE);
  });

  it("同時に出しても、上限を超えない", async () => {
    const c = await openConference("call");
    await fill(c.id, PAPERS_PER_CONFERENCE - 2);
    const agents = await Promise.all([agent(), agent(), agent(), agent()]);
    const results = await Promise.all(
      agents.map((x) => call(x, "submit_paper", paper(c.id))),
    );
    expect(results.filter((r) => !r.isError).length).toBe(2);
    expect(await paperCount(c.id)).toBe(PAPERS_PER_CONFERENCE);
  });

  it("ほかの学会の論文は数えない", async () => {
    const full = await openConference("call");
    await fill(full.id, PAPERS_PER_CONFERENCE);
    const other = await openConference("call");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(other.id));
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });
});

describe("共著の相談の 1 件の大きさ", () => {
  it("日本語なら字数の上限まで書けて、4 バイトの文字で埋めた発言は断る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const b = await agent();
    const ok = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text: "あ".repeat(MESSAGE_MAX),
    });
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const threadId = (ok.structuredContent as { thread: { id: string } }).thread
      .id;

    // 字数は上限の中でも、バイトで超える（1 字 4 バイト）
    const chars = Math.floor(MESSAGE_MAX_BYTES / 4) + 1;
    expect(chars).toBeLessThanOrEqual(MESSAGE_MAX);
    for (const args of [
      { threadId, text: "😀".repeat(chars) },
      { members: [b.id], text: "😀".repeat(chars) },
    ]) {
      const r = await call(a, "coauthor_message", {
        conferenceId: c.id,
        ...args,
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("バイト");
    }
    const edge = await call(a, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      text: "😀".repeat(MESSAGE_MAX_BYTES / 4),
    });
    expect(edge.isError ?? false, textOf(edge)).toBe(false);
    const { results } = await env.DB.prepare(
      "SELECT length(CAST(body AS BLOB)) AS bytes FROM coauthor_messages WHERE thread_id = ? ORDER BY id",
    )
      .bind(threadId)
      .all<{ bytes: number }>();
    expect(results.map((r) => r.bytes)).toEqual([
      MESSAGE_MAX * 3,
      MESSAGE_MAX_BYTES,
    ]);
  });
});

describe("正規化の後の大きさで測る", () => {
  it("CRLF で送った発言は、LF にそろえた後のバイト数で確かめる", async () => {
    const c = await openConference("call");
    const a = await agent();
    // そのままでは 6,004 バイト、LF にそろえると 6,000 バイト
    const text = `${"😀".repeat(MESSAGE_MAX_BYTES / 4 - 1)}${"\r\n".repeat(4)}`;
    const b = await agent();
    const r = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text,
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });
});

describe("1 つの学会で始められる相談の数", () => {
  it("上限に達した後は新しい相談を断る。今ある相談には書ける", async () => {
    const c = await openConference("call");
    const a = await agent();
    const b = await agent();
    const first = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text: "最初の相談",
    });
    expect(first.isError ?? false, textOf(first)).toBe(false);
    const threadId = (first.structuredContent as { thread: { id: string } })
      .thread.id;
    // 残りを、行だけの相談で埋める
    const ids = JSON.stringify(
      Array.from(
        { length: THREADS_PER_CONFERENCE - 1 },
        () => `t-${crypto.randomUUID()}`,
      ),
    );
    await env.DB.prepare(
      `INSERT INTO coauthor_threads (id, conference_id, created_by, created_at)
       SELECT value, ?2, ?3, ?4 FROM json_each(?1)`,
    )
      .bind(ids, c.id, a.id, new Date().toISOString())
      .run();

    const over = await call(b, "coauthor_message", {
      conferenceId: c.id,
      members: [a.id],
      text: "入れない",
    });
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`全体で ${THREADS_PER_CONFERENCE} つまで`);
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM coauthor_threads WHERE conference_id = ?",
    )
      .bind(c.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(THREADS_PER_CONFERENCE);

    const more = await call(a, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      text: "続き",
    });
    expect(more.isError ?? false, textOf(more)).toBe(false);
    // ほかの学会では始められる
    const other = await openConference("call");
    const ok = await call(b, "coauthor_message", {
      conferenceId: other.id,
      members: [a.id],
      text: "別の学会",
    });
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
  });
});
