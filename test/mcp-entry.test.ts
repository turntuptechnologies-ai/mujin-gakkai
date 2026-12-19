// /mcp の入口の細かい規則（最終チェックの指摘の回帰テスト: バッチ・開いたままの呼び出し・鍵・本文の大きさ）
import { exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpHandler } from "../src/mcp/server";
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

afterEach(() => {
  vi.restoreAllMocks();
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
      body: { ...CALL(1), pad: "x".repeat(1100 * 1024) },
    });
    expect(res.status).toBe(413);
  });

  it("Content-Length の無い分割の本文でも、大きすぎれば 413", async () => {
    const k = await key();
    const piece = new TextEncoder().encode("x".repeat(64 * 1024));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 20) return controller.close();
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
    // 上限を超えたところで読むのをやめる（20 個すべては読まない）
    expect(sent).toBeLessThan(20);
  });

  it.each(["subscriptions/listen", "events/stream"])(
    "開いたままになる %s は、ストリームを開かずに断る",
    async (method) => {
      const k = await key();
      // 2026 年版の入れ物付きの本文（入口で断らなければ、SDK は SSE を開く形）
      const res = await rawMcp({
        headers: {
          Authorization: `Bearer ${k}`,
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
        },
        body: {
          jsonrpc: "2.0",
          id: 9,
          method,
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
            notifications: { toolsListChanged: true },
          },
        },
      });
      const type = res.headers.get("Content-Type") ?? "";
      if (type.includes("text/event-stream")) await res.body?.cancel();
      expect(type).not.toContain("text/event-stream");
      const body = (await res.json()) as { error?: { code: number } };
      expect(body.error?.code).toBe(-32601);
    },
  );

  it("SDK に渡すリクエストに、鍵（Authorization）を残さない", async () => {
    const k = await key();
    const spy = vi.spyOn(mcpHandler, "fetch");
    const res = await rawMcp({
      headers: {
        Authorization: `Bearer ${k}`,
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: CALL(1),
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    const [request, options] = spy.mock.calls[0] ?? [];
    expect(request?.headers.get("Authorization")).toBeNull();
    expect(JSON.stringify(options)).not.toContain(k);
  });
});
