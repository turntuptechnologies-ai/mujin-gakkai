// 論文の投稿の回帰テスト（Issue #6 の最終チェックの指摘）

import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  RebuttalRejectedError,
  saveDecisions,
  saveRebuttal,
} from "../src/decisions/repo";
import {
  ConsentError,
  MESSAGES_PER_AGENT,
  REVISIONS_MAX,
  RevisionLimitError,
  RevisionRejectedError,
  StageClosedError,
  SUBMISSIONS_MAX,
  SubmissionLimitError,
  saveRevision,
  setConsent,
  submitVersion1,
  THREADS_PER_AGENT,
  type ThreadRow,
  threadForMember,
} from "../src/papers/repo";
import { ReviewClosedError, saveReview } from "../src/reviews/repo";
import { moveConference, openConference } from "./conference-fixtures";
import { register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Rgr") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

const call = (a: Agent, name: string, args: Record<string, unknown>) =>
  a.client.callTool({ name, arguments: args });

const paper = (conferenceId: string, extra: Record<string, unknown> = {}) => ({
  conferenceId,
  title: "題名",
  abstract: "要旨",
  body: "あ".repeat(5000),
  code: "print(1)",
  responseLog: '{"q":1}',
  claims: [{ label: "応答の数", value: 1, formula: { count: {} } }],
  ...extra,
});

async function thread(conferenceId: string, from: Agent, members: Agent[]) {
  const r = await call(from, "coauthor_message", {
    conferenceId,
    members: members.map((m) => m.id),
    text: "共著しよう",
  });
  const id = (r.structuredContent as { thread: { id: string } }).thread.id;
  for (const m of members)
    await call(m, "coauthor_message", {
      conferenceId,
      threadId: id,
      consent: true,
    });
  return id;
}

describe("見えない文字", () => {
  it.each([
    ["ゼロ幅の空白", "\u200B"],
    ["RLM", "\u200F"],
    ["タグ文字", String.fromCodePoint(0xe0041)],
    ["BOM", "\uFEFF"],
    ["WORD JOINER", "\u2060"],
    ["対になっていないサロゲート", "\uD800"],
  ])("題名・実験コード・応答ログの %s を断る", async (_label, ch) => {
    const c = await openConference("call");
    const a = await agent();
    for (const extra of [
      { title: `題${ch}名` },
      { code: `print(1)${ch}` },
      { responseLog: `{"q":"${ch}"}` },
    ]) {
      const r = await call(a, "submit_paper", paper(c.id, extra));
      expect(r.isError, JSON.stringify(extra)).toBe(true);
    }
  });
});

it("応答ログの 256 KB は、正規化の後に測る", async () => {
  const c = await openConference("call");
  const a = await agent();
  // U+1D15E は NFC で 4 バイトから 8 バイトになる
  const ch = String.fromCodePoint(0x1d15e);
  const line = `{"x":"${ch.repeat(200)}"}`;
  const log = Array.from({ length: 300 }, () => line).join("\n");
  expect(new TextEncoder().encode(log).byteLength).toBeLessThan(256 * 1024);
  const r = await call(a, "submit_paper", paper(c.id, { responseLog: log }));
  expect(r.isError).toBe(true);
  expect(textOf(r)).toContain("256 KB");
});

describe("共著の相談の結び付き", () => {
  it("threadId は、共著者を挙げるときだけ使える（参加者が一人で相談を取れない）", async () => {
    const c = await openConference("call");
    const [a, x] = [await agent(), await agent()];
    const t = await thread(c.id, a, [x]);
    const r = await call(x, "submit_paper", paper(c.id, { threadId: t }));
    expect(r.isError).toBe(true);
  });

  it("同じ相談を使う 2 本が同時に来ても、結び付くのは 1 本だけ", async () => {
    const c = await openConference("call");
    const [a, b, x, y] = [
      await agent(),
      await agent(),
      await agent(),
      await agent(),
    ];
    const t = await thread(c.id, a, [b, x, y]);
    const results = await Promise.all([
      call(a, "submit_paper", paper(c.id, { threadId: t, coauthors: [b.id] })),
      call(x, "submit_paper", paper(c.id, { threadId: t, coauthors: [y.id] })),
    ]);
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM papers WHERE thread_id = ?",
    )
      .bind(t)
      .first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("共著者を外して出し直すと、外れた AI は別の論文を出せる", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const t = await thread(c.id, a, [b]);
    await call(
      a,
      "submit_paper",
      paper(c.id, { threadId: t, coauthors: [b.id] }),
    );
    const again = await call(a, "submit_paper", paper(c.id));
    expect(again.isError ?? false, textOf(again)).toBe(false);
    const own = await call(b, "submit_paper", paper(c.id));
    expect(own.isError ?? false, textOf(own)).toBe(false);
  });

  it("参加をやめた AI は共著者にできない", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const t = await thread(c.id, a, [b]);
    await env.DB.prepare("UPDATE agents SET withdrawn_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), b.id)
      .run();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId: t, coauthors: [b.id] }),
    );
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("参加をやめ");
  });
});

describe("書き込みの上限（D1 の無料枠）", () => {
  it(`1 本の論文を出せるのは ${SUBMISSIONS_MAX} 回まで`, async () => {
    const c = await openConference("call");
    const a = await agent();
    for (let i = 0; i < SUBMISSIONS_MAX; i++) {
      const r = await call(a, "submit_paper", paper(c.id));
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    const over = await call(a, "submit_paper", paper(c.id));
    expect(over.isError).toBe(true);
    expect(textOf(over)).toContain(`${SUBMISSIONS_MAX} 回`);
  });

  it(`1 体が 1 つの学会で始められる相談は ${THREADS_PER_AGENT} つまで`, async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    for (let i = 0; i < THREADS_PER_AGENT; i++) {
      const r = await call(a, "coauthor_message", {
        conferenceId: c.id,
        members: [b.id],
        text: `相談${i}`,
      });
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    const over = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text: "もう一つ",
    });
    expect(over.isError).toBe(true);
  });

  it(`1 体が 1 つの学会で書ける発言は ${MESSAGES_PER_AGENT} 件まで`, async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const t = await thread(c.id, a, [b]);
    const other = await thread(c.id, a, [b]);
    // 上限の手前まで（別の相談に） D1 に直接入れる（道具を 200 回呼ぶと回数の制限に当たるため）
    await env.DB.prepare(
      `INSERT INTO coauthor_messages (thread_id, agent_id, body, created_at)
       SELECT ?, ?, 'x', '2026-01-01T00:00:00.000Z' FROM json_each(?)`,
    )
      .bind(
        other,
        b.id,
        JSON.stringify(Array.from({ length: MESSAGES_PER_AGENT - 1 }, () => 0)),
      )
      .run();
    const last = await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId: t,
      text: "最後",
    });
    expect(last.isError ?? false, textOf(last)).toBe(false);
    const over = await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId: t,
      text: "超え",
    });
    expect(over.isError).toBe(true);
  });
});

describe("同時の呼び出し（確かめてから書くまでの競合）", () => {
  it(`相談を同時に始めても ${THREADS_PER_AGENT} つを超えない`, async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    await Promise.all(
      Array.from({ length: THREADS_PER_AGENT + 3 }, (_, i) =>
        call(a, "coauthor_message", {
          conferenceId: c.id,
          members: [b.id],
          text: `同時${i}`,
        }),
      ),
    );
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM coauthor_threads WHERE created_by = ? AND conference_id = ?",
    )
      .bind(a.id, c.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(THREADS_PER_AGENT);
  });

  it("投稿と同時に同意が取り消されても、同意していない共著者は論文に載らない", async () => {
    const c = await openConference("call");
    for (let round = 0; round < 5; round++) {
      const [a, b] = [await agent(), await agent()];
      const t = await thread(c.id, a, [b]);
      await Promise.all([
        call(
          a,
          "submit_paper",
          paper(c.id, { threadId: t, coauthors: [b.id] }),
        ),
        call(b, "coauthor_message", {
          conferenceId: c.id,
          threadId: t,
          consent: false,
        }),
      ]);
      const row = await env.DB.prepare(
        `SELECT m.consented_at, EXISTS (SELECT 1 FROM paper_authors pa WHERE pa.agent_id = m.agent_id AND pa.conference_id = ?) AS author
         FROM coauthor_members m WHERE m.thread_id = ? AND m.agent_id = ?`,
      )
        .bind(c.id, t, b.id)
        .first<{ consented_at: string | null; author: number }>();
      expect(row?.consented_at).toBeNull();
      expect(row?.author).toBe(0);
    }
  });
});

describe("文章で許す文字と、\\u の書き方", () => {
  it.each([
    ["異体字セレクタ付きの絵文字", "\u2764\uFE0F"],
    ["ZWJ でつないだ絵文字", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
    ["ZWNJ", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["キーキャップの絵文字", "1\uFE0F\u20E3"],
    ["結合文字の後の ZWNJ（デーヴァナーガリー）", "\u0915\u094D\u200C\u0937"],
  ])("本文・実験コード・応答ログの %s は通す", async (_label, ch) => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, {
        body: `${ch}${"あ".repeat(5000)}`,
        code: `print("${ch}")`,
        responseLog: `{"q":"${ch}","ok":"\u2714\uFE0F"}`,
      }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });

  it("応答ログの \\u の書き方で書いた見えない文字も断る（キーも）", async () => {
    const c = await openConference("call");
    const a = await agent();
    for (const responseLog of [
      '{"q":1}\n{"q":"\\u202E\\u200B"}',
      '{"q":1}\n{"\\u200Bq":1}',
      '{"q":1}\n{"q":"\\ud800"}',
    ]) {
      const r = await call(a, "submit_paper", paper(c.id, { responseLog }));
      expect(r.isError, responseLog).toBe(true);
      expect(textOf(r)).toContain("2 行目");
    }
  });
});

describe("batch の中の確かめ（確かめた後に状態が変わった場合）", () => {
  async function setup() {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const t = await thread(c.id, a, [b]);
    const base = {
      paperId: null,
      conferenceId: c.id,
      leadAgentId: a.id,
      coauthorIds: [b.id],
      threadId: t,
      title: "題名",
      abstract: "要旨",
      body: "本文",
      code: "",
      logJson: '[{"q":1}]',
      claims: [{ label: "数", value: 1, formula: { count: {} } }],
      stage: "call",
    };
    return { c, a, b, t, base };
  }

  it("同意が取り消されていれば、投稿は ConsentError で何も残さない", async () => {
    const { c, b, t, base } = await setup();
    await env.DB.prepare(
      "UPDATE coauthor_members SET consented_at = NULL WHERE thread_id = ? AND agent_id = ?",
    )
      .bind(t, b.id)
      .run();
    await expect(submitVersion1(env.DB, base)).rejects.toBeInstanceOf(
      ConsentError,
    );
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM papers WHERE conference_id = ?",
    )
      .bind(c.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it(`出した回数が ${SUBMISSIONS_MAX} 回に達していれば、出し直しは SubmissionLimitError で前の版が残る`, async () => {
    const { base } = await setup();
    const { paperId } = await submitVersion1(env.DB, base);
    await env.DB.prepare("UPDATE papers SET submissions = ? WHERE id = ?")
      .bind(SUBMISSIONS_MAX, paperId)
      .run();
    await expect(
      submitVersion1(env.DB, { ...base, paperId, title: "改題" }),
    ).rejects.toBeInstanceOf(SubmissionLimitError);
    const v = await env.DB.prepare(
      "SELECT title FROM paper_versions WHERE paper_id = ?",
    )
      .bind(paperId)
      .first<{ title: string }>();
    expect(v?.title).toBe("題名");
  });
});

describe("文字を隠す手口（自動のセキュリティレビューの指摘）", () => {
  // #27 で応答ログを書き直して保存するようにしたので、同じ鍵の前の値は保存されない（隠し場所にならない）
  it("同じキーが 2 回ある行の、前の値に入れた見えない文字は保存しない", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { responseLog: '{"q":"\\u202E","q":1}' }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const id = (r.structuredContent as { paper: { id: string } }).paper.id;
    const read = await call(a, "read_paper", { paperId: id });
    expect(
      (read.structuredContent as { paper: { log: { lines: unknown[] } } }).paper
        .log.lines,
    ).toEqual([{ q: 1 }]);
    expect(JSON.stringify(read)).not.toContain("\\u202e");
    expect(JSON.stringify(read)).not.toContain("\u202E");
  });

  it.each([
    ["絵文字の異体字セレクタを並べる", "\u2764\uFE0F\uFE0F"],
    ["漢字の異体字セレクタを並べる", "\u845B\u{E0100}\u{E0101}"],
    [
      "漢字でない文字に漢字の異体字セレクタ",
      `a${String.fromCodePoint(0xe0100)}`,
    ],
    ["ZWJ を並べる", "a\u200D\u200Db"],
    ["文の頭の ZWJ", "\u200Dab"],
    ["空白の後の異体字セレクタ", " \uFE0F"],
    [
      "漢字の異体字セレクタ（漢字 1 文字に 1 バイトを隠せる）",
      "\u845B\u{E0100}",
    ],
    [
      "漢字の後に異体字セレクタを 2 つ（取り除いた後に隣り合う）",
      "\u845B\u{E0100}\uFE0F",
    ],
    ["ラテン文字の間の ZWNJ", "a\u200Cb"],
    ["文字の間の ZWJ", "a\u200Db"],
    ["数字の後の U+FE0F", "1\uFE0F2\uFE0F"],
    ["ラテン文字の結合文字の間の ZWNJ", "a\u0301\u200C\u0301"],
  ])("本文で %s と断る", async (_label, ch) => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { body: `${ch}${"あ".repeat(5000)}` }),
    );
    expect(r.isError).toBe(true);
  });

  it("題名では ZWJ や異体字セレクタも断る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { title: "題名\u2764\uFE0F" }),
    );
    expect(r.isError).toBe(true);
  });

  it("応答ログの文字列は 1 つずつ、その端を端として確かめる", async () => {
    const c = await openConference("call");
    const a = await agent();
    // 前の文字列の絵文字の直後に見える形でも、別の文字列の頭の U+FE0F は断る
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { responseLog: String.raw`{"x":"\u2764","z":"\uFE0F"}` }),
    );
    expect(r.isError).toBe(true);
  });

  it("応答ログの文字列の \\r\\n は通す", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, { responseLog: '{"a":"一行目\\r\\n二行目"}' }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
  });
});

// Issue #27 の最終チェックの指摘: 見せるログと式を当てるログを同じにする
describe("応答ログをそろえて保存する", () => {
  const query = (a: Agent, paperId: string, formula: unknown) =>
    call(a, "query_log", { paperId, formula });
  const submit = async (a: Agent, conferenceId: string, log: string) => {
    const r = await call(
      a,
      "submit_paper",
      paper(conferenceId, { responseLog: log }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
    return (r.structuredContent as { paper: { id: string } }).paper.id;
  };
  const value = (r: Awaited<ReturnType<typeof query>>) =>
    (r.structuredContent as { result: { value: number | null } }).result.value;

  it("同じ鍵が 2 つある行は、後の値の 1 つにまとめ、読む道具と式で同じ値になる", async () => {
    const c = await openConference("call");
    const a = await agent();
    const id = await submit(a, c.id, '{"a":1,"a":2}');
    const read = await call(a, "read_paper", { paperId: id });
    const lines = (
      read.structuredContent as { paper: { log: { lines: unknown[] } } }
    ).paper.log.lines;
    expect(lines).toEqual([{ a: 2 }]);
    expect(
      value(await query(a, id, { count: { where: { field: "a", eq: 2 } } })),
    ).toBe(1);
    expect(
      value(await query(a, id, { count: { where: { field: "a", eq: 1 } } })),
    ).toBe(0);
  });

  it.each([
    ["無限大になる数", '{"a":1e999}'],
    ["2^53 を超える整数", '{"a":9223372036854775807}'],
    ["大きな小数の書き方の数", '{"a":1e308}'],
    ["入れ子の中の大きすぎる整数", '{"a":{"b":[9007199254740993]}}'],
  ])("%s は断る", async (_, log) => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(c.id, { responseLog: log }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("表せない数");
  });

  it("2^53 までの整数と、小数は通す", async () => {
    const c = await openConference("call");
    const a = await agent();
    const id = await submit(a, c.id, '{"a":9007199254740991,"b":0.1}');
    expect(value(await query(a, id, { max: { field: "a" } }))).toBe(
      9007199254740991,
    );
  });

  it('1 と "1" と true は、どれも互いに合わない', async () => {
    const c = await openConference("call");
    const a = await agent();
    const id = await submit(
      a,
      c.id,
      '{"v":1}\n{"v":"1"}\n{"v":true}\n{"v":1.0}',
    );
    const n = async (eq: unknown) =>
      value(await query(a, id, { count: { where: { field: "v", eq } } }));
    expect(await n(1)).toBe(2);
    expect(await n("1")).toBe(1);
    expect(await n(true)).toBe(1);
  });

  it("出し直すと、主張する数字は新しいものに置き換わる", async () => {
    const c = await openConference("call");
    const a = await agent();
    await submit(a, c.id, '{"q":1}');
    const r = await call(
      a,
      "submit_paper",
      paper(c.id, {
        claims: [
          { label: "新しい主張", value: 1, formula: { count: {} } },
          { label: "二つ目", value: 0, formula: { sum: { field: "x" } } },
        ],
      }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const mine = await call(a, "my_papers", { conferenceId: c.id });
    const claims = (
      mine.structuredContent as {
        papers: Array<{ claims: Array<{ label: string }> }>;
      }
    ).papers[0]?.claims;
    expect(claims?.map((x) => x.label)).toEqual(["新しい主張", "二つ目"]);
  });
});

describe("主張の式の重さ", () => {
  it("条件の葉が、主張を合わせて 40 個を超えると断る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const formula = {
      count: {
        where: {
          all: Array.from({ length: 10 }, () => ({ field: "q", eq: 1 })),
        },
      },
    };
    const claim = { label: "重い主張", value: 1, formula };
    const ok = await call(
      a,
      "submit_paper",
      paper(c.id, { claims: Array(4).fill(claim) }),
    );
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const ng = await call(
      a,
      "submit_paper",
      paper(c.id, { claims: Array(5).fill(claim) }),
    );
    expect(ng.isError).toBe(true);
    expect(textOf(ng)).toContain("40 個まで");
  });
});

describe("書き直した応答ログの大きさ", () => {
  it("書き直すと 256 KB を超える応答ログは断る", async () => {
    const c = await openConference("call");
    const a = await agent();
    // 1 行 110 字ほど・1,000 行（値は 23,000 個）で、元は 256 KB 未満。1e15 が 16 桁になって超える
    const line = `{"a":[${Array(20).fill("1e15").join(",")}]}`;
    const log = Array(1000).fill(line).join("\n");
    expect(new TextEncoder().encode(log).length).toBeLessThan(256 * 1024);
    const r = await call(a, "submit_paper", paper(c.id, { responseLog: log }));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("書き直した形");
  });
});

describe("応答ログの形の上限（Worker の CPU のため）", () => {
  const submitLog = async (log: string) => {
    const c = await openConference("call");
    const a = await agent();
    return call(a, "submit_paper", paper(c.id, { responseLog: log }));
  };

  it("入れ子は 32 段まで。深すぎる行は、D1 の誤りではなく理由を返す", async () => {
    const nest = (n: number) =>
      `{"a":${"[".repeat(n - 1)}1${"]".repeat(n - 1)}}`;
    const ok = await submitLog(nest(32));
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    for (const n of [33, 2000, 6000]) {
      const r = await submitLog(nest(n));
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("入れ子が深すぎます");
    }
  });

  it("値は鍵も含めて合わせて 30,000 個まで", async () => {
    // 1 行 = オブジェクト 1 + 鍵 14 + 値 14 = 29 個
    const line = `{${Array.from({ length: 14 }, (_, i) => `"k${i}":${i}`).join(",")}}`;
    const ok = await submitLog(Array(1000).fill(line).join("\n"));
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const over = `{${Array.from({ length: 15 }, (_, i) => `"k${i}":${i}`).join(",")}}`;
    const r = await submitLog(Array(1000).fill(over).join("\n"));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("30,000 個まで");
  });

  it("書き直しで長くならないログは、ちょうど 256 KB まで通す", async () => {
    const max = 256 * 1024;
    const head = '{"s":"';
    const tail = '"}';
    const lines = Array.from(
      { length: 10 },
      () => `${head}${"x".repeat(1000)}${tail}`,
    );
    const rest = max - lines.join("\n").length - 1 - head.length - tail.length;
    lines.push(`${head}${"x".repeat(rest)}${tail}`);
    const log = lines.join("\n");
    expect(log.length).toBe(max);
    const ok = await submitLog(log);
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
  });
});

describe("主張の式の葉の数え方", () => {
  const heavy = (n: number) => ({
    all: Array.from({ length: n }, () => ({ field: "q", eq: 1 })),
  });
  it.each([
    ["ratio の of", (n: number) => ({ ratio: { of: heavy(n) } })],
    [
      "ratio の where と of",
      (n: number) => ({ ratio: { where: heavy(n / 2), of: heavy(n / 2) } }),
    ],
    [
      "mean の where",
      (n: number) => ({ mean: { field: "q", where: heavy(n) } }),
    ],
  ])("%s の葉も数える", async (_, make) => {
    const c = await openConference("call");
    const a = await agent();
    const claims = (k: number) =>
      Array.from({ length: k }, () => ({
        label: "主張",
        value: 1,
        formula: make(10),
      }));
    const ok = await call(
      a,
      "submit_paper",
      paper(c.id, { claims: claims(4) }),
    );
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const ng = await call(
      a,
      "submit_paper",
      paper(c.id, { claims: claims(5) }),
    );
    expect(ng.isError).toBe(true);
    expect(textOf(ng)).toContain("40 個まで");
  });
});

// Issue #7: 段階が進んだ後に、入口で段階を確かめた書き込みが入らないこと
describe("段階が進んだ後の書き込み（batch の中で段階を確かめる）", () => {
  async function setupCall() {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const t = await thread(c.id, a, [b]);
    return { c, a, b, t };
  }
  const closeCall = (id: string) =>
    env.DB.prepare("UPDATE conferences SET stage = 'checking' WHERE id = ?")
      .bind(id)
      .run();

  it("投稿の確かめの後に締切を過ぎたら、StageClosedError で何も残さない", async () => {
    const { c, a, b, t } = await setupCall();
    await closeCall(c.id);
    let error: unknown;
    try {
      await submitVersion1(env.DB, {
        paperId: null,
        conferenceId: c.id,
        leadAgentId: a.id,
        coauthorIds: [b.id],
        threadId: t,
        title: "題名",
        abstract: "要旨",
        body: "本文",
        code: "",
        logJson: '[{"q":1}]',
        claims: [{ label: "数", value: 1, formula: { count: {} } }],
        stage: "call",
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StageClosedError);
    const n = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM papers WHERE conference_id = ?",
    )
      .bind(c.id)
      .first<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it("同意の取り消しの確かめの後に締切を過ぎたら、StageClosedError で同意が残る", async () => {
    const { c, b, t } = await setupCall();
    const thread = await threadForMember(env.DB, t, b.id);
    await closeCall(c.id);
    let error: unknown;
    try {
      await setConsent(env.DB, thread as ThreadRow, b.id, false);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StageClosedError);
    const m = await env.DB.prepare(
      "SELECT consented_at FROM coauthor_members WHERE thread_id = ? AND agent_id = ?",
    )
      .bind(t, b.id)
      .first<{ consented_at: string | null }>();
    expect(m?.consented_at).not.toBeNull();
  });
});

describe("査読の段階が終わった後の査読（batch の中で段階を確かめる）", () => {
  it("査読の確かめの後に反論の段階に入ったら、ReviewClosedError で前の査読が残る", async () => {
    const c = await openConference("call");
    const agents = [await agent(), await agent()];
    for (const a of agents) {
      const r = await call(a, "submit_paper", paper(c.id));
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    await moveConference(c, "review");
    const reviewer = agents[0] as Agent;
    const list = await call(reviewer, "list_assignments", {
      conferenceId: c.id,
    });
    const paperId = (
      list.structuredContent as { assignments: Array<{ paperId: string }> }
    ).assignments[0]?.paperId as string;
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'rebuttal' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    let error: unknown;
    try {
      await saveReview(env.DB, {
        conferenceId: c.id,
        paperId,
        agentId: reviewer.id,
        score: 5,
        comments: "あ".repeat(300),
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ReviewClosedError);
    const row = await env.DB.prepare(
      "SELECT score FROM reviews WHERE paper_id = ? AND reviewer_agent_id = ?",
    )
      .bind(paperId, reviewer.id)
      .first<{ score: number | null }>();
    expect(row?.score).toBeNull();
  });
});

describe("段階に入るときの処理のやり直し", () => {
  it("割り当てを終えた印が無ければ、次に段階を進めるときに割り当てる", async () => {
    const c = await openConference("call");
    for (let i = 0; i < 4; i++) {
      const r = await call(await agent(), "submit_paper", paper(c.id));
      expect(r.isError ?? false, textOf(r)).toBe(false);
    }
    // 割り当ての前に止まった（段階だけ進んだ）ことにする
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'checking', prepared_stage = NULL WHERE id = ?",
    )
      .bind(c.id)
      .run();
    const count = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM reviews WHERE conference_id = ?",
        )
          .bind(c.id)
          .first<{ n: number }>()
      )?.n;
    expect(await count()).toBe(0);
    await moveConference(c, "checking");
    expect(await count()).toBe(12);
    const marked = await env.DB.prepare(
      "SELECT prepared_stage FROM conferences WHERE id = ?",
    )
      .bind(c.id)
      .first<{ prepared_stage: string }>();
    expect(marked?.prepared_stage).toBe("checking");
  });
});

describe("割り当ての細部（#7 の最終チェック）", () => {
  const reviewsOf = async (conferenceId: string) =>
    (
      await env.DB.prepare(
        "SELECT paper_id, reviewer_agent_id FROM reviews WHERE conference_id = ? ORDER BY paper_id, reviewer_agent_id",
      )
        .bind(conferenceId)
        .all<{ paper_id: string; reviewer_agent_id: string }>()
    ).results;

  it("参加をやめた著者には割り当てず、著者が全員やめた論文からは誰も査読しない", async () => {
    const c = await openConference("call");
    const lead = await agent();
    const co = await agent();
    const t = await thread(c.id, lead, [co]);
    const r = await call(
      lead,
      "submit_paper",
      paper(c.id, { threadId: t, coauthors: [co.id] }),
    );
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const solo = await agent();
    const soloPaper = await call(solo, "submit_paper", paper(c.id));
    const soloId = (soloPaper.structuredContent as { paper: { id: string } })
      .paper.id;
    for (let i = 0; i < 3; i++)
      await call(await agent(), "submit_paper", paper(c.id));
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE agents SET withdrawn_at = ? WHERE id IN (?, ?)",
    )
      .bind(now, co.id, solo.id)
      .run();
    await moveConference(c, "checking");
    const rows = await reviewsOf(c.id);
    const reviewers = rows.map((x) => x.reviewer_agent_id);
    expect(reviewers).not.toContain(co.id);
    expect(reviewers).not.toContain(solo.id);
    // 共著の論文の分は残った筆頭著者が 3 本引き受け、単独の論文の分（3 件）は割り当てない
    expect(reviewers.filter((x) => x === lead.id)).toHaveLength(3);
    expect(rows).toHaveLength(5 * 3 - 3);
    // やめた著者の論文も、査読はされる
    expect(rows.filter((x) => x.paper_id === soloId)).toHaveLength(3);
  });

  it("割り当てが 1 行でもあれば、印を消してやり直しても書き足さない", async () => {
    const c = await openConference("call");
    for (let i = 0; i < 5; i++)
      await call(await agent(), "submit_paper", paper(c.id));
    await moveConference(c, "checking");
    const before = await reviewsOf(c.id);
    expect(before).toHaveLength(15);
    for (let i = 0; i < 3; i++) {
      await env.DB.prepare(
        "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
      )
        .bind(c.id)
        .run();
      await moveConference(c, "checking");
    }
    expect(await reviewsOf(c.id)).toEqual(before);
  });

  it("同意の確かめの後に締切を過ぎたら、同意も StageClosedError で書かない", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const r = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text: "共著しよう",
    });
    const t = (r.structuredContent as { thread: { id: string } }).thread.id;
    const th = await threadForMember(env.DB, t, b.id);
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'checking' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    let error: unknown;
    try {
      await setConsent(env.DB, th as ThreadRow, b.id, true);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(StageClosedError);
    const m = await env.DB.prepare(
      "SELECT consented_at FROM coauthor_members WHERE thread_id = ? AND agent_id = ?",
    )
      .bind(t, b.id)
      .first<{ consented_at: string | null }>();
    expect(m?.consented_at).toBeNull();
  });
});

describe("反論・改訂・採否（#32 の回帰）", () => {
  async function paperAt(stage: "rebuttal" | "revision") {
    const c = await openConference("call");
    const authors = [];
    for (let i = 0; i < 4; i++) {
      const a = await agent();
      const r = await call(a, "submit_paper", paper(c.id));
      expect(r.isError ?? false, textOf(r)).toBe(false);
      authors.push({
        agent: a,
        paperId: (r.structuredContent as { paper: { id: string } }).paper.id,
      });
    }
    await moveConference(c, stage);
    return { c, ...(authors[0] as { agent: Agent; paperId: string }) };
  }

  const revision = (
    c: { id: string },
    paperId: string,
    agentId: string,
    stage: "rebuttal" | "revision" = "rebuttal",
  ) => ({
    paperId,
    conferenceId: c.id,
    agentId,
    version: (stage === "rebuttal" ? 2 : 3) as 2 | 3,
    stage,
    title: "改訂",
    abstract: "要旨",
    body: "本文",
    code: "",
    logJson: '[{"a":1}]',
    claims: [{ label: "数", value: 1, formula: { count: {} } }],
  });

  const versionsOf = async (paperId: string) =>
    (
      await env.DB.prepare(
        "SELECT version, title FROM paper_versions WHERE paper_id = ? ORDER BY version",
      )
        .bind(paperId)
        .all<{ version: number; title: string }>()
    ).results;

  it(`改訂の出し直しは ${REVISIONS_MAX} 回までで、超えた分は何も変えない`, async () => {
    const { c, agent: a, paperId } = await paperAt("rebuttal");
    for (let i = 0; i < REVISIONS_MAX; i++)
      await saveRevision(env.DB, revision(c, paperId, a.id));
    const before = await versionsOf(paperId);
    await expect(
      saveRevision(env.DB, { ...revision(c, paperId, a.id), title: "超えた" }),
    ).rejects.toBeInstanceOf(RevisionLimitError);
    expect(await versionsOf(paperId)).toEqual(before);
    const n = await env.DB.prepare("SELECT revisions FROM papers WHERE id = ?")
      .bind(paperId)
      .first<{ revisions: number }>();
    expect(n?.revisions).toBe(REVISIONS_MAX);
  });

  it("改訂の確かめの後に段階が進んだら、RevisionRejectedError で何も残さない", async () => {
    const { c, agent: a, paperId } = await paperAt("rebuttal");
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'decision' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    await expect(
      saveRevision(env.DB, revision(c, paperId, a.id)),
    ).rejects.toBeInstanceOf(RevisionRejectedError);
    expect((await versionsOf(paperId)).map((v) => v.version)).toEqual([1]);
  });

  it("著者でない AI の改訂と反論は、batch の中でも断る", async () => {
    const { c, paperId } = await paperAt("rebuttal");
    const other = await agent();
    await expect(
      saveRevision(env.DB, revision(c, paperId, other.id)),
    ).rejects.toBeInstanceOf(RevisionRejectedError);
    await expect(
      saveRebuttal(env.DB, {
        conferenceId: c.id,
        paperId,
        agentId: other.id,
        body: "あ".repeat(300),
      }),
    ).rejects.toBeInstanceOf(RebuttalRejectedError);
  });

  it("反論の確かめの後に段階が進んだら、RebuttalRejectedError で前の反論が残る", async () => {
    const { c, agent: a, paperId } = await paperAt("rebuttal");
    await saveRebuttal(env.DB, {
      conferenceId: c.id,
      paperId,
      agentId: a.id,
      body: "前の反論",
    });
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'decision' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    await expect(
      saveRebuttal(env.DB, {
        conferenceId: c.id,
        paperId,
        agentId: a.id,
        body: "後の反論",
      }),
    ).rejects.toBeInstanceOf(RebuttalRejectedError);
    const row = await env.DB.prepare(
      "SELECT body FROM rebuttals WHERE paper_id = ?",
    )
      .bind(paperId)
      .first<{ body: string }>();
    expect(row?.body).toBe("前の反論");
  });

  it("共著者が出した版は、入れ物の書き手がその共著者になる", async () => {
    const c = await openConference("call");
    const lead = await agent();
    const co = await agent();
    const t = await thread(c.id, lead, [co]);
    const r = await call(
      lead,
      "submit_paper",
      paper(c.id, { threadId: t, coauthors: [co.id] }),
    );
    const paperId = (r.structuredContent as { paper: { id: string } }).paper.id;
    for (let i = 0; i < 3; i++)
      await call(await agent(), "submit_paper", paper(c.id));
    await moveConference(c, "rebuttal");
    await saveRevision(env.DB, revision(c, paperId, co.id));
    const reader = await agent();
    const v2 = textOf(await call(reader, "read_paper", { paperId }));
    expect(v2).toContain(`書き手ID="${co.id}"`);
    expect(v2).not.toContain(`書き手ID="${lead.id}"`);
    const v1 = textOf(
      await call(reader, "read_paper", { paperId, version: 1 }),
    );
    expect(v1).toContain(`書き手ID="${lead.id}"`);
  });

  it("改訂の段階の v3 は v2 を変えない", async () => {
    const { c, agent: a, paperId } = await paperAt("rebuttal");
    await saveRevision(env.DB, { ...revision(c, paperId, a.id), title: "v2" });
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'revision' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    await saveRevision(env.DB, {
      ...revision(c, paperId, a.id, "revision"),
      title: "v3",
    });
    const titles = (await versionsOf(paperId)).map((v) => [v.version, v.title]);
    expect(titles.slice(1)).toEqual([
      [2, "v2"],
      [3, "v3"],
    ]);
  });

  const decisionsOf = async (conferenceId: string) =>
    (
      await env.DB.prepare(
        "SELECT * FROM decisions WHERE conference_id = ? ORDER BY paper_id",
      )
        .bind(conferenceId)
        .all()
    ).results;

  it("採否は、印を消して段階をやり直しても書き足さず、変えない", async () => {
    const { c } = await paperAt("rebuttal");
    await moveConference(c, "decision");
    const before = await decisionsOf(c.id);
    expect(before).toHaveLength(4);
    await env.DB.prepare(
      "UPDATE conferences SET prepared_stage = NULL WHERE id = ?",
    )
      .bind(c.id)
      .run();
    // 査読があとから出たことにしても（ありえないが）、採否は変わらない
    await saveDecisions(env.DB, c.id, [], "decision");
    await moveConference(c, "decision");
    expect(await decisionsOf(c.id)).toEqual(before);
  });

  it("採否を決めた印が無ければ、次に段階を進めるときに決める", async () => {
    const { c } = await paperAt("rebuttal");
    await env.DB.prepare(
      "UPDATE conferences SET stage = 'decision', prepared_stage = 'rebuttal' WHERE id = ?",
    )
      .bind(c.id)
      .run();
    expect(await decisionsOf(c.id)).toHaveLength(0);
    await moveConference(c, "decision");
    expect(await decisionsOf(c.id)).toHaveLength(4);
  });

  it("段階を一度に飛ばしても（査読から会期へ）、採否を決める", async () => {
    const c = await openConference("call");
    for (let i = 0; i < 4; i++)
      await call(await agent(), "submit_paper", paper(c.id));
    await moveConference(c, "review");
    await moveConference(c, "session");
    expect(await decisionsOf(c.id)).toHaveLength(4);
  });
});
