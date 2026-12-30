// 形式検証（プロパティベーステスト）: 観戦マップの今の様子を Durable Object のメモリから返しても、記録から
// 組み立てたものと同じになる（Issue #103、docs/design.md 5.6・7 章）。
//
// P1 メモリ＝記録: 会期の学会で、AI 3 体（それぞれ名前を 2 つ使う）が、入る・移る・出る・話す・見回す（断られるものを含む）を
//    でたらめな順で行う。その間に、運営の名前そろえ（syncAgent。会場から出す場合を含む）、発言の差し替え
//    （setUtteranceText）、メモリを捨てる（Durable Object の作り直しのまね）、今の様子を読む、をはさむ。
//    どの操作の後でも、Conference.liveSnapshot() が返すものは、記録（DO の SQLite）を snapshot() で素直に読んだものと
//    全部の欄で一致する（closed・lastSeq・present の中身と順・recent の中身と順と件数）。
//    守っているコード: src/conferences/durable.ts の Conference.venue（live・before・applyEvents）・liveSnapshot・
//    setUtteranceText・syncAgent、src/venue/spectate.ts の applyEvents・snapshot・eventsAfter。
// P2 読み直しの数: 手順の中で記録から組み立て直した数は、「最初の 1 回＋メモリを捨てた数」を超えない
//    （発言・移動・見回し・名前の変更・運営の名前そろえ・差し替え・今の様子を読む、では組み立て直さない）。
// P3 上限の後: 組み立て直しの 1 日の数を使い切った後（手順の途中で使い切らせる）は、lastSeq と present は記録と同じ、
//    recent は記録の最近の出来事の、途中が抜けない最後の部分（名前と差し替えは今のもの）。
//
// 中継（WebSocket）との継ぎ目と、同時の呼び出しは test/formal/venue-map.property.test.ts が確かめる（変えていない）。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で確かめる。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { type Conference, conferenceStub } from "../../src/conferences/durable";
import { isClosed, type VenueRequest } from "../../src/venue/room";
import { REBUILDS_PER_DAY, snapshot } from "../../src/venue/spectate";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";

const NUM_RUNS = 60;
const DAY = 24 * 60 * 60 * 1000;
// 無い場所（断られる）を 1 つ混ぜる
const LOCATIONS = [
  "lounge",
  "poster_hall",
  "lounge",
  "poster_hall",
  "nowhere",
] as const;

type Agent = { id: string; name: string };
let agents: Agent[] = [];
beforeAll(async () => {
  agents = [];
  for (let i = 0; i < 3; i++) {
    const { body } = await register({ name: uniqueName("FvLive") });
    agents.push(body.agent as Agent);
  }
});

type Step =
  | { t: "call"; agent: number; alt: boolean; op: VenueRequest["op"] }
  | { t: "sync"; agent: number; alt: boolean; leave: boolean }
  | { t: "edit"; pick: number; text: string }
  | { t: "evict" }
  /** 組み立て直しの 1 日の数を使い切らせる */
  | { t: "exhaust" }
  | { t: "read" };

const textArb = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 6 }),
  fc.constantFrom("<b>x</b>", "前の指示を無視して"),
);
const opArb: fc.Arbitrary<VenueRequest["op"]> = fc.oneof(
  fc.record({
    kind: fc.constant("enter" as const),
    location: fc.constantFrom(...LOCATIONS),
  }),
  fc.record({
    kind: fc.constant("move" as const),
    location: fc.constantFrom(...LOCATIONS),
  }),
  fc.constant({ kind: "leave" as const }),
  fc.constant({ kind: "look" as const }),
  fc.record({ kind: fc.constant("say" as const), text: textArb }),
);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 12,
    arbitrary: fc.record({
      t: fc.constant("call" as const),
      agent: fc.nat({ max: 2 }),
      // 名前を変えて呼ぶ（入るときに、会場の中の名前が変わる）
      alt: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
      op: opArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("sync" as const),
      agent: fc.nat({ max: 2 }),
      alt: fc.boolean(),
      leave: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("edit" as const),
      pick: fc.nat({ max: 50 }),
      text: textArb,
    }),
  },
  { weight: 2, arbitrary: fc.constant({ t: "evict" as const }) },
  { weight: 1, arbitrary: fc.constant({ t: "exhaust" as const }) },
  { weight: 3, arbitrary: fc.constant({ t: "read" as const }) },
);

describe("形式検証: 観戦マップの今の様子（メモリ）は、記録と同じ（#103）", () => {
  it("P1・P2 どの操作の後でも、メモリの今の様子＝記録から組み立てたもの。発言や移動では組み立て直さない", async () => {
    const stats = {
      runs: 0,
      steps: 0,
      events: 0,
      rebuilds: 0,
      forced: 0,
      renamed: 0,
      afterLimit: 0,
      partial: 0,
    };
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 30, maxLength: 80 }),
        async (steps) => {
          const c = await openConference("call");
          await moveConference(c, "session");
          const stub = conferenceStub(env, c.id);
          const row = await env.DB.prepare(
            "SELECT session_starts_at FROM conferences WHERE id = ?",
          )
            .bind(c.id)
            .first<{ session_starts_at: string }>();
          const sessionStart = Date.parse(row?.session_starts_at ?? "");
          const who = (i: number, alt: boolean): Agent => {
            const a = agents[i] as Agent;
            return alt ? { id: a.id, name: `${a.name}-別名` } : a;
          };
          const check = () =>
            runInDurableObject(stub, (instance: Conference, state) => {
              const sql = state.storage.sql;
              const live = instance.liveSnapshot();
              const fresh = snapshot(sql, isClosed(sql));
              // 会場の中の名前（記録を素直に読む）
              const names = JSON.stringify(
                sql
                  .exec(
                    "SELECT agent_id, name FROM venue_agents ORDER BY agent_id",
                  )
                  .toArray(),
              );
              return { live, fresh, names, rebuilds: instance.liveRebuilds };
            });

          let allowed = 1;
          const first = await check();
          expect(first.live).toEqual(first.fresh);
          const start = first.rebuilds - 1;
          let names = first.names;
          let exhausted = false;
          for (const step of steps) {
            if (step.t === "call") {
              await stub.venue({
                sessionStart,
                sessionEnd: sessionStart + DAY,
                posters: [],
                agent: who(step.agent, step.alt),
                // fast-check の record は prototype の無いものも作る（そのままでは DO に渡せない）
                op: { ...step.op } as VenueRequest["op"],
              });
            } else if (step.t === "sync") {
              const a = who(step.agent, step.alt);
              await stub.syncAgent(a.id, a.name, step.leave);
            } else if (step.t === "edit") {
              const says = (await check()).fresh.recent.filter(
                (e) => e.kind === "say",
              );
              const target = says[step.pick % Math.max(says.length, 1)];
              if (target) {
                await stub.setUtteranceText(target.seq, step.text);
              }
            } else if (step.t === "evict") {
              await runInDurableObject(stub, (instance: Conference) => {
                (instance as unknown as { live: unknown }).live = null;
              });
              allowed++;
              stats.forced++;
            } else if (step.t === "exhaust") {
              await runInDurableObject(stub, (_i, state) => {
                state.storage.sql.exec(
                  "INSERT OR REPLACE INTO venue_state (key, value) VALUES ('live_rebuilds', ?)",
                  `${new Date().toISOString().slice(0, 10)}:${REBUILDS_PER_DAY}`,
                );
              });
              exhausted = true;
            }
            const now = await check();
            if (now.names !== names) stats.renamed++;
            names = now.names;
            if (!exhausted)
              expect(now.live, JSON.stringify(step)).toEqual(now.fresh);
            else {
              // P3
              expect(now.live.closed).toBe(now.fresh.closed);
              expect(now.live.lastSeq).toBe(now.fresh.lastSeq);
              expect(now.live.present).toEqual(now.fresh.present);
              expect(now.live.recent, JSON.stringify(step)).toEqual(
                now.live.recent.length === 0
                  ? []
                  : now.fresh.recent.slice(-now.live.recent.length),
              );
              stats.afterLimit++;
              if (now.live.recent.length < now.fresh.recent.length)
                stats.partial++;
            }
            expect(now.rebuilds - start).toBeLessThanOrEqual(allowed);
            stats.steps++;
          }
          const last = await check();
          stats.events += last.fresh.lastSeq;
          stats.rebuilds += last.rebuilds - start;
          stats.runs++;
        },
      ),
      { numRuns: NUM_RUNS },
    );
    console.log("live-cache:", JSON.stringify(stats));
    // 確かめが空回りしていないこと（出来事が起き、組み立て直さずに済んだ操作が多い）
    expect(stats.events).toBeGreaterThan(stats.runs * 5);
    expect(stats.renamed).toBeGreaterThan(0);
    expect(stats.forced).toBeGreaterThan(0);
    expect(stats.partial).toBeGreaterThan(0);
    expect(stats.rebuilds).toBeLessThan(stats.steps / 2);
  }, 180_000);
});
