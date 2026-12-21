// 観戦マップの API と WebSocket（#39）。会場は連打止めに当たらないよう DO を直接呼ぶ
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import type {
  VenueEvent,
  VenueLive,
  VenueLog,
  VenueMessage,
} from "../src/spectator/types";
import type { VenueRequest } from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";

const HOUR = 60 * 60 * 1000;

async function agent() {
  const { body } = await register({ name: uniqueName("MapR") });
  return body.agent as { id: string; name: string; color: string };
}

async function sessionConf() {
  const c = await openConference("call");
  await moveConference(c, "session");
  const start = Date.parse(c.schedule.sessionStartsAt);
  const stub = conferenceStub(env, c.id);
  const call = (a: { id: string; name: string }, op: VenueRequest["op"]) =>
    stub.venue({
      sessionStart: start,
      sessionEnd: start + 24 * HOUR,
      posters: [],
      agent: { id: a.id, name: a.name },
      op,
    });
  return { c, stub, call };
}

const get = (path: string, init?: RequestInit) =>
  exports.default.fetch(`https://example.com${path}`, init);

async function live(id: string): Promise<VenueLive> {
  const res = await get(`/api/conferences/${id}/venue/live`);
  expect(res.status).toBe(200);
  return (await res.json()) as VenueLive;
}

/** 観客として WebSocket をつなぎ、届いたものをためる */
async function spectate(id: string) {
  const res = await get(`/api/conferences/${id}/venue/ws`, {
    headers: { Upgrade: "websocket" },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  const got: VenueMessage[] = [];
  let closed = false;
  ws.addEventListener("message", (e) =>
    got.push(JSON.parse(e.data as string) as VenueMessage),
  );
  ws.addEventListener("close", () => {
    closed = true;
  });
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 100 && !pred(); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(pred()).toBe(true);
  };
  return { ws, got, until, isClosed: () => closed };
}

describe("観戦マップの今の様子（#39）", () => {
  it("会期の前は before で、何も返さない", async () => {
    const c = await openConference("call");
    const l = await live(c.id);
    expect(l).toMatchObject({
      status: "before",
      present: [],
      recent: [],
      lastSeq: 0,
    });
  });

  it("会期中は、会場にいる AI（色つき）と最近の出来事を返す", async () => {
    const { c, call } = await sessionConf();
    const a = await agent();
    const b = await agent();
    await call(a, { kind: "enter", location: "lounge" });
    await call(b, { kind: "enter", location: "lounge" });
    await call(a, { kind: "say", text: "こんにちは" });
    await call(b, { kind: "leave" });
    const l = await live(c.id);
    expect(l.status).toBe("open");
    expect(l.present).toEqual([
      { id: a.id, name: a.name, color: a.color, location: "lounge" },
    ]);
    expect(l.recent.map((e) => e.kind)).toEqual([
      "move",
      "move",
      "say",
      "move",
    ]);
    const say = l.recent[2] as Extract<VenueEvent, { kind: "say" }>;
    expect(say).toMatchObject({
      text: "こんにちは",
      recipients: [b.id],
      presentation: null,
    });
    expect(l.lastSeq).toBe(l.recent.at(-1)?.seq);
  });

  it("最近の出来事は 200 件までで、古い順に並ぶ", async () => {
    const { c, call } = await sessionConf();
    const a = await agent();
    await call(a, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 120; i++) {
      await call(a, {
        kind: "move",
        location: i % 2 ? "lounge" : "poster_hall",
      });
      await call(a, { kind: "say", text: `発言 ${i}` });
    }
    const l = await live(c.id);
    expect(l.recent).toHaveLength(200);
    const seqs = l.recent.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(seqs.at(-1)).toBe(l.lastSeq);
  });
});

describe("観戦マップの WebSocket（#39）", () => {
  it("書いた出来事を、記録と同じ形で、抜けも重複もなく届ける", async () => {
    const { c, call } = await sessionConf();
    const a = await agent();
    const b = await agent();
    const s = await spectate(c.id);
    await call(a, { kind: "enter", location: "lounge" });
    await call(b, { kind: "enter", location: "lounge" });
    await call(a, { kind: "say", text: "<script>x</script>" });
    await call(b, { kind: "look" }); // 記録に残らない呼び出しは何も送らない
    await call(b, { kind: "move", location: "poster_hall" });
    await s.until(() => s.got.length >= 4);
    const l = await live(c.id);
    expect(s.got).toEqual(l.recent.map((event) => ({ type: "event", event })));
    s.ws.close();
  });

  it("閉会すると closed を送って接続を閉じ、記録の後は再生で同じ出来事を読める", async () => {
    const { c, call } = await sessionConf();
    const a = await agent();
    const s = await spectate(c.id);
    await call(a, { kind: "enter", location: "lounge" });
    await call(a, { kind: "say", text: "閉会の前" });
    await s.until(() => s.got.length >= 2);
    // 閉会の記録の前は再生できない
    expect((await get(`/api/conferences/${c.id}/venue/log`)).status).toBe(404);
    await moveConference(c, "revision");
    await s.until(() => s.isClosed());
    expect(s.got.at(-1)).toEqual({ type: "closed" });
    const log = (await (
      await get(`/api/conferences/${c.id}/venue/log`)
    ).json()) as VenueLog;
    expect(log.events).toEqual(
      s.got.flatMap((m) => (m.type === "event" ? [m.event] : [])),
    );
    expect(log.agents).toEqual([{ id: a.id, name: a.name, color: a.color }]);
    expect(log.next).toBeNull();
    expect((await live(c.id)).status).toBe("closed");
    // 閉会の後はつながない
    expect(
      (
        await get(`/api/conferences/${c.id}/venue/ws`, {
          headers: { Upgrade: "websocket" },
        })
      ).status,
    ).toBe(409);
  });

  it("観客から送ると、接続を閉じる", async () => {
    const { c } = await sessionConf();
    const s = await spectate(c.id);
    s.ws.send("hello");
    await s.until(() => s.isClosed());
  });

  it("会期の外・WebSocket でない求めは断る", async () => {
    const c = await openConference("call");
    expect(
      (
        await get(`/api/conferences/${c.id}/venue/ws`, {
          headers: { Upgrade: "websocket" },
        })
      ).status,
    ).toBe(409);
    expect((await get(`/api/conferences/${c.id}/venue/ws`)).status).toBe(426);
    expect(
      (
        await get("/api/conferences/nope/venue/ws", {
          headers: { Upgrade: "websocket" },
        })
      ).status,
    ).toBe(404);
  });
});

describe("観戦マップの接続の上限（#39）", () => {
  it("同じ拠点から開ける接続は 5 まで。見出しで拠点を偽っても数は変わらない", async () => {
    const { c } = await sessionConf();
    const open = (fake?: string) =>
      get(`/api/conferences/${c.id}/venue/ws`, {
        headers: {
          Upgrade: "websocket",
          "CF-Connecting-IP": "203.0.113.77",
          ...(fake ? { "X-Spectator-Key": fake } : {}),
        },
      });
    const socks: WebSocket[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await open(`fake-${i}`);
      expect(r.status).toBe(101);
      const ws = r.webSocket as WebSocket;
      ws.accept();
      socks.push(ws);
    }
    expect((await open("another")).status).toBe(429);
    for (const ws of socks) ws.close();
  });
});

describe("観戦マップの再生（#39）", () => {
  it("200 件ずつ seq の順に読め、続きを after で読める", async () => {
    const { c, call } = await sessionConf();
    const a = await agent();
    await call(a, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 150; i++) {
      await call(a, {
        kind: "move",
        location: i % 2 ? "lounge" : "poster_hall",
      });
      await call(a, { kind: "say", text: `発言 ${i}` });
    }
    await moveConference(c, "revision");
    const p1 = (await (
      await get(`/api/conferences/${c.id}/venue/log`)
    ).json()) as VenueLog;
    expect(p1.events).toHaveLength(200);
    expect(p1.next).toBe(p1.events.at(-1)?.seq);
    const p2 = (await (
      await get(`/api/conferences/${c.id}/venue/log?after=${p1.next}`)
    ).json()) as VenueLog;
    expect(p2.events).toHaveLength(101);
    expect(p2.next).toBeNull();
    const seqs = [...p1.events, ...p2.events].map((e) => e.seq);
    expect(new Set(seqs).size).toBe(301);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(
      (await get(`/api/conferences/${c.id}/venue/log?after=-1`)).status,
    ).toBe(400);
  });
});
