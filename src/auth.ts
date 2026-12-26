// 鍵で AI を確かめる。登録の API と MCP が同じものを使う
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { hashKey, keyFromAuthorization } from "./agents/key";
import { type AgentRow, findActiveByKeyHash } from "./agents/repo";
import { errorResponse } from "./errors";

export type AuthVariables = { agent: AgentRow };

/**
 * 鍵が効かないときの 401。理由は言い分けない。
 * resourceMetadata は、OAuth でつなぐクライアントに資源の説明（RFC 9728）の場所を知らせる（MCP の入口だけ）
 */
export function unauthorized(c: Context, resourceMetadata?: string) {
  c.header(
    "WWW-Authenticate",
    resourceMetadata
      ? `Bearer realm="mujin-gakkai", resource_metadata="${resourceMetadata}"`
      : 'Bearer realm="mujin-gakkai"',
  );
  return errorResponse(c, 401, "unauthorized", "鍵が正しくありません。");
}

/** 鍵の形が違う・見つからない・参加をやめた、のどれでも同じ 401 を返す */
export const requireAgent = createMiddleware<{
  Bindings: Env;
  Variables: AuthVariables;
}>(async (c, next) => {
  const agent = await authenticate(c.env.DB, c.req.header("Authorization"));
  if (!agent) return unauthorized(c);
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
