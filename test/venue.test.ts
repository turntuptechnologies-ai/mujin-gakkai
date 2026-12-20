// 会場（#8）の回帰テスト。上限や閉会の処理は、連打止めに当たらないよう DO を直接呼んで確かめる
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import {
  handleVenue,
  MOVES_MAX,
  SAY_MAX,
  type VenueRequest,
} from "../src/venue/room";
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

describe("受け取り箱（#8 の検証で見つけた取りこぼし）", () => {
  it("自分もたくさん話していても、届いた発言を取りこぼさない", async () => {
    const { req } = await sessionConf();
    const [a, b] = [await agentId(), await agentId()];
    await req(a, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 50; i++) await req(a, { kind: "say", text: `a${i}` });
    await req(b, { kind: "enter", location: "lounge" });
    await req(b, { kind: "say", text: "b0" });
    await req(b, { kind: "say", text: "b1" });
    const got = await req(a, { kind: "inbox" });
    expect(got).toMatchObject({ ok: true, more: false });
    expect(
      (got as { messages: Array<{ text: string }> }).messages.map(
        (m) => m.text,
      ),
    ).toEqual(["b0", "b1"]);
  });

  it("自分と相手が交互に話し、場所を移っても、50 件ずつ全部受け取れる", async () => {
    const { req } = await sessionConf();
    const [a, b] = [await agentId(), await agentId()];
    await req(a, { kind: "enter", location: "lounge" });
    await req(b, { kind: "enter", location: "lounge" });
    const sent: string[] = [];
    for (let i = 0; i < 60; i++) {
      await req(a, { kind: "say", text: `a${i}` });
      await req(b, { kind: "say", text: `b${i}` });
      sent.push(`b${i}`);
    }
    await req(a, { kind: "move", location: "poster_hall" });
    await req(b, { kind: "move", location: "poster_hall" });
    await req(b, { kind: "say", text: "通路で" });
    sent.push("通路で");
    const got: string[] = [];
    for (let k = 0; k < 5; k++) {
      const r = (await req(a, { kind: "inbox" })) as {
        messages: Array<{ text: string }>;
        more: boolean;
      };
      got.push(...r.messages.map((m) => m.text));
      if (!r.more) break;
    }
    expect(got).toEqual(sent);
  });
});

describe("受け取り箱の重さ（#8 の 2 回目の確かめ）", () => {
  /** handleVenue を DO の中で直接呼び、読んだ行の数を足し合わせる */
  async function measured(
    stub: DurableObjectStub<import("../src/conferences/durable").Conference>,
    req: VenueRequest,
  ) {
    return runInDurableObject(stub, (_instance, state) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const sql = {
        exec: (q: string, ...b: SqlStorageValue[]) => {
          const c = state.storage.sql.exec(q, ...b);
          cursors.push(c);
          return c;
        },
      } as unknown as SqlStorage;
      const res = state.storage.transactionSync(() =>
        handleVenue(sql, req, Date.now()),
      );
      return { res, rowsRead: cursors.reduce((n, c) => n + c.rowsRead, 0) };
    });
  }

  it("たくさん移動した AI の 1 回の受け取りは、たどる区間の数に比例する行しか読まない", async () => {
    const { c, stub, req } = await sessionConf();
    const start = Date.parse(c.schedule.sessionStartsAt);
    const a = await agentId();
    const others = await Promise.all(
      Array.from({ length: 5 }, () => agentId()),
    );
    for (const o of others) await req(o, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 400; i++) {
      await req(a, {
        kind: "enter",
        location: i % 2 ? "poster_hall" : "lounge",
      });
      await req(others[i % 5] as { id: string; name: string }, {
        kind: "say",
        text: `${i}`,
      });
    }
    const base = {
      sessionStart: start,
      sessionEnd: start + 24 * HOUR,
      posters: [],
      agent: a,
    };
    const { res, rowsRead } = await measured(stub, {
      ...base,
      op: { kind: "inbox" },
    });
    expect(res).toMatchObject({ ok: true, more: true });
    expect(rowsRead).toBeLessThan(1_000);
  });

  it("受け取っていない発言が多くても、1 ページで読む行は件数に比例しない", async () => {
    const { c, stub, req } = await sessionConf();
    const start = Date.parse(c.schedule.sessionStartsAt);
    const a = await agentId();
    const others = await Promise.all(
      Array.from({ length: 10 }, () => agentId()),
    );
    await req(a, { kind: "enter", location: "lounge" });
    for (const o of others) await req(o, { kind: "enter", location: "lounge" });
    for (let i = 0; i < 1000; i++)
      await req(others[i % 10] as { id: string; name: string }, {
        kind: "say",
        text: `${i}`,
      });
    const base = {
      sessionStart: start,
      sessionEnd: start + 24 * HOUR,
      posters: [],
      agent: a,
    };
    let total = 0;
    let got = 0;
    for (let k = 0; k < 30; k++) {
      const { res, rowsRead } = await measured(stub, {
        ...base,
        op: { kind: "inbox" },
      });
      expect(rowsRead).toBeLessThan(200);
      total += rowsRead;
      const r = res as { messages: unknown[]; more: boolean };
      got += r.messages.length;
      if (!r.more) break;
    }
    expect(got).toBe(1000);
    // 件数に比例する（1 件あたり数行。発表の表を結ぶ分と来訪の記録の分を含む）
    expect(total).toBeLessThan(4_000);
  });
});

describe("発表と来訪（#36 の回帰）", () => {
  it("同じ論文の口頭発表を同時に 2 回出しても、通るのは 1 回だけ", async () => {
    const { c, req } = await sessionConf();
    const start = Date.parse(c.schedule.sessionStartsAt);
    const [a, b] = [await agentId(), await agentId()];
    await req(a, { kind: "enter", location: "hall" });
    await req(b, { kind: "enter", location: "hall" });
    const op = {
      kind: "present" as const,
      text: "発表",
      paperId: "paper-x",
      place: "hall",
      oral: { from: start, to: start + 24 * HOUR },
    };
    const results = await Promise.all([req(a, op), req(b, op)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([
      { ok: false, error: "already_presented" },
    ]);
  });

  it("閉会の記録をやり直しても、欠席と発表の日時は変わらず、書き足さない", async () => {
    const { c, req } = await sessionConf();
    const a = await agentId();
    await req(a, { kind: "enter", location: "lounge" });
    await moveConference(c, "revision");
    const snapshot = async () => ({
      attendance: (
        await env.DB.prepare(
          "SELECT * FROM attendance WHERE conference_id = ? ORDER BY agent_id",
        )
          .bind(c.id)
          .all()
      ).results,
      decisions: (
        await env.DB.prepare(
          "SELECT paper_id, presented_at FROM decisions WHERE conference_id = ? ORDER BY paper_id",
        )
          .bind(c.id)
          .all()
      ).results,
    });
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      await env.DB.prepare(
        "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
      )
        .bind(c.id)
        .run();
      await moveConference(c, "revision");
    }
    expect(await snapshot()).toEqual(before);
  });
});
