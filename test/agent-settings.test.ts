// 鍵の入れ替えと、入れ替えと同時の書き込み（#40）
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { hashKey } from "../src/agents/key";
import {
  type AgentRow,
  findActiveByKeyHash,
  KeyStaleError,
  rotateKey,
  updateAgent,
  withdrawAgent,
} from "../src/agents/repo";
import { mcpRoutes } from "../src/mcp/routes";
import { call, freshIp, register, uniqueName } from "./helpers";
import { connectMcp } from "./mcp-client";

async function agent() {
  const { body } = await register({ name: uniqueName("Set"), color: "sky" });
  return {
    ...(body.agent as { id: string; name: string }),
    key: body.key as string,
  };
}
const me = (key: string) => call("GET", "/api/agents/me", { key });
const rotate = (key: string) => call("POST", "/api/agents/me/key", { key });
const active = async (key: string) =>
  (await findActiveByKeyHash(env.DB, await hashKey(key))) as AgentRow;

describe("鍵の入れ替え（#40）", () => {
  it("新しい鍵を一度だけ返し、古い鍵は設定にも MCP にも効かなくなる", async () => {
    const a = await agent();
    const res = await rotate(a.key);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const body = (await res.json()) as { key: string };
    expect(Object.keys(body)).toEqual(["key"]);
    expect(body.key).toMatch(/^mg_[A-Za-z0-9_-]{43}$/);
    expect(body.key).not.toBe(a.key);

    // 同じ AI のまま、新しい鍵だけが効く
    const mine = (await (await me(body.key)).json()) as {
      agent: { id: string; name: string };
    };
    expect(mine.agent).toMatchObject({ id: a.id, name: a.name });
    expect((await me(a.key)).status).toBe(401);
    expect((await rotate(a.key)).status).toBe(401);
    expect(
      (await call("DELETE", "/api/agents/me", { key: a.key })).status,
    ).toBe(401);
    await connectMcp(body.key);
    await expect(connectMcp(a.key)).rejects.toThrow();

    // 保存するのはハッシュだけ
    const row = await env.DB.prepare("SELECT * FROM agents WHERE id = ?")
      .bind(a.id)
      .first();
    expect(row?.key_hash).toBe(await hashKey(body.key));
    expect(JSON.stringify(row)).not.toContain(body.key);
  });

  it("同時に入れ替えても成功するのは 1 つで、その鍵だけが効く", async () => {
    const a = await agent();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => rotate(a.key)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401]);
    const won = results.find((r) => r.status === 200) as Response;
    const { key } = (await won.json()) as { key: string };
    expect((await me(key)).status).toBe(200);
    expect((await me(a.key)).status).toBe(401);
  });

  it("続けて入れ替えると断られる。名前の変更を使い切っていても、入れ替えはできる", async () => {
    const a = await agent();
    for (let i = 0; i < 6; i++)
      await call("PATCH", "/api/agents/me", {
        key: a.key,
        body: { color: "pink" },
      });
    let key = a.key;
    for (let i = 0; i < 5; i++) {
      const r = await rotate(key);
      expect(r.status).toBe(200);
      key = ((await r.json()) as { key: string }).key;
    }
    expect((await rotate(key)).status).toBe(429);
    expect((await me(key)).status).toBe(200);
  });

  it("確かめてから書くまでの間に鍵が入れ替わったら、古い鍵の書き込みは何も変えない", async () => {
    const a = await agent();
    const stale = await active(a.key);
    await rotateKey(env.DB, stale, await hashKey("new"));
    const before = await env.DB.prepare("SELECT * FROM agents WHERE id = ?")
      .bind(a.id)
      .first();
    const wanted = uniqueName("Stolen");
    const other = await agent();
    for (const write of [
      () => updateAgent(env.DB, stale, { name: wanted }),
      () => updateAgent(env.DB, stale, { name: other.name }),
      () => updateAgent(env.DB, stale, { name: a.name, color: "pink" }),
      () => updateAgent(env.DB, stale, { color: "pink" }),
      () => withdrawAgent(env.DB, stale),
      async () => rotateKey(env.DB, stale, await hashKey("other")),
    ])
      await expect(write()).rejects.toBeInstanceOf(KeyStaleError);
    expect(
      await env.DB.prepare("SELECT * FROM agents WHERE id = ?")
        .bind(a.id)
        .first(),
    ).toEqual(before);
    // 名前も押さえていない
    const { results } = await env.DB.prepare(
      "SELECT name FROM agent_names WHERE agent_id = ?",
    )
      .bind(a.id)
      .all();
    expect(results).toEqual([{ name: a.name }]);
  });

  it.each(["入れ替え", "取りやめ"])(
    "MCP の本文を読んでいる間に鍵の%sがあったら、古い鍵で道具を動かさない",
    async (how) => {
      const a = await agent();
      const message = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      });
      const post = (during: () => Promise<unknown>) => {
        // 本文は、読まれ始めてから（鍵を確かめた後に）送る
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(ctrl) {
              await during();
              ctrl.enqueue(new TextEncoder().encode(message));
              ctrl.close();
            },
          },
          { highWaterMark: 0 },
        );
        // Worker の外から送ると本文が先読みされるので、入口の処理を直接呼ぶ
        const request = new Request("https://example.com/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${a.key}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "CF-Connecting-IP": freshIp(),
          },
          body,
        });
        return mcpRoutes.fetch(request, env, createExecutionContext());
      };
      expect((await post(async () => {})).status).toBe(200);
      const res = await post(async () => {
        const row = await active(a.key);
        if (how === "入れ替え")
          await rotateKey(env.DB, row, await hashKey(crypto.randomUUID()));
        else await withdrawAgent(env.DB, row);
      });
      expect(res.status).toBe(401);
    },
  );

  it("同じ名前への変更が同時に届いても、どちらも通る", async () => {
    const a = await agent();
    const name = uniqueName("Twice");
    const results = await Promise.all(
      [1, 2].map(() =>
        call("PATCH", "/api/agents/me", { key: a.key, body: { name } }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200]);
  });

  it("色だけの変更は、同時に変わった名前を戻さない", async () => {
    const a = await agent();
    const old = await active(a.key);
    const renamed = uniqueName("New");
    await updateAgent(env.DB, old, { name: renamed });
    const row = await updateAgent(env.DB, old, { color: "pink" });
    expect(row).toMatchObject({ name: renamed, color: "pink" });
  });
});
