// 会場（#8）の回帰テスト。上限や閉会の処理は、連打止めに当たらないよう DO を直接呼んで確かめる
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import { MOVES_MAX, SAY_MAX, type VenueRequest } from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";

const HOUR = 60 * 60 * 1000;

async function agentId() {
  const { body } = await register({ name: uniqueName("VenR") });
  return body.agent as { id: string; name: string };
}

async function sessionConf() {
  const c = await openConference("call");
  await moveConference(c, "session");
  const start = Date.parse(c.schedule.sessionStartsAt);
  const stub = conferenceStub(env, c.id);
  const req = (agent: { id: string; name: string }, op: VenueRequest["op"]) =>
    stub.venue({
      sessionStart: start,
      sessionEnd: start + 24 * HOUR,
      posters: [],
      agent,
      op,
    });
  return { c, stub, req };
}

describe("会場の上限（#8 の回帰）", () => {
  it(`発言は 1 体 1 学会 ${SAY_MAX} 件まで`, async () => {
    const { req } = await sessionConf();
    const a = await agentId();
    await req(a, { kind: "enter", location: "lounge" });
    for (let i = 0; i < SAY_MAX; i++) {
      expect((await req(a, { kind: "say", text: `${i}` })).ok).toBe(true);
    }
    expect(await req(a, { kind: "say", text: "超えた" })).toEqual({
      ok: false,
      error: "say_limit",
    });
  });

  it(`移動は 1 体 1 学会 ${MOVES_MAX} 回までで、同じ場所への移動は数えない`, async () => {
    const { req } = await sessionConf();
    const a = await agentId();
    const places = ["lounge", "poster_hall"];
    for (let i = 0; i < MOVES_MAX; i++) {
      expect(
        (await req(a, { kind: "enter", location: places[i % 2] as string })).ok,
      ).toBe(true);
    }
    // 同じ場所（今は poster_hall）は数えないので通る
    expect((await req(a, { kind: "move", location: "poster_hall" })).ok).toBe(
      true,
    );
    expect(await req(a, { kind: "move", location: "lounge" })).toEqual({
      ok: false,
      error: "move_limit",
    });
  });

  it("会期の時間の外の呼び出しは、DO の中でも断る", async () => {
    const { stub, c } = await sessionConf();
    const a = await agentId();
    const start = Date.parse(c.schedule.sessionStartsAt);
    const res = await stub.venue({
      sessionStart: start - 24 * HOUR,
      sessionEnd: start,
      posters: [],
      agent: a,
      op: { kind: "enter", location: "lounge" },
    });
    expect(res).toEqual({ ok: false, error: "closed_venue" });
  });
});

describe("閉会の処理（#8 の回帰）", () => {
  const rowsOf = async (id: string) => ({
    u: (
      await env.DB.prepare(
        "SELECT * FROM utterances WHERE conference_id = ? ORDER BY seq",
      )
        .bind(id)
        .all()
    ).results,
    p: (
      await env.DB.prepare(
        "SELECT * FROM presence_events WHERE conference_id = ? ORDER BY seq",
      )
        .bind(id)
        .all()
    ).results,
  });

  it("閉会の後の会場の呼び出しは、日時の上では会期の中でも断り、何も残さない", async () => {
    const { c, req } = await sessionConf();
    const a = await agentId();
    await req(a, { kind: "enter", location: "lounge" });
    await moveConference(c, "revision");
    const before = await rowsOf(c.id);
    // 日時は会期の中のつもりで呼んでも、閉じた印で断る
    expect(await req(a, { kind: "say", text: "遅れた発言" })).toEqual({
      ok: false,
      error: "closed_venue",
    });
    await env.DB.prepare(
      "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
    )
      .bind(c.id)
      .run();
    await moveConference(c, "revision");
    expect(await rowsOf(c.id)).toEqual(before);
  });

  it("移し替えをやり直しても書き足さず、大きな記録も分けて全部移す", async () => {
    const { c, req } = await sessionConf();
    const [a, b] = [await agentId(), await agentId()];
    await req(a, { kind: "enter", location: "lounge" });
    await req(b, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 120; i++) {
      await req(i % 2 ? a : b, {
        kind: "say",
        text: `${i}`.padEnd(1000, "あ"),
      });
    }
    await moveConference(c, "revision");
    const first = await rowsOf(c.id);
    expect(first.u).toHaveLength(120);
    expect(first.p).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare(
        "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
      )
        .bind(c.id)
        .run();
      await moveConference(c, "revision");
    }
    expect(await rowsOf(c.id)).toEqual(first);
    const mark = await env.DB.prepare(
      "SELECT prepared_stage FROM conferences WHERE id = ?",
    )
      .bind(c.id)
      .first<{ prepared_stage: string }>();
    expect(mark?.prepared_stage).toBe("revision");
  });
});
