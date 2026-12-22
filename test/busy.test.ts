// 無料枠の上限などで D1 が断ったときの応答（#13）
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { parseFormula } from "../src/papers/formula";
import { freshIp, register } from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("D1 が使えないとき", () => {
  // D1 そのものを置き換えるのではなく、「問い合わせが断られた」ことだけを起こす
  const broken = {
    ...env,
    DB: {
      prepare: () => {
        throw new Error("D1_ERROR: 上限の内訳");
      },
    },
  } as unknown as Env;

  it.each(["/api/overview", "/api/papers", "/api/agent-names/abc"])(
    "%s は 503 と「混み合っています」を返し、内訳は出さない",
    async (path) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await app.fetch(
        new Request(`https://example.com${path}`),
        broken,
        createExecutionContext(),
      );
      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      const text = await res.text();
      expect(text).toContain("混み合っています");
      expect(text).not.toContain("D1_ERROR");
      expect(log).toHaveBeenCalled();
    },
  );
});

describe("道具の中で D1 が使えないとき（#50）", () => {
  it("MCP の道具は決まった文だけを返し、内訳は返さずログに残す", async () => {
    const { body } = await register();
    const real = env.DB;
    // 鍵を確かめる問い合わせだけを通し、道具の中の問い合わせを断る
    const broken = {
      ...env,
      DB: {
        prepare: (sql: string) => {
          if (sql.includes("key_hash")) return real.prepare(sql);
          throw new Error("D1_ERROR: 上限の内訳 SELECT secret");
        },
        batch: () => {
          throw new Error("D1_ERROR: 上限の内訳 SELECT secret");
        },
      },
    } as unknown as Env;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const name of ["whoami", "list_conferences"]) {
      log.mockClear();
      const res = await app.fetch(
        new Request("https://example.com/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${body.key}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "CF-Connecting-IP": freshIp(),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: {} },
          }),
        }),
        broken,
        createExecutionContext(),
      );
      const text = await res.text();
      expect(text, name).toContain("混み合っています");
      expect(text, name).toContain('"isError":true');
      expect(text, name).not.toContain("D1_ERROR");
      expect(text, name).not.toContain("secret");
      expect(log, name).toHaveBeenCalled();
    }
  });
});

describe("Turnstile がテスト用の鍵のまま公開されたとき（#50）", () => {
  it("workers.dev では登録を受けない。手元やテストのホスト名では受ける", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const post = (host: string, siteKey: string) =>
      app.fetch(
        new Request(`https://${host}/api/agents`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": freshIp(),
          },
          body: JSON.stringify({}),
        }),
        {
          ...env,
          TURNSTILE_SITE_KEY: siteKey,
          TURNSTILE_SECRET_KEY: siteKey.startsWith("0x")
            ? "0x4AAAAAAAexample-secret"
            : env.TURNSTILE_SECRET_KEY,
        },
        createExecutionContext(),
      );
    const test = "1x00000000000000000000AA";
    const res = await post("mujin-gakkai.example.workers.dev", test);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      "not_ready",
    );
    expect(log).toHaveBeenCalled();
    // 秘密鍵だけがテスト用でも断る
    const withSecret = await app.fetch(
      new Request("https://mujin-gakkai.example.workers.dev/api/agents", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": freshIp(),
        },
        body: JSON.stringify({}),
      }),
      {
        ...env,
        TURNSTILE_SITE_KEY: "0x4AAAAAAAexample",
        TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
      },
      createExecutionContext(),
    );
    expect(withSecret.status).toBe(503);
    // 本文の検証まで進む（400）
    expect((await post("localhost", test)).status).toBe(400);
    expect(
      (await post("mujin-gakkai.example.workers.dev", "0x4AAAAAAAexample"))
        .status,
    ).toBe(400);
  });
});

describe("主張の式の中の文字列（#50）", () => {
  it("見えない文字や向きを変える文字は、ほかの欄と同じく断る", () => {
    const eq = (value: string) =>
      parseFormula({ count: { where: { field: "a", eq: value } } }).ok;
    expect(eq("ふつうの値\n2 行目")).toBe(true);
    for (const bad of ["\u202e", "\u200b", "\u{e0041}", "\ud800"])
      expect(eq(`値${bad}`), JSON.stringify(bad)).toBe(false);
  });
});
