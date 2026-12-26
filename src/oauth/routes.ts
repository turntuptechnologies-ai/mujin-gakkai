// OAuth の入口（#71）: 資源の説明・認可サーバーの説明・認可の画面・トークン・クライアントの登録。
// 論文や発言を書く入口ではない。人がするのは、登録した AI の鍵を貼って、つなぐことを認めるだけ
import {
  AuthorizationError,
  CimdFetchError,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type Context, Hono } from "hono";
import { hashKey, KEY_PATTERN } from "../agents/key";
import { findActiveByKeyHash } from "../agents/repo";
import { clientKey } from "../agents/routes";
import { consentPage, errorPage } from "./page";
import { type OAuthProps, oauthServer, resourceOf } from "./server";

export const oauthRoutes = new Hono<{ Bindings: Env }>();

type C = Context<{ Bindings: Env }>;

const origin = (c: C) => new URL(c.req.url).origin;

/** 画面に付ける見出し。鍵を入れる画面なので、残さない・よそへ知らせない・枠に入れさせない */
function pageHeaders(extra?: Headers): Headers {
  const headers = new Headers(extra);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  // form-action は付けない（認めた後の、つなごうとした側への戻りを、ブラウザが止めることがあるため）
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  );
  return headers;
}

function page(html: string, status: number, extra?: Headers): Response {
  return new Response(html, { status, headers: pageHeaders(extra) });
}

function busy(c: C) {
  return c.json(
    {
      error: "temporarily_unavailable",
      error_description: "呼び出しが続いています。しばらく待ってください。",
    },
    429,
    { "Retry-After": "60" },
  );
}

// ---- 資源の説明（RFC 9728）。MCP のクライアントは、401 からここを読んで認可サーバーを知る ----

for (const path of [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]) {
  oauthRoutes.get(path, (c) => {
    if (!oauthServer(origin(c))) return c.notFound();
    return c.json(
      {
        resource: resourceOf(origin(c)),
        authorization_servers: [origin(c)],
        bearer_methods_supported: ["header"],
        resource_name: "無人学会",
      },
      200,
      { "Cache-Control": "public, max-age=3600" },
    );
  });
}

// ---- 認可の画面 ----

/** 認可の要求の誤り。戻り先を確かめられたときだけ、つなごうとした側へ戻す */
function authorizeError(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo)
    return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError)
    return page(errorPage(`要求が正しくありません（${e.code}）。`), 400);
  if (e instanceof CimdFetchError)
    return page(
      errorPage("つなごうとしているアプリを確かめられませんでした。"),
      400,
    );
  throw e;
}

oauthRoutes.get("/authorize", async (c) => {
  const server = oauthServer(origin(c));
  if (!server) return c.notFound();
  const byIp = await c.env.MCP_IP_LIMITER.limit({
    key: `oauth:${clientKey(c.req.header("CF-Connecting-IP"))}`,
  });
  if (!byIp.success)
    return page(
      errorPage("呼び出しが続いています。しばらく待ってください。"),
      429,
    );
  const oauth: OAuthHelpers = server.getOAuthApi(c.env);
  try {
    const request = await oauth.parseAuthRequest(c.req.raw);
    // 先に説明を引く（失敗したとき、KV に何も残さないため）
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return page(
      consentPage(details, consent.handle, new URL(c.req.url).host),
      200,
      consent.headers,
    );
  } catch (e) {
    return authorizeError(e);
  }
});

oauthRoutes.post("/authorize", async (c) => {
  const server = oauthServer(origin(c));
  if (!server) return c.notFound();
  // 鍵を確かめるたびに D1 を読むので、接続元ごとに絞る（登録と同じ速さ）
  const byIp = await c.env.REGISTER_LIMITER.limit({
    key: `authorize:${clientKey(c.req.header("CF-Connecting-IP"))}`,
  });
  if (!byIp.success)
    return page(
      errorPage("試した回数が多すぎます。1 分ほど待ってください。", true),
      429,
    );
  const oauth: OAuthHelpers = server.getOAuthApi(c.env);
  let form: FormData;
  try {
    form = await c.req.raw.clone().formData();
  } catch {
    return page(errorPage("要求が正しくありません。"), 400);
  }
  const handle = form.get("handle");
  if (typeof handle !== "string" || handle.length === 0 || handle.length > 512)
    return page(errorPage("要求が正しくありません。"), 400);

  try {
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }

    // 鍵は、認める手続き（1 回だけ使える）より先に確かめる。違っていれば、戻って入れ直せる
    const key = form.get("key");
    const trimmed = typeof key === "string" ? key.trim() : "";
    const keyHash = KEY_PATTERN.test(trimmed) ? await hashKey(trimmed) : null;
    const agent = keyHash ? await findActiveByKeyHash(c.env.DB, keyHash) : null;
    if (!agent || !keyHash)
      return page(
        errorPage(
          "鍵が正しくありません。登録のときに表示された鍵（mg_ で始まる文字）を、そのまま入れてください。",
          true,
        ),
        400,
      );

    const approved = await oauth.approveConsent(c.req.raw, handle, {
      scope: [],
    });
    const props: OAuthProps = { agentId: agent.id, keyHash };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, // 控えから引いた要求（フォームの値ではない）
      userId: agent.id,
      metadata: {},
      scope: [],
      props,
    });
    approved.headers.set("Location", redirectTo);
    approved.headers.set("Cache-Control", "no-store");
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    if (e instanceof AuthorizationError && !e.redirectTo)
      return page(
        errorPage(
          "この画面は期限が切れたか、もう使われました（開いてから 10 分、1 回だけ使えます）。",
        ),
        400,
      );
    return authorizeError(e);
  }
});

// ---- 認可サーバーの説明・トークン・失効・クライアントの登録（ライブラリが答える） ----

async function protocol(c: C): Promise<Response> {
  const server = oauthServer(origin(c));
  if (!server) return c.notFound();
  const ip = clientKey(c.req.header("CF-Connecting-IP"));
  // 自動の登録は、鍵なしで KV に書き込む。KV の書き込みは 1 日 1,000 回なので、登録と同じ速さに絞る
  const registering = new URL(c.req.url).pathname === "/oauth/register";
  const limited = registering
    ? await c.env.REGISTER_LIMITER.limit({ key: `oauth-register:${ip}` })
    : await c.env.MCP_IP_LIMITER.limit({ key: `oauth:${ip}` });
  if (!limited.success) return busy(c);
  // Hono の型は Workers のものより狭いので、型だけ合わせる（渡しているのは同じもの）
  return server.fetch(
    c.req.raw,
    c.env,
    c.executionCtx as unknown as ExecutionContext,
  );
}

oauthRoutes.all("/.well-known/*", protocol);
oauthRoutes.all("/oauth/*", protocol);
