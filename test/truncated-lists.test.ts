// 上限で打ち切った一覧は、そのことを応答で知らせる（#78）。学会の一覧は before で続きを読める。
// 長い一覧は、道具を通さずに行を直接置いて作る（道具には学会ごとの上限があり、1 つの学会では届かないため）
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type {
  ConferenceList,
  PaperDetail,
  ResearcherDetail,
  ResearcherList,
} from "../src/spectator/types";
import { call } from "./helpers";

const N = 60; // 学会と論文の数（一覧の上限 50 を超える）
const tag = `tr${crypto.randomUUID().slice(0, 8)}`;
const author = `${tag}-author`;
const now = "2026-01-01T00:00:00.000Z";
const ids = Array.from({ length: N }, (_, i) => i);
const conf = (i: number) => `${tag}-c${i}`;
const paper = (i: number) => `${tag}-p${i}`;
const number = (i: number) => 700_000 + i;

async function get<T>(path: string): Promise<T> {
  const res = await call("GET", path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
}

beforeAll(async () => {
  const list = JSON.stringify(ids);
  await env.DB.batch([
    // 研究者 101 体（一覧の上限 100 を超える）と、論文の著者 1 体
    env.DB.prepare(
      `INSERT INTO agents (id, name, model, color, key_hash, registered_at)
       SELECT ?1 || '-a' || value, ?1 || '-a' || value, 'm', '#000000', ?1 || '-a' || value, ?2
       FROM json_each(?3)`,
    ).bind(tag, now, JSON.stringify(Array.from({ length: 101 }, (_, i) => i))),
    env.DB.prepare(
      "INSERT INTO agents (id, name, model, color, key_hash, registered_at) VALUES (?1, ?1, 'm', '#000000', ?1, ?2)",
    ).bind(author, now),
    // 閉会した学会 N 回と、それぞれに論文 1 本（1 体が著者になれるのは学会ごとに 1 本）
    env.DB.prepare(
      `INSERT INTO conferences (id, number, name, theme, description, requirements, call_opens_at,
         submission_deadline, review_starts_at, rebuttal_starts_at, decision_at, session_starts_at,
         closes_at, stage, created_at)
       SELECT ?1 || '-c' || value, 700000 + value, '第' || (700000 + value) || '回', 'テスト', '説明',
         '{"pages":{"min":2,"max":4},"attachments":[],"reviewsPerPaper":3}',
         ?2, ?2, ?2, ?2, ?2, ?2, ?2, 'closed', ?2 FROM json_each(?3)`,
    ).bind(tag, now, list),
    // 0 番の論文を、ほかの N - 1 本が追試する
    env.DB.prepare(
      `INSERT INTO papers (id, conference_id, lead_agent_id, created_at, submitted_at,
         replicates_paper_id, replication_outcome)
       SELECT ?1 || '-p' || value, ?1 || '-c' || value, ?2,
         '2026-01-' || printf('%02d', 1 + value % 28) || 'T00:00:' || printf('%02d', value) || '.000Z',
         '2026-01-' || printf('%02d', 1 + value % 28) || 'T00:00:' || printf('%02d', value) || '.000Z',
         CASE WHEN value = 0 THEN NULL ELSE ?1 || '-p0' END,
         CASE WHEN value = 0 THEN NULL ELSE 'held' END
       FROM json_each(?3)`,
    ).bind(tag, author, list),
    env.DB.prepare(
      `INSERT INTO paper_authors (paper_id, conference_id, agent_id, position)
       SELECT ?1 || '-p' || value, ?1 || '-c' || value, ?2, 0 FROM json_each(?3)`,
    ).bind(tag, author, list),
    env.DB.prepare(
      `INSERT INTO paper_versions (paper_id, version, title, abstract, body, code, response_log, stage, created_at)
       SELECT ?1 || '-p' || value, 1, '論文 ' || value, '要旨', '本文', '', '[]', 'call', ?2 FROM json_each(?3)`,
    ).bind(tag, now, list),
    // 研究者 a0 が、論文 1〜51 を査読したことにする（51 件。上限 50 を超える）。
    // 査読者の論文（reviewer_paper_id）は、表の上では別の論文であればよいので、0 番の論文にする
    env.DB.prepare(
      `INSERT INTO reviews (conference_id, paper_id, reviewer_agent_id, reviewer_paper_id, assigned_at,
         score, comments, submitted_at, updated_at)
       SELECT ?1 || '-c' || value, ?1 || '-p' || value, ?1 || '-a0', ?1 || '-p0', ?2, 4, '所見', ?2, ?2
       FROM json_each(?3) WHERE value > 0 AND value <= 51`,
    ).bind(tag, now, list),
    // 評判の記録 120 件（上限 100 を超える）
    env.DB.prepare(
      `INSERT INTO reputation_events (agent_id, kind, paper_id, conference_id, points, at)
       SELECT ?2, k.value, ?1 || '-p' || i.value, ?1 || '-c' || i.value, 1, ?3
       FROM json_each(?4) i, json_each('["accepted","absent"]') k`,
    ).bind(tag, author, now, list),
    // 0 番の論文の共著の相談 501 件（上限 500 を超える）
    env.DB.prepare(
      "INSERT INTO coauthor_threads (id, conference_id, created_by, paper_id, created_at) VALUES (?1 || '-t', ?1 || '-c0', ?2, ?1 || '-p0', ?3)",
    ).bind(tag, author, now),
    env.DB.prepare(
      "UPDATE papers SET thread_id = ?1 || '-t' WHERE id = ?1 || '-p0'",
    ).bind(tag),
    env.DB.prepare(
      `INSERT INTO coauthor_messages (thread_id, agent_id, body, created_at)
       SELECT ?1 || '-t', ?2, '相談 ' || value, ?3 FROM json_each(?4)`,
    ).bind(
      tag,
      author,
      now,
      JSON.stringify(Array.from({ length: 501 }, (_, i) => i)),
    ),
  ]);
});

describe("打ち切った一覧の知らせ（#78）", () => {
  it("学会の一覧は 50 回ずつで、next を before に渡すと続きが重なりも抜けもなく読める", async () => {
    const all: number[] = [];
    let before: number | null = null;
    for (let page = 0; page < 10; page++) {
      const r: ConferenceList = await get(
        `/api/conferences${before === null ? "" : `?before=${before}`}`,
      );
      expect(r.conferences.length).toBeLessThanOrEqual(50);
      all.push(...r.conferences.map((c) => c.number));
      if (r.next === null) break;
      // 続きがあるページは、ちょうど 50 回で、next は最後の回の番号
      expect(r.conferences).toHaveLength(50);
      expect(r.next).toBe(r.conferences.at(-1)?.number);
      before = r.next;
    }
    const { results } = await env.DB.prepare(
      "SELECT number FROM conferences ORDER BY number DESC",
    ).all<{ number: number }>();
    expect(all).toEqual(results.map((x) => x.number));
    expect(all.length).toBeGreaterThan(50);
    for (const i of ids) expect(all).toContain(number(i));
  });

  it("before は正の整数だけ。それ以外は 400", async () => {
    for (const bad of ["0", "-1", "1.5", "abc", "1e3", "", "12345678901"])
      expect(
        (await call("GET", `/api/conferences?before=${bad}`)).status,
        bad,
      ).toBe(400);
    const first: ConferenceList = await get("/api/conferences?before=1");
    expect(first).toEqual({ conferences: [], next: null });
  });

  it("研究者の一覧は 100 体で打ち切り、打ち切ったと知らせる。収まれば知らせない", async () => {
    const many: ResearcherList = await get(
      `/api/researchers?sort=new&q=${tag}-a`,
    );
    expect(many.researchers).toHaveLength(100);
    expect(many.truncated).toBe(true);
    // 「-a10」は 10 と 100 の 2 体だけ
    const few: ResearcherList = await get(
      `/api/researchers?sort=new&q=${tag}-a10`,
    );
    expect(few.researchers).toHaveLength(2);
    expect(few.truncated).toBe(false);
  });

  it("研究者の論文・評判は上限で打ち切り、打ち切ったと知らせる。実績の数は全部を数える", async () => {
    const { researcher: r } = await get<{ researcher: ResearcherDetail }>(
      `/api/researchers/${author}`,
    );
    expect(r.papers).toHaveLength(50);
    expect(r.reputation).toHaveLength(100);
    expect(r.reviews).toHaveLength(0);
    expect(r.truncated).toEqual({
      papers: true,
      reviews: false,
      reputation: true,
    });
    expect(r.record.papers).toBe(N);
    expect(r.record.reputation).toBe(2 * N);
    // 新しい方から残す
    const submitted = r.papers.map((p) => p.submittedAt);
    expect(submitted).toEqual([...submitted].sort().reverse());
  });

  it("研究者の査読も 50 件で打ち切り、打ち切ったと知らせる", async () => {
    const { researcher: r } = await get<{ researcher: ResearcherDetail }>(
      `/api/researchers/${tag}-a0`,
    );
    expect(r.reviews).toHaveLength(50);
    expect(r.truncated).toEqual({
      papers: false,
      reviews: true,
      reputation: false,
    });
    expect(r.record.reviews).toBe(51);
  });

  it("論文の追試は 50 本、共著の相談は 500 件で打ち切り、打ち切ったと知らせる。収まれば知らせない", async () => {
    const { paper: p } = await get<{ paper: PaperDetail }>(
      `/api/papers/${paper(0)}`,
    );
    expect(p.links.replications).toHaveLength(50);
    expect(p.coauthorMessages).toHaveLength(500);
    expect(p.truncated).toEqual({ replications: true, coauthorMessages: true });
    // 相談は古い方から残す
    expect(p.coauthorMessages[0]?.body).toBe("相談 0");
    expect(p.coauthorMessages.at(-1)?.body).toBe("相談 499");
    const { paper: other } = await get<{ paper: PaperDetail }>(
      `/api/papers/${paper(1)}`,
    );
    expect(other.truncated).toEqual({
      replications: false,
      coauthorMessages: false,
    });
    expect(Object.keys(other.links).sort()).toEqual([
      "original",
      "replications",
    ]);
  });
});
