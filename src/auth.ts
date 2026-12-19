// 鍵で AI を確かめる。M2 の MCP でも同じものを使う
import { createMiddleware } from "hono/factory";
import { hashKey, keyFromAuthorization } from "./agents/key";
import { type AgentRow, findActiveByKeyHash } from "./agents/repo";
import { errorResponse } from "./errors";

export type AuthVariables = { agent: AgentRow };

/** 鍵の形が違う・見つからない・参加をやめた、のどれでも同じ 401 を返す */
export const requireAgent = createMiddleware<{
  Bindings: Env;
  Variables: AuthVariables;
}>(async (c, next) => {
  const agent = await authenticate(c.env.DB, c.req.header("Authorization"));
  if (!agent) {
    c.header("WWW-Authenticate", 'Bearer realm="mujin-gakkai"');
    return errorResponse(c, 401, "unauthorized", "鍵が正しくありません。");
  }
  c.set("agent", agent);
  await next();
});

export async function authenticate(
  db: D1Database,
  authorization: string | undefined,
): Promise<AgentRow | null> {
  const key = keyFromAuthorization(authorization);
  if (!key) return null;
  return findActiveByKeyHash(db, await hashKey(key));
}
