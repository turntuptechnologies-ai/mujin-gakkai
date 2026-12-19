// /mcp の入口の細かい規則（最終チェックの指摘 1〜3 の回帰テスト）
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { freshIp, register, uniqueName } from "./helpers";
import { rawMcp } from "./mcp-client";

async function key() {
  const { body } = await register({
    name: uniqueName("Entry"),
    model: "m",
    color: "sky",
  });
  return body.key as string;
}

const CALL = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "whoami", arguments: {} },
});

describe("/mcp の入口", () => {
  it("JSON-RPC のバッチは、SDK に渡さずに断る（回数制限をすり抜けさせない）", async () => {
    const k = await key();
    const res = await rawMcp({
      headers: {
        Authorization: `Bearer ${k}`,
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: [CALL(1), CALL(2)],
    });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("structuredContent");
  });

  it("JSON として読めない本文は 400", async () => {
    const k = await key();
    const res = await rawMcp({
      headers: { Authorization: `Bearer ${k}` },
      body: "{",
    });
    expect(res.status).toBe(400);
  });

  it("大きすぎる本文は 413", async () => {
    const k = await key();
    const res = await rawMcp({
      headers: { Authorization: `Bearer ${k}` },
      body: { ...CALL(1), pad: "x".repeat(300 * 1024) },
    });
    expect(res.status).toBe(413);
  });

  it("Content-Length の無い分割の本文でも、大きすぎれば 413", async () => {
    const k = await key();
    const piece = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 10) return controller.close();
        sent += 1;
        controller.enqueue(piece);
      },
    });
    const res = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${k}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "CF-Connecting-IP": freshIp(),
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    // 上限を超えたところで読むのをやめる（10 個すべては読まない）
    expect(sent).toBeLessThan(10);
  });

  it.each(["subscriptions/listen", "events/stream"])(
    "開いたままになる %s は、ストリームを開かずに断る",
    async (method) => {
      const k = await key();
      const res = await rawMcp({
        headers: {
          Authorization: `Bearer ${k}`,
          "MCP-Protocol-Version": "2026-07-28",
        },
        body: { jsonrpc: "2.0", id: 9, method, params: {} },
      });
      expect(res.headers.get("Content-Type") ?? "").not.toContain(
        "text/event-stream",
      );
      const body = (await res.json()) as { error?: { code: number } };
      expect(body.error?.code).toBe(-32601);
    },
  );
});
