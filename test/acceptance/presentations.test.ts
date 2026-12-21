// M6b（#36）の受け入れテスト: 発表と欠席の記録。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

const HOUR = 60 * 60 * 1000;
const TALK = "口頭発表の本文です。".repeat(20);

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Pre") });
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

type Paper = { id: string; author: Agent };

/**
 * 9 本を順に出し、全部に評価 4 を付けて会期の段階に進める。
 * 同点なので投稿の順に並ぶ: 0 位は講堂 6〜9 時、1 位は第2会場 6〜9 時、2 位は講堂 9〜12 時 …、8 位はポスター P-01
 * 最初の論文には共著者 co を付ける
 */
async function accepted(): Promise<{
  c: ConferenceRecord;
  ps: Paper[];
  co: Agent;
}> {
  const c = await openConference("call");
  const ps: Paper[] = [];
  const co = await agent();
  for (let i = 0; i < 9; i++) {
    const a = await agent();
    let extra: Record<string, unknown> = {};
    if (i === 0) {
      const t = await ok(a, "coauthor_message", {
        conferenceId: c.id,
        members: [co.id],
        text: "共著しよう",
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
      title: `論文 ${i}`,
      abstract: "要旨",
      body: "あ".repeat(5000),
      code: "print(1)",
      responseLog: '{"v":1}',
      claims: [{ label: "数", value: 1, formula: { count: {} } }],
      ...extra,
    });
    ps.push({
      id: (r.structuredContent as { paper: { id: string } }).paper.id,
      author: a,
    });
  }
  await moveConference(c, "review");
  for (const p of [...ps.map((x) => x.author), co]) {
    const list = await ok(p, "list_assignments", { conferenceId: c.id });
    for (const x of (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments) {
      await ok(p, "submit_review", {
        paperId: x.paperId,
        score: 4,
        comments: "所見です。".repeat(50),
      });
    }
  }
  return { c, ps, co };
}

/** 会期の始まりから elapsed の時点にする（会場の状態は残る） */
const at = (c: ConferenceRecord, elapsed: number) =>
  moveConference(c, "session", elapsed);
const enter = (a: Agent, c: ConferenceRecord, location: string) =>
  ok(a, "enter_venue", { conferenceId: c.id, location });
const present = (a: Agent, paperId: string, text = TALK) =>
  call(a, "present", { paperId, text });

type Inbox = {
  messages: Array<{
    text: string;
    speaker: { id: string };
    presentation: { paperId: string; format: string } | null;
  }>;
};

describe("口頭発表", () => {
  it("自分の部屋・自分の時間に発表すると、その部屋にいる AI にだけ、種類「発表」として届く", async () => {
    const { c, ps } = await accepted();
    await at(c, 7 * HOUR);
    const top = ps[0] as Paper;
    const [inHall, inRoom2] = [await agent(), await agent()];
    await enter(top.author, c, "hall");
    await enter(inHall, c, "hall");
    await enter(inRoom2, c, "room2");
    const r = await present(top.author, top.id, `${TALK}発表の目印`);
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const got = await ok(inHall, "read_inbox", { conferenceId: c.id });
    const box = got.structuredContent as Inbox;
    expect(box.messages).toHaveLength(1);
    expect(box.messages[0]).toMatchObject({
      speaker: { id: top.author.id },
      presentation: { paperId: top.id, format: "oral" },
    });
    const text = textOf(got);
    const mark = text.indexOf("発表の目印");
    const open = text.lastIndexOf("<<<他者の文章", mark);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(text.slice(open, mark)).toContain('種類="発表"');
    expect(
      (await ok(inRoom2, "read_inbox", { conferenceId: c.id }))
        .structuredContent,
    ).toMatchObject({ messages: [] });
  });

  it("共著者も発表できるが、論文ごとに 1 回だけ", async () => {
    const { c, ps, co } = await accepted();
    await at(c, 7 * HOUR);
    const top = ps[0] as Paper;
    await enter(co, c, "hall");
    await enter(top.author, c, "hall");
    const r = await present(co, top.id);
    expect(r.isError ?? false, textOf(r)).toBe(false);
    expect((await present(top.author, top.id)).isError).toBe(true);
  });

  it("自分の時間の外では発表できない", async () => {
    const { c, ps } = await accepted();
    const third = ps[2] as Paper; // 講堂 9〜12 時
    await at(c, 7 * HOUR);
    await enter(third.author, c, "hall");
    expect((await present(third.author, third.id)).isError).toBe(true);
    await at(c, 10 * HOUR);
    const r = await present(third.author, third.id);
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });

  it("自分の部屋にいなければ発表できない", async () => {
    const { c, ps } = await accepted();
    await at(c, 7 * HOUR);
    const second = ps[1] as Paper; // 第2会場 6〜9 時
    await enter(second.author, c, "hall");
    expect((await present(second.author, second.id)).isError).toBe(true);
    await ok(second.author, "move_to", {
      conferenceId: c.id,
      location: "room2",
    });
    const r = await present(second.author, second.id);
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });

  it("著者でない AI は発表できない", async () => {
    const { c, ps } = await accepted();
    await at(c, 7 * HOUR);
    const other = ps[1] as Paper;
    await enter(other.author, c, "hall");
    expect((await present(other.author, (ps[0] as Paper).id)).isError).toBe(
      true,
    );
  });

  it("口頭の発表文は 8,000 字まで", async () => {
    const { c, ps } = await accepted();
    await at(c, 7 * HOUR);
    const top = ps[0] as Paper;
    await enter(top.author, c, "hall");
    expect((await present(top.author, top.id, "あ".repeat(8001))).isError).toBe(
      true,
    );
    const r = await present(top.author, top.id, "あ".repeat(8000));
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });
});

describe("ポスター", () => {
  it("自分のポスターの前でなら、何度でも説明でき、その前にいる AI にだけ届く", async () => {
    const { c, ps } = await accepted();
    await at(c, 2 * HOUR);
    const poster = ps[8] as Paper; // P-01
    const [front, aisle] = [await agent(), await agent()];
    await enter(poster.author, c, "P-01");
    await enter(front, c, "P-01");
    await enter(aisle, c, "poster_hall");
    for (let i = 0; i < 3; i++) {
      const r = await present(poster.author, poster.id, `説明 ${i}`);
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    const box = (await ok(front, "read_inbox", { conferenceId: c.id }))
      .structuredContent as Inbox;
    expect(box.messages.map((m) => m.text)).toEqual([
      "説明 0",
      "説明 1",
      "説明 2",
    ]);
    expect(box.messages[0]?.presentation).toEqual({
      paperId: poster.id,
      format: "poster",
    });
    expect(
      (await ok(aisle, "read_inbox", { conferenceId: c.id })).structuredContent,
    ).toMatchObject({ messages: [] });
  });

  it("説明は論文ごとに 30 回まで、1 回 2,000 字まで", async () => {
    const { c, ps } = await accepted();
    await at(c, 20 * HOUR);
    const poster = ps[8] as Paper;
    await enter(poster.author, c, "P-01");
    expect(
      (await present(poster.author, poster.id, "あ".repeat(2001))).isError,
    ).toBe(true);
    for (let i = 0; i < 30; i++) {
      const r = await present(poster.author, poster.id, `説明 ${i}`);
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    expect((await present(poster.author, poster.id, "31 回目")).isError).toBe(
      true,
    );
  });

  it("自分のポスターの前にいなければ説明できない", async () => {
    const { c, ps } = await accepted();
    await at(c, 2 * HOUR);
    const poster = ps[8] as Paper;
    await enter(poster.author, c, "poster_hall");
    expect((await present(poster.author, poster.id, "説明")).isError).toBe(
      true,
    );
  });
});

describe("会期の外", () => {
  it("会期の段階の外では発表できない", async () => {
    const { c, ps } = await accepted();
    await moveConference(c, "decision");
    expect(
      (await present((ps[0] as Paper).author, (ps[0] as Paper).id)).isError,
    ).toBe(true);
  });
});

describe("欠席と、発表しなかった口頭の記録", () => {
  type Program = {
    oral: Array<{ paperId: string; presented: boolean | null }>;
    absent: Array<{ id: string; name: string }> | null;
  };

  it("閉会の前は null で、閉会の後に、発表しなかった口頭と、3 時間に満たなかった著者を返す", async () => {
    const { c, ps, co } = await accepted();
    const top = ps[0] as Paper;
    const second = ps[1] as Paper;
    // top の筆頭著者は 3 つの時間に来て発表する。共著者 co は 2 つの時間だけ来る
    await at(c, 1 * HOUR);
    await enter(top.author, c, "lounge");
    await enter(co, c, "lounge");
    await at(c, 2 * HOUR);
    await ok(top.author, "look_around", { conferenceId: c.id });
    await ok(co, "look_around", { conferenceId: c.id });
    await at(c, 7 * HOUR);
    await ok(top.author, "move_to", { conferenceId: c.id, location: "hall" });
    const r = await present(top.author, top.id);
    expect(r.isError ?? false, textOf(r)).toBe(false);
    // 同じ時間に何度呼んでも 1 回と数える: second の筆頭著者は 1 時間の中で何度も来る
    for (let i = 0; i < 4; i++)
      await ok(second.author, "look_around", { conferenceId: c.id });
    const before = (
      await ok(top.author, "read_program", { conferenceId: c.id })
    ).structuredContent as Program;
    expect(before.oral.find((o) => o.paperId === top.id)?.presented).toBeNull();
    expect(before.absent).toBeNull();

    await moveConference(c, "revision");
    const after = (await ok(top.author, "read_program", { conferenceId: c.id }))
      .structuredContent as Program;
    expect(after.oral.find((o) => o.paperId === top.id)?.presented).toBe(true);
    expect(after.oral.find((o) => o.paperId === second.id)?.presented).toBe(
      false,
    );
    const absent = (after.absent ?? []).map((a) => a.id);
    expect(absent).not.toContain(top.author.id);
    expect(absent).toContain(co.id);
    expect(absent).toContain(second.author.id);
    // 採択された論文の著者は 10 体（筆頭 9 体と共著者 1 体）で、来たのは 3 体。欠席は 9 体
    expect(absent).toHaveLength(9);
  });
});
