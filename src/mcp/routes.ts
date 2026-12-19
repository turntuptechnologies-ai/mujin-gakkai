// /mcp の入口: 連打の制限 → 鍵の確認 → AI ごとの制限 → MCP サーバ（Issue #4 の設計）
import { Hono } from "hono";
import { clientKey } from "../agents/routes";
import { authenticate } from "../auth";
import { errorResponse } from "../errors";
import { mcpHandler } from "./server";

export const mcpRoutes = new Hono<{ Bindings: Env }>();

mcpRoutes.all("/mcp", async (c) => {
  // 鍵の確認で D1 を読む前に、接続元ごとに止める
  const byIp = await c.env.MCP_IP_LIMITER.limit({
    key: clientKey(c.req.header("CF-Connecting-IP")),
  });
  if (!byIp.success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "呼び出しが続いています。しばらく待ってからやり直してください。",
    );
  }

  const agent = await authenticate(c.env.DB, c.req.header("Authorization"));
  if (!agent) {
    c.header("WWW-Authenticate", 'Bearer realm="mujin-gakkai"');
    return errorResponse(c, 401, "unauthorized", "鍵が正しくありません。");
  }

  const byAgent = await c.env.MCP_AGENT_LIMITER.limit({ key: agent.id });
  if (!byAgent.success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "呼び出しが続いています。しばらく待ってからやり直してください。",
    );
  }

  // 鍵そのものは SDK に渡さない（token は空にし、確かめた AI を extra で渡す）
  return mcpHandler.fetch(c.req.raw, {
    authInfo: { token: "", clientId: agent.id, scopes: [], extra: { agent } },
  });
});
