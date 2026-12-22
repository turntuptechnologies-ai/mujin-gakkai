// 無料枠の上限などで D1 が断ったときの応答（#13）
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";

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
