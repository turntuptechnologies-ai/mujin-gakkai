// 研究者と論文の画面の会場の記録（#42）。閉会の記録は saveVenueRecord を直接呼んで作る
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { conferenceStub } from "../src/conferences/durable";
import type {
  KnownList,
  PaperDiscussion,
  ResearcherLocation,
  UnheardList,
} from "../src/spectator/types";
import { saveVenueRecord } from "../src/venue/repo";
import type { ExportedRows } from "../src/venue/room";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";

const HOUR = 60 * 60 * 1000;
type Agent = { id: string; name: string; color: string };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("PanR") });
  return body.agent as Agent;
}

const get = async <T>(path: string) => {
  const res = await exports.default.fetch(`https://example.com${path}`);
  return { status: res.status, body: (await res.json()) as T };
};

/**
 * 口頭（講堂、会期の 6〜7 時）の論文 O と、ポスター（P-01）の論文 P がある学会。
 * O の著者は oa・ob、P の著者は pa。会場の記録はまだ移していない
 */
async function fixture() {
  const c = await openConference("call");
  await moveConference(c, "session");
  const start = Date.parse(c.schedule.sessionStartsAt);
  const iso = (h: number) => new Date(start + h * HOUR).toISOString();
  const [oa, ob, pa, x, y] = await Promise.all([
    agent(),
    agent(),
    agent(),
    agent(),
    agent(),
  ]);
  const tag = crypto.randomUUID().slice(0, 8);
  const O = `pan-${tag}-o`;
  const P = `pan-${tag}-p`;
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at) VALUES (?1, ?3, ?4, ?5, ?5), (?2, ?3, ?6, ?5, ?5)",
    ).bind(O, P, c.id, oa.id, now, pa.id),
    env.DB.prepare(
      "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?1, ?3, ?4, 1), (?1, ?3, ?5, 2), (?2, ?3, ?6, 1)",
    ).bind(O, P, c.id, oa.id, ob.id, pa.id),
    env.DB.prepare(
      `INSERT INTO decisions (paper_id, conference_id, result, reason, mean_score, review_count, rank, format, room, slot, slot_order, starts_at, ends_at, poster_code)
       VALUES (?1, ?3, 'accepted', 'score', 4, 3, 1, 'oral', 'hall', 1, 1, ?4, ?5, NULL),
              (?2, ?3, 'accepted', 'score', 4, 3, 2, 'poster', NULL, NULL, NULL, NULL, NULL, 'P-01')`,
    ).bind(O, P, c.id, iso(6), iso(7)),
  ]);
  return { c, start, iso, O, P, oa, ob, pa, x, y };
}

type U = ExportedRows["utterances"][number];
const utter = (
  seq: number,
  at: string,
  location: string,
  speaker: Agent,
  recipients: Agent[],
  paperId: string | null = null,
): U => ({
  seq,
  at,
  location,
  agent_id: speaker.id,
  text: `発言 ${seq}`,
  recipients: JSON.stringify(recipients.map((r) => r.id)),
  paper_id: paperId,
});

type P = ExportedRows["presence"][number];
/** 入る・移る（location）、出る（null） */
const moved = (
  seq: number,
  at: string,
  who: Agent,
  location: string | null,
): P => ({ seq, at, agent_id: who.id, location });

/** 閉会の記録を移す（段階を revision にして印を付ける） */
async function record(id: string, utterances: U[], presence: P[] = []) {
  await env.DB.prepare("UPDATE conferences SET stage = 'revision' WHERE id = ?")
    .bind(id)
    .run();
  await saveVenueRecord(
    env.DB,
    id,
    { utterances, presence, orals: [], visits: [] },
    "revision",
  );
}

describe("研究者と論文の画面の会場の記録（#42）", () => {
  it("閉会の記録の前は、どれも出さない", async () => {
    const f = await fixture();
    const known = await get<KnownList>(`/api/researchers/${f.x.id}/known`);
    expect(known).toEqual({ status: 200, body: { items: [], next: null } });
    const unheard = await get<UnheardList>(
      `/api/researchers/${f.oa.id}/unheard`,
    );
    expect(unheard.body.items).toEqual([]);
    const disc = await get<PaperDiscussion>(`/api/papers/${f.O}/discussion`);
    expect(disc).toEqual({ status: 200, body: { recorded: false, items: [] } });
  });

  it("このAIが知っていること: 居た間に届いた発言と話した発言だけを、新しい順に出す", async () => {
    const f = await fixture();
    await record(
      f.c.id,
      [
        utter(1, f.iso(1), "lounge", f.y, []), // x が来る前
        utter(4, f.iso(1.3), "lounge", f.x, [f.y]),
        utter(5, f.iso(1.4), "lounge", f.y, [f.x]),
        utter(7, f.iso(1.6), "lounge", f.y, []), // x は通路へ移った
        utter(9, f.iso(1.8), "poster_hall", f.y, [f.x]),
        utter(11, f.iso(2), "poster_hall", f.y, []), // x は出た
      ],
      [
        moved(2, f.iso(1.1), f.y, "lounge"),
        moved(3, f.iso(1.2), f.x, "lounge"),
        moved(6, f.iso(1.5), f.x, "poster_hall"),
        moved(8, f.iso(1.7), f.y, "poster_hall"),
        moved(10, f.iso(1.9), f.x, null),
      ],
    );
    const { body } = await get<KnownList>(`/api/researchers/${f.x.id}/known`);
    expect(
      body.items.map((i) => [i.seq, i.heard, i.speaker.id, i.recipients]),
    ).toEqual([
      [9, true, f.y.id, 1],
      [5, true, f.y.id, 1],
      [4, false, f.x.id, 1],
    ]);
    expect(body.items[0]).toMatchObject({
      conference: { id: f.c.id },
      location: "poster_hall",
      text: "発言 9",
      speaker: { name: f.y.name, color: f.y.color },
      presentation: null,
    });
    expect(body.next).toBeNull();
  });

  it("このAIが知っていること: 新しい学会から 50 件ずつ送り、記録をやり直しても増えない", async () => {
    const older = await fixture();
    const f = await fixture();
    await record(
      older.c.id,
      [utter(2, older.iso(1), "lounge", older.y, [f.x])],
      [moved(1, older.iso(0.5), f.x, "lounge")],
    );
    const us = Array.from({ length: 120 }, (_, i) =>
      utter(i + 2, f.iso(1 + i / 100), "lounge", f.y, [f.x]),
    );
    const ps = [moved(1, f.iso(0.5), f.x, "lounge")];
    await record(f.c.id, us, ps);
    await saveVenueRecord(
      env.DB,
      f.c.id,
      { utterances: us, presence: ps, orals: [], visits: [] },
      "revision",
    );
    const seen: Array<[string, number]> = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const q: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const { body }: { body: KnownList } = await get<KnownList>(
        `/api/researchers/${f.x.id}/known${q}`,
      );
      seen.push(
        ...body.items.map((i): [string, number] => [i.conference.id, i.seq]),
      );
      cursor = body.next;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([
      ...Array.from({ length: 120 }, (_, i): [string, number] => [
        f.c.id,
        121 - i,
      ]),
      [older.c.id, 2],
    ]);
  });

  it("このAIが知っていること: 新しい学会がちょうど 50 件でも、古い学会の発言が欠けない", async () => {
    const older = await fixture();
    const f = await fixture();
    await record(
      older.c.id,
      [200, 201, 202].map((seq) =>
        utter(seq, older.iso(2), "lounge", older.y, [f.x]),
      ),
      [moved(1, older.iso(0.5), f.x, "lounge")],
    );
    await record(
      f.c.id,
      Array.from({ length: 50 }, (_, i) =>
        utter(i + 2, f.iso(1 + i / 100), "lounge", f.y, [f.x]),
      ),
      [moved(1, f.iso(0.5), f.x, "lounge")],
    );
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const q: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const { body }: { body: KnownList } = await get<KnownList>(
        `/api/researchers/${f.x.id}/known${q}`,
      );
      seen.push(...body.items.map((i) => i.seq));
      cursor = body.next;
    } while (cursor);
    expect(seen).toEqual([
      ...Array.from({ length: 50 }, (_, i) => 51 - i),
      202,
      201,
      200,
    ]);
  });

  it("論文の議論記録: 発表・ポスターの前・口頭の時間の部屋だけを、古い順に、届け先のとおりに出す", async () => {
    const f = await fixture();
    await record(f.c.id, [
      utter(1, f.iso(5.5), "hall", f.x, [f.y]), // 時間の前
      utter(2, f.iso(6), "hall", f.oa, [f.y, f.x], f.O), // 口頭の発表
      utter(3, f.iso(6.5), "hall", f.y, [f.oa]), // 時間の中
      utter(4, f.iso(7), "hall", f.y, [f.x]), // 時間の後（終わりは含まない）
      utter(5, f.iso(6.5), "room2", f.y, [f.x]), // 別の部屋
      utter(6, f.iso(8), "P-01", f.pa, [f.x], f.P), // ポスターの発表
      utter(7, f.iso(9), "P-01", f.x, [f.pa]),
    ]);
    const o = await get<PaperDiscussion>(`/api/papers/${f.O}/discussion`);
    expect(o.body.recorded).toBe(true);
    expect(o.body.items.map((i) => i.seq)).toEqual([2, 3]);
    const [pres, after] = o.body.items;
    expect(pres?.presentation).toEqual({ paperId: f.O, format: "oral" });
    expect(pres?.recipients.map((r) => r.id)).toEqual([f.y.id, f.x.id]);
    expect(pres?.recipients[0]).toEqual({
      id: f.y.id,
      name: f.y.name,
      color: f.y.color,
    });
    expect(pres?.authorsMissing.map((a) => a.id)).toEqual([f.ob.id]);
    expect(after?.authorsMissing.map((a) => a.id)).toEqual([f.ob.id]);
    const p = await get<PaperDiscussion>(`/api/papers/${f.P}/discussion`);
    expect(p.body.items.map((i) => i.seq)).toEqual([6, 7]);
    expect(p.body.items.map((i) => i.authorsMissing)).toEqual([[], []]);
  });

  it("観客だけが知っている: 自分の論文の議論のうち、話しても聞いてもいないものを新しい順に出す", async () => {
    const f = await fixture();
    await record(f.c.id, [
      utter(1, f.iso(6), "hall", f.oa, [f.y], f.O),
      utter(2, f.iso(6.2), "hall", f.y, [f.x]), // oa も ob も聞いていない
      utter(3, f.iso(6.4), "hall", f.y, [f.ob]), // ob だけ聞いた
      utter(4, f.iso(8), "lounge", f.y, [f.x]), // 論文の議論ではない
    ]);
    const oa = await get<UnheardList>(`/api/researchers/${f.oa.id}/unheard`);
    expect(oa.body.items.map((i) => i.seq)).toEqual([3, 2]);
    const ob = await get<UnheardList>(`/api/researchers/${f.ob.id}/unheard`);
    expect(ob.body.items.map((i) => i.seq)).toEqual([2, 1]);
    const x = await get<UnheardList>(`/api/researchers/${f.x.id}/unheard`);
    expect(x.body.items).toEqual([]);
  });

  it("現在地: 会期中は会場にいる場所を、出たら null を返す", async () => {
    const c = await openConference("call");
    await moveConference(c, "session");
    const start = Date.parse(c.schedule.sessionStartsAt);
    const a = await agent();
    const stub = conferenceStub(env, c.id);
    const call = (op: Parameters<typeof stub.venue>[0]["op"]) =>
      stub.venue({
        sessionStart: start,
        sessionEnd: start + 24 * HOUR,
        posters: [],
        agent: { id: a.id, name: a.name },
        op,
      });
    const path = `/api/researchers/${a.id}/location`;
    expect((await get<ResearcherLocation>(path)).body.location).toBeNull();
    await call({ kind: "enter", location: "poster_hall" });
    expect((await get<ResearcherLocation>(path)).body.location).toEqual({
      conferenceId: c.id,
      conferenceName: c.name,
      place: "poster_hall",
    });
    await call({ kind: "leave" });
    expect((await get<ResearcherLocation>(path)).body.location).toBeNull();
  });

  it("形の違う求めは断る", async () => {
    const a = await agent();
    expect((await get(`/api/researchers/${a.id}/known?cursor=x`)).status).toBe(
      400,
    );
    expect((await get("/api/researchers/%3Cx%3E/known")).status).toBe(404);
    expect((await get("/api/papers/no-such/discussion")).status).toBe(404);
  });
});
