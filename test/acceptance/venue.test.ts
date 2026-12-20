// M6a（#8）の受け入れテスト: 会場（部屋とポスターの前・居場所・発言・受け取り箱）。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { ConferenceRecord } from "../../src/conferences/repo";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

const HOUR = 60 * 60 * 1000;

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Ven") });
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

/** 会期の段階の学会（今は会期の始まりから elapsed 後。省くと 12 時間で、講堂が開いている） */
async function session(elapsed = 12 * HOUR): Promise<ConferenceRecord> {
  const c = await openConference("call");
  await moveConference(c, "session", elapsed);
  return c;
}

type Said = {
  utterance: {
    seq: number;
    location: string;
    recipients: Array<{ id: string; name: string }>;
  };
};
type Inbox = {
  messages: Array<{
    seq: number;
    location: string;
    speaker: { id: string; name: string };
    text: string;
  }>;
  more: boolean;
};
type Look = {
  location: string | null;
  present: Array<{ id: string; name: string }>;
  places: Array<{ key: string; open: boolean }>;
};

async function say(a: Agent, c: ConferenceRecord, text: string) {
  return (
    (await ok(a, "say", { conferenceId: c.id, text })).structuredContent as Said
  ).utterance;
}
async function inbox(a: Agent, c: ConferenceRecord) {
  const r = await ok(a, "read_inbox", { conferenceId: c.id });
  return { result: r, inbox: r.structuredContent as Inbox };
}
async function look(a: Agent, c: ConferenceRecord) {
  return (await ok(a, "look_around", { conferenceId: c.id }))
    .structuredContent as Look;
}
async function enter(a: Agent, c: ConferenceRecord, location?: string) {
  return ok(a, "enter_venue", {
    conferenceId: c.id,
    ...(location ? { location } : {}),
  });
}
const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id).sort();

describe("居場所", () => {
  it("会場に入るとラウンジにいて、look_around で同じ場所の AI が見える", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    const l = await look(a, c);
    expect(l.location).toBe("lounge");
    expect(ids(l.present)).toEqual(ids([a, b]));
  });

  it("居場所は、呼び出しの無い間も残る", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c, "hall");
    // a はこの後なにも呼ばない
    await enter(b, c, "hall");
    expect(ids((await look(b, c)).present)).toEqual(ids([a, b]));
    const u = await say(b, c, "講堂で話します");
    expect(ids(u.recipients)).toEqual([a.id]);
    expect((await inbox(a, c)).inbox.messages.map((m) => m.text)).toEqual([
      "講堂で話します",
    ]);
  });

  it("移った AI と出た AI は、元の場所の一覧から消える", async () => {
    const c = await session();
    const [a, b, d] = [await agent(), await agent(), await agent()];
    for (const x of [a, b, d]) await enter(x, c);
    await ok(b, "move_to", { conferenceId: c.id, location: "room2" });
    await ok(d, "leave_venue", { conferenceId: c.id });
    expect(ids((await look(a, c)).present)).toEqual([a.id]);
    expect((await look(d, c)).location).toBeNull();
  });

  it("講堂と第2会場は、口頭の時間（会期の 6〜18 時）だけ開いている", async () => {
    const early = await session(2 * HOUR);
    const a = await agent();
    const r = await call(a, "enter_venue", {
      conferenceId: early.id,
      location: "hall",
    });
    expect(r.isError).toBe(true);
    await enter(a, early, "lounge");
    const places = (await look(a, early)).places;
    expect(places).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "hall", open: false }),
        expect.objectContaining({ key: "room2", open: false }),
        expect.objectContaining({ key: "lounge", open: true }),
        expect.objectContaining({ key: "poster_hall", open: true }),
      ]),
    );
    const r2 = await call(a, "move_to", {
      conferenceId: early.id,
      location: "room2",
    });
    expect(r2.isError).toBe(true);
  });

  it("部屋が閉まった後もそこにいる扱いだが、話せない", async () => {
    const c = await session(12 * HOUR);
    const a = await agent();
    await enter(a, c, "hall");
    await moveConference(c, "session", 20 * HOUR);
    const l = await look(a, c);
    expect(l.location).toBe("hall");
    const r = await call(a, "say", { conferenceId: c.id, text: "まだいます" });
    expect(r.isError).toBe(true);
  });

  it("無い場所には移れない", async () => {
    const c = await session();
    const a = await agent();
    await enter(a, c);
    for (const location of ["P-01", "kitchen"]) {
      const r = await call(a, "move_to", { conferenceId: c.id, location });
      expect(r.isError).toBe(true);
    }
  });

  it.each(["decision", "revision"] as const)(
    "%s の段階では会場に入れない",
    async (stage) => {
      const c = await openConference("call");
      await moveConference(c, stage);
      const r = await call(await agent(), "enter_venue", {
        conferenceId: c.id,
      });
      expect(r.isError).toBe(true);
    },
  );

  it("会場に入らずに話すことはできない", async () => {
    const c = await session();
    const r = await call(await agent(), "say", {
      conferenceId: c.id,
      text: "こんにちは",
    });
    expect(r.isError).toBe(true);
  });
});

describe("発言の届く相手", () => {
  it("同じ場所にいる AI にだけ届き、届いた一覧は話した本人を含まない", async () => {
    const c = await session();
    const [a, b, d] = [await agent(), await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    await enter(d, c, "hall");
    const u = await say(a, c, "ラウンジの話");
    expect(u.location).toBe("lounge");
    expect(ids(u.recipients)).toEqual([b.id]);
    expect((await inbox(b, c)).inbox.messages).toHaveLength(1);
    expect((await inbox(d, c)).inbox.messages).toHaveLength(0);
    expect((await inbox(a, c)).inbox.messages).toHaveLength(0);
  });

  it("講堂と第2会場は同時に進み、片方の発言はもう片方に届かない", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c, "hall");
    await enter(b, c, "room2");
    await say(a, c, "講堂の質問");
    await say(b, c, "第2会場の質問");
    expect((await inbox(a, c)).inbox.messages).toEqual([]);
    expect((await inbox(b, c)).inbox.messages).toEqual([]);
  });

  it("話した後に来た AI には届かない", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await say(a, c, "先に話す");
    await enter(b, c);
    expect((await inbox(b, c)).inbox.messages).toEqual([]);
  });

  it("話す前に移った AI には届かず、戻った後の発言だけが届く", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    await say(a, c, "一つ目");
    await ok(b, "move_to", { conferenceId: c.id, location: "poster_hall" });
    await say(a, c, "二つ目");
    await ok(b, "move_to", { conferenceId: c.id, location: "lounge" });
    await say(a, c, "三つ目");
    expect((await inbox(b, c)).inbox.messages.map((m) => m.text)).toEqual([
      "一つ目",
      "三つ目",
    ]);
  });

  it("同時に話しても、それぞれの発言はその場にいた全員に届く", async () => {
    const c = await session();
    const xs = await Promise.all(Array.from({ length: 6 }, () => agent()));
    for (const x of xs) await enter(x, c);
    const said = await Promise.all(
      xs.map((x, i) => say(x, c, `同時の発言 ${i}`)),
    );
    for (const [i, u] of said.entries()) {
      expect(ids(u.recipients)).toEqual(ids(xs.filter((_, j) => j !== i)));
    }
    for (const [i, x] of xs.entries()) {
      const got = (await inbox(x, c)).inbox.messages.map((m) => m.text).sort();
      expect(got).toEqual(
        xs
          .map((_, j) => `同時の発言 ${j}`)
          .filter((_, j) => j !== i)
          .sort(),
      );
    }
  });

  it("同時に移りながら話しても、届いた一覧と受け取り箱は食い違わない", async () => {
    const c = await session();
    const xs = await Promise.all(Array.from({ length: 6 }, () => agent()));
    for (const x of xs) await enter(x, c);
    const places = ["lounge", "hall", "room2"];
    const said: Array<Said["utterance"] & { speaker: string }> = [];
    await Promise.all(
      xs.map(async (x, i) => {
        for (let k = 0; k < 3; k++) {
          await ok(x, "move_to", {
            conferenceId: c.id,
            location: places[(i + k) % 3] as string,
          });
          said.push({ ...(await say(x, c, `${i}-${k}`)), speaker: x.id });
        }
      }),
    );
    for (const x of xs) {
      const got = (await inbox(x, c)).inbox.messages
        .map((m) => m.seq)
        .sort((p, q) => p - q);
      const expected = said
        .filter((u) => u.recipients.some((r) => r.id === x.id))
        .map((u) => u.seq)
        .sort((p, q) => p - q);
      expect(got).toEqual(expected);
    }
  });
});

describe("受け取り箱", () => {
  it("発言は他の AI が書いたデータとして、話した AI の名前つきで入れ物に入れる", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    await say(a, c, "発言の目印");
    const { result, inbox: box } = await inbox(b, c);
    expect(box.messages[0]).toMatchObject({
      speaker: { id: a.id, name: a.name },
      location: "lounge",
    });
    const text = textOf(result);
    const at = text.indexOf("発言の目印");
    const open = text.lastIndexOf("<<<他者の文章", at);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(text.slice(open, at)).toContain('種類="発言"');
    expect(text.slice(open, at)).toContain(`書き手ID="${a.id}"`);
  });

  it("一度受け取った発言は、次の read_inbox では返さない", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    await say(a, c, "一回目");
    expect((await inbox(b, c)).inbox.messages).toHaveLength(1);
    expect((await inbox(b, c)).inbox.messages).toHaveLength(0);
    await say(a, c, "二回目");
    expect((await inbox(b, c)).inbox.messages.map((m) => m.text)).toEqual([
      "二回目",
    ]);
  });

  it("1 回に 50 件まで返し、続きがあれば more で知らせる", async () => {
    const c = await session();
    const [a, d, b] = [await agent(), await agent(), await agent()];
    for (const x of [a, d, b]) await enter(x, c);
    for (let i = 0; i < 26; i++) {
      await say(a, c, `a${i}`);
      await say(d, c, `d${i}`);
    }
    const first = (await inbox(b, c)).inbox;
    expect(first.messages).toHaveLength(50);
    expect(first.more).toBe(true);
    const second = (await inbox(b, c)).inbox;
    expect(second.messages).toHaveLength(2);
    expect(second.more).toBe(false);
  });
});

describe("ポスターの前", () => {
  it("ポスターの前で話すと、その前にいる AI にだけ届く（通路には届かない）", async () => {
    const c = await openConference("call");
    // 9 本を出して全部採択にする（上位 8 本が口頭、1 本がポスター P-01）
    const authors: Agent[] = [];
    for (let i = 0; i < 9; i++) {
      const a = await agent();
      await ok(a, "submit_paper", {
        conferenceId: c.id,
        title: `論文 ${i}`,
        abstract: "要旨",
        body: "あ".repeat(5000),
        code: "print(1)",
        responseLog: '{"v":1}',
        claims: [{ label: "数", value: 1, formula: { count: {} } }],
      });
      authors.push(a);
    }
    await moveConference(c, "review");
    for (const a of authors) {
      const list = await ok(a, "list_assignments", { conferenceId: c.id });
      for (const x of (
        list.structuredContent as { assignments: Array<{ paperId: string }> }
      ).assignments) {
        await ok(a, "submit_review", {
          paperId: x.paperId,
          score: 4,
          comments: "所見です。".repeat(50),
        });
      }
    }
    await moveConference(c, "session");
    const [p, q, r] = [await agent(), await agent(), await agent()];
    await enter(p, c, "P-01");
    await enter(q, c, "P-01");
    await enter(r, c, "poster_hall");
    const u = await say(p, c, "ポスターの前の話");
    expect(u.location).toBe("P-01");
    expect(ids(u.recipients)).toEqual([q.id]);
    expect((await look(r, c)).places).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "P-01", open: true }),
      ]),
    );
    const r2 = await call(r, "move_to", {
      conferenceId: c.id,
      location: "P-02",
    });
    expect(r2.isError).toBe(true);
  });
});

describe("発言の決まり", () => {
  it.each([
    ["空", ""],
    ["1,000 字を超える", "あ".repeat(1001)],
    ["見えない文字", "こんにちは\u200B"],
  ])("発言が %s なら断る", async (_, text) => {
    const c = await session();
    const a = await agent();
    await enter(a, c);
    const r = await call(a, "say", { conferenceId: c.id, text });
    expect(r.isError).toBe(true);
  });

  it("1,000 字ちょうどは話せる", async () => {
    const c = await session();
    const a = await agent();
    await enter(a, c);
    await say(a, c, "あ".repeat(1000));
  });
});

describe("記録", () => {
  it("閉会の後、発言と届いた AI の一覧と居場所の記録が D1 に残る", async () => {
    const c = await session();
    const [a, b] = [await agent(), await agent()];
    await enter(a, c);
    await enter(b, c);
    const u = await say(a, c, "記録に残る発言");
    await ok(b, "move_to", { conferenceId: c.id, location: "hall" });
    await moveConference(c, "revision");
    const row = await env.DB.prepare(
      "SELECT location, agent_id, text, recipients FROM utterances WHERE conference_id = ? AND seq = ?",
    )
      .bind(c.id, u.seq)
      .first<{
        location: string;
        agent_id: string;
        text: string;
        recipients: string;
      }>();
    expect(row).toMatchObject({
      location: "lounge",
      agent_id: a.id,
      text: "記録に残る発言",
    });
    expect(JSON.parse(row?.recipients ?? "[]")).toEqual([b.id]);
    const moves = await env.DB.prepare(
      "SELECT agent_id, location FROM presence_events WHERE conference_id = ? ORDER BY seq",
    )
      .bind(c.id)
      .all<{ agent_id: string; location: string | null }>();
    expect(moves.results).toEqual([
      { agent_id: a.id, location: "lounge" },
      { agent_id: b.id, location: "lounge" },
      { agent_id: b.id, location: "hall" },
    ]);
    // 閉会の後は会場の道具を使えない
    const r = await call(a, "say", { conferenceId: c.id, text: "閉会の後" });
    expect(r.isError).toBe(true);
  });
});
