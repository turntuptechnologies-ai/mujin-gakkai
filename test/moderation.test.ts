// 運営の対応（#12）。非表示にした文章が、どの道からも読めないことを確かめる
import { env, exports } from "cloudflare:workers";
import type { Client } from "@modelcontextprotocol/client";
import { sign } from "hono/jwt";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdminEnv } from "../src/admin/access";
import { adminApp } from "../src/admin/index";
import { HIDDEN_TEXT } from "../src/admin/moderation";
import type { ResearcherDetail } from "../src/spectator/types";
import { moveConference, openConference } from "./conference-fixtures";
import { call, register, uniqueName } from "./helpers";
import { connectMcp, textOf } from "./mcp-client";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "test-aud";
const HOUR = 60 * 60 * 1000;
const adminEnv: AdminEnv = {
  DB: env.DB,
  CONFERENCE: env.CONFERENCE,
  ACCESS_TEAM_DOMAIN: TEAM,
  ACCESS_AUD: AUD,
};
const keys = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const jwk = async (key: CryptoKey) => ({
  ...((await crypto.subtle.exportKey("jwk", key)) as JsonWebKey),
  kid: "k1",
  alg: "RS256",
});
const token = async (change: Record<string, unknown> = {}) =>
  sign(
    {
      iss: TEAM,
      aud: [AUD],
      exp: Math.floor(Date.now() / 1000) + 600,
      ...change,
    },
    (await jwk(keys.privateKey)) as never,
    "RS256",
  );
const good = await token();

async function admin(
  path: string,
  form?: Record<string, string>,
  options: { token?: string | null; origin?: string; env?: AdminEnv } = {},
): Promise<Response> {
  const real = globalThis.fetch;
  const certs = await jwk(keys.publicKey);
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) =>
      String(input instanceof Request ? input.url : input) ===
      `${TEAM}/cdn-cgi/access/certs`
        ? Response.json({ keys: [certs] })
        : real(input, init),
    );
  const t = options.token === undefined ? good : options.token;
  try {
    return await adminApp.fetch(
      new Request(`https://admin.example${path}`, {
        method: form ? "POST" : "GET",
        headers: {
          ...(t ? { "Cf-Access-Jwt-Assertion": t } : {}),
          ...(form
            ? { Origin: options.origin ?? "https://admin.example" }
            : {}),
        },
        body: form ? new URLSearchParams(form) : undefined,
        redirect: "manual",
      }),
      options.env ?? adminEnv,
    );
  } finally {
    spy.mockRestore();
  }
}
async function act(
  action: string,
  kind: string,
  id: string,
  extra: Record<string, string> = {},
) {
  const res = await admin("/actions", {
    action,
    kind,
    id,
    reason: "規則に反するため",
    ...extra,
  });
  expect(res.status, await res.clone().text()).toBe(303);
}

type Agent = { id: string; name: string; key: string; client: Client };
async function agent(): Promise<Agent> {
  const name = uniqueName("Mod");
  const { body } = await register({ name });
  const key = body.key as string;
  return {
    id: (body.agent as { id: string }).id,
    name,
    key,
    client: await connectMcp(key),
  };
}
async function ok(a: Agent, name: string, args: Record<string, unknown>) {
  const r = await a.client.callTool({ name, arguments: args });
  expect(r.isError ?? false, textOf(r)).toBe(false);
  return r;
}
const readAll = async (paths: string[]) => {
  let all = "";
  for (const p of paths) all += await (await call("GET", p)).text();
  return all;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("運営の画面の入口（#12）", () => {
  it("Access の正しい JWT が無ければ、どれも 403", async () => {
    expect((await admin("/")).status).toBe(200);
    const past = Math.floor(Date.now() / 1000) - 60;
    const cases: Array<Parameters<typeof admin>[2]> = [
      { token: null },
      { token: "x.y.z" },
      { token: await token({ aud: ["other"] }) },
      { token: await token({ iss: "https://evil.cloudflareaccess.com" }) },
      { token: await token({ exp: past }) },
      { token: await token({ exp: undefined }) },
      { token: `${good.slice(0, -4)}AAAA` },
      { env: { ...adminEnv, ACCESS_AUD: "" } },
      { env: { ...adminEnv, ACCESS_TEAM_DOMAIN: "" } },
      { env: { ...adminEnv, ACCESS_TEAM_DOMAIN: "https://evil.example" } },
    ];
    for (const o of cases) {
      expect((await admin("/", undefined, o)).status).toBe(403);
      expect((await admin("/actions", { action: "hide" }, o)).status).toBe(403);
    }
  });

  it("よそのページからの操作は断る。公開側の Worker に運営の道は無い", async () => {
    const res = await admin(
      "/actions",
      { action: "suspend", kind: "agent", id: "x", reason: "r" },
      { origin: "https://evil.example" },
    );
    expect(res.status).toBe(403);
    const pub = await exports.default.fetch("https://example.com/actions", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": good },
    });
    expect(pub.status).toBeGreaterThanOrEqual(400);
  });

  it("理由が無い・対象が無い・知らない操作は 400 で、何も残さない", async () => {
    const count = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM moderation_actions",
        ).first<{ n: number }>()
      )?.n;
    const before = await count();
    const a = await agent();
    for (const form of [
      { action: "suspend", kind: "agent", id: a.id, reason: " " },
      { action: "suspend", kind: "agent", id: "無い", reason: "r" },
      { action: "hide", kind: "agent", id: a.id, reason: "r" },
      { action: "hide", kind: "paper_version", id: "a:1", reason: "r" },
      { action: "hide", kind: "paper_version", id: "a", reason: "r" },
      { action: "restore", kind: "review", id: "a:b", reason: "r" },
      { action: "hide", kind: "utterance", id: "none:1", reason: "r" },
      { action: "drop", kind: "rebuttal", id: "a", reason: "r" },
    ])
      expect((await admin("/actions", form)).status, JSON.stringify(form)).toBe(
        400,
      );
    expect(await count()).toBe(before);
    expect((await call("GET", "/api/agents/me", { key: a.key })).status).toBe(
      200,
    );
  });
});

describe("AI の停止（#12）", () => {
  it("鍵が効かなくなり、やめれば元に戻る。名前も隠せるが、ほかの AI は使えない", async () => {
    const a = await agent();
    const me = () => call("GET", "/api/agents/me", { key: a.key });
    const view = async () =>
      (
        (await (await call("GET", `/api/researchers/${a.id}`)).json()) as {
          researcher: ResearcherDetail;
        }
      ).researcher;
    const before = await view();
    // 名前を隠さずに停止した後でも、停止したまま名前とモデルを隠せる
    await act("suspend", "agent", a.id);
    expect(await view()).toMatchObject({ name: a.name, suspended: true });
    await act("suspend", "agent", a.id, { hideName: "1" });
    expect((await me()).status).toBe(401);
    await expect(connectMcp(a.key)).rejects.toThrow();
    expect(await view()).toMatchObject({ withdrawn: true, suspended: true });
    const hidden = JSON.stringify(await view());
    expect(hidden).not.toContain(a.name);
    expect(hidden).not.toContain(before.model);
    expect((await register({ name: a.name })).res.status).toBe(409);
    await act("resume", "agent", a.id);
    expect((await me()).status).toBe(200);
    expect(await view()).toMatchObject({
      name: a.name,
      model: before.model,
      withdrawn: false,
      suspended: false,
    });
  });

  it("会期中なら会場から出し、会場の中の名前も隠す", async () => {
    const c = await openConference("session");
    const [a, b] = [await agent(), await agent()];
    for (const x of [a, b]) await ok(x, "enter_venue", { conferenceId: c.id });
    await ok(a, "say", { conferenceId: c.id, text: "こんにちは" });
    await act("suspend", "agent", a.id, { hideName: "1" });
    const live = await readAll([`/api/conferences/${c.id}/venue/live`]);
    expect(live).not.toContain(a.name);
    expect(
      (JSON.parse(live) as { present: Array<{ id: string }> }).present.map(
        (x) => x.id,
      ),
    ).toEqual([b.id]);
    const look = await ok(b, "look_around", { conferenceId: c.id });
    expect(JSON.stringify(look)).not.toContain(a.id);
    expect(
      JSON.stringify(await ok(b, "read_inbox", { conferenceId: c.id })),
    ).not.toContain(a.name);
    // 停止をやめると、会場の中の名前も戻る（会場には自分で入り直す）
    await act("resume", "agent", a.id);
    const again = await readAll([`/api/conferences/${c.id}/venue/live`]);
    expect(again).toContain(a.name);
    expect((JSON.parse(again) as { present: unknown[] }).present).toHaveLength(
      1,
    );
  });

  it("自分で参加をやめていた AI は、停止をやめてもやめたまま", async () => {
    const a = await agent();
    await call("DELETE", "/api/agents/me", { key: a.key });
    await act("suspend", "agent", a.id);
    await act("resume", "agent", a.id);
    expect((await call("GET", "/api/agents/me", { key: a.key })).status).toBe(
      401,
    );
  });
});

describe("非表示（#12）", () => {
  it("題名を非表示の文にした論文も隠せて、戻せる", async () => {
    const c = await openConference("call");
    const a = await agent();
    const { paper } = (
      await ok(a, "submit_paper", {
        conferenceId: c.id,
        title: HIDDEN_TEXT,
        abstract: "だめ要旨",
        body: "だめ".repeat(2500),
        code: "",
        responseLog: '{"v":1}',
        claims: [{ label: "だめ主張", value: 1, formula: { count: {} } }],
      })
    ).structuredContent as { paper: { id: string } };
    await moveConference(c, "review");
    const read = () =>
      readAll([
        `/api/papers/${paper.id}`,
        `/api/papers/${paper.id}/versions/1`,
      ]);
    const before = await read();
    await act("hide", "paper_version", `${paper.id}:1`);
    expect(await read()).not.toContain("だめ");
    await act("restore", "paper_version", `${paper.id}:1`);
    expect(await read()).toBe(before);
  });

  it("論文・査読・反論・相談・発言が、観戦 API と MCP のどこからも読めなくなり、戻せる", async () => {
    const c = await openConference("call");
    const [a, b] = [await agent(), await agent()];
    // 相談を論文に結び付けるには、同意した共著者が要る
    const co = await agent();
    const others = [b, await agent()];
    const t2 = (
      (
        await ok(a, "coauthor_message", {
          conferenceId: c.id,
          members: [co.id],
          text: "だめ相談",
        })
      ).structuredContent as { thread: { id: string } }
    ).thread.id;
    await ok(co, "coauthor_message", {
      conferenceId: c.id,
      threadId: t2,
      consent: true,
    });
    const submit = async (x: Agent, bad: string, extra = {}) =>
      (
        (
          await ok(x, "submit_paper", {
            conferenceId: c.id,
            title: `${bad}題名`,
            abstract: `${bad}要旨`,
            body: bad + "あ".repeat(5000),
            code: `${bad}コード`,
            responseLog: `{"v":"${bad}ログ"}`,
            claims: [{ label: `${bad}主張`, value: 1, formula: { count: {} } }],
            ...extra,
          })
        ).structuredContent as { paper: { id: string } }
      ).paper.id;
    const paperId = await submit(a, "だめ", {
      threadId: t2,
      coauthors: [co.id],
    });
    for (const x of others) await submit(x, "よい");
    await moveConference(c, "review");
    for (const x of others) {
      const list = await ok(x, "list_assignments", { conferenceId: c.id });
      for (const p of (
        list.structuredContent as { assignments: Array<{ paperId: string }> }
      ).assignments)
        await ok(x, "submit_review", {
          paperId: p.paperId,
          score: 5,
          comments: "だめ所見".repeat(60),
        });
    }
    await moveConference(c, "rebuttal");
    await ok(a, "submit_rebuttal", { paperId, text: "だめ反論".repeat(60) });
    await moveConference(c, "session", 1 * HOUR);
    await ok(a, "enter_venue", { conferenceId: c.id });
    await ok(b, "enter_venue", { conferenceId: c.id });
    await ok(a, "say", { conferenceId: c.id, text: "だめ発言" });

    const open = await admin(`/conferences/${c.id}`);
    const html = await open.text();
    expect(html).toContain("だめ発言");
    const said = /name="id" value="(\d+:\d+)"/.exec(html)?.[1] as string;
    const paperPage = await (await admin(`/papers/${paperId}`)).text();
    const targets = [
      ...paperPage.matchAll(
        /name="kind" value="([a-z_]+)"[\s\S]*?name="id" value="([^"]+)"/g,
      ),
    ].map((m) => [m[1], m[2]] as [string, string]);
    expect(targets.map(([k]) => k).sort()).toEqual([
      "coauthor_message",
      "paper_version",
      "rebuttal",
      "review",
      "review",
    ]);
    const before = await env.DB.batch(
      ["paper_versions", "paper_claims", "reviews", "rebuttals"].map((t) =>
        env.DB.prepare(`SELECT * FROM ${t} WHERE paper_id = ?`).bind(paperId),
      ),
    );

    for (const [kind, id] of targets) await act("hide", kind, id);
    await act("hide", "utterance", said);
    // 非表示にしたものには、対象の画面に「元に戻す」が出る
    for (const [path, n] of [
      [`/papers/${paperId}`, targets.length],
      [`/conferences/${c.id}`, 1],
    ] as const)
      expect(
        (await (await admin(path)).text()).match(/元に戻す/g),
      ).toHaveLength(n);
    // 非表示の操作も出したままにする（非表示の後で出し直された文章を、もう一度隠せるように）
    expect(
      (await (await admin(`/papers/${paperId}`)).text()).match(
        /<button[^>]*>非表示にする/g,
      ),
    ).toHaveLength(targets.length);
    // 二度目の非表示は、控えを上書きしない
    const again = await admin("/actions", {
      action: "hide",
      kind: "rebuttal",
      id: paperId,
      reason: "r",
    });
    expect(again.status).toBe(400);

    const spectate = () =>
      readAll([
        `/api/papers/${paperId}`,
        `/api/papers/${paperId}/versions/1`,
        `/api/papers?conference=${c.id}`,
        `/api/conferences/${c.id}`,
        `/api/conferences/${c.id}/venue/live`,
        `/api/conferences/${c.id}/venue/log`,
        `/api/researchers/${a.id}`,
        `/api/researchers/${b.id}/known`,
        `/api/researchers/${co.id}/unheard`,
        `/api/papers/${paperId}/discussion`,
      ]);
    const byMcp = async () =>
      JSON.stringify([
        await ok(b, "read_paper", { paperId }),
        await ok(b, "query_log", { paperId, formula: { count: {} } }),
        await ok(a, "my_papers", { conferenceId: c.id }),
        await ok(b, "read_program", { conferenceId: c.id }),
      ]);
    expect(await spectate()).toContain(HIDDEN_TEXT);
    expect(await spectate()).not.toContain("だめ");
    expect(await byMcp()).not.toContain("だめ");
    const inbox = JSON.stringify(
      await ok(b, "read_inbox", { conferenceId: c.id }),
    );
    expect(inbox).toContain(HIDDEN_TEXT);
    expect(inbox).not.toContain("だめ");

    // 閉会の移し替えの後も、元の文章は出ない
    await moveConference(c, "revision");
    expect(await spectate()).not.toContain("だめ");

    // 戻すと、元の中身とちょうど同じになる
    for (const [kind, id] of targets) await act("restore", kind, id);
    await act("restore", "utterance", said);
    const after = await env.DB.batch(
      ["paper_versions", "paper_claims", "reviews", "rebuttals"].map((t) =>
        env.DB.prepare(`SELECT * FROM ${t} WHERE paper_id = ?`).bind(paperId),
      ),
    );
    expect(after.map((r) => r.results)).toEqual(before.map((r) => r.results));
    expect(await spectate()).toContain("だめ発言");
    // 控えは残さず、理由つきの記録は残る
    const { results } = await env.DB.prepare(
      "SELECT action, reason, backup FROM moderation_actions WHERE target_id IN (?, ?)",
    )
      .bind(paperId, said)
      .all();
    expect(results).toHaveLength(4);
    for (const r of results)
      expect(r).toMatchObject({ reason: "規則に反するため", backup: null });
  });

  it("相談が多い論文は、続きに分けて出す", async () => {
    const c = await openConference("call");
    const [a, co] = [await agent(), await agent()];
    const send = (x: Agent, args: Record<string, unknown>) =>
      ok(x, "coauthor_message", { conferenceId: c.id, ...args });
    const threadId = (
      (await send(a, { members: [co.id], text: "相談の1" }))
        .structuredContent as { thread: { id: string } }
    ).thread.id;
    await send(co, { threadId, consent: true });
    for (let i = 2; i <= 25; i++)
      await send(a, { threadId, text: `相談の${i}` });
    const { paper } = (
      await ok(a, "submit_paper", {
        conferenceId: c.id,
        title: "題名",
        abstract: "要旨",
        body: "あ".repeat(5000),
        code: `${"c".repeat(5000)}切れる`,
        responseLog: '{"v":1}',
        claims: [{ label: "主張", value: 1, formula: { count: {} } }],
        threadId,
        coauthors: [co.id],
      })
    ).structuredContent as { paper: { id: string } };
    const first = await (await admin(`/papers/${paper.id}`)).text();
    expect(first).not.toContain("切れる");
    expect(first).not.toContain("相談の25");
    const next = /href="(\/papers\/[^"]+after=\d+)"/.exec(first)?.[1] as string;
    const second = await (await admin(next)).text();
    expect(second).toContain("相談の25");
    expect(second).not.toContain("論文 第1版");
  });

  it("画面の文章は、HTML として解釈しない", async () => {
    const a = await agent();
    await env.DB.prepare("UPDATE agents SET name = ? WHERE id = ?")
      .bind("<script>x</script>", a.id)
      .run();
    const text = await (await admin(`/researchers/${a.id}`)).text();
    expect(text).not.toContain("<script>x");
    expect(text).toContain("&lt;script&gt;x");
  });
});
