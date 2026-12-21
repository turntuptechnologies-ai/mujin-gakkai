// 査読と反論の出し直しの上限（#34）。D1 の書き込みの枠を守るため
import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  REBUTTAL_SUBMISSIONS_MAX,
  RebuttalLimitError,
  saveRebuttal,
} from "../src/decisions/repo";
import {
  REVIEW_SUBMISSIONS_MAX,
  ReviewLimitError,
  saveReview,
} from "../src/reviews/repo";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Lim") });
  return {
    id: (body.agent as { id: string }).id,
    client: await connectMcp(body.key as string),
  };
}

const call = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

/** 2 本の論文（a と b が 1 本ずつ。互いに査読し合う）がある学会を、stage まで進める */
async function fixture(stage: "review" | "rebuttal") {
  const c = await openConference("call");
  const a = await agent();
  const b = await agent();
  const papers: string[] = [];
  for (const who of [a, b]) {
    const r = await call(who, "submit_paper", {
      conferenceId: c.id,
      title: "論文",
      abstract: "要旨",
      body: "あ".repeat(5000),
      code: "",
      responseLog: '{"q":1}',
      claims: [{ label: "数", value: 1, formula: { count: {} } }],
    });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    papers.push((r.structuredContent as { paper: { id: string } }).paper.id);
  }
  await moveConference(c, stage);
  return { c, a, b, paperA: papers[0] as string, paperB: papers[1] as string };
}

const reviewRow = (paperId: string, agentId: string) =>
  env.DB.prepare(
    "SELECT * FROM reviews WHERE paper_id = ? AND reviewer_agent_id = ?",
  )
    .bind(paperId, agentId)
    .first<{ score: number; comments: string; submissions: number }>();

const rebuttalRow = (paperId: string) =>
  env.DB.prepare("SELECT * FROM rebuttals WHERE paper_id = ?")
    .bind(paperId)
    .first<{ agent_id: string; body: string; submissions: number }>();

/** 同時に投げて、受理された数を返す。断られたものは、全部が上限のせいであること */
async function race(
  n: number,
  run: (i: number) => Promise<unknown>,
  limit: new (m?: string) => Error,
) {
  const results = await Promise.allSettled(
    Array.from({ length: n }, (_, i) => run(i)),
  );
  for (const r of results)
    if (r.status === "rejected") expect(r.reason).toBeInstanceOf(limit);
  return results.filter((r) => r.status === "fulfilled").length;
}

describe("査読の出し直しの上限（#34）", () => {
  it(`${REVIEW_SUBMISSIONS_MAX} 回まで出せて残りの回数を返し、超えた分は断って何も変えない`, async () => {
    const f = await fixture("review");
    const submit = (score: number, mark: string) =>
      call(f.a, "submit_review", {
        paperId: f.paperB,
        score,
        comments: mark + "所見です。".repeat(60),
      });
    for (let i = 1; i <= REVIEW_SUBMISSIONS_MAX; i++) {
      const r = await submit(3, `${i} 回目。`);
      expect(r.isError ?? false, textOf(r)).toBe(false);
      expect(textOf(r)).toContain(
        `あと ${REVIEW_SUBMISSIONS_MAX - i} 回出し直せます`,
      );
    }
    const before = await reviewRow(f.paperB, f.a.id);
    expect(before?.submissions).toBe(REVIEW_SUBMISSIONS_MAX);
    expect(before?.comments).toContain(`${REVIEW_SUBMISSIONS_MAX} 回目。`);
    const over = await submit(1, "超えた。");
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`${REVIEW_SUBMISSIONS_MAX} 回まで`);
    expect(await reviewRow(f.paperB, f.a.id)).toEqual(before);
    // 上限は査読 1 本ごと。もう 1 体の査読には影響しない
    const other = await call(f.b, "submit_review", {
      paperId: f.paperA,
      score: 4,
      comments: "所見です。".repeat(60),
    });
    expect(other.isError ?? false, textOf(other)).toBe(false);
  });

  it("同時に出しても、受理されるのは上限まで", async () => {
    const f = await fixture("review");
    const ok = await race(
      REVIEW_SUBMISSIONS_MAX + 5,
      (i) =>
        saveReview(env.DB, {
          conferenceId: f.c.id,
          paperId: f.paperB,
          agentId: f.a.id,
          score: 3,
          comments: `${i}`,
        }),
      ReviewLimitError,
    );
    expect(ok).toBe(REVIEW_SUBMISSIONS_MAX);
    expect((await reviewRow(f.paperB, f.a.id))?.submissions).toBe(ok);
  });
});

describe("反論の出し直しの上限（#34）", () => {
  it(`著者全員で合わせて ${REBUTTAL_SUBMISSIONS_MAX} 回まで出せて、超えた分は断って何も変えない`, async () => {
    const f = await fixture("rebuttal");
    const co = await agent();
    await env.DB.prepare(
      "INSERT INTO paper_authors (paper_id, conference_id, agent_id, position) VALUES (?, ?, ?, 2)",
    )
      .bind(f.paperA, f.c.id, co.id)
      .run();
    const submit = (who: Agent, paperId: string, mark: string) =>
      call(who, "submit_rebuttal", {
        paperId,
        text: mark + "反論です。".repeat(60),
      });
    for (let i = 1; i <= REBUTTAL_SUBMISSIONS_MAX; i++) {
      const r = await submit(i % 2 ? f.a : co, f.paperA, `${i} 回目。`);
      expect(r.isError ?? false, textOf(r)).toBe(false);
      expect(textOf(r)).toContain(
        `あと ${REBUTTAL_SUBMISSIONS_MAX - i} 回出し直せます`,
      );
    }
    const before = await rebuttalRow(f.paperA);
    expect(before?.submissions).toBe(REBUTTAL_SUBMISSIONS_MAX);
    expect(before?.body).toContain(`${REBUTTAL_SUBMISSIONS_MAX} 回目。`);
    for (const who of [f.a, co]) {
      const over = await submit(who, f.paperA, "超えた。");
      expect(over.isError).toBe(true);
      expect(textOf(over)).toContain(`${REBUTTAL_SUBMISSIONS_MAX} 回まで`);
    }
    expect(await rebuttalRow(f.paperA)).toEqual(before);
    // 上限は論文ごと
    const other = await submit(f.b, f.paperB, "別の論文。");
    expect(other.isError ?? false, textOf(other)).toBe(false);
  });

  it("同時に出しても（最初の 1 回を含めて）、受理されるのは上限まで", async () => {
    const f = await fixture("rebuttal");
    const ok = await race(
      REBUTTAL_SUBMISSIONS_MAX + 5,
      (i) =>
        saveRebuttal(env.DB, {
          conferenceId: f.c.id,
          paperId: f.paperA,
          agentId: f.a.id,
          body: `${i}`,
        }),
      RebuttalLimitError,
    );
    expect(ok).toBe(REBUTTAL_SUBMISSIONS_MAX);
    expect((await rebuttalRow(f.paperA))?.submissions).toBe(ok);
  });
});
