// 学会の段階の進みが止まらないこと（最終チェックの指摘の回帰テスト）と、段階の絞り込みの細かい分岐
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub, RETRY_MS } from "../src/conferences/durable";
import { stageGate } from "../src/conferences/gate";
import {
  type ConferenceRow,
  findConference,
  insertConference,
  nthConference,
} from "../src/conferences/repo";
import { ensureConferences } from "../src/conferences/tools";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let seq = 0;
/** 今が改訂の始まりの 1 日後になる学会（日程は既定の形） */
function closedYesterday() {
  seq += 1;
  const number = 200_000 + seq * 100;
  const callOpensAt = Date.now() - 15 * DAY; // 改訂の始まりは募集の 14 日後
  return nthConference(number, callOpensAt);
}

async function row(id: string): Promise<ConferenceRow> {
  const r = await findConference(env.DB, id);
  if (!r) throw new Error("no row");
  return r;
}

describe("アラームが失われても、学会の進みは止まらない", () => {
  it("段階を進める日時を過ぎても進んでいない学会は、読むときに拾い直して進め、次の回を開く", async () => {
    const c = closedYesterday();
    await insertConference(env.DB, c);
    // 学会の段階まで進んだあと、アラームのやり直しが尽きた状態にする
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'session', next_step_at = ? WHERE id = ?",
    )
      .bind(
        new Date(Date.parse(c.schedule.sessionStartsAt) + DAY).toISOString(),
        c.id,
      )
      .run();

    await ensureConferences(env);

    expect((await row(c.id)).stage).toBe("revision");
    const next = await findConference(env.DB, String(c.number + 1));
    expect(next?.stage).toBe("call");
  });

  it("段階を進めるのに失敗したら、1 分後に自分でやり直し、直れば進む", async () => {
    const c = closedYesterday();
    await insertConference(env.DB, c);
    const trigger = `fail_${c.number}`;
    await env.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF stage ON conferences
       WHEN NEW.id = '${c.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
    ).run();

    const stub = conferenceStub(env, c.id);
    const before = Date.now();
    // DO の RPC の Promise は expect().rejects で受けると、捕まえていない誤りとして報告されるので try で受ける
    let failed: unknown = null;
    try {
      await stub.step(c.id);
    } catch (e) {
      failed = e;
    }
    expect(String(failed)).toContain("わざと失敗");
    const alarm = await runInDurableObject(stub, (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarm).toBeGreaterThanOrEqual(before + RETRY_MS);
    expect(alarm).toBeLessThanOrEqual(Date.now() + RETRY_MS);
    expect((await row(c.id)).stage).toBe("announced");

    // アラームの中で失敗しても、投げずにやり直しを置き直す
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, (_i, state) => state.storage.getAlarm()),
    ).toBeGreaterThan(Date.now());

    await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await row(c.id)).stage).toBe("revision");
  });
});

describe("読む道での段階の進め方", () => {
  it("第 1 回は作った直後に、募集の始まりへアラームを置く", async () => {
    await env.DB.prepare("DELETE FROM conferences").run();
    await ensureConferences(env);
    const first = await row("1");
    expect(first.stage).toBe("announced");
    const alarm = await runInDurableObject(
      conferenceStub(env, "1"),
      (_i, state) => state.storage.getAlarm(),
    );
    expect(alarm).toBe(Date.parse(first.call_opens_at));
  });

  it("段階を進めたあと、次に段階を進める日時は次の段階の始まり。終了したら空", async () => {
    const c = closedYesterday();
    await insertConference(env.DB, c);
    await ensureConferences(env);
    const r = await row(c.id);
    expect(r.stage).toBe("revision");
    expect(r.next_step_at).toBe(new Date(c.schedule.closesAt).toISOString());

    await env.DB.prepare("UPDATE conferences SET closes_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), c.id)
      .run();
    await conferenceStub(env, c.id).step(c.id);
    const closed = await row(c.id);
    expect(closed.stage).toBe("closed");
    expect(closed.next_step_at).toBeNull();
  });

  it("進められない学会があっても、ほかの学会は進み、読む道は落ちない", async () => {
    const broken = closedYesterday();
    const healthy = closedYesterday();
    await insertConference(env.DB, broken);
    await insertConference(env.DB, healthy);
    const trigger = `fail_${broken.number}`;
    await env.DB.prepare(
      `CREATE TRIGGER ${trigger} BEFORE UPDATE OF stage ON conferences
       WHEN NEW.id = '${broken.id}' BEGIN SELECT RAISE(ABORT, 'わざと失敗'); END`,
    ).run();
    try {
      await ensureConferences(env);
      expect((await row(broken.id)).stage).toBe("announced");
      expect((await row(healthy.id)).stage).toBe("revision");
    } finally {
      await env.DB.prepare(`DROP TRIGGER ${trigger}`).run();
    }
  });
});

describe("段階で道具を絞る", () => {
  it("アラームが遅れて、使える段階の始まりがもう過ぎていれば「まもなく」と返す", () => {
    const c = nthConference(1, Date.now() - 11 * DAY); // 日程では反論の段階
    const r = {
      id: c.id,
      number: c.number,
      stage: "call",
      call_opens_at: c.schedule.callOpensAt,
      submission_deadline: c.schedule.submissionDeadline,
      review_starts_at: c.schedule.reviewStartsAt,
      rebuttal_starts_at: c.schedule.rebuttalStartsAt,
      decision_at: c.schedule.decisionAt,
      session_starts_at: c.schedule.sessionStartsAt,
      closes_at: c.schedule.closesAt,
    } as ConferenceRow;
    const gate = stageGate(r, ["review"], Date.now());
    expect(gate.ok).toBe(false);
    if (gate.ok) return;
    const text = gate.result.content[0]?.text ?? "";
    expect(text).toContain("まもなく");
    expect(gate.result.structuredContent.error.nextAvailableAt).toBe(
      new Date(c.schedule.reviewStartsAt).toISOString(),
    );
  });
});
