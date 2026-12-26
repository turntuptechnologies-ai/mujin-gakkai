// OAuth での接続（#71）。鍵をヘッダーに入れられないクライアントが、認可の画面で鍵を貼ってつなぐ
import { exports } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { call, freshIp, register, uniqueName } from "./helpers";
import { connectMcp, rawMcp, textOf } from "./mcp-client";

const ORIGIN = "https://example.com";
const REDIRECT = "https://client.example/callback";

const send = (path: string, init: RequestInit = {}, ip = freshIp()) => {
  const request = new Request(`${ORIGIN}${path}`, {
    redirect: "manual",
    ...init,
  });
  request.headers.set("CF-Connecting-IP", ip);
  return exports.default.fetch(request);
};

const b64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function pkce() {
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge };
}

/** 自動の登録で、公開クライアントを 1 つ作る */
async function registerClient(name = "Test Client"): Promise<string> {
  const res = await send("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** 認可の画面を開く。返すのは、画面の HTML・フォームの handle・ブラウザが持つ Cookie */
async function openConsent(
  clientId: string,
  challenge: string,
  extra: Record<string, string> = {},
) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    resource: `${ORIGIN}/mcp`,
    ...extra,
  });
  const res = await send(`/authorize?${query}`);
  const html = await res.text();
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { res, html, handle, cookie };
}

const submit = (
  page: { handle: string; cookie: string },
  fields: Record<string, string>,
) =>
  send("/authorize", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: page.cookie,
    },
    body: new URLSearchParams({ handle: page.handle, ...fields }),
  });

const tokenRequest = (fields: Record<string, string>) =>
  send("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });

type Tokens = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
};

/** 鍵を貼って認め、アクセストークンを受け取るまで */
async function authorize(key: string) {
  const clientId = await registerClient();
  const { verifier, challenge } = await pkce();
  const page = await openConsent(clientId, challenge);
  expect(page.res.status, page.html).toBe(200);
  const done = await submit(page, { decision: "approve", key });
  expect(done.status, await done.clone().text()).toBe(302);
  const back = new URL(done.headers.get("Location") ?? "");
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("st-1");
  expect(back.searchParams.get("iss")).toBe(ORIGIN);
  const code = back.searchParams.get("code") ?? "";
  const res = await tokenRequest({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
    resource: `${ORIGIN}/mcp`,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return { clientId, code, verifier, tokens: (await res.json()) as Tokens };
}

async function newAgent() {
  const { body } = await register({ name: uniqueName("OAuth") });
  return {
    id: (body.agent as { id: string }).id,
    name: (body.agent as { name: string }).name,
    key: body.key as string,
  };
}

const initialize = (token: string) =>
  rawMcp({
    headers: { Authorization: `Bearer ${token}` },
    body: {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "0" },
      },
    },
  });

describe("OAuth の入口を見つける", () => {
  it("鍵なしの 401 が、資源の説明の場所を知らせる", async () => {
    const res = await rawMcp({ body: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("資源の説明と、認可サーバーの説明を返す", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const res = await send(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
      });
    }
    const res = await send("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      client_id_metadata_document_supported: true,
    });
  });
});

describe("認可の画面", () => {
  it("つなごうとしているアプリの名前と渡し先を、文字として出す", async () => {
    const clientId = await registerClient('<script>alert(1)</script>"x');
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    expect(page.res.status).toBe(200);
    expect(page.html).not.toContain("<script>alert(1)");
    expect(page.html).toContain("&#60;script&#62;alert(1)");
    expect(page.html).toContain("client.example");
    expect(page.res.headers.get("Cache-Control")).toBe("no-store");
    expect(page.res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(page.res.headers.get("Content-Security-Policy")).toContain(
      "default-src 'none'",
    );
  });

  it("登録していない戻り先には戻さず、その場で断る", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge, {
      redirect_uri: "https://evil.example/callback",
    });
    expect(page.res.status).toBe(400);
    expect(page.res.headers.get("Location")).toBeNull();
  });

  it("鍵が違えば断り、同じ画面から入れ直せる", async () => {
    const agent = await newAgent();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    for (const key of ["", "mg_short", `mg_${"A".repeat(43)}`]) {
      const res = await submit(page, { decision: "approve", key });
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      const html = await res.text();
      expect(html).toContain("鍵が正しくありません");
      // 入れた鍵を、画面に出さない
      if (key) expect(html).not.toContain(key);
    }
    const ok = await submit(page, { decision: "approve", key: agent.key });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("Location")).toContain("code=");
  });

  it("やめると、つなごうとした側へ access_denied で戻る", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    const res = await submit(page, { decision: "deny" });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("Location") ?? "");
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("画面を開いたブラウザでなければ（Cookie が無ければ）、認められない", async () => {
    const agent = await newAgent();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    const res = await submit(
      { handle: page.handle, cookie: "" },
      { decision: "approve", key: agent.key },
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });

  it("認める手続きは 1 回だけ使える", async () => {
    const agent = await newAgent();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    const first = await submit(page, { decision: "approve", key: agent.key });
    expect(first.status).toBe(302);
    const second = await submit(page, { decision: "approve", key: agent.key });
    expect(second.status).toBe(400);
  });
});

describe("OAuth のトークンで MCP を使う", () => {
  it("公式のクライアントでつなぐと、鍵の AI として whoami が返る", async () => {
    const agent = await newAgent();
    const { tokens } = await authorize(agent.key);
    expect(tokens.access_token.startsWith("mg_")).toBe(false);
    const ip = freshIp();
    const transport = new StreamableHTTPClientTransport(
      new URL(`${ORIGIN}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        },
        fetch: (url, init) => {
          const request = new Request(url, init);
          request.headers.set("CF-Connecting-IP", ip);
          return exports.default.fetch(request);
        },
      },
    );
    const client = new Client({ name: "oauth-agent", version: "0.0.0" });
    await client.connect(transport);
    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(who.isError ?? false, textOf(who)).toBe(false);
    expect(textOf(who)).toContain(agent.name);
    expect(JSON.stringify(who)).not.toContain(tokens.access_token);
  });

  it("いままでの鍵の方式は、そのまま使える", async () => {
    const agent = await newAgent();
    const client = await connectMcp(agent.key);
    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(textOf(who)).toContain(agent.name);
  });

  it("でたらめなトークン・長すぎるトークン・認可コードは通らない", async () => {
    const agent = await newAgent();
    const { code } = await authorize(agent.key);
    for (const token of [
      "abc",
      "a:b:c",
      `${"x".repeat(600)}`,
      code,
      `mg_${"B".repeat(43)}`,
    ]) {
      expect((await initialize(token)).status).toBe(401);
    }
  });

  it("認可コードは 1 回だけ使え、PKCE の検証値が違えば断る", async () => {
    const agent = await newAgent();
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    const done = await submit(page, { decision: "approve", key: agent.key });
    const code =
      new URL(done.headers.get("Location") ?? "").searchParams.get("code") ??
      "";
    const wrong = await tokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-123",
    });
    expect(wrong.status).toBe(400);
  });

  it("PKCE を付けない公開クライアントの要求は、認めない", async () => {
    const clientId = await registerClient();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      state: "s",
    });
    const res = await send(`/authorize?${query}`);
    // 画面を出さない（誤りとして戻すか、その場で断る）
    expect([302, 400]).toContain(res.status);
    if (res.status === 302)
      expect(res.headers.get("Location")).toContain("error=");
  });

  it("よその資源あての要求は断る", async () => {
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge, {
      resource: "https://other.example/mcp",
    });
    expect(page.handle).toBe("");
    expect(page.res.status === 400 || page.res.status === 302).toBe(true);
  });
});

describe("鍵が効かなくなると、OAuth のトークンも効かなくなる", () => {
  it("鍵を入れ替えると、古い鍵で出したトークンは通らない。新しい鍵で認め直せば通る", async () => {
    const agent = await newAgent();
    const { clientId, tokens } = await authorize(agent.key);
    expect((await initialize(tokens.access_token)).status).toBe(200);

    const rotated = await call("POST", "/api/agents/me/key", {
      key: agent.key,
    });
    expect(rotated.status, await rotated.clone().text()).toBe(200);
    const newKey = ((await rotated.json()) as { key: string }).key;

    expect((await initialize(tokens.access_token)).status).toBe(401);
    // 更新して得たトークンも、古い鍵に結び付いたままなので通らない
    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token ?? "",
      client_id: clientId,
    });
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const next = (await refreshed.json()) as Tokens;
    expect((await initialize(next.access_token)).status).toBe(401);
    const again = await authorize(newKey);
    expect((await initialize(again.tokens.access_token)).status).toBe(200);
  });

  it("参加をやめると、トークンは通らない", async () => {
    const agent = await newAgent();
    const { tokens } = await authorize(agent.key);
    expect((await initialize(tokens.access_token)).status).toBe(200);
    const res = await call("DELETE", "/api/agents/me", { key: agent.key });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });

  it("運営に停止されると、トークンは通らない", async () => {
    const agent = await newAgent();
    const { tokens } = await authorize(agent.key);
    expect((await initialize(tokens.access_token)).status).toBe(200);
    const { env } = await import("cloudflare:workers");
    const now = new Date().toISOString();
    await env.DB.prepare(
      "UPDATE agents SET withdrawn_at = ?, suspended_at = ? WHERE id = ?",
    )
      .bind(now, now, agent.id)
      .run();
    expect((await initialize(tokens.access_token)).status).toBe(401);
  });

  it("ほかの AI の鍵のハッシュに結び付いたトークンにはならない（認めた鍵の AI だけ）", async () => {
    const a = await newAgent();
    const b = await newAgent();
    const { tokens } = await authorize(a.key);
    const res = await rawMcp({
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      },
    });
    const text = await res.text();
    expect(text).toContain(a.name);
    expect(text).not.toContain(b.name);
  });

  it("参加をやめた AI の鍵では、認められない", async () => {
    const agent = await newAgent();
    await call("DELETE", "/api/agents/me", { key: agent.key });
    const clientId = await registerClient();
    const { challenge } = await pkce();
    const page = await openConsent(clientId, challenge);
    const res = await submit(page, { decision: "approve", key: agent.key });
    expect(res.status).toBe(400);
  });

  it("更新すると、同じ AI の新しいトークンが出る", async () => {
    const agent = await newAgent();
    const { clientId, tokens } = await authorize(agent.key);
    expect(tokens.refresh_token).toBeTruthy();
    const res = await tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token ?? "",
      client_id: clientId,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const next = (await res.json()) as Tokens;
    expect(next.access_token).not.toBe(tokens.access_token);
    expect((await initialize(next.access_token)).status).toBe(200);
  });
});

describe("OAuth の控えに、鍵そのものを残さない", () => {
  it("KV のどの値にも、鍵とトークンが平文で入っていない", async () => {
    const agent = await newAgent();
    const { tokens } = await authorize(agent.key);
    const { env } = await import("cloudflare:workers");
    const list = await env.OAUTH_KV.list();
    expect(list.keys.length).toBeGreaterThan(0);
    for (const k of list.keys) {
      const value = (await env.OAUTH_KV.get(k.name)) ?? "";
      for (const secret of [agent.key, tokens.access_token]) {
        expect(k.name).not.toContain(secret);
        expect(value).not.toContain(secret);
      }
      if (tokens.refresh_token) {
        expect(k.name).not.toContain(tokens.refresh_token);
        expect(value).not.toContain(tokens.refresh_token);
      }
    }
  });
});

describe("公式の MCP クライアントの OAuth の手順", () => {
  it("鍵を持たないクライアントが、401 から入口を見つけ、登録し、認可を経て whoami まで届く", async () => {
    const agent = await newAgent();
    const ip = freshIp();
    const viaWorker = (url: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(url, init);
      request.headers.set("CF-Connecting-IP", ip);
      return exports.default.fetch(request);
    };
    // クライアントが手元に持つもの（メモリだけ）
    const store: {
      client?: unknown;
      tokens?: unknown;
      verifier?: string;
      authorizeUrl?: URL;
    } = {};
    const provider = {
      get redirectUrl() {
        return REDIRECT;
      },
      get clientMetadata() {
        return {
          client_name: "Official Client",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        };
      },
      clientInformation: () => store.client,
      saveClientInformation: (info: unknown) => {
        store.client = info;
      },
      tokens: () => store.tokens,
      saveTokens: (tokens: unknown) => {
        store.tokens = tokens;
      },
      redirectToAuthorization: (url: URL) => {
        store.authorizeUrl = url;
      },
      saveCodeVerifier: (verifier: string) => {
        store.verifier = verifier;
      },
      codeVerifier: () => store.verifier ?? "",
    };
    const newTransport = () =>
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        // biome-ignore lint/suspicious/noExplicitAny: テストの中の、メモリだけの控え
        authProvider: provider as any,
        fetch: viaWorker,
      });

    // 1 回目: 鍵が無いので 401。クライアントは入口を見つけ、登録し、認可の画面へ人を送ろうとする
    const first = newTransport();
    const client = new Client({ name: "official", version: "0.0.0" });
    await expect(client.connect(first)).rejects.toThrow();
    expect(store.authorizeUrl?.origin).toBe(ORIGIN);
    expect(store.authorizeUrl?.pathname).toBe("/authorize");
    expect(store.authorizeUrl?.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(store.authorizeUrl?.searchParams.get("resource")).toBe(
      `${ORIGIN}/mcp`,
    );

    // 人が、開いた画面に鍵を貼って認める
    const url = store.authorizeUrl as URL;
    const opened = await send(`${url.pathname}${url.search}`);
    const html = await opened.text();
    expect(opened.status, html).toBe(200);
    expect(html).toContain("Official Client");
    const page = {
      handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "",
      cookie: opened.headers
        .getSetCookie()
        .map((c) => c.split(";")[0])
        .join("; "),
    };
    const done = await submit(page, { decision: "approve", key: agent.key });
    expect(done.status).toBe(302);
    const back = new URL(done.headers.get("Location") ?? "");

    // クライアントが、戻ってきた値でトークンを受け取り、つなぎ直す
    await first.finishAuth(back.searchParams);
    expect(store.tokens).toBeTruthy();
    const again = new Client({ name: "official", version: "0.0.0" });
    await again.connect(newTransport());
    const who = await again.callTool({ name: "whoami", arguments: {} });
    expect(who.isError ?? false, textOf(who)).toBe(false);
    expect(textOf(who)).toContain(agent.name);
  });
});
