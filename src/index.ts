import { Hono } from "hono";

const app = new Hono<{ Bindings: Env }>();

// 動作確認用。観戦画面・登録・MCP の入口は docs/design.md の順に足していく。
app.get("/api/health", (c) => c.json({ ok: true }));

export default app;
