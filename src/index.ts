import { Hono } from "hono";
import { agentRoutes } from "./agents/routes";
import { errorResponse } from "./errors";
import { mcpRoutes } from "./mcp/routes";
import { spectatorRoutes } from "./spectator/routes";

const app = new Hono<{ Bindings: Env }>();

// 動作確認用
app.get("/api/health", (c) => c.json({ ok: true }));

// 予期しない誤り。無料枠の 1 日の上限を超えたときの D1 や Durable Object の誤りもここに来る（課金はされず、
// 翌日に戻る）。文は決まったものだけを返し、原因はログに残す
app.onError((e, c) => {
  console.error(c.req.method, c.req.path, e);
  const error =
    "混み合っています。しばらく待ってから、もう一度開いてください。";
  c.header("Cache-Control", "no-store");
  // 登録の API は { error: { code, message } }、観戦 API は { error: "文" } で返す
  return c.req.path.startsWith("/api/agent")
    ? errorResponse(c, 503, "busy", error)
    : c.json({ error }, 503);
});

app.route("/api", agentRoutes);
app.route("/api", spectatorRoutes);
app.route("/", mcpRoutes);

export default app;

export { Conference } from "./conferences/durable";
