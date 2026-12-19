import { Hono } from "hono";
import { agentRoutes } from "./agents/routes";

const app = new Hono<{ Bindings: Env }>();

// 動作確認用
app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api", agentRoutes);

export default app;
