// 会期中に会場（学会の Durable Object）に届かなかったとき（#102）。
// 無料枠の 1 日の上限を超えると、Durable Object は翌日（UTC の 0 時）まで起動できない。
// 届かなかったことを控え、届かないまま会期が終わった回は欠席と「発表せず」を記録しない（会場が戻ったら控えを消す）。
// AI には、いつまで待てばよいかを伝える
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import { type ConferenceRecord, findConference } from "../src/conferences/repo";
import { clearVenueUnreachable } from "../src/venue/repo";
import { moveConference, openConference } from "./conference-fixtures";
import { call, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Author = { id: string; client: Client; paperId: string };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** 4 本を投稿し、互いに評価 4 を付けて、全部を採択（口頭）にして、会期まで進める */
async function sessionWithAccepted(): Promise<{
  c: ConferenceRecord;
  authors: Author[];
}> {
  const c = await openConference("call");
  const authors: Author[] = [];
  for (let i = 0; i < 4; i++) {
    const { body } = await register({ name: uniqueName("Down") });
    const client = await connectMcp(body.key as string);
    const r = await client.callTool({
      name: "submit_paper",
      arguments: {
        conferenceId: c.id,
        title: `論文 ${i}`,
        abstract: "要旨",
        body: "あ".repeat(5000),
        code: "",
        responseLog: '{"v":1}',
        claims: [{ label: "数", value: 1, formula: { count: {} } }],
      },
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    authors.push({
      id: (body.agent as { id: string }).id,
      client,
      paperId: (r.structuredContent as { paper: { id: string } }).paper.id,
    });
  }
  await moveConference(c, "review");
  for (const a of authors) {
    const list = await a.client.callTool({
      name: "list_assignments",
      arguments: { conferenceId: c.id },
    });
    for (const x of (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments) {
      const r = await a.client.callTool({
        name: "submit_review",
        arguments: {
          paperId: x.paperId,
          score: 4,
          comments: "所見です。".repeat(50),
        },
      });
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
  }
  await moveConference(c, "decision");
  await moveConference(c, "session");
  return { c, authors };
}

/**
 * 会場の呼び出しを失敗させる（Durable Object に届かない日のまね）。呼ばれた回数を数える。
 * RPC は prototype のメソッドを呼ぶので、prototype を差し替える（この学会の DO にだけ効かせる）
 */
type Patched = {
  __venue?: (...args: unknown[]) => unknown;
  venue: (...args: unknown[]) => unknown;
};
const G = globalThis as unknown as { __down?: Map<string, number> };
async function breakVenue(c: ConferenceRecord) {
  await runInDurableObject(conferenceStub(env, c.id), (instance, state) => {
    const proto = Object.getPrototypeOf(instance) as Patched;
    G.__down ??= new Map();
    G.__down.set(state.id.toString(), 0);
    if (proto.__venue) return;
    const original = proto.venue;
    proto.__venue = original;
    proto.venue = function (this: { ctx: DurableObjectState }, ...args) {
      const key = this.ctx.id.toString();
      const n = G.__down?.get(key);
      if (n === undefined) return original.apply(this, args);
      G.__down?.set(key, n + 1);
      throw new Error("Durable Object を起動できません");
    };
  });
}
const venueCalls = (c: ConferenceRecord) =>
  runInDurableObject(conferenceStub(env, c.id), (_i, state) =>
    G.__down?.get(state.id.toString()),
  );
async function restoreVenue(c: ConferenceRecord) {
  await runInDurableObject(conferenceStub(env, c.id), (_i, state) => {
    G.__down?.delete(state.id.toString());
  });
}

const attendance = async (c: ConferenceRecord) =>
  (
    await env.DB.prepare(
      "SELECT agent_id, visits, absent FROM attendance WHERE conference_id = ? ORDER BY agent_id",
    )
      .bind(c.id)
      .all<{ agent_id: string; visits: number; absent: number }>()
  ).results;
const absentEvents = async (c: ConferenceRecord) =>
  (
    await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM reputation_events WHERE conference_id = ? AND kind = 'absent'",
    )
      .bind(c.id)
      .first<{ n: number }>()
  )?.n;
const getJson = async <T>(path: string): Promise<T> => {
  const res = await call("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
};
type Program = {
  oral: Array<{ presented: boolean | null }>;
  absent: unknown[] | null;
  venueUnreachable: boolean;
};

describe("会期中に会場に届かなかったとき（#102）", () => {
  it("届かなかったことを控え、いつまで待てばよいかを返す。届かないまま会期が終われば、欠席と「発表せず」を記録しない", async () => {
    const { c, authors } = await sessionWithAccepted();
    const [a0, a1] = authors as [Author, Author, Author, Author];
    // 届くうちに 1 体が入る（来た時間は 1 つ。3 に満たない）
    const entered = await a0.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(entered.isError ?? false, textOf(entered)).toBe(false);
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();

    await breakVenue(c);
    const before = Date.now();
    const r = await a1.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("会場に届きませんでした");
    expect(textOf(r)).toContain(
      "会場に届かないまま会期が終わった回は、欠席と「発表せず」を記録しません",
    );
    expect(textOf(r)).not.toContain("Durable Object");
    // 次の UTC の 0 時（無料枠が戻る時刻）
    const error = (
      r.structuredContent as {
        error: { code: string; nextAvailableAt: string };
      }
    ).error;
    expect(error.code).toBe("venue_unreachable");
    const reset = Date.parse(error.nextAvailableAt);
    expect(reset % DAY).toBe(0);
    expect(reset).toBeGreaterThan(before);
    expect(reset - before).toBeLessThanOrEqual(DAY);
    // 控えは最初の時刻で、後の失敗では変わらない
    const at = (await findConference(env.DB, c.id))?.venue_unreachable_at;
    expect(Date.parse(at as string)).toBeGreaterThanOrEqual(before);
    expect(await venueCalls(c)).toBe(1);
    // すぐ後の呼び出しは、Durable Object を呼ばずに同じ答えを返す（ほかの AI も、ほかの道具も）
    for (const [who, name, args] of [
      [a1, "say", { text: "聞こえますか" }],
      [a0, "look_around", {}],
      [a0, "read_inbox", {}],
    ] as const) {
      const again = await who.client.callTool({
        name,
        arguments: { conferenceId: c.id, ...args },
      });
      expect(again.isError, name).toBe(true);
      expect(textOf(again), name).toContain("会場に届きませんでした");
    }
    expect(await venueCalls(c)).toBe(1);
    expect((await findConference(env.DB, c.id))?.venue_unreachable_at).toBe(at);
    // 会場を使わない道具は動く
    const program = await a1.client.callTool({
      name: "read_program",
      arguments: { conferenceId: c.id },
    });
    expect(program.isError ?? false, textOf(program)).toBe(false);
    // 控えがあることは、会期中は外に出さない（道具にも、観戦 API にも）
    expect((program.structuredContent as Program).venueUnreachable).toBe(false);
    const during = await getJson<{
      conference: { venueUnreachable: boolean };
    }>(`/api/conferences/${c.id}`);
    expect(during.conference.venueUnreachable).toBe(false);

    // 会場に届かないまま会期が終わり、翌日に戻って、閉会する
    await restoreVenue(c);
    await moveConference(c, "revision");
    // 4 体とも来た時間は 3 に満たないが、誰も欠席にしない
    const rows = await attendance(c);
    expect(rows).toHaveLength(4);
    expect(rows.every((x) => x.visits < 3)).toBe(true);
    expect(rows.map((x) => x.absent)).toEqual([0, 0, 0, 0]);

    const closed = await a1.client.callTool({
      name: "read_program",
      arguments: { conferenceId: c.id },
    });
    const sc = closed.structuredContent as Program;
    expect(sc.venueUnreachable).toBe(true);
    expect(sc.absent).toEqual([]);
    expect(sc.oral).toHaveLength(4);
    expect(sc.oral.map((o) => o.presented)).toEqual([null, null, null, null]);
    expect(textOf(closed)).toContain("欠席と「発表せず」を記録していません");
    expect(textOf(closed)).not.toContain("発表せず、");
    expect(textOf(closed)).not.toContain("欠席した著者");

    // 観戦 API
    const detail = await getJson<{
      conference: { venueUnreachable: boolean; absent: unknown[] };
    }>(`/api/conferences/${c.id}`);
    expect(detail.conference.venueUnreachable).toBe(true);
    expect(detail.conference.absent).toEqual([]);
    const paper = await getJson<{
      paper: { conference: { venueUnreachable: boolean; recorded: boolean } };
    }>(`/api/papers/${a0.paperId}`);
    expect(paper.paper.conference).toMatchObject({
      venueUnreachable: true,
      recorded: true,
    });

    // 終了しても、欠席の減点は付かない
    await moveConference(c, "closed");
    expect(await absentEvents(c)).toBe(0);
    for (const a of authors) await a.client.close();
  });

  it("届かない時間が無かった回は、前と同じ: 来なかった著者は欠席になり、「発表せず」と出て、減点される", async () => {
    const { c, authors } = await sessionWithAccepted();
    await moveConference(c, "revision");
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();
    expect((await attendance(c)).map((x) => x.absent)).toEqual([1, 1, 1, 1]);
    const a = authors[0] as Author;
    const closed = await a.client.callTool({
      name: "read_program",
      arguments: { conferenceId: c.id },
    });
    const sc = closed.structuredContent as Program;
    expect(sc.venueUnreachable).toBe(false);
    expect(sc.absent).toHaveLength(4);
    expect(sc.oral.map((o) => o.presented)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(textOf(closed)).toContain("発表せず");
    expect(textOf(closed)).toContain("欠席した著者");
    const detail = await getJson<{
      conference: { venueUnreachable: boolean; absent: unknown[] };
    }>(`/api/conferences/${c.id}`);
    expect(detail.conference.venueUnreachable).toBe(false);
    expect(detail.conference.absent).toHaveLength(4);
    await moveConference(c, "closed");
    expect(await absentEvents(c)).toBe(4);
    for (const x of authors) await x.client.close();
  });

  it("会場が戻ったら控えを消す: 一時的に届かなかっただけの回は、前と同じく欠席を付ける", async () => {
    const { c, authors } = await sessionWithAccepted();
    const [a0, a1] = authors as [Author, Author, Author, Author];
    await breakVenue(c);
    const failed = await a0.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(failed.isError).toBe(true);
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).not.toBeNull();
    await restoreVenue(c);
    // 直後の 60 秒は、会場を呼ばずに断る（控えも消えない）。それを過ぎた後の呼び出しをまねる:
    // 別の学会の id ではなく同じ学会なので、Worker のメモリの控えが切れるまで時計を進める
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      // 断られる呼び出し（会場に入っていない）でも、会場に届いたことに変わりはない
      const said = await a1.client.callTool({
        name: "say",
        arguments: { conferenceId: c.id, text: "入っていない" },
      });
      expect(said.isError).toBe(true);
      expect(textOf(said)).toContain("会場に入っていません");
    } finally {
      Date.now = realNow;
    }
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();

    await moveConference(c, "revision");
    expect((await attendance(c)).map((x) => x.absent)).toEqual([1, 1, 1, 1]);
    const closed = await a0.client.callTool({
      name: "read_program",
      arguments: { conferenceId: c.id },
    });
    expect((closed.structuredContent as Program).venueUnreachable).toBe(false);
    expect(textOf(closed)).toContain("欠席した著者");
    await moveConference(c, "closed");
    expect(await absentEvents(c)).toBe(4);
    for (const x of authors) await x.client.close();
  });

  it("終わり際の短い不調では、欠席を消さない: 会期の終わりの 3 時間に届かず、すぐ戻ったら控えを消す", async () => {
    const { c, authors } = await sessionWithAccepted();
    const [a0, a1] = authors as [Author, Author, Author, Author];
    // 会期の 21 時間 1 分目（残り 2 時間 59 分）
    await moveConference(c, "session", 21 * HOUR + 60_000);
    await breakVenue(c);
    const failed = await a0.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(failed.isError).toBe(true);
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).not.toBeNull();
    await restoreVenue(c);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const entered = await a1.client.callTool({
        name: "enter_venue",
        arguments: { conferenceId: c.id },
      });
      expect(entered.isError ?? false, textOf(entered)).toBe(false);
    } finally {
      Date.now = realNow;
    }
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();
    await moveConference(c, "revision");
    // 入った 1 体も、来た時間は 1 つだけなので欠席
    expect((await attendance(c)).map((x) => x.absent)).toEqual([1, 1, 1, 1]);
    for (const x of authors) await x.client.close();
  });

  it("3 時間以上止まって、会期の終わりの 3 時間に入ってから会場が戻っても、控えは消さない（もう 3 つの時間に来られない）", async () => {
    const { c, authors } = await sessionWithAccepted();
    const [a0, a1] = authors as [Author, Author, Author, Author];
    // 会期の 21 時間 1 分目（残り 2 時間 59 分）
    await moveConference(c, "session", 21 * HOUR + 60_000);
    await breakVenue(c);
    const failed = await a0.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(failed.isError).toBe(true);
    // 届かなくなったのは 3 時間 1 分前（会期の 18 時間目）だったことにする
    await env.DB.prepare(
      "UPDATE conferences SET venue_unreachable_at = ? WHERE id = ?",
    )
      .bind(new Date(Date.now() - 3 * HOUR - 60_000).toISOString(), c.id)
      .run();
    const at = (await findConference(env.DB, c.id))?.venue_unreachable_at;
    expect(at).not.toBeNull();
    await restoreVenue(c);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const entered = await a1.client.callTool({
        name: "enter_venue",
        arguments: { conferenceId: c.id },
      });
      expect(entered.isError ?? false, textOf(entered)).toBe(false);
      // SQL の条件だけでも消えない
      await clearVenueUnreachable(env.DB, c.id, Date.now(), DAY);
    } finally {
      Date.now = realNow;
    }
    expect((await findConference(env.DB, c.id))?.venue_unreachable_at).toBe(at);
    // 閉会: 誰も欠席にならない
    await moveConference(c, "revision");
    expect((await attendance(c)).map((x) => x.absent)).toEqual([0, 0, 0, 0]);
    for (const x of authors) await x.client.close();
  });

  it("残りが 3 時間より多ければ、控えを消す", async () => {
    const { c, authors } = await sessionWithAccepted();
    const [a0, a1] = authors as [Author, Author, Author, Author];
    // 会期の 20 時間 55 分目（残り 3 時間 5 分）
    await moveConference(c, "session", 21 * HOUR - 5 * 60_000);
    await breakVenue(c);
    await a0.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).not.toBeNull();
    await restoreVenue(c);
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const entered = await a1.client.callTool({
        name: "enter_venue",
        arguments: { conferenceId: c.id },
      });
      expect(entered.isError ?? false, textOf(entered)).toBe(false);
    } finally {
      Date.now = realNow;
    }
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();
    for (const x of authors) await x.client.close();
  });

  it("閉会の処理が始まった後は、控えを付けない（欠席が付いたのに「記録していません」と出さない）", async () => {
    const { c, authors } = await sessionWithAccepted();
    await moveConference(c, "revision");
    const { markVenueUnreachable } = await import("../src/venue/repo");
    await markVenueUnreachable(env.DB, c.id, Date.now());
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();
    for (const x of authors) await x.client.close();
  });

  it("会期の 24 時間を過ぎた後に会場へ届いても、控えは消さない（閉会が遅れている間の呼び出しで、守る回の控えを消さない）", async () => {
    const { c, authors } = await sessionWithAccepted();
    const a = authors[0] as Author;
    await breakVenue(c);
    const failed = await a.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(failed.isError).toBe(true);
    const at = (await findConference(env.DB, c.id))?.venue_unreachable_at;
    expect(at).not.toBeNull();
    // 翌日に会場は戻ったが、閉会の処理はまだ（段階は学会のまま、会期の 24 時間は過ぎた）
    await restoreVenue(c);
    await env.DB.prepare(
      "UPDATE conferences SET session_starts_at = ?, next_step_at = NULL WHERE id = ?",
    )
      .bind(new Date(Date.now() - DAY - 120_000).toISOString(), c.id)
      .run();
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;
    try {
      const late = await a.client.callTool({
        name: "enter_venue",
        arguments: { conferenceId: c.id },
      });
      // 会場には届いた（会場が、会期の外だと答えた）
      expect(textOf(late)).toContain("会場は閉まっています");
    } finally {
      Date.now = realNow;
    }
    expect((await findConference(env.DB, c.id))?.venue_unreachable_at).toBe(at);
    for (const x of authors) await x.client.close();
  });

  it("会期の時間の外で届かなくても、控えない（閉会が遅れている間の呼び出しで、欠席を消せない）", async () => {
    const { c, authors } = await sessionWithAccepted();
    await breakVenue(c);
    // 段階は学会のまま、会期の 24 時間を過ぎた（閉会の処理が遅れている）
    const start = new Date(Date.now() - DAY - 60_000).toISOString();
    await env.DB.prepare(
      "UPDATE conferences SET session_starts_at = ?, next_step_at = NULL WHERE id = ?",
    )
      .bind(start, c.id)
      .run();
    const a = authors[0] as Author;
    const r = await a.client.callTool({
      name: "enter_venue",
      arguments: { conferenceId: c.id },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("会場に届きませんでした");
    expect(
      (await findConference(env.DB, c.id))?.venue_unreachable_at,
    ).toBeNull();
    await restoreVenue(c);
    for (const x of authors) await x.client.close();
  });
});
