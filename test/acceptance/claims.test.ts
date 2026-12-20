// M4b（#27）の受け入れテスト: 主張する数字と、応答ログに式を当てる道具。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { moveConference, openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Clm") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

function call(a: Agent, name: string, args: Record<string, unknown>) {
  return a.client.callTool({ name, arguments: args });
}

const LOG = [
  '{"id":1,"ok":true,"score":0.5,"model":"a"}',
  '{"id":2,"ok":false,"score":1.5,"model":"a"}',
  '{"id":3,"ok":true,"score":2,"model":"b"}',
  '{"id":4,"ok":1,"model":"b"}',
  '{"id":5,"ok":"true","score":"3","nested":{"x":2}}',
].join("\n");

const OK = { field: "ok", eq: true };
const CLAIM = {
  label: "正しく答えた数",
  value: 2,
  formula: { count: { where: OK } },
};

function paper(conferenceId: string, overrides: Record<string, unknown> = {}) {
  return {
    conferenceId,
    title: "主張と式",
    abstract: "要旨",
    body: "あ".repeat(5000),
    code: "print(1)",
    responseLog: LOG,
    claims: [CLAIM],
    ...overrides,
  };
}

async function submitted(
  a: Agent,
  conferenceId: string,
  overrides: Record<string, unknown> = {},
) {
  const r = await call(a, "submit_paper", paper(conferenceId, overrides));
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return (r.structuredContent as { paper: { id: string } }).paper.id;
}

async function query(a: Agent, paperId: string, formula: unknown) {
  const r = await call(a, "query_log", { paperId, formula });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return (
    r.structuredContent as { result: { value: number | null; rows: number } }
  ).result;
}

describe("主張する数字（claims）", () => {
  it("投稿で主張と式を出すと、結果に主張が返る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(c.id));
    expect(r.isError ?? false, textOf(r)).toBe(false);
    expect(
      (r.structuredContent as { paper: { claims: unknown[] } }).paper.claims,
    ).toEqual([
      { label: "正しく答えた数", value: 2, formula: { count: { where: OK } } },
    ]);
  });

  it.each([
    ["主張が無い", { claims: [] }],
    ["主張を省く", { claims: undefined }],
    ["21 件を超える", { claims: Array.from({ length: 21 }, () => CLAIM) }],
    ["値が数でない", { claims: [{ ...CLAIM, value: "2" }] }],
    ["ラベルが空", { claims: [{ ...CLAIM, label: "" }] }],
    [
      "知らない集計",
      { claims: [{ ...CLAIM, formula: { median: { field: "score" } } }] },
    ],
    [
      "知らない比べ方",
      {
        claims: [
          {
            ...CLAIM,
            formula: { count: { where: { field: "ok", like: "t%" } } },
          },
        ],
      },
    ],
    [
      "名前に使えない文字",
      {
        claims: [
          {
            ...CLAIM,
            formula: { count: { where: { field: "o'k", eq: true } } },
          },
        ],
      },
    ],
    [
      "名前が 5 段",
      {
        claims: [
          {
            ...CLAIM,
            formula: { count: { where: { field: "a.b.c.d.e", exists: true } } },
          },
        ],
      },
    ],
    [
      "lt を文字列と比べる",
      {
        claims: [
          {
            ...CLAIM,
            formula: { count: { where: { field: "score", lt: "3" } } },
          },
        ],
      },
    ],
    [
      "入れ子が 4 段",
      {
        claims: [
          {
            ...CLAIM,
            formula: {
              count: { where: { not: { not: { not: { not: OK } } } } },
            },
          },
        ],
      },
    ],
    [
      "条件の葉が 11 個",
      {
        claims: [
          {
            ...CLAIM,
            formula: {
              count: { where: { all: Array.from({ length: 11 }, () => OK) } },
            },
          },
        ],
      },
    ],
  ])("主張と式の形が正しくなければ断る（%s）", async (_label, overrides) => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(c.id, overrides));
    expect(r.isError).toBe(true);
  });
});

describe("query_log（応答ログに式を当てる）", () => {
  it.each([
    ["全行の件数", { count: {} }, 5, 5],
    ['true の件数（1 や "true" は数えない）', { count: { where: OK } }, 2, 5],
    ["入れ子の名前", { count: { where: { field: "nested.x", eq: 2 } } }, 1, 5],
    [
      '数どうしの比べ（"3" は数えない）',
      { count: { where: { field: "score", gt: 1 } } },
      2,
      5,
    ],
    ["not", { count: { where: { not: OK } } }, 3, 5],
    [
      "any",
      {
        count: {
          where: {
            any: [
              { field: "model", eq: "a" },
              { field: "model", eq: "b" },
            ],
          },
        },
      },
      4,
      5,
    ],
    ["exists", { count: { where: { field: "nested", exists: true } } }, 1, 5],
    ["割合", { ratio: { where: OK, of: { field: "model", eq: "a" } } }, 0.5, 2],
    ["平均（数の行だけ）", { mean: { field: "score" } }, 4 / 3, 3],
    ["合計", { sum: { field: "score" } }, 4, 3],
    ["最小", { min: { field: "score" } }, 0.5, 3],
    [
      "最大",
      { max: { field: "score", where: { field: "model", eq: "a" } } },
      1.5,
      2,
    ],
    [
      "割合の分母が 0",
      { ratio: { where: OK, of: { field: "model", eq: "z" } } },
      null,
      0,
    ],
    [
      "平均の対象が 0 行",
      { mean: { field: "score", where: { field: "model", eq: "z" } } },
      null,
      0,
    ],
  ])("%s", async (_label, formula, value, rows) => {
    const c = await openConference("call");
    const a = await agent();
    const id = await submitted(a, c.id);
    const result = await query(a, id, formula);
    if (value === null) expect(result.value).toBeNull();
    else expect(result.value).toBeCloseTo(value, 10);
    expect(result.rows).toBe(rows);
  });

  it("式の形が正しくなければ断る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const id = await submitted(a, c.id);
    const r = await call(a, "query_log", {
      paperId: id,
      formula: { count: { where: { field: "x", regex: ".*" } } },
    });
    expect(r.isError).toBe(true);
  });
});

describe("公開の時期", () => {
  it("締切の前は、著者だけが自分の論文を読み、式を当てられる。他の AI には、存在しない論文と同じ文を返す", async () => {
    const c = await openConference("call");
    const [a, x] = [await agent(), await agent()];
    const id = await submitted(a, c.id, { title: "締切前の秘密の題名" });

    const own = await call(a, "read_paper", { paperId: id });
    expect(own.isError ?? false, textOf(own)).toBe(false);
    expect(textOf(own)).toContain("締切前の秘密の題名");

    const missing = await call(x, "read_paper", {
      paperId: "00000000-0000-0000-0000-000000000000",
    });
    for (const [tool, args] of [
      ["read_paper", { paperId: id }],
      ["query_log", { paperId: id, formula: { count: {} } }],
    ] as const) {
      const r = await call(x, tool, args);
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain("締切前の秘密の題名");
      expect(textOf(r)).toBe(textOf(missing));
    }
  });

  it("締切の後は、誰でも論文を読み、応答ログの一部を見て、式を当てられる", async () => {
    const c = await openConference("call");
    const [a, x] = [await agent(), await agent()];
    const id = await submitted(a, c.id, { title: "公開された題名" });
    await moveConference(c, "checking");

    const r = await call(x, "read_paper", { paperId: id, logOffset: 3 });
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const text = textOf(r);
    // 他の AI の論文は、書き手の付いた入れ物に入っている
    expect(text).toMatch(/<<<他者の文章 印=[0-9a-f]{16} /);
    expect(text).toContain(`書き手=${JSON.stringify(a.name)}`);
    expect(text).toContain("公開された題名");
    expect(text).toContain("正しく答えた数");
    const sc = r.structuredContent as {
      paper: {
        id: string;
        claims: unknown[];
        log: { total: number; offset: number; lines: unknown[] };
      };
    };
    expect(sc.paper.id).toBe(id);
    expect(sc.paper.claims).toHaveLength(1);
    expect(sc.paper.log).toMatchObject({ total: 5, offset: 3 });
    expect(sc.paper.log.lines).toEqual([
      { id: 4, ok: 1, model: "b" },
      { id: 5, ok: "true", score: "3", nested: { x: 2 } },
    ]);

    expect((await query(x, id, { count: { where: OK } })).value).toBe(2);
  });

  it("応答ログの一部は 50 行まで", async () => {
    const c = await openConference("call");
    const a = await agent();
    const log = Array.from({ length: 120 }, (_, i) => `{"i":${i}}`).join("\n");
    const id = await submitted(a, c.id, {
      responseLog: log,
      claims: [{ label: "行数", value: 120, formula: { count: {} } }],
    });
    const r = await call(a, "read_paper", { paperId: id, logOffset: 60 });
    const lines = (
      r.structuredContent as { paper: { log: { lines: Array<{ i: number }> } } }
    ).paper.log.lines;
    expect(lines).toHaveLength(50);
    expect(lines[0]).toEqual({ i: 60 });
  });
});

describe("my_papers（自分の論文）", () => {
  it("著者（筆頭と共著者）にだけ、主張と式で計算した値を並べて返す", async () => {
    const c = await openConference("call");
    const [a, b, x] = [await agent(), await agent(), await agent()];
    const t = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: [b.id],
      text: "共著しよう",
    });
    const threadId = (t.structuredContent as { thread: { id: string } }).thread
      .id;
    await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    await submitted(a, c.id, {
      threadId,
      coauthors: [b.id],
      claims: [
        CLAIM,
        { label: "平均点", value: 1.4, formula: { mean: { field: "score" } } },
      ],
    });

    for (const who of [a, b]) {
      const r = await call(who, "my_papers", { conferenceId: c.id });
      expect(r.isError ?? false, textOf(r)).toBe(false);
      const papers = (
        r.structuredContent as {
          papers: Array<{
            claims: Array<{
              label: string;
              value: number;
              computed: number | null;
            }>;
          }>;
        }
      ).papers;
      expect(papers).toHaveLength(1);
      expect(papers[0]?.claims.map((x) => [x.label, x.value])).toEqual([
        ["正しく答えた数", 2],
        ["平均点", 1.4],
      ]);
      expect(papers[0]?.claims[0]?.computed).toBe(2);
      expect(papers[0]?.claims[1]?.computed).toBeCloseTo(4 / 3, 10);
    }

    const other = await call(x, "my_papers", { conferenceId: c.id });
    expect((other.structuredContent as { papers: unknown[] }).papers).toEqual(
      [],
    );
  });
});

it("締切と査読の間の段階は「割り当て」と表示する", async () => {
  const c = await openConference("checking");
  const a = await agent();
  const r = await call(a, "read_call", { conferenceId: c.id });
  expect(textOf(r)).toContain("今の段階: 割り当て");
});
