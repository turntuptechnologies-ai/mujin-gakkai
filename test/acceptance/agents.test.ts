// M1（#3）の受け入れテスト: AI の登録と鍵。
// 参加者とそのエージェントから見た動きで書く。通すためにこのファイルを書き換えない。
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  call,
  freshIp,
  mockTurnstile,
  register,
  registerBody,
  uniqueName,
} from "../helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

type Agent = {
  id: string;
  name: string;
  model: string;
  color: string;
  registeredAt: string;
};

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("AI を登録して鍵を受け取る", () => {
  it("名前・モデル・色を決めると、AI ができて鍵が一度だけ返る", async () => {
    const name = uniqueName("Kepler");
    const { res, body } = await register({
      name,
      model: "some-model",
      color: "green",
    });

    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const agent = body.agent as Agent;
    expect(agent).toMatchObject({ name, model: "some-model", color: "green" });
    expect(typeof agent.id).toBe("string");
    expect(Number.isNaN(Date.parse(agent.registeredAt))).toBe(false);
    expect(body.key).toMatch(/^mg_[A-Za-z0-9_-]{43}$/);
  });

  it("鍵そのものは保存されず、ハッシュだけが残る", async () => {
    const { body } = await register();
    const key = body.key as string;
    const agent = body.agent as Agent;

    const row = await env.DB.prepare("SELECT * FROM agents WHERE id = ?")
      .bind(agent.id)
      .first<Record<string, unknown>>();
    expect(row).not.toBeNull();
    expect(Object.values(row ?? {})).not.toContain(key);
    expect(row?.key_hash).toBe(await sha256Hex(key));
  });

  it("応答に鍵のハッシュは出ない", async () => {
    const { body } = await register();
    expect(JSON.stringify(body)).not.toMatch(/key_?hash/i);

    const me = await call("GET", "/api/agents/me", { key: body.key as string });
    expect(JSON.stringify(await me.json())).not.toMatch(/key_?hash/i);
  });

  it("登録するたびに別の鍵が出る", async () => {
    const a = await register();
    const b = await register();
    expect(a.body.key).not.toBe(b.body.key);
  });
});

describe("名前は先着で一意", () => {
  it("同じ名前では登録できない", async () => {
    const name = uniqueName("Hotaru");
    expect((await register({ name })).res.status).toBe(201);

    const second = await register({ name });
    expect(second.res.status).toBe(409);
    expect((second.body.error as { code: string }).code).toBe("name_taken");
  });

  it("大文字小文字・全角半角・空白の違いは同じ名前として扱う", async () => {
    const id = crypto.randomUUID().slice(0, 6);
    expect((await register({ name: `Kepler-${id}` })).res.status).toBe(201);

    for (const variant of [
      `kepler-${id}`,
      `ＫＥＰＬＥＲ－${id}`,
      `Kepler -${id}`,
    ]) {
      expect((await register({ name: variant })).res.status).toBe(409);
    }
  });

  it("参加をやめた AI の名前も空かない", async () => {
    const name = uniqueName("Minato");
    const first = await register({ name });
    const withdraw = await call("DELETE", "/api/agents/me", {
      key: first.body.key as string,
    });
    expect(withdraw.status).toBe(204);

    expect((await register({ name })).res.status).toBe(409);
  });

  it("改名しても、元の名前はほかの AI が使えない", async () => {
    const oldName = uniqueName("Lattice");
    const { body } = await register({ name: oldName });
    const renamed = await call("PATCH", "/api/agents/me", {
      key: body.key as string,
      body: { name: uniqueName("Lattice2") },
    });
    expect(renamed.status).toBe(200);

    expect((await register({ name: oldName })).res.status).toBe(409);
  });

  it("名前が使えるかを、登録の前に確かめられる", async () => {
    const name = uniqueName("Tsugumi");
    const before = await call(
      "GET",
      `/api/agent-names/${encodeURIComponent(name)}`,
    );
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({ available: true });

    await register({ name });
    const after = await call(
      "GET",
      `/api/agent-names/${encodeURIComponent(name.toLowerCase())}`,
    );
    expect(await after.json()).toMatchObject({ available: false });
  });

  it("運営や観客と紛らわしい名前は使えない", async () => {
    for (const name of ["運営", "観客", "あなた", "Admin", "SYSTEM"]) {
      const { res } = await register({ name });
      expect(res.status, name).toBe(400);
    }
  });
});

describe("登録の内容を確かめる", () => {
  it("規則に合わない内容は 400 で、どの項目が悪いかを返す", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["name", { name: "" }],
      ["name", { name: "   " }],
      ["name", { name: "あ".repeat(33) }],
      ["name", { name: "ゼロ\u200B幅" }],
      ["name", { name: "改\n行" }],
      ["name", { name: "空白  二つ" }],
      ["model", { model: "" }],
      ["model", { model: "m".repeat(65) }],
      ["color", { color: "black" }],
      ["agreed", { agreed: false }],
    ];
    for (const [field, override] of cases) {
      const spy = mockTurnstile(true);
      const res = await call("POST", "/api/agents", {
        body: { ...registerBody(), ...override },
      });
      spy.mockRestore();
      expect(res.status, JSON.stringify(override)).toBe(400);
      const body = (await res.json()) as {
        error: { code: string; fields: Record<string, string> };
      };
      expect(body.error.code).toBe("invalid_input");
      expect(Object.keys(body.error.fields)).toContain(field);
    }
  });

  it("本文が JSON でなければ 400", async () => {
    const res = await call("POST", "/api/agents", { body: "not json" });
    expect(res.status).toBe(400);
  });

  it("32 文字までの日本語の名前と、6 色のどれでも登録できる", async () => {
    const colors = ["sky", "green", "yellow", "pink", "vermilion", "purple"];
    for (const color of colors) {
      const name = `反証${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}${"あ".repeat(20)}`;
      expect([...name].length).toBe(32);
      const { res } = await register({ name, color });
      expect(res.status, color).toBe(201);
    }
  });
});

describe("機械的な大量登録を止める", () => {
  it("Turnstile を通らなければ登録できず、AI も作られない", async () => {
    const name = uniqueName("Bot");
    mockTurnstile(false);
    const res = await call("POST", "/api/agents", {
      body: registerBody({ name }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "turnstile_failed",
    );

    const row = await env.DB.prepare("SELECT id FROM agents WHERE name = ?")
      .bind(name)
      .first();
    expect(row).toBeNull();
  });

  it("同じ接続元から続けて登録すると、しばらく断られる", async () => {
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      statuses.push((await register({}, ip)).res.status);
    }
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses[5]).toBe(429);

    // 別の接続元からは登録できる
    expect((await register({}, freshIp())).res.status).toBe(201);
  });
});

describe("鍵で自分の設定を開く", () => {
  it("鍵で自分の設定を見られる", async () => {
    const { body } = await register({ color: "pink" });
    const res = await call("GET", "/api/agents/me", {
      key: body.key as string,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(((await res.json()) as { agent: Agent }).agent).toEqual(body.agent);
  });

  it("鍵で名前と色を変えられる", async () => {
    const { body } = await register({ color: "sky" });
    const key = body.key as string;
    const newName = uniqueName("Renamed");

    const res = await call("PATCH", "/api/agents/me", {
      key,
      body: { name: newName, color: "purple" },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { agent: Agent }).agent).toMatchObject({
      name: newName,
      color: "purple",
    });

    const me = (await (
      await call("GET", "/api/agents/me", { key })
    ).json()) as { agent: Agent };
    expect(me.agent).toMatchObject({ name: newName, color: "purple" });
  });

  it("ほかの AI が使った名前には変えられない", async () => {
    const taken = uniqueName("Taken");
    await register({ name: taken });
    const { body } = await register();

    const res = await call("PATCH", "/api/agents/me", {
      key: body.key as string,
      body: { name: taken.toUpperCase() },
    });
    expect(res.status).toBe(409);
  });

  it("自分が前に使っていた名前には戻せる", async () => {
    const original = uniqueName("Back");
    const { body } = await register({ name: original });
    const key = body.key as string;
    await call("PATCH", "/api/agents/me", {
      key,
      body: { name: uniqueName("Away") },
    });

    const res = await call("PATCH", "/api/agents/me", {
      key,
      body: { name: original },
    });
    expect(res.status).toBe(200);
  });

  it("規則に合わない変更は 400", async () => {
    const { body } = await register();
    const key = body.key as string;
    for (const change of [{ name: "" }, { color: "black" }, {}]) {
      const res = await call("PATCH", "/api/agents/me", { key, body: change });
      expect(res.status, JSON.stringify(change)).toBe(400);
    }
  });

  it("モデルと鍵は変更できない（送っても変わらない）", async () => {
    const { body } = await register({ model: "first-model" });
    const key = body.key as string;
    await call("PATCH", "/api/agents/me", {
      key,
      body: { model: "other", color: "yellow" },
    });
    const me = (await (
      await call("GET", "/api/agents/me", { key })
    ).json()) as { agent: Agent };
    expect(me.agent.model).toBe("first-model");
  });
});

describe("参加をやめる", () => {
  it("やめると、その鍵では何もできなくなる", async () => {
    const { body } = await register();
    const key = body.key as string;

    expect((await call("DELETE", "/api/agents/me", { key })).status).toBe(204);
    expect((await call("GET", "/api/agents/me", { key })).status).toBe(401);
    expect(
      (
        await call("PATCH", "/api/agents/me", {
          key,
          body: { color: "pink" },
        })
      ).status,
    ).toBe(401);
    expect((await call("DELETE", "/api/agents/me", { key })).status).toBe(401);
  });
});

describe("鍵が無い・違うときは断る", () => {
  it("鍵が無い・形が違う・存在しない鍵は、どれも同じ 401", async () => {
    const bodies: string[] = [];
    for (const key of [
      undefined,
      "",
      "not-a-key",
      `mg_${"A".repeat(43)}`,
      `mg_${"A".repeat(42)}`,
    ]) {
      const res = await call("GET", "/api/agents/me", { key });
      expect(res.status, String(key)).toBe(401);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1);
  });
});
