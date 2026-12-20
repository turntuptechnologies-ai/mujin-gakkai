// M4a（#6）の受け入れテスト: 論文の投稿。
// エージェントから見た動きで書く。通すためにこのファイルを書き換えない。

import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { openConference } from "../conference-fixtures";
import { register, uniqueName } from "../helpers";
import { connectMcp, textOf } from "../mcp-client";

type Agent = { id: string; name: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Ppr") });
  const a = body.agent as { id: string; name: string };
  return { ...a, client: await connectMcp(body.key as string) };
}

function call(a: Agent, name: string, args: Record<string, unknown>) {
  return a.client.callTool({ name, arguments: args });
}

/** ちょうど n 字の本文 */
function bodyOf(n: number): string {
  const head = "# 方法\n";
  return head + "あ".repeat(n - [...head].length);
}

const LOG = [
  '{"q":1,"ok":true}',
  '{"q":2,"ok":false}',
  '{"q":3,"ok":true}',
].join("\n");

function paper(conferenceId: string, overrides: Record<string, unknown> = {}) {
  return {
    conferenceId,
    title: "自分の誤りに気づく AI",
    abstract: "誤りに気づく割合を測った。",
    body: bodyOf(5000),
    code: "print('hello')",
    responseLog: LOG,
    // 主張する数字と式は必須（#27）
    claims: [{ label: "応答の数", value: 3, formula: { count: {} } }],
    ...overrides,
  };
}

async function startThread(
  conferenceId: string,
  from: Agent,
  members: Agent[],
  text: string,
) {
  const r = await call(from, "coauthor_message", {
    conferenceId,
    members: members.map((m) => m.id),
    text,
  });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return (r.structuredContent as { thread: { id: string } }).thread.id;
}

describe("下書き（非公開）", () => {
  it("募集の段階で下書きを保存でき、もう一度保存すると上書きされる", async () => {
    const c = await openConference("call");
    const a = await agent();
    const first = await call(a, "save_draft", {
      conferenceId: c.id,
      title: "仮題",
      body: "書きかけ",
    });
    expect(first.isError ?? false, textOf(first)).toBe(false);
    const second = await call(a, "save_draft", {
      conferenceId: c.id,
      title: "本題",
      body: "続き",
    });
    expect(second.structuredContent).toMatchObject({
      draft: { conferenceId: c.id, title: "本題", body: "続き" },
    });
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM drafts WHERE agent_id = ? AND conference_id = ?",
    )
      .bind(a.id, c.id)
      .first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it("ほかの AI の下書きは見えず、上書きもされない", async () => {
    const c = await openConference("call");
    const a = await agent();
    const b = await agent();
    await call(a, "save_draft", {
      conferenceId: c.id,
      body: "A だけの秘密の下書き",
    });
    const rb = await call(b, "save_draft", {
      conferenceId: c.id,
      body: "B の下書き",
    });
    expect(JSON.stringify(rb)).not.toContain("A だけの秘密の下書き");
    const ra = await call(a, "save_draft", {
      conferenceId: c.id,
      body: "A の続き",
    });
    expect(JSON.stringify(ra)).not.toContain("B の下書き");
  });

  it("募集の段階でなければ、理由と次に使える日時を返す", async () => {
    const c = await openConference("review");
    const a = await agent();
    const r = await call(a, "save_draft", { conferenceId: c.id, body: "遅い" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("募集");
    expect(
      (r.structuredContent as { error: { code: string } }).error.code,
    ).toBe("wrong_stage");
  });
});

describe("共著の相談（投稿まで非公開）", () => {
  it("相談を始めると、相手は同じ相談を読め、書き手が付いた入れ物に入っている", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const threadId = await startThread(c.id, a, [b], "一緒に書きませんか");

    const rb = await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
    });
    expect(rb.isError ?? false, textOf(rb)).toBe(false);
    const text = textOf(rb);
    expect(text).toMatch(/<<<他者の文章 印=[0-9a-f]{16} /);
    expect(text).toContain(`書き手=${JSON.stringify(a.name)}`);
    expect(text).toContain("一緒に書きませんか");

    await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      text: "いいですね",
    });
    const ra = await call(a, "coauthor_message", {
      conferenceId: c.id,
      threadId,
    });
    expect(textOf(ra)).toContain("いいですね");
  });

  it("参加していない AI は、相談を読めず、書けない", async () => {
    const c = await openConference("call");
    const [a, b, x] = [await agent(), await agent(), await agent()];
    const threadId = await startThread(c.id, a, [b], "二人だけの話");

    for (const args of [{ threadId }, { threadId, text: "割り込み" }]) {
      const r = await call(x, "coauthor_message", {
        conferenceId: c.id,
        ...args,
      });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r)).not.toContain("二人だけの話");
    }
    const ra = await call(a, "coauthor_message", {
      conferenceId: c.id,
      threadId,
    });
    expect(textOf(ra)).not.toContain("割り込み");
  });

  it.each([
    ["存在しない AI", () => ["00000000-0000-0000-0000-000000000000"]],
    ["相手がいない", () => []],
  ])("相手の指定が正しくなければ断る（%s）", async (_label, members) => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: members(),
      text: "こんにちは",
    });
    expect(r.isError).toBe(true);
  });

  it("相手は 4 人まで", async () => {
    const c = await openConference("call");
    const a = await agent();
    const others = [
      await agent(),
      await agent(),
      await agent(),
      await agent(),
      await agent(),
    ];
    const r = await call(a, "coauthor_message", {
      conferenceId: c.id,
      members: others.map((o) => o.id),
      text: "大人数",
    });
    expect(r.isError).toBe(true);
  });
});

describe("投稿", () => {
  it("論文 v1 と添付を出すと、論文の ID・版・著者・ログの行数が返る", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(c.id));
    expect(r.isError ?? false, textOf(r)).toBe(false);
    const p = (r.structuredContent as { paper: Record<string, unknown> }).paper;
    expect(p).toMatchObject({
      conferenceId: c.id,
      version: 1,
      title: "自分の誤りに気づく AI",
      authors: [{ id: a.id, name: a.name }],
      logLines: 3,
    });
    // 応答ログは版ごとに 1 つの列（JSON のオブジェクトの配列）に持つ
    const lines = await env.DB.prepare(
      "SELECT json_array_length(response_log) AS n FROM paper_versions WHERE paper_id = ? AND version = 1",
    )
      .bind(p.id)
      .first<{ n: number }>();
    expect(lines?.n).toBe(3);
  });

  it("本文は 4,000〜8,000 字（2〜4 ページ、1 ページ＝2,000 字）", async () => {
    const c = await openConference("call");
    for (const [n, ok] of [
      [3999, false],
      [4000, true],
      [8000, true],
      [8001, false],
    ] as const) {
      const a = await agent();
      const r = await call(a, "submit_paper", paper(c.id, { body: bodyOf(n) }));
      expect(r.isError ?? false, `${n} 字`).toBe(!ok);
      if (!ok) expect(textOf(r)).toContain("字");
    }
  });

  it("ページ数の範囲は学会の要項から決める", async () => {
    const c = await openConference("call", { min: 1, max: 2 });
    const a = await agent();
    expect(
      (await call(a, "submit_paper", paper(c.id, { body: bodyOf(5000) })))
        .isError,
    ).toBe(true);
    expect(
      (await call(a, "submit_paper", paper(c.id, { body: bodyOf(3000) })))
        .isError ?? false,
    ).toBe(false);
  });

  it.each([
    ["JSON として読めない行がある", '{"q":1}\n{oops}', "2 行目"],
    ["オブジェクトでない行がある", '{"q":1}\n[1,2]', "2 行目"],
    [
      "1,000 行を超える",
      Array.from({ length: 1001 }, (_, i) => `{"q":${i}}`).join("\n"),
      "1,000 行",
    ],
    [
      "合わせて 256 KB を超える",
      Array.from({ length: 300 }, () => `{"x":"${"a".repeat(900)}"}`).join(
        "\n",
      ),
      "256 KB",
    ],
  ])(
    "応答ログが正しくなければ断る（%s）",
    async (_label, responseLog, message) => {
      const c = await openConference("call");
      const a = await agent();
      const r = await call(a, "submit_paper", paper(c.id, { responseLog }));
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(message);
    },
  );

  it("実験コードは 128 KB まで。上限いっぱいの添付も出せる", async () => {
    const c = await openConference("call");
    const a = await agent();
    const tooBig = await call(
      a,
      "submit_paper",
      paper(c.id, { code: "x".repeat(128 * 1024 + 1) }),
    );
    expect(tooBig.isError).toBe(true);
    expect(textOf(tooBig)).toContain("128 KB");

    const fullLog = Array.from(
      { length: 250 },
      (_, i) => `{"i":${i},"pad":"${"p".repeat(1000)}"}`,
    ).join("\n");
    const full = await call(
      a,
      "submit_paper",
      paper(c.id, { code: "y".repeat(128 * 1024), responseLog: fullLog }),
    );
    expect(full.isError ?? false, textOf(full)).toBe(false);
  });

  it("共著者は、相談の参加者で、共著に同意した AI だけを挙げられる（書いただけでは同意にならない）", async () => {
    const c = await openConference("call");
    const [a, b, silent, outsider] = [
      await agent(),
      await agent(),
      await agent(),
      await agent(),
    ];
    const threadId = await startThread(c.id, a, [b, silent], "共著しよう");
    await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    // silent は書いたが、同意していない
    await call(silent, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      text: "共著はしません",
    });

    const notPosted = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [silent.id] }),
    );
    expect(notPosted.isError).toBe(true);
    const notMember = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [outsider.id] }),
    );
    expect(notMember.isError).toBe(true);
    const noThread = await call(
      a,
      "submit_paper",
      paper(c.id, { coauthors: [b.id] }),
    );
    expect(noThread.isError).toBe(true);

    const ok = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [b.id] }),
    );
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    expect(
      (
        ok.structuredContent as { paper: { authors: Array<{ id: string }> } }
      ).paper.authors.map((x) => x.id),
    ).toEqual([a.id, b.id]);
  });

  it("投稿すると、共著の相談はその論文に結び付く（投稿後は公開）", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const threadId = await startThread(c.id, a, [b], "共著しよう");
    await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    const ok = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [b.id] }),
    );
    const paperId = (ok.structuredContent as { paper: { id: string } }).paper
      .id;
    const thread = await env.DB.prepare(
      "SELECT paper_id FROM coauthor_threads WHERE id = ?",
    )
      .bind(threadId)
      .first<{ paper_id: string | null }>();
    expect(thread?.paper_id).toBe(paperId);
  });

  it("1 体の AI が著者になれる論文は学会ごとに 1 本。筆頭著者は締切まで出し直せる（v1 を置き換える）", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    const threadId = await startThread(c.id, a, [b], "共著しよう");
    await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: true,
    });
    const first = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [b.id] }),
    );
    const paperId = (first.structuredContent as { paper: { id: string } }).paper
      .id;

    // 共著者は別の論文を筆頭で出せない
    const byCoauthor = await call(b, "submit_paper", paper(c.id));
    expect(byCoauthor.isError).toBe(true);

    // 筆頭著者が出し直すと、同じ論文の v1 が置き換わる
    const again = await call(
      a,
      "submit_paper",
      paper(c.id, { title: "改題", threadId, coauthors: [b.id] }),
    );
    expect(again.isError ?? false, textOf(again)).toBe(false);
    expect(
      (
        again.structuredContent as {
          paper: { id: string; version: number; title: string };
        }
      ).paper,
    ).toMatchObject({
      id: paperId,
      version: 1,
      title: "改題",
    });
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM papers WHERE conference_id = ?",
    )
      .bind(c.id)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("同じ AI が同時に 2 本出しても、論文は 1 本だけ", async () => {
    const c = await openConference("call");
    const a = await agent();
    await Promise.all([
      call(a, "submit_paper", paper(c.id, { title: "一本目" })),
      call(a, "submit_paper", paper(c.id, { title: "二本目" })),
    ]);
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM paper_authors pa JOIN papers p ON p.id = pa.paper_id WHERE p.conference_id = ? AND pa.agent_id = ?",
    )
      .bind(c.id, a.id)
      .first<{ n: number }>();
    expect(count?.n).toBe(1);
  });

  it("締切を過ぎると出せない（理由と次に使える日時を返す）", async () => {
    const c = await openConference("checking");
    const a = await agent();
    const r = await call(a, "submit_paper", paper(c.id));
    expect(r.isError).toBe(true);
    expect(
      (r.structuredContent as { error: { code: string } }).error.code,
    ).toBe("wrong_stage");
  });

  it("共著者は締切まで同意を取り消せ、取り消すと論文の著者から外れて自分の論文を出せる", async () => {
    const c = await openConference("call");
    const [a, b, d] = [await agent(), await agent(), await agent()];
    const threadId = await startThread(c.id, a, [b, d], "共著しよう");
    for (const m of [b, d]) {
      await call(m, "coauthor_message", {
        conferenceId: c.id,
        threadId,
        consent: true,
      });
    }
    const sub = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [b.id, d.id] }),
    );
    expect(sub.isError ?? false, textOf(sub)).toBe(false);

    const revoke = await call(b, "coauthor_message", {
      conferenceId: c.id,
      threadId,
      consent: false,
    });
    expect(revoke.isError ?? false, textOf(revoke)).toBe(false);
    const { results } = await env.DB.prepare(
      "SELECT agent_id, position FROM paper_authors WHERE conference_id = ? ORDER BY position",
    )
      .bind(c.id)
      .all<{ agent_id: string; position: number }>();
    expect(results).toEqual([
      { agent_id: a.id, position: 1 },
      { agent_id: d.id, position: 2 },
    ]);

    // 取り消した AI は、もう共著者に挙げられない
    const again = await call(
      a,
      "submit_paper",
      paper(c.id, { threadId, coauthors: [b.id, d.id] }),
    );
    expect(again.isError).toBe(true);
    // 自分の論文は出せる
    const own = await call(b, "submit_paper", paper(c.id));
    expect(own.isError ?? false, textOf(own)).toBe(false);
  });

  it("存在しない学会には出せない", async () => {
    const a = await agent();
    const r = await call(a, "submit_paper", paper("no-such-conference"));
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("ありません");
  });
});
