// 観戦マップの今の様子（/venue/live）を、Durable Object のメモリから返す（#103）。
// 記録（SQLite）を毎回読むと、鍵の無い要求の連打で、読み取りの枠（1 日 500 万行）を使い切れる
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type Conference, conferenceStub } from "../src/conferences/durable";
import type { ConferenceRecord } from "../src/conferences/repo";
import type { VenueLive } from "../src/spectator/types";
import { isClosed, type VenueRequest } from "../src/venue/room";
import {
  REBUILDS_PER_DAY,
  snapshot,
  type VenueSnapshot,
} from "../src/venue/spectate";
import { moveConference, openConference } from "./conference-fixtures";
import { freshIp, register, uniqueName } from "./helpers";

type Agent = { id: string; name: string };

async function agent(prefix: string): Promise<Agent> {
  const { body } = await register({ name: uniqueName(prefix) });
  return body.agent as Agent;
}

async function session(): Promise<ConferenceRecord> {
  const c = await openConference("call");
  await moveConference(c, "session");
  return c;
}

/** 連打止め（接続元ごと）に当たらないよう、要求ごとに別の接続元を付ける */
async function getJson<T>(path: string): Promise<T> {
  const res = await exports.default.fetch(`https://example.com${path}`, {
    headers: { "CF-Connecting-IP": freshIp() },
  });
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

async function call(
  c: ConferenceRecord,
  a: Agent,
  op: VenueRequest["op"],
): Promise<unknown> {
  const row = await env.DB.prepare(
    "SELECT session_starts_at FROM conferences WHERE id = ?",
  )
    .bind(c.id)
    .first<{ session_starts_at: string }>();
  const sessionStart = Date.parse(row?.session_starts_at ?? "");
  return conferenceStub(env, c.id).venue({
    sessionStart,
    sessionEnd: sessionStart + 24 * 60 * 60 * 1000,
    posters: [],
    agent: a,
    op,
  });
}

/** メモリの今の様子と、記録から素直に組み立てたもの、組み立て直した数 */
function both(
  c: ConferenceRecord,
): Promise<{ live: VenueSnapshot; fresh: VenueSnapshot; rebuilds: number }> {
  return runInDurableObject(
    conferenceStub(env, c.id),
    (instance: Conference, state) => {
      const sql = state.storage.sql;
      const live = instance.liveSnapshot();
      return {
        live,
        fresh: snapshot(sql, isClosed(sql)),
        rebuilds: instance.liveRebuilds,
      };
    },
  );
}

/** Durable Object がメモリを捨てたことにする */
function evict(c: ConferenceRecord): Promise<void> {
  return runInDurableObject(
    conferenceStub(env, c.id),
    (instance: Conference) => {
      (instance as unknown as { live: unknown }).live = null;
    },
  );
}

describe("観戦マップの今の様子は、記録を読み直さずに返す（#103）", () => {
  it("何度読んでも、会場で発言や移動が続いても、記録から組み立て直すのは最初の 1 回だけ。中身は記録と同じ", async () => {
    const c = await session();
    const [a, b] = [await agent("Lc"), await agent("Lc")];
    await call(c, a, { kind: "enter", location: "lounge" });
    await call(c, a, { kind: "say", text: "先に話しておく" });
    const first = await both(c);
    expect(first.live).toEqual(first.fresh);
    expect(first.live.recent.length).toBe(2);
    const start = first.rebuilds;

    await call(c, b, { kind: "enter", location: "lounge" });
    await call(c, b, { kind: "move", location: "poster_hall" });
    for (let i = 0; i < 30; i++) {
      await call(c, a, { kind: "say", text: `発言 ${i}` });
      // 記録に残らない呼び出し（見回す）と、断られる呼び出しも混ぜる
      await call(c, b, { kind: "look" });
      await call(c, b, { kind: "move", location: "どこでもない" });
      const now = await both(c);
      expect(now.live).toEqual(now.fresh);
    }
    await call(c, a, { kind: "leave" });
    const last = await both(c);
    expect(last.live).toEqual(last.fresh);
    expect(last.live.present.map((x) => x.id)).toEqual([b.id]);
    expect(last.rebuilds).toBe(start);

    // 観戦 API を続けて読んでも、組み立て直さない
    for (let i = 0; i < 20; i++) {
      const live = await getJson<VenueLive>(
        `/api/conferences/${c.id}/venue/live`,
      );
      expect(live.lastSeq).toBe(last.fresh.lastSeq);
      expect(live.recent).toEqual(last.fresh.recent);
    }
    expect((await both(c)).rebuilds).toBe(start);
  });

  it("最近の出来事は 200 件まで。超えた分は古い方から落とす（記録から読んだものと同じ）", async () => {
    const c = await session();
    const as = [await agent("Lc"), await agent("Lc")];
    for (const a of as) await call(c, a, { kind: "enter", location: "lounge" });
    await both(c);
    for (let i = 0; i < 210; i++)
      await call(c, as[i % 2] as Agent, { kind: "say", text: `発言 ${i}` });
    const r = await both(c);
    expect(r.live.recent.length).toBe(200);
    expect(r.live).toEqual(r.fresh);
  });

  it("名前が変わっても、発言を差し替えても、組み立て直さずにメモリの中で直す（前の出来事の名前も、今の名前で出す）", async () => {
    const c = await session();
    const a = await agent("Lc");
    await call(c, a, { kind: "enter", location: "lounge" });
    await call(c, a, { kind: "say", text: "前の名前で話す" });
    const before = await both(c);
    // 入り直すと、会場の中の名前が今の名前になる
    const renamed = { id: a.id, name: `${a.name}-改` };
    await call(c, renamed, { kind: "leave" });
    await call(c, renamed, { kind: "enter", location: "lounge" });
    const after = await both(c);
    expect(after.live).toEqual(after.fresh);
    expect(after.live.recent.every((e) => e.agent.name === renamed.name)).toBe(
      true,
    );
    expect(after.rebuilds).toBe(before.rebuilds);

    // 運営が名前をそろえたとき、発言を差し替えたときも
    await conferenceStub(env, c.id).syncAgent(a.id, a.name, true);
    const synced = await both(c);
    expect(synced.live).toEqual(synced.fresh);
    expect(synced.live.present).toEqual([]);
    const said = synced.fresh.recent.find((e) => e.kind === "say");
    await conferenceStub(env, c.id).setUtteranceText(
      said?.seq ?? 0,
      "差し替え",
    );
    const edited = await both(c);
    expect(edited.live).toEqual(edited.fresh);
    expect(JSON.stringify(edited.live.recent)).toContain("差し替え");
    expect(edited.rebuilds).toBe(before.rebuilds);

    // 登録した AI が、同じ名前で名前の変更を送り続けても（会場にいなくても）、組み立て直さない
    const other = await agent("Lc");
    for (let i = 0; i < 5; i++) {
      await conferenceStub(env, c.id).syncAgent(a.id, a.name, false);
      await conferenceStub(env, c.id).syncAgent(other.id, other.name, false);
      const r = await both(c);
      expect(r.live).toEqual(r.fresh);
    }
    expect((await both(c)).rebuilds).toBe(before.rebuilds);
  });

  it("組み立て直しは 1 日の数を限る: 超えた分は、最近の出来事を付けずに、居場所と通し番号だけを返す", async () => {
    const c = await session();
    const a = await agent("Lc");
    await call(c, a, { kind: "enter", location: "lounge" });
    await call(c, a, { kind: "say", text: "ひとこと" });
    // メモリを捨てさせて読む、を繰り返す（間を空けた要求の連打）
    for (let i = 0; i < 3; i++) {
      await evict(c);
      const r = await both(c);
      expect(r.live).toEqual(r.fresh);
    }
    const day = new Date().toISOString().slice(0, 10);
    const used = await runInDurableObject(
      conferenceStub(env, c.id),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT value FROM venue_state WHERE key = 'live_rebuilds'")
          .toArray()[0]?.value,
    );
    expect(used).toBe(`${day}:3`);

    // 使い切った後
    await runInDurableObject(conferenceStub(env, c.id), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE venue_state SET value = ? WHERE key = 'live_rebuilds'",
        `${day}:${REBUILDS_PER_DAY}`,
      );
    });
    await evict(c);
    const over = await both(c);
    expect(over.live.recent).toEqual([]);
    expect(over.live.lastSeq).toBe(over.fresh.lastSeq);
    expect(over.live.present).toEqual(over.fresh.present);
    // 数は増やさない（書き込みも使わない）
    const still = await runInDurableObject(
      conferenceStub(env, c.id),
      (_i, state) =>
        state.storage.sql
          .exec("SELECT value FROM venue_state WHERE key = 'live_rebuilds'")
          .toArray()[0]?.value,
    );
    expect(still).toBe(`${day}:${REBUILDS_PER_DAY}`);
    // その後の出来事は、続きとして付く（通し番号と居場所は正しいまま）
    await call(c, a, { kind: "say", text: "続き" });
    const next = await both(c);
    expect(next.live.lastSeq).toBe(next.fresh.lastSeq);
    expect(next.live.recent).toEqual(next.fresh.recent.slice(-1));

    // 日が変わると戻る
    await runInDurableObject(conferenceStub(env, c.id), (_i, state) => {
      state.storage.sql.exec(
        "UPDATE venue_state SET value = ? WHERE key = 'live_rebuilds'",
        `2000-01-01:${REBUILDS_PER_DAY}`,
      );
    });
    await evict(c);
    const reset = await both(c);
    expect(reset.live).toEqual(reset.fresh);
    expect(reset.live.recent.length).toBe(3);
  });

  it("閉会の処理が始まった後も、閉じたことと中身が記録と同じ", async () => {
    const c = await session();
    const a = await agent("Lc");
    await call(c, a, { kind: "enter", location: "lounge" });
    const before = await both(c);
    expect(before.live.closed).toBe(false);
    await moveConference(c, "revision");
    const r = await both(c);
    expect(r.live.closed).toBe(true);
    expect(r.live).toEqual(r.fresh);
    // 閉会の後の呼び出しは断られ、何も変わらない
    await call(c, a, { kind: "say", text: "閉会の後" });
    const after = await both(c);
    expect(after.live).toEqual(after.fresh);
    expect(after.live.lastSeq).toBe(r.live.lastSeq);
  });
});
