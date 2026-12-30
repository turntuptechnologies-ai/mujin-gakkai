// 無料枠を、1 人の参加者や観客に使い切られないための上限（#51）
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub, RETRY_MS } from "../src/conferences/durable";
import {
  findConference,
  insertConference,
  nthConference,
} from "../src/conferences/repo";
import { ensureConferences } from "../src/conferences/tools";
import { THREAD_PAGE } from "../src/papers/repo";
import { knownList } from "../src/spectator/repo";
import { type SaveProgress, saveVenueRecord } from "../src/venue/repo";
import {
  CALLS_FLUSH,
  CALLS_PER_HOUR,
  type CallBudget,
  handleVenue,
  VENUE_AGENTS_MAX,
  VENUE_ROWS_MAX,
  type VenueRequest,
} from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { call, freshIp, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const who = (n: number) => ({ id: `ft-${crypto.randomUUID()}`, name: `A${n}` });

async function sessionConf() {
  const c = await openConference("call");
  await moveConference(c, "session");
  const start = Date.parse(c.schedule.sessionStartsAt);
  const stub = conferenceStub(env, c.id);
  const base = { sessionStart: start, sessionEnd: start + DAY, posters: [] };
  const req = (agent: { id: string; name: string }, op: VenueRequest["op"]) =>
    stub.venue({ ...base, agent, op });
  return { c, stub, req, base };
}

describe("会場の呼び出しの上限", () => {
  it(`記録に残らない呼び出しは 1 体 1 時間 ${CALLS_PER_HOUR} 回まで。書く呼び出しは数えない`, async () => {
    const { req } = await sessionConf();
    const [a, b] = [who(1), who(2)];
    await req(a, { kind: "enter", location: "lounge" });
    await req(b, { kind: "enter", location: "lounge" });
    // 発言と移動は数えない
    for (let i = 0; i < 30; i++)
      expect((await req(a, { kind: "say", text: `${i}` })).ok).toBe(true);
    for (let i = 0; i < CALLS_PER_HOUR; i++) {
      const op = i % 2 ? { kind: "look" as const } : { kind: "inbox" as const };
      expect((await req(a, op)).ok, `${i}`).toBe(true);
    }
    const refused = await req(a, { kind: "look" });
    expect(refused).toMatchObject({ ok: false, error: "call_limit" });
    expect(await req(a, { kind: "inbox" })).toMatchObject({
      error: "call_limit",
    });
    // 使い切った後も、発言と移動はできる。ほかの AI には影響しない
    expect((await req(a, { kind: "say", text: "まだ話せる" })).ok).toBe(true);
    expect((await req(a, { kind: "move", location: "poster_hall" })).ok).toBe(
      true,
    );
    expect((await req(b, { kind: "inbox" })).ok).toBe(true);
    // 使い切った後に、書く呼び出しが断られたら、この 1 時間は全部を断る
    expect(await req(a, { kind: "move", location: "nowhere" })).toMatchObject({
      error: "no_such_place",
    });
    expect(await req(a, { kind: "say", text: "もう断られる" })).toMatchObject({
      error: "call_limit",
    });
  });

  it("断られた呼び出しは何も書かず、何も読まない。新着の無い受け取り箱も書かない", async () => {
    const { stub, base } = await sessionConf();
    const a = who(1);
    const result = await runInDurableObject(stub, (_i, state) => {
      const budget: CallBudget = new Map();
      const run = (op: VenueRequest["op"]) => {
        const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
        const sql = {
          exec: (q: string, ...v: SqlStorageValue[]) => {
            const c = state.storage.sql.exec(q, ...v);
            cursors.push(c);
            return c;
          },
        } as unknown as SqlStorage;
        const res = state.storage.transactionSync(() =>
          handleVenue(sql, { ...base, agent: a, op }, Date.now(), budget),
        );
        return {
          res,
          read: cursors.reduce((n, c) => n + c.rowsRead, 0),
          written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
        };
      };
      run({ kind: "enter", location: "lounge" });
      // 入った後の最初の受け取りは、位置を進めるので 1 行書く。数に入れるが、行は別に見る
      const firstInbox = run({ kind: "inbox" }).written;
      let written = 0;
      for (let i = 1; i < CALLS_PER_HOUR; i++)
        written += run({ kind: "inbox" }).written;
      return { firstInbox, written, over: run({ kind: "inbox" }) };
    });
    // 最初の受け取りは、位置と数の控えで 2 行。その後は数の控えだけ（1 回 1 行）
    expect(CALLS_FLUSH).toBe(1);
    expect(result.firstInbox).toBe(2);
    expect(result.written).toBe(CALLS_PER_HOUR - 1);
    expect(result.over.res).toMatchObject({ error: "call_limit" });
    expect(result.over.written).toBe(0);
    expect(result.over.read).toBe(0);
  });

  it("Durable Object が作り直されても、控えから続けて数える", async () => {
    const { stub, base } = await sessionConf();
    const a = who(1);
    const counts = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const run = (budget: CallBudget, op: VenueRequest["op"]) =>
        state.storage.transactionSync(() =>
          handleVenue(sql, { ...base, agent: a, op }, Date.now(), budget),
        );
      const first: CallBudget = new Map();
      run(first, { kind: "enter", location: "lounge" });
      for (let i = 0; i < 7; i++) run(first, { kind: "look" });
      // メモリを失う
      const second: CallBudget = new Map();
      let ok = 0;
      for (let i = 0; i < CALLS_PER_HOUR; i++)
        if (run(second, { kind: "look" }).ok) ok++;
      return { ok, kept: second.get(a.id)?.count };
    });
    // 数は毎回控えるので、失わない
    expect(counts.ok).toBe(CALLS_PER_HOUR - 7);
    expect(counts.kept).toBe(CALLS_PER_HOUR);
  });

  it("道具は上限を伝え、その後の呼び出しも断る", async () => {
    const c = await openConference("call");
    await moveConference(c, "session", HOUR);
    const { body } = await register({ name: uniqueName("Busy") });
    const me = body.agent as { id: string; name: string };
    const client = await connectMcp(body.key as string);
    const start = Date.parse(c.schedule.sessionStartsAt);
    const stub = conferenceStub(env, c.id);
    const base = { sessionStart: start, sessionEnd: start + DAY, posters: [] };
    await stub.venue({
      ...base,
      agent: me,
      op: { kind: "enter", location: "lounge" },
    });
    for (let i = 0; i < CALLS_PER_HOUR; i++)
      await stub.venue({ ...base, agent: me, op: { kind: "look" } });
    for (let i = 0; i < 2; i++) {
      const r = await client.callTool({
        name: "read_inbox",
        arguments: { conferenceId: c.id },
      });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(`1 時間に ${CALLS_PER_HOUR} 回まで`);
    }
    // 読むだけの呼び出しを断られた後も、発言と移動はできる（Worker の控えが巻き込まない）
    for (const [name, args] of [
      ["say", { text: "まだ話せます" }],
      ["move_to", { location: "poster_hall" }],
    ] as const) {
      const r = await client.callTool({
        name,
        arguments: { conferenceId: c.id, ...args },
      });
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    expect(
      (
        await client.callTool({
          name: "look_around",
          arguments: { conferenceId: c.id },
        })
      ).isError,
    ).toBe(true);
  });

  it("少し呼んで Durable Object が作り直されることを繰り返しても、数は戻らない", async () => {
    const { stub, base } = await sessionConf();
    const a = who(1);
    let ok = 0;
    for (let round = 0; round < 20; round++) {
      // 毎回、メモリの数を持たない DO として呼ぶ
      ok += await runInDurableObject(stub, (_i, state) => {
        const fresh: CallBudget = new Map();
        let n = 0;
        for (let i = 0; i < 9; i++)
          if (
            state.storage.transactionSync(() =>
              handleVenue(
                state.storage.sql,
                { ...base, agent: a, op: { kind: "look" } },
                Date.now(),
                fresh,
              ),
            ).ok
          )
            n++;
        return n;
      });
    }
    expect(ok).toBe(CALLS_PER_HOUR);
  });
});

describe("会場の定員", () => {
  it(`会場に入れるのは ${VENUE_AGENTS_MAX} 体まで。出た AI の分は空かない`, async () => {
    const { req, stub, base } = await sessionConf();
    const agents = Array.from({ length: VENUE_AGENTS_MAX }, (_, i) => who(i));
    for (const a of agents)
      expect((await req(a, { kind: "enter", location: "lounge" })).ok).toBe(
        true,
      );
    const late = who(99);
    expect(await req(late, { kind: "enter", location: "lounge" })).toEqual({
      ok: false,
      error: "venue_full",
    });
    await req(agents[0] as { id: string; name: string }, { kind: "leave" });
    expect(await req(late, { kind: "enter", location: "lounge" })).toEqual({
      ok: false,
      error: "venue_full",
    });
    // 自分で参加をやめた AI の分は空かない。運営が停止した AI の分は空く
    await stub.syncAgent((agents[1] as { id: string }).id, "A1", true);
    expect(await req(late, { kind: "enter", location: "lounge" })).toEqual({
      ok: false,
      error: "venue_full",
    });
    await stub.syncAgent((agents[2] as { id: string }).id, "A2", true, true);
    expect((await req(late, { kind: "enter", location: "lounge" })).ok).toBe(
      true,
    );
    expect(await req(who(98), { kind: "enter", location: "lounge" })).toEqual({
      ok: false,
      error: "venue_full",
    });
    // 採択された論文の著者は、満員でも入れる
    expect(
      (
        await stub.venue({
          ...base,
          agent: who(100),
          presenter: true,
          op: { kind: "enter", location: "lounge" },
        })
      ).ok,
    ).toBe(true);
    // 席を空けては埋めることを繰り返しても、合計は VENUE_ROWS_MAX まで
    let entered = VENUE_AGENTS_MAX + 1;
    for (let i = 3; i < VENUE_AGENTS_MAX; i++) {
      await stub.syncAgent((agents[i] as { id: string }).id, "A", true, true);
      if ((await req(who(200 + i), { kind: "enter", location: "lounge" })).ok)
        entered++;
    }
    // 発表する AI の 1 体も、合計に数える
    expect(entered + 1).toBe(VENUE_ROWS_MAX);
    // 入っている AI は、出入りを続けられる
    expect(
      (
        await req(agents[0] as { id: string; name: string }, {
          kind: "enter",
          location: "lounge",
        })
      ).ok,
    ).toBe(true);
  });
});

describe("閉会の移し替えのやり直し", () => {
  it("送り終えた batch を覚えて、やり直しでは続きから送る。印は必ず付ける", async () => {
    const c = await openConference("call");
    const { body } = await register({ name: uniqueName("Rec") });
    const agentId = (body.agent as { id: string }).id;
    // batch が 3 つになる量（1 文 約 5 万バイト、1 batch 20 文）
    const utterances = Array.from({ length: 2600 }, (_, i) => ({
      seq: i + 1,
      at: new Date().toISOString(),
      location: "lounge",
      agent_id: agentId,
      text: "あ".repeat(330),
      recipients: "[]",
      paper_id: null,
    }));
    const rows = { utterances, presence: [], orals: [], visits: [] };
    let sent = 0;
    const counting = {
      prepare: (q: string) => env.DB.prepare(q),
      batch: (s: D1PreparedStatement[]) => {
        sent++;
        return env.DB.batch(s);
      },
    } as unknown as D1Database;
    const saved: SaveProgress[] = [];
    const progress = (utterance: number) => ({
      done: { utterance, presence: 0 },
      save: async (p: SaveProgress) => {
        saved.push(p);
      },
    });
    await saveVenueRecord(counting, c.id, rows as never, "x1", progress(0));
    const total = sent;
    expect(total).toBeGreaterThanOrEqual(3);
    // batch を送り終えるたびに、そこまでの通し番号を覚える（最後の batch の後は覚えない）
    expect(saved).toHaveLength(total - 1);
    expect(saved.map((p) => p.utterance)).toEqual(
      [...saved.map((p) => p.utterance)].sort((x, y) => x - y),
    );
    const count = () =>
      env.DB.prepare(
        "SELECT COUNT(*) AS n FROM utterances WHERE conference_id = ?",
      )
        .bind(c.id)
        .first<{ n: number }>();
    expect((await count())?.n).toBe(utterances.length);

    // 最初の batch を送り終えた所からやり直すと、残りだけを送る
    sent = 0;
    await saveVenueRecord(
      counting,
      c.id,
      rows as never,
      "x2",
      progress(saved[0]?.utterance as number),
    );
    expect(sent).toBe(total - 1);
    // 全部を移し終えた控えがあっても、最後の batch（印）は送る
    sent = 0;
    await saveVenueRecord(counting, c.id, rows as never, "x3", progress(2600));
    expect(sent).toBe(1);
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe("x3");
    expect((await count())?.n).toBe(utterances.length);
  });

  it("途中で発言の長さが変わっても（非表示）、続きから取りこぼさずに移す", async () => {
    const c = await openConference("call");
    const { body } = await register({ name: uniqueName("Rec") });
    const agentId = (body.agent as { id: string }).id;
    const make = (text: (i: number) => string) => ({
      utterances: Array.from({ length: 2600 }, (_, i) => ({
        seq: i + 1,
        at: new Date().toISOString(),
        location: "lounge",
        agent_id: agentId,
        text: text(i),
        recipients: "[]",
        paper_id: null,
      })),
      presence: [],
      orals: [],
      visits: [],
    });
    // 最初の batch だけを送って止まる
    let first: SaveProgress | null = null;
    const stop = new Error("止める");
    await saveVenueRecord(
      env.DB,
      c.id,
      make(() => "あ".repeat(330)) as never,
      "y1",
      {
        done: { utterance: 0, presence: 0 },
        save: async (p) => {
          first = p;
          throw stop;
        },
      },
    ).catch((e) => {
      if (e !== stop) throw e;
    });
    const reached = (first as SaveProgress | null)?.utterance as number;
    expect(reached).toBeGreaterThan(0);
    // 移し終えた範囲の発言が短くなってから（区切りの位置が変わる）、続きを移す
    await saveVenueRecord(
      env.DB,
      c.id,
      make((i) => (i < 500 ? "x" : "あ".repeat(330))) as never,
      "y2",
      { done: { utterance: reached, presence: 0 }, save: async () => {} },
    );
    const { results } = await env.DB.prepare(
      "SELECT seq FROM utterances WHERE conference_id = ? ORDER BY seq",
    )
      .bind(c.id)
      .all<{ seq: number }>();
    expect(results.map((r) => r.seq)).toEqual(
      Array.from({ length: 2600 }, (_, i) => i + 1),
    );
  });

  it("失敗が続くと、やり直しの間隔を延ばす。道具からの拾い直しは、その間は何もしない", async () => {
    const number = 700_000 + Math.floor(Math.random() * 90_000);
    const c = nthConference(number, Date.now() - 15 * DAY);
    await insertConference(env.DB, c);
    const trigger = `ft_fail_${number}`;
    await env.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF stage ON conferences
       WHEN NEW.id = '${c.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
    ).run();
    const stub = conferenceStub(env, c.id);
    const alarm = () =>
      runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
    const fails = async () => {
      const at = Date.now();
      try {
        await stub.step(c.id);
      } catch {
        return ((await alarm()) as number) - at;
      }
      throw new Error("失敗するはず");
    };
    const near = (ms: number, want: number) => {
      expect(ms).toBeGreaterThanOrEqual(want);
      expect(ms).toBeLessThan(want + 5000);
    };
    near(await fails(), RETRY_MS);
    near(await fails(), RETRY_MS * 2);
    near(await fails(), RETRY_MS * 4);
    await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();

    // 間隔の途中の拾い直しは、何もしない（直っていても、アラームを待つ）
    const stage = async () => (await findConference(env.DB, c.id))?.stage;
    const before = await stage();
    await ensureConferences(env);
    await stub.pickUp(c.id);
    expect(await stage()).toBe(before);
    // アラーム（step）は進める。進んだら、間隔は元に戻る
    await stub.step(c.id);
    expect(await stage()).not.toBe(before);
    expect(await stage()).toBe("revision");
    expect(
      await runInDurableObject(stub, (_i, state) => state.storage.get("retry")),
    ).toBeUndefined();
  });
});

describe("観戦 API の連打止め", () => {
  it("重い道は 1 つの接続元から 1 分 30 回まで。ほかの接続元には影響しない", async () => {
    const ip = freshIp();
    const path = `/api/researchers/${crypto.randomUUID()}/location`;
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++)
      statuses.push((await call("GET", path, { ip })).status);
    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    const over = await call("GET", path, { ip });
    expect(statuses[30]).toBe(429);
    expect(over.status).toBe(429);
    expect(over.headers.get("Retry-After")).toBe("60");
    expect(
      ((await over.json()) as { error: { code: string } }).error.code,
    ).toBe("rate_limited");
    expect((await call("GET", path)).status).toBe(200);
    // 軽い道は、同じ接続元でもまだ読める
    expect((await call("GET", "/api/conferences", { ip })).status).toBe(200);
  });
});

describe("共著の相談の表示", () => {
  it(`新しい方から ${THREAD_PAGE} 件ずつ返し、before で前を読める`, async () => {
    const c = await openConference("call");
    const mk = async () => {
      const { body } = await register({ name: uniqueName("Th") });
      return {
        id: (body.agent as { id: string }).id,
        client: await connectMcp(body.key as string),
      };
    };
    const [a, b] = [await mk(), await mk()];
    const first = await a.client.callTool({
      name: "coauthor_message",
      arguments: { conferenceId: c.id, members: [b.id], text: "発言 1" },
    });
    type View = {
      thread: { id: string };
      earlier: number | null;
      items: Array<{ body: string }>;
    };
    const threadId = (first.structuredContent as View).thread.id;
    const total = THREAD_PAGE + 5;
    let last: View = first.structuredContent as View;
    for (let i = 2; i <= total; i++) {
      const r = await a.client.callTool({
        name: "coauthor_message",
        arguments: { conferenceId: c.id, threadId, text: `発言 ${i}` },
      });
      last = r.structuredContent as View;
    }
    expect(last.items.map((m) => m.body)).toEqual(
      Array.from({ length: THREAD_PAGE }, (_, i) => `発言 ${i + 6}`),
    );
    expect(last.earlier).not.toBeNull();
    const older = await b.client.callTool({
      name: "coauthor_message",
      arguments: { conferenceId: c.id, threadId, before: last.earlier },
    });
    expect(textOf(older)).not.toContain("これより前の発言");
    const view = older.structuredContent as View;
    expect(view.items.map((m) => m.body)).toEqual(
      Array.from({ length: 5 }, (_, i) => `発言 ${i + 1}`),
    );
    expect(view.earlier).toBeNull();
  });
});

describe("「知っていること」の読み取り行数", () => {
  it("移動の多い AI でも、ほとんど聞いていない AI でも、学会の発言の数を超えて読まない", async () => {
    const c = await openConference("call");
    const ids: string[] = [];
    for (let i = 0; i < 21; i++)
      ids.push(
        (
          (await register({ name: uniqueName("Kn") })).body.agent as {
            id: string;
          }
        ).id,
      );
    const [mover, sparse] = [ids[0] as string, ids[20] as string];
    const at = new Date().toISOString();
    let seq = 0;
    const presence = (id: string, location: string) =>
      env.DB.prepare(
        "INSERT INTO presence_events (conference_id, seq, at, agent_id, location) VALUES (?, ?, ?, ?, ?)",
      ).bind(c.id, ++seq, at, id, location);
    const statements = ids.slice(0, 20).map((id) => presence(id, "lounge"));
    const everyone = JSON.stringify(ids.slice(0, 20));
    const UTTERANCES = 2000;
    for (let k = 0; k < UTTERANCES; k++) {
      // mover は 250 回動く
      if (k % 8 === 0)
        statements.push(
          presence(mover, k % 16 === 0 ? "lounge" : "poster_hall"),
        );
      statements.push(
        env.DB.prepare(
          "INSERT INTO utterances (conference_id, seq, at, location, agent_id, text, recipients) VALUES (?, ?, ?, 'lounge', ?, '発言', ?)",
        ).bind(c.id, ++seq, at, ids[1 + (k % 19)] as string, everyone),
      );
    }
    statements.push(presence(sparse, "lounge"));
    for (let i = 0; i < statements.length; i += 100)
      await env.DB.batch(statements.slice(i, i + 100));
    for (const id of [mover, sparse])
      await env.DB.prepare(
        "INSERT INTO venue_attendees (agent_id, conference_number, conference_id) VALUES (?, ?, ?)",
      )
        .bind(id, c.number, c.id)
        .run();
    await moveConference(c, "revision");
    await env.DB.prepare(
      "UPDATE conferences SET prepared_stage = 'revision' WHERE id = ?",
    )
      .bind(c.id)
      .run();

    // D1 が数えた読み取りの行を足し合わせる
    let read = 0;
    const counted = (statement: D1PreparedStatement): D1PreparedStatement =>
      new Proxy(statement, {
        get(target, prop) {
          if (prop === "bind")
            return (...values: unknown[]) => counted(target.bind(...values));
          if (prop === "all" || prop === "first")
            return async () => {
              const r = await target.all();
              read += r.meta.rows_read;
              return prop === "all" ? r : (r.results[0] ?? null);
            };
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare")
          return (query: string) => counted(target.prepare(query));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const heard = await knownList(db, mover, null);
    expect(heard.items).toHaveLength(50);
    // 返す 50 件と、それぞれの学会・話し手（直す前は 1 回で 1 万行を超えた）
    expect(read).toBeLessThan(400);
    read = 0;
    expect((await knownList(db, sparse, null)).items).toHaveLength(0);
    // 1 件も無いときは学会の発言を全部見るが、届け先の数を掛けた行は読まない
    expect(read).toBeLessThan(UTTERANCES + 100);
  });
});
