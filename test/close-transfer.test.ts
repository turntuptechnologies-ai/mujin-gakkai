// 閉会の移し替えを、1 回の処理で使う時間で区切り、残りを次のアラームで続ける（#80）。
// step は blockConcurrencyWhile の中で動き、30 秒を超えると Durable Object が作り直されるため
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  conferenceStub,
  RETRY_MS,
  SAVE_BUDGET_MS,
  SAVE_CONTINUE_MS,
} from "../src/conferences/durable";
import { findConference } from "../src/conferences/repo";
import { type SaveProgress, saveVenueRecord } from "../src/venue/repo";
import { ensureVenueSchema } from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";

const SAYS = 60;

const count = async (table: "utterances" | "presence_events", id: string) =>
  (
    await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM ${table} WHERE conference_id = ?`,
    )
      .bind(id)
      .first<{ n: number }>()
  )?.n;

/** 失敗したら true（誤りは、ここで受け取る） */
const fails = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

describe("閉会の移し替えの区切り（#80）", () => {
  it("saveVenueRecord は、pause が true なら batch を 1 つ送った所で止まり、呼び続ければ終わる", async () => {
    const c = await openConference("call");
    const { body } = await register({ name: uniqueName("Cut") });
    const agentId = (body.agent as { id: string }).id;
    // 1 件で 1 文になる大きさ。60 件で 60 文＋残りの 4 文 ＝ batch 4 つ
    const utterances = Array.from({ length: SAYS }, (_, i) => ({
      seq: i + 1,
      at: new Date().toISOString(),
      location: "lounge",
      agent_id: agentId,
      text: "x".repeat(49_000),
      recipients: "[]",
      paper_id: null,
    }));
    const rows = { utterances, presence: [], orals: [], visits: [] } as never;
    let saved: SaveProgress = { utterance: 0, presence: 0 };
    let asked = 0;
    const once = (stage: string, pause: boolean) =>
      saveVenueRecord(env.DB, c.id, rows, stage, {
        done: saved,
        save: async (p) => {
          saved = p;
        },
        pause: () => {
          asked++;
          return pause;
        },
      });
    const reached: number[] = [];
    let calls = 0;
    for (;;) {
      calls++;
      const done = await once("cut", true);
      reached.push((await count("utterances", c.id)) as number);
      if (done) break;
      // 区切った回は、印を付けない
      expect((await findConference(env.DB, c.id))?.prepared_stage).not.toBe(
        "cut",
      );
      expect(saved.utterance).toBe(reached.at(-1));
      expect(calls).toBeLessThan(10);
    }
    // 1 回に batch 1 つ（20 文）ずつ進む。最後の batch（印）の後は尋ねない
    expect(reached).toEqual([20, 40, 60, 60]);
    expect(asked).toBe(3);
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe("cut");

    // pause が false なら、1 回で全部を送る（尋ねるのは、最後を除く batch の後）
    saved = { utterance: 0, presence: 0 };
    asked = 0;
    expect(await once("whole", false)).toBe(true);
    expect(asked).toBe(3);
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe("whole");
  });

  it("閉会の処理は、時間を過ぎたら区切り、すぐ後のアラームで続きから進めて、最後に次の段階のアラームを置く", async () => {
    // 30 秒（作り直される時間）より十分に短い
    expect(SAVE_BUDGET_MS).toBeLessThanOrEqual(15_000);
    const c = await openConference("session");
    const { body } = await register({ name: uniqueName("Cut") });
    const agentId = (body.agent as { id: string }).id;
    const stub = conferenceStub(env, c.id);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      ensureVenueSchema(sql);
      const at = new Date().toISOString();
      sql.exec(
        "INSERT INTO venue_log (at, agent_id, kind, location) VALUES (?, ?, 'move', 'lounge')",
        at,
        agentId,
      );
      for (let i = 0; i < SAYS; i++)
        sql.exec(
          "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]')",
          at,
          agentId,
          "x".repeat(49_000),
        );
      // 時間を 0 にする（batch を 1 つ送るたびに区切る）
      instance.saveBudgetMs = 0;
    });
    const state = () =>
      runInDurableObject(stub, async (_i, s) => ({
        alarm: await s.storage.getAlarm(),
        retry: await s.storage.get("retry"),
        saved: await s.storage.get<SaveProgress>("saved"),
      }));
    const live = async () =>
      (
        (await (
          await exports.default.fetch(
            `https://example.com/api/conferences/${c.id}/venue/live`,
          )
        ).json()) as { status: string }
      ).status;

    // 閉会の時刻を過ぎた。1 回目は batch 1 つで区切る
    const t0 = Date.now();
    await moveConference(c, "revision");
    let row = await findConference(env.DB, c.id);
    expect(row?.stage).toBe("revision");
    expect(row?.prepared_stage).not.toBe("revision");
    expect(await count("utterances", c.id)).toBe(20);
    let s = await state();
    // 失敗ではないので、やり直しの控えは無い。続きはすぐ後
    expect(s.retry).toBeUndefined();
    expect(s.saved?.utterance).toBeGreaterThan(0);
    expect(s.alarm as number).toBeGreaterThanOrEqual(t0 + SAVE_CONTINUE_MS);
    expect(s.alarm as number).toBeLessThan(Date.now() + SAVE_CONTINUE_MS + 1);
    // 途中の間、観戦は「記録を移しているところ」で、記録はまだ読めない
    expect(await live()).toBe("closing");
    expect(
      (
        await exports.default.fetch(
          `https://example.com/api/conferences/${c.id}/venue/log`,
        )
      ).status,
    ).toBe(404);
    // 次の回は、もう開いている（区切っても、閉会と同時に募集が始まる）
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM conferences WHERE number = ?",
        )
          .bind(c.number + 1)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);

    // アラームのたびに続きから進む
    const reached: number[] = [];
    for (let i = 0; i < 10; i++) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      reached.push((await count("utterances", c.id)) as number);
      row = await findConference(env.DB, c.id);
      if (row?.prepared_stage === "revision") break;
      expect((await state()).alarm as number).toBeLessThan(
        Date.now() + SAVE_CONTINUE_MS + 1,
      );
    }
    expect(reached).toEqual([40, 60, 60]);
    expect(row?.prepared_stage).toBe("revision");
    expect(await count("presence_events", c.id)).toBe(1);
    expect(await live()).toBe("closed");
    // 終えたら、次の段階（終了）の始まりにアラームを置く
    s = await state();
    expect(s.retry).toBeUndefined();
    expect(s.alarm as number).toBeGreaterThan(Date.now() + 60_000);
    expect(row?.next_step_at).toBe(new Date(s.alarm as number).toISOString());
  });

  it("失敗の後の区切りは、やり直しの控えを消してすぐ後に続け、区切りの後の失敗は、また間隔を空ける", async () => {
    const c = await openConference("session");
    const { body } = await register({ name: uniqueName("Cut") });
    const agentId = (body.agent as { id: string }).id;
    const stub = conferenceStub(env, c.id);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      ensureVenueSchema(sql);
      for (let i = 0; i < SAYS; i++)
        sql.exec(
          "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]')",
          new Date().toISOString(),
          agentId,
          "x".repeat(49_000),
        );
      instance.saveBudgetMs = 0;
    });
    const state = () =>
      runInDurableObject(stub, async (_i, s) => ({
        alarm: (await s.storage.getAlarm()) as number,
        retry: await s.storage.get<{ failures: number; at: number }>("retry"),
      }));
    // 発言を D1 に書けなくする
    const trigger = `ct_fail_${c.number}`;
    const block = () =>
      env.DB.prepare(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON utterances
         WHEN NEW.conference_id = '${c.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
      ).run();
    const unblock = () => env.DB.prepare(`DROP TRIGGER ${trigger}`).run();

    // 1 回目は失敗: やり直しの控えと、間隔を空けたアラーム
    await block();
    expect(await fails(() => moveConference(c, "revision"))).toBe(true);
    let s = await state();
    expect(s.retry?.failures).toBe(1);
    expect(s.alarm).toBeGreaterThan(Date.now() + RETRY_MS - 5000);
    expect(await count("utterances", c.id)).toBe(0);
    // 間隔の途中の拾い直しは、何もしない
    await unblock();
    expect(await stub.pickUp(c.id)).toBe(s.retry?.at);
    expect(await count("utterances", c.id)).toBe(0);

    // アラームの回は進み、区切る: 控えは消え、続きはすぐ後
    await stub.step(c.id);
    s = await state();
    expect(s.retry).toBeUndefined();
    expect(s.alarm).toBeLessThan(Date.now() + SAVE_CONTINUE_MS + 1);
    expect(await count("utterances", c.id)).toBe(20);

    // 区切りの後で失敗: 1 回目の失敗として、また間隔を空ける。済んだ分は残る
    await block();
    expect(await fails(() => stub.step(c.id))).toBe(true);
    s = await state();
    expect(s.retry?.failures).toBe(1);
    expect(s.alarm).toBeGreaterThan(Date.now() + RETRY_MS - 5000);
    expect(await count("utterances", c.id)).toBe(20);
    await unblock();

    // 直れば、続きから最後まで終わる
    for (let i = 0; i < 5; i++) await stub.step(c.id);
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe(
      "revision",
    );
    expect(await count("utterances", c.id)).toBe(SAYS);
    expect((await state()).retry).toBeUndefined();
  });

  it("時間が残っていれば、区切らずに 1 回で終える", async () => {
    const c = await openConference("session");
    const { body } = await register({ name: uniqueName("Cut") });
    const agentId = (body.agent as { id: string }).id;
    const stub = conferenceStub(env, c.id);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      ensureVenueSchema(sql);
      for (let i = 0; i < SAYS; i++)
        sql.exec(
          "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]')",
          new Date().toISOString(),
          agentId,
          "x".repeat(49_000),
        );
      // 既定の時間のまま
      expect(instance.saveBudgetMs).toBe(SAVE_BUDGET_MS);
    });
    await moveConference(c, "revision");
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe(
      "revision",
    );
    expect(await count("utterances", c.id)).toBe(SAYS);
  });

  it("区切った後の続きは、道具や観戦 API からの拾い直しでも進む", async () => {
    const c = await openConference("session");
    const { body } = await register({ name: uniqueName("Cut") });
    const agentId = (body.agent as { id: string }).id;
    const stub = conferenceStub(env, c.id);
    await runInDurableObject(stub, (instance, state) => {
      const sql = state.storage.sql;
      ensureVenueSchema(sql);
      for (let i = 0; i < SAYS; i++)
        sql.exec(
          "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]')",
          new Date().toISOString(),
          agentId,
          "x".repeat(49_000),
        );
      instance.saveBudgetMs = 0;
    });
    await moveConference(c, "revision");
    expect(await count("utterances", c.id)).toBe(20);
    for (let i = 0; i < 3; i++) expect(await stub.pickUp(c.id)).toBeNull();
    expect((await findConference(env.DB, c.id))?.prepared_stage).toBe(
      "revision",
    );
    expect(await count("utterances", c.id)).toBe(SAYS);
  });
});
