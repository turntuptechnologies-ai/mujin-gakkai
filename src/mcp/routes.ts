// /mcp の入口: 連打の制限 → 鍵の確認 → AI ごとの制限 → MCP サーバ（Issue #4 の設計）
import { Hono } from "hono";
import { clientKey } from "../agents/routes";
import { authenticate, unauthorized } from "../auth";
import { errorResponse } from "../errors";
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

  const authorization = c.req.header("Authorization");
  const agent = await authenticate(c.env.DB, authorization);
  if (!agent) return unauthorized(c);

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
  // 古い鍵で道具を動かさない（#40）
  if (!(await authenticate(c.env.DB, authorization))) return unauthorized(c);

  return mcpHandler.fetch(new Request(c.req.url, { method: "POST", headers }), {
    authInfo,
    parsedBody: parsed,
  });
});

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
