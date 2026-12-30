// 形式検証（プロパティベーステスト）: 無料枠を守る上限（Issue #51、docs/design.md 5.4 と 8 章）。
// 照合したコードは PR #54 のブランチ fix/free-tier-guards。
// free-tier.property.test.ts から分けた（#108。中身と試行の数は変えず、並行に走らせるため）。
//
// S 移し替え（#80 で、時間を過ぎて区切る場合 pause を足した。区切った回は印を付けず、続きから終わる）: DO の SQLite（本物の venue_log）に発言と移動を入れ、exportVenue で読んで saveVenueRecord で D1 に移す。
//    発言は 1〜49,000 バイトで、1 文（約 5 万バイト）と 1 batch（20 文）の区切りが何度も変わる量を含む。
//    途中の試行は、k 回目の batch の前・後（D1 には書けたが応答が失われた）、k 回目の控えの前・後で投げて止め、
//    止めるたびに発言の文章を短く・長く書き換える（運営の非表示。通し番号は変えない）。控えは、save が
//    成功した値だけを次の試行に渡す。最後に、止めない試行を 1 回行う。
//    - どの試行の後でも、D1 の通し番号は DO の記録の一部で、控えの通し番号以下の行は全部 D1 にある
//    - prepared_stage の印がその試行のものになっているなら、D1 の通し番号の集合は DO の記録とちょうど一致する。
//      batch の前や控えで止まった試行は、印を付けない。投げなかった試行は、印を付ける
//    - 最後の試行の後、D1 の utterances と presence_events の通し番号は、DO の記録とちょうど一致する
//    守っているコード: src/venue/repo.ts の saveVenueRecord（chunks、`seq > done.*`、reach、batch の後の控え、
//    印を最後の文に置くこと）。
//
// 確かめていない範囲: 時刻が戻る場合、発表（present）、4 体以上の呼び出しの上限、同時の呼び出し
// （handleVenue は transactionSync の中で 1 つずつ走る）、Worker 側の blockedUntil、D1 の本番の大きさの上限。
// B と C は、時刻を決めるために Conference.venue ではなく handleVenue を transactionSync の中で直接呼ぶ
// （Conference.venue と同じ呼び方）。メモリを捨てるのは、新しい Map に取り替えることで表す。
// 注意: fast-check v5 の fc.assert は Promise を返すので必ず await する。網羅ではなく、生成した試行の範囲で
// 破れないことを確かめる。
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import { conferenceStub } from "../../src/conferences/durable";
import { findConference } from "../../src/conferences/repo";
import { type SaveProgress, saveVenueRecord } from "../../src/venue/repo";
import { exportVenue } from "../../src/venue/room";
import { openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";

/** 会期の始まり（決まった時刻。handleVenue に now を渡すので、今の時刻とは関係ない） */
const START = Date.UTC(2030, 0, 1);

const freshStub = (tag: string) =>
  conferenceStub(env, `fv51-${tag}-${crypto.randomUUID()}`);

// ---------------------------------------------------------------------------
// S 移し替え

/** 発言は bytes バイトほど（wide は 1 文字 3 バイト）。移動は 1 行 100 バイトほど */
type SRows =
  | { kind: "say"; count: number; bytes: number; wide: boolean }
  | { kind: "move"; count: number };
type SEdit = { pick: number; bytes: number; wide: boolean };
type SFail = {
  /** batchBefore: 送る前に投げる。batchAfter: D1 には書けたが、応答が失われた。
   *  saveBefore: 控える前に投げる。saveAfter: 控えた後に投げる。
   *  pause: 投げずに、k 回目の batch の後から「区切る」と答える（#80。時間を過ぎたときと同じ） */
  at: "batchBefore" | "batchAfter" | "saveBefore" | "saveAfter" | "pause";
  /** 何回目（0 から）で投げるか（pause は、何回目の batch の後から区切るか） */
  k: number;
};
type SAttempt = { edits: SEdit[]; fail: SFail | null };

/** 1 回の試行で入れる発言の合計（DO と D1 に書く量を抑える） */
const S_BYTES_MAX = 2_600_000;
const text = (bytes: number, wide: boolean) =>
  wide ? "あ".repeat(Math.max(1, Math.floor(bytes / 3))) : "x".repeat(bytes);

const sStats = {
  runs: 0,
  attempts: 0,
  stopped: 0,
  multiBatch: 0,
  maxBatches: 0,
  resumed: 0,
  paused: 0,
};
let sAgent = "";

async function checkS(rows: SRows[], attempts: SAttempt[]): Promise<void> {
  const c = await openConference("call");
  const stub = freshStub("s");
  // DO の SQLite に記録を入れる（本物の venue_log。通し番号は SQLite が振る）
  let budget = S_BYTES_MAX;
  const says = await runInDurableObject(stub, (_instance, state) => {
    const sql = state.storage.sql;
    const at = new Date(START).toISOString();
    const seqs: number[] = [];
    for (const r of rows)
      for (let i = 0; i < r.count; i++) {
        if (r.kind === "move") {
          sql.exec(
            "INSERT INTO venue_log (at, agent_id, kind, location) VALUES (?, ?, 'move', ?)",
            at,
            sAgent,
            i % 2 ? null : "lounge",
          );
          continue;
        }
        if (budget < r.bytes) break;
        budget -= r.bytes;
        seqs.push(
          sql
            .exec(
              "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', 'lounge', ?, '[]') RETURNING seq",
              at,
              sAgent,
              text(r.bytes, r.wide),
            )
            .one().seq as number,
        );
      }
    return seqs;
  });

  const inD1 = async (table: "utterances" | "presence_events") =>
    (
      await env.DB.prepare(
        `SELECT seq FROM ${table} WHERE conference_id = ? ORDER BY seq`,
      )
        .bind(c.id)
        .all<{ seq: number }>()
    ).results.map((r) => r.seq);

  /** 控え（save が成功した値だけ） */
  let saved: SaveProgress = { utterance: 0, presence: 0 };
  const stop = new Error("止める");
  for (const [n, attempt] of [
    ...attempts,
    { edits: [], fail: null } satisfies SAttempt,
  ].entries()) {
    const stage = `fv-${n}`;
    // 運営の非表示: 文章だけを書き換える（通し番号は変えない）
    const exported = await runInDurableObject(stub, (instance, state) => {
      if (says.length > 0)
        for (const e of attempt.edits)
          instance.setUtteranceText(
            says[e.pick % says.length] as number,
            text(e.bytes, e.wide),
          );
      return exportVenue(state.storage.sql);
    });
    const want = {
      utterances: exported.utterances.map((u) => u.seq),
      presence: exported.presence.map((p) => p.seq),
    };
    expect(want.utterances).toEqual(says);
    const fail = attempt.fail;
    let batches = 0;
    let saves = 0;
    const db = {
      prepare: (q: string) => env.DB.prepare(q),
      batch: async (s: D1PreparedStatement[]) => {
        const mine = batches++;
        if (fail?.at === "batchBefore" && fail.k === mine) throw stop;
        const res = await env.DB.batch(s);
        if (fail?.at === "batchAfter" && fail.k === mine) throw stop;
        return res;
      },
    } as unknown as D1Database;
    const before = { ...saved };
    if (before.utterance > 0 || before.presence > 0) sStats.resumed++;
    let threw = false;
    let finished = false;
    try {
      finished = await saveVenueRecord(db, c.id, exported, stage, {
        // batches は、送り終えた batch の数
        pause: () => fail?.at === "pause" && batches > fail.k,
        done: before,
        save: async (p) => {
          const mine = saves++;
          if (fail?.at === "saveBefore" && fail.k === mine) throw stop;
          saved = { ...p };
          if (fail?.at === "saveAfter" && fail.k === mine) throw stop;
        },
      });
    } catch (e) {
      if (e !== stop) throw e;
      threw = true;
      sStats.stopped++;
    }
    sStats.attempts++;
    sStats.maxBatches = Math.max(sStats.maxBatches, batches);
    if (batches > 1) sStats.multiBatch++;

    const label = `試行 ${n}（${JSON.stringify(fail)}、batch ${batches}、控え ${JSON.stringify(saved)}）`;
    const got = {
      utterances: await inD1("utterances"),
      presence: await inD1("presence_events"),
    };
    // D1 にあるのは DO の記録の一部で、控えの通し番号以下は全部ある
    for (const key of ["utterances", "presence"] as const) {
      const all = new Set(want[key]);
      expect(
        got[key].filter((s) => !all.has(s)),
        `${label} DO に無い ${key}`,
      ).toEqual([]);
      const reach = key === "utterances" ? saved.utterance : saved.presence;
      expect(
        got[key].filter((s) => s <= reach),
        `${label} 控え以下の ${key}`,
      ).toEqual(want[key].filter((s) => s <= reach));
    }
    expect(saved.utterance).toBeGreaterThanOrEqual(before.utterance);
    expect(saved.presence).toBeGreaterThanOrEqual(before.presence);
    const mark = (await findConference(env.DB, c.id))?.prepared_stage;
    // 印がこの試行のものなら、全部を移し終えている
    if (mark === stage) expect(got, `${label} 印が付いた`).toEqual(want);
    // 区切った回（#80）は、投げずに false を返し、印を付けない。区切るのは batch を 1 つ以上送った後だけ
    if (!threw && !finished) {
      sStats.paused++;
      expect(fail?.at, `${label} 区切るのは pause のときだけ`).toBe("pause");
      expect(batches, `${label} 1 つは送る`).toBeGreaterThan(0);
      // 区切った回は、控えが前へ進んでいる（同じ所を送り続けない）
      expect(
        saved.utterance + saved.presence,
        `${label} 区切ったのに控えが進んでいない`,
      ).toBeGreaterThan(before.utterance + before.presence);
      expect(mark, `${label} 区切ったのに印が付いた`).not.toBe(stage);
    }
    if (finished) expect(threw, `${label} 終えたのに投げた`).toBe(false);
    if (!threw && finished) expect(mark, `${label} 印が付く`).toBe(stage);
    else if (!threw) {
      // 区切った。上で確かめた
    } else if (fail?.at !== "batchAfter")
      expect(mark, `${label} 止まったのに印が付いた`).not.toBe(stage);
    if (fail === null) expect(got, `${label} 最後の試行`).toEqual(want);
  }
  sStats.runs++;
}

const sBytes = fc.constantFrom(
  1,
  330,
  5_000,
  16_000,
  24_990,
  24_990,
  49_000,
  49_000,
);
const sRows: fc.Arbitrary<SRows> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("say" as const),
      count: fc.integer({ min: 1, max: 40 }),
      bytes: sBytes,
      wide: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      count: fc.constantFrom(1, 7, 400, 900),
    }),
  },
);
const sAttempt: fc.Arbitrary<SAttempt> = fc.record({
  edits: fc.array(
    fc.record({
      pick: fc.nat({ max: 400 }),
      bytes: sBytes,
      wide: fc.boolean(),
    }),
    { maxLength: 12 },
  ),
  fail: fc.option(
    fc.record({
      at: fc.constantFrom(
        "batchBefore" as const,
        "batchAfter" as const,
        "saveBefore" as const,
        "saveAfter" as const,
        "pause" as const,
        "pause" as const,
      ),
      k: fc.constantFrom(0, 0, 0, 1, 1, 2, 3),
    }),
    { nil: null, freq: 8 },
  ),
});

const say = (count: number, bytes: number, wide = false): SRows => ({
  kind: "say",
  count,
  bytes,
  wide,
});
const stopAt = (at: SFail["at"], k: number, edits: SEdit[] = []): SAttempt => ({
  edits,
  fail: { at, k },
});
/** 先頭から n 件を、bytes バイトに書き換える */
const rewrite = (n: number, bytes: number): SEdit[] =>
  Array.from({ length: n }, (_, pick) => ({ pick, bytes, wide: false }));

describe("S: 閉会の移し替えのやり直し（#51）", () => {
  beforeAll(async () => {
    const { body } = await register({ name: uniqueName("FV51") });
    sAgent = (body.agent as { id: string }).id;
  });

  it("どの batch の後で止まっても、文章を書き換えても、最後には DO の記録とちょうど一致する", {
    timeout: 300_000,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(sRows, { minLength: 1, maxLength: 5, size: "max" }),
        fc.array(sAttempt, { maxLength: 4, size: "max" }),
        checkS,
      ),
      {
        numRuns: 500,
        examples: [
          // batch が 3 つ。1 つ目の後で止まり、移し終えた所を短くして（区切りが前へずれる）、続きから
          [
            [say(40, 24_990), { kind: "move", count: 7 }, say(12, 49_000)],
            [
              stopAt("saveAfter", 0),
              stopAt("batchBefore", 0, rewrite(30, 1)),
              stopAt("batchAfter", 0, rewrite(10, 49_000)),
            ],
          ],
          // 短い発言を長くして、区切りが後ろへずれる
          [
            [say(40, 5_000), say(30, 16_000, true), say(30, 24_990)],
            [
              stopAt("saveBefore", 0),
              stopAt("saveAfter", 0, rewrite(40, 49_000)),
              stopAt("batchAfter", 1, rewrite(40, 1)),
              stopAt("saveAfter", 1),
            ],
          ],
          // 最後の batch（印を含む）の前と後で止まる
          [
            [say(30, 49_000), { kind: "move", count: 900 }],
            [
              stopAt("batchBefore", 1),
              stopAt("batchAfter", 1),
              stopAt("batchBefore", 0),
            ],
          ],
          // 時間を過ぎて区切る（#80）。batch 1 つごとに区切り、間で止まったり、書き換えたりしても終わる
          [
            [say(40, 24_990), { kind: "move", count: 900 }, say(30, 49_000)],
            [
              stopAt("pause", 0),
              stopAt("pause", 0, rewrite(30, 1)),
              stopAt("batchAfter", 0),
              stopAt("pause", 1, rewrite(20, 49_000)),
            ],
          ],
          // 移動だけで 1 文を超える。発言は無い
          [
            [
              { kind: "move", count: 900 },
              { kind: "move", count: 900 },
            ],
            [stopAt("batchBefore", 0), stopAt("batchAfter", 0)],
          ],
          // 何も無い会場に近い（発言 1 件）
          [[say(1, 1)], [stopAt("batchAfter", 0), stopAt("saveBefore", 0)]],
        ],
      },
    );
    console.log("S の統計", JSON.stringify(sStats));
    expect(sStats.multiBatch).toBeGreaterThan(0);
    expect(sStats.stopped).toBeGreaterThan(0);
    expect(sStats.resumed).toBeGreaterThan(0);
    expect(sStats.paused).toBeGreaterThan(0);
  });
});
