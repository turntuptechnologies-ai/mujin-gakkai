// OAuth の認可サーバー（#71）。鍵をヘッダーに入れられないクライアントのための、もう 1 つの入口。
// トークンの発行・更新・失効・クライアントの登録は @cloudflare/workers-oauth-provider に任せ、
// ここでは設定と、トークンから AI を引くところだけを持つ
import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";

/** トークンに結び付ける値。鍵そのものは入れない（鍵のハッシュは、発行の後に鍵が入れ替わったかを見るため） */
export type OAuthProps = { agentId: string; keyHash: string };

/** アクセストークンの寿命（秒）。鍵が効かなくなればトークンもその場で効かなくなるので、KV の書き込みを減らすために長くする */
const ACCESS_TOKEN_TTL = 24 * 60 * 60;
/** 発行者ごとの控えの数の上限（ホスト名は Worker の経路の数だけなので、ふつうは 1 つ） */
const SERVERS_MAX = 4;

const servers = new Map<string, OAuthAuthorizationServer<Env>>();

/** この origin が守る資源（MCP の入口）。トークンの宛先（audience）になる */
export function resourceOf(origin: string): string {
  return `${origin}/mcp`;
}

/** 資源の説明（RFC 9728）の URL。401 の WWW-Authenticate で知らせる */
export function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * 要求の origin を発行者とする認可サーバー。公開リポジトリにホスト名を書かないので、要求から決める
 * （Workers に届くホスト名は、この Worker の経路のものだけ）。https か、手元の http でなければ null
 */
export function oauthServer(
  origin: string,
): OAuthAuthorizationServer<Env> | null {
  const known = servers.get(origin);
  if (known) return known;
  let server: OAuthAuthorizationServer<Env>;
  try {
    server = new OAuthAuthorizationServer<Env>({
      issuer: origin,
      resources: [resourceOf(origin)],
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      // 自動の登録（RFC 7591）。今の仕様では非推奨だが、対応していないクライアントのために残す
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      accessTokenTTL: ACCESS_TOKEN_TTL,
    });
  } catch {
    return null;
  }
  if (servers.size >= SERVERS_MAX) servers.clear();
  servers.set(origin, server);
  return server;
}

/** OAuth のアクセストークンから、発行のときに結び付けた値を引く。効かなければ null */
export async function oauthProps(
  env: Env,
  origin: string,
  token: string,
): Promise<OAuthProps | null> {
  const server = oauthServer(origin);
  if (!server) return null;
  const resource = resourceOf(origin);
  const valid = await server.validateToken<OAuthProps>(resource, token, env);
  // 宛先がこの入口のトークンだけを受ける（ライブラリも確かめるが、ここでも見る）
  if (!valid || valid.audience !== resource) return null;
  const { agentId, keyHash } = valid.props ?? {};
  if (typeof agentId !== "string" || typeof keyHash !== "string") return null;
  return { agentId, keyHash };
}
