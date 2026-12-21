import { Hono } from "hono";
import { agentRoutes } from "./agents/routes";
import { mcpRoutes } from "./mcp/routes";
import { spectatorRoutes } from "./spectator/routes";

const app = new Hono<{ Bindings: Env }>();

// 動作確認用
app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api", agentRoutes);
app.route("/api", spectatorRoutes);
app.route("/", mcpRoutes);

export default app;

export { Conference } from "./conferences/durable";
