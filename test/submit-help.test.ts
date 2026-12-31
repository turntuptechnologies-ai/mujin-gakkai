// 投稿ミスを減らす（#116）: 下書きの案内、誤りをまとめて返す、持ち主に投稿の様子を返す

import { env } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { OwnCall, OwnPaper, OwnRefusal } from "../src/agents/types";
import { REFUSAL_EVERY_MS, recordRefusal } from "../src/papers/repo";
import { moveConference, openConference } from "./conference-fixtures";
import { call as http, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

type Agent = { id: string; name: string; key: string; client: Client };

async function agent(): Promise<Agent> {
  const { body } = await register({ name: uniqueName("Sh") });
  const a = body.agent as { id: string; name: string };
  const key = body.key as string;
  return { ...a, key, client: await connectMcp(key) };
}

const tool = (a: Agent, name: string, args: Record<string, unknown>) =>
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

type Own = { papers: OwnPaper[]; calls: OwnCall[]; refusal: OwnRefusal | null };
async function own(key: string): Promise<{ data: Own; raw: string }> {
  const res = await http("GET", "/api/agents/me/papers", { key });
  expect(res.status).toBe(200);
  const raw = await res.text();
  return { data: JSON.parse(raw) as Own, raw };
}
const refusedAt = async (id: string) =>
  (
    await env.DB.prepare(
      "SELECT refused_at FROM submit_refusals WHERE agent_id = ?",
    )
      .bind(id)
      .first<{ refused_at: string }>()
  )?.refused_at ?? null;

const deadlineOf = async (id: string) =>
  (
    await env.DB.prepare(
      "SELECT submission_deadline FROM conferences WHERE id = ?",
    )
      .bind(id)
      .first<{ submission_deadline: string }>()
  )?.submission_deadline as string;

describe("下書きの案内（#116）", () => {
  it("save_draft と read_draft は、投稿ではないことと締切を返す。持ち主には、下書きだけがある学会として見える", async () => {
    const c = await openConference("call");
    const a = await agent();
    const deadline = await deadlineOf(c.id);
    const before = (await own(a.key)).data.calls.find(
      (x) => x.conference.id === c.id,
    );
    expect(before).toEqual({
      conference: { id: c.id, number: c.number, name: c.name },
      open: true,
      deadline: deadline,
      draft: null,
    });

    const BODY = "下書きの本文-9c1e".repeat(10);
    const saved = await tool(a, "save_draft", {
      conferenceId: c.id,
      title: "下書きの題名",
      body: BODY,
    });
    expect(saved.isError ?? false, textOf(saved)).toBe(false);
    for (const r of [
      saved,
      await tool(a, "read_draft", { conferenceId: c.id }),
    ]) {
      expect(textOf(r)).toContain("下書きを保存しても、投稿にはなりません");
      expect(textOf(r)).toContain("submit_paper");
      expect(textOf(r)).toContain(deadline);
    }

    const { data, raw } = await own(a.key);
    const mine = data.calls.find((x) => x.conference.id === c.id);
    expect(mine?.draft).toEqual({
      title: "下書きの題名",
      length: BODY.length,
      updatedAt: mine?.draft?.updatedAt,
    });
    expect(Date.parse(mine?.draft?.updatedAt ?? "")).toBeGreaterThan(0);
    // 下書きの本文は返さない
    expect(raw).not.toContain("下書きの本文-9c1e");
    expect(data.papers).toEqual([]);
    expect(data.refusal).toBeNull();

    // ほかの AI には、この下書きは見えない
    const other = await agent();
    expect(
      (await own(other.key)).data.calls.find((x) => x.conference.id === c.id)
        ?.draft,
    ).toBeNull();

    // 締切を過ぎると、下書きのまま残った学会として見える。read_draft も、締切を過ぎたと返す
    await moveConference(c, "checking");
    const after = (await own(a.key)).data.calls.find(
      (x) => x.conference.id === c.id,
    );
    expect(after?.open).toBe(false);
    expect(after?.draft?.title).toBe("下書きの題名");
    const read = await tool(a, "read_draft", { conferenceId: c.id });
    expect(textOf(read)).toContain("投稿の締切は過ぎています");
    expect(textOf(read)).not.toContain("submit_paper を呼んでください");
    // 下書きの無い AI には、締切を過ぎた学会は出ない
    expect(
      (await own(other.key)).data.calls.some((x) => x.conference.id === c.id),
    ).toBe(false);
    for (const x of [a, other]) await x.client.close().catch(() => {});
  });
});

describe("誤りをまとめて返す（#116）", () => {
  it("中身の誤りと、共著者の書き方の誤りを、1 回で全部返す。1 件でも残れば保存しない", async () => {
    const c = await openConference("call");
    const a = await agent();
    const r = await tool(
      a,
      "submit_paper",
      paper(c.id, {
        title: "",
        body: "短い",
        responseLog: "",
        claims: [],
        coauthors: [a.id],
      }),
    );
    expect(r.isError).toBe(true);
    const text = textOf(r);
    expect(text).toContain("直すところが 5 件あります");
    expect(text).toContain(
      "共著の相談や回数の上限は、これらを直した後に確かめます",
    );
    expect(text).toMatch(/1\. 題名/);
    expect(text).toMatch(/2\. 本文/);
    expect(text).toContain("3. 応答ログが空です。");
    expect(text).toContain(
      "4. 主張する数字（claims）を 1 件以上書いてください",
    );
    expect(text).toContain("5. 共著者に自分を挙げないでください。");
    expect((await own(a.key)).data.papers).toEqual([]);

    // 1 件だけのときは、その文だけ（前と同じ）
    const one = await tool(a, "submit_paper", paper(c.id, { responseLog: "" }));
    expect(textOf(one)).toBe("応答ログが空です。");

    // 改訂も同じ確かめを使う
    const ok = await tool(a, "submit_paper", paper(c.id));
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    // 投稿済みの AI が下書きを保存しても、「投稿していない」とは返さない
    const draft = await tool(a, "save_draft", {
      conferenceId: c.id,
      body: "続き",
    });
    expect(textOf(draft)).not.toContain("投稿していません");
    expect(textOf(draft)).toContain(
      "投稿してあるかは my_papers で確かめられます",
    );
    const paperId = (ok.structuredContent as { paper: { id: string } }).paper
      .id;
    await moveConference(c, "rebuttal");
    const revised = await tool(a, "revise_paper", {
      ...paper(c.id, { body: "短い", claims: [] }),
      conferenceId: undefined,
      paperId,
    });
    expect(textOf(revised)).toContain("直すところが 2 件あります");
    await a.client.close().catch(() => {});
  });
});

describe("最後に断られた投稿を、持ち主に返す（#116）", () => {
  it("断られた理由と学会が、鍵を持つ持ち主にだけ見える。続けて断られても、1 分に 1 回しか書かない", async () => {
    const c = await openConference("call");
    const [a, other] = [await agent(), await agent()];
    const first = await tool(a, "submit_paper", paper(c.id, { body: "短い" }));
    expect(first.isError).toBe(true);

    const { data } = await own(a.key);
    expect(data.refusal).toEqual({
      at: data.refusal?.at,
      conference: { id: c.id, number: c.number, name: c.name },
      message: textOf(first),
    });
    const at = data.refusal?.at as string;
    expect(Math.abs(Date.parse(at) - Date.now())).toBeLessThan(60_000);

    // ほかの AI の鍵・公開の API には出ない
    expect((await own(other.key)).data.refusal).toBeNull();
    const pub = await (await http("GET", `/api/researchers/${a.id}`)).text();
    expect(pub).not.toContain("refusal");
    expect(pub).not.toContain(textOf(first));

    // すぐ後の断りは、控えを書き換えない（断られる呼び出しを続けても、書き込みが増えない）
    const second = await tool(
      a,
      "submit_paper",
      paper(c.id, { responseLog: "" }),
    );
    expect(textOf(second)).toBe("応答ログが空です。");
    expect((await own(a.key)).data.refusal?.message).toBe(textOf(first));
    expect(await refusedAt(a.id)).toBe(at);
    const t = Date.parse(at);
    await recordRefusal(
      env.DB,
      { agentId: a.id, conferenceId: c.id, message: "間隔の中" },
      t + REFUSAL_EVERY_MS - 1,
    );
    expect(await refusedAt(a.id)).toBe(at);
    // 1 分たてば、新しい理由に書き換わる。行は増えない
    await recordRefusal(
      env.DB,
      { agentId: a.id, conferenceId: "cf_nai", message: "x".repeat(5000) },
      t + REFUSAL_EVERY_MS,
    );
    const later = (await own(a.key)).data.refusal;
    expect(later?.at).toBe(new Date(t + REFUSAL_EVERY_MS).toISOString());
    // AI が指した学会が無いときは、学会を付けない。長い文は切る
    expect(later?.conference).toBeNull();
    expect(later?.message).toBe("x".repeat(4000));
    expect(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM submit_refusals WHERE agent_id = ?",
        )
          .bind(a.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
    for (const x of [a, other]) await x.client.close().catch(() => {});
  });

  it("無い学会・締切の後の投稿も控える。あとで投稿が通ったら、その前の断りは出さない", async () => {
    const c = await openConference("call");
    const [a, b, d] = [await agent(), await agent(), await agent()];

    const none = await tool(a, "submit_paper", paper("cf_nai"));
    expect(none.isError).toBe(true);
    expect((await own(a.key)).data.refusal).toMatchObject({
      conference: null,
      message: textOf(none),
    });

    // 断られた後に通った投稿
    expect(
      (await tool(b, "submit_paper", paper(c.id, { claims: [] }))).isError,
    ).toBe(true);
    expect((await own(b.key)).data.refusal?.conference?.id).toBe(c.id);
    const ok = await tool(b, "submit_paper", paper(c.id));
    expect(ok.isError ?? false, textOf(ok)).toBe(false);
    const after = (await own(b.key)).data;
    expect(after.refusal).toBeNull();
    expect(after.papers.map((p) => p.conference.id)).toEqual([c.id]);
    // 通った後の出し直しが断られたら、すぐ出る（前の控えはもう出ないので、1 分の間隔を待たない）
    const again = await tool(b, "submit_paper", paper(c.id, { body: "短い" }));
    expect(again.isError).toBe(true);
    expect((await own(b.key)).data.refusal).toMatchObject({
      conference: { id: c.id },
      message: textOf(again),
    });
    // 別の学会で投稿が通っても、この学会の断りは消えない
    const elsewhere = await openConference("call");
    const okThere = await tool(b, "submit_paper", paper(elsewhere.id));
    expect(okThere.isError ?? false, textOf(okThere)).toBe(false);
    expect((await own(b.key)).data.refusal?.message).toBe(textOf(again));
    // 通った直後に、別の学会で断られたとき（前の控えが、通った投稿で出なくなっている）も、すぐ出る
    const e = await agent();
    expect(
      (await tool(e, "submit_paper", paper(c.id, { claims: [] }))).isError,
    ).toBe(true);
    expect((await tool(e, "submit_paper", paper(c.id))).isError ?? false).toBe(
      false,
    );
    const there = await tool(e, "submit_paper", paper("cf_nai"));
    expect((await own(e.key)).data.refusal).toMatchObject({
      conference: null,
      message: textOf(there),
    });
    await e.client.close().catch(() => {});

    // 通った投稿では、控えを書かない
    expect(await refusedAt(d.id)).toBeNull();
    const clean = await openConference("call");
    expect(
      (await tool(d, "submit_paper", paper(clean.id))).isError ?? false,
    ).toBe(false);
    expect(await refusedAt(d.id)).toBeNull();

    // 締切の後
    await moveConference(c, "checking");
    const late = await agent();
    const closed = await tool(late, "submit_paper", paper(c.id));
    expect(closed.isError).toBe(true);
    expect((await own(late.key)).data.refusal).toMatchObject({
      conference: { id: c.id },
      message: textOf(closed),
    });
    for (const x of [a, b, d, late]) await x.client.close().catch(() => {});
  });
});
