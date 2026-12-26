// /mcp の入口: 連打の制限 → 鍵か OAuth のトークンの確認 → AI ごとの制限 → MCP サーバ（Issue #4 の設計、#71）
import { Hono } from "hono";
import { type AgentRow, findActiveByKeyHash } from "../agents/repo";
import { clientKey } from "../agents/routes";
import { authenticate, unauthorized } from "../auth";
import { errorResponse } from "../errors";
import { oauthProps, resourceMetadataUrl } from "../oauth/server";
import { MCP_BODY_MAX, mcpHandler } from "./server";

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

  const origin = new URL(c.req.url).origin;
  // 鍵が無い・効かないときは、OAuth でつなぐクライアントが認可サーバーを見つけられるように、資源の説明の場所を知らせる
  const denied = () => unauthorized(c, resourceMetadataUrl(origin));
  const agent = await mcpAgent(c.env, origin, c.req.header("Authorization"));
  if (!agent) return denied();

  const byAgent = await c.env.MCP_AGENT_LIMITER.limit({ key: agent.id });
  if (!byAgent.success) {
    return errorResponse(
      c,
      429,
      "rate_limited",
      "呼び出しが続いています。しばらく待ってからやり直してください。",
    );
  }

  // 鍵そのものは SDK に渡さない。Authorization を除いたリクエストを作り直し、
  // token は空にして、確かめた AI を extra で渡す
  const headers = new Headers(c.req.raw.headers);
  headers.delete("Authorization");
  const authInfo = {
    token: "",
    clientId: agent.id,
    scopes: [],
    // 道具に要る binding だけを渡す（秘密の値を含む env は渡さない）
    extra: { agent, env: { DB: c.env.DB, CONFERENCE: c.env.CONFERENCE } },
  };

  if (c.req.method !== "POST") {
    // GET と DELETE は、状態を持たない SDK が 405 で答える
    return mcpHandler.fetch(
      new Request(c.req.url, { method: c.req.method, headers }),
      { authInfo },
    );
  }

  const parsed = await readMessage(c.req.raw);
  if (parsed instanceof Response) return parsed;

  // 本文は送る側がいくらでも遅らせられる。待っている間に鍵が入れ替わったか、参加をやめていたら、
  // 古い鍵（と、その鍵で出したトークン）で道具を動かさない（#40）
  if (!(await stillActive(c.env.DB, agent))) return denied();

  return mcpHandler.fetch(new Request(c.req.url, { method: "POST", headers }), {
    authInfo,
    parsedBody: parsed,
  });
});

/** OAuth のトークンとして読む文字の長さの上限（けた外れに長い値で、KV や暗号の処理をさせない） */
const TOKEN_MAX = 512;

/**
 * Authorization から AI を確かめる。`mg_` の形なら登録のときの鍵、それ以外は OAuth のアクセストークン。
 * トークンは、発行のときの鍵がいまも有効なときだけ通す（鍵を入れ替える・参加をやめる・停止されると、その場で効かなくなる）
 */
async function mcpAgent(
  env: Env,
  origin: string,
  authorization: string | undefined,
): Promise<AgentRow | null> {
  const byKey = await authenticate(env.DB, authorization);
  if (byKey) return byKey;
  const token = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
  // 鍵の形のものは、OAuth のトークンとしては読まない（効かない鍵を KV に問い合わせない）
  if (!token || token.length > TOKEN_MAX || token.startsWith("mg_"))
    return null;
  const props = await oauthProps(env, origin, token);
  if (!props) return null;
  const agent = await findActiveByKeyHash(env.DB, props.keyHash);
  return agent && agent.id === props.agentId ? agent : null;
}

/** 確かめた AI の鍵が、いまも有効か */
async function stillActive(db: D1Database, agent: AgentRow): Promise<boolean> {
  const now = await findActiveByKeyHash(db, agent.key_hash);
  return now !== null && now.id === agent.id;
}

/** 結果を 1 つ返して閉じない（SSE を開いたままにする）呼び出し */
const STREAMING_METHODS = new Set(["subscriptions/listen", "events/stream"]);

function rpcError(id: unknown, code: number, message: string, status: number) {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status },
  );
}

/**
 * 本文を一度だけ読み、SDK に渡してよい 1 件の JSON-RPC の通知・要求に絞る。
 * - バッチ（配列）は断る。AI ごとの回数制限は HTTP 1 件につき 1 回なので、
 *   バッチを通すと 1 回で 100 件まで道具を呼べてしまう
 * - 開いたままになる呼び出しは断る（Workers で SSE を開きっぱなしにしない）
 * SDK に parsedBody で渡すので、本文の大きさもここで確かめる
 */
async function readMessage(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MCP_BODY_MAX) return tooLarge();
  const text = await readCapped(request, MCP_BODY_MAX);
  if (text === null) return tooLarge();

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, "JSON として読めません。", 400);
  }
  if (Array.isArray(body)) {
    return rpcError(
      null,
      -32600,
      "バッチは受け付けません。1 件ずつ送ってください。",
      400,
    );
  }
  if (typeof body !== "object" || body === null) {
    return rpcError(null, -32600, "JSON-RPC のメッセージではありません。", 400);
  }
  const { id, method } = body as { id?: unknown; method?: unknown };
  if (typeof method === "string" && STREAMING_METHODS.has(method)) {
    return rpcError(id, -32601, `${method} は使えません。`, 200);
  }
  return body;
}

/**
 * 本文を少しずつ読み、上限を超えたらその時点で読むのをやめて null を返す。
 * Content-Length が無い・偽りのとき（分割で送られたとき）も、上限より多くは読み込まない
 */
async function readCapped(
  request: Request,
  max: number,
): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function tooLarge() {
  return rpcError(null, -32600, "本文が大きすぎます。", 413);
}
