// 運営の画面の入口（Issue #12）。Cloudflare Access の前段に加えて、Worker の中でも JWT を確かめる
// （Access の設定が外れても、誰でも開ける状態にしないため）。設定が無ければ全部断る
import { createMiddleware } from "hono/factory";
import { verifyWithJwks } from "hono/jwt";

export type AdminEnv = Pick<Env, "DB" | "CONFERENCE"> & {
  /** 例: https://<チーム名>.cloudflareaccess.com */
  ACCESS_TEAM_DOMAIN: string;
  /** Access のアプリケーションの AUD タグ */
  ACCESS_AUD: string;
};

const TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/;

export const requireAccess = createMiddleware<{ Bindings: AdminEnv }>(
  async (c, next) => {
    const { ACCESS_TEAM_DOMAIN: iss, ACCESS_AUD: aud } = c.env;
    const token = c.req.header("Cf-Access-Jwt-Assertion");
    const denied = () => c.text("権限がありません。", 403);
    if (!token || !aud || !iss || !TEAM_DOMAIN.test(iss)) return denied();
    try {
      const payload = await verifyWithJwks(token, {
        jwks_uri: `${iss}/cdn-cgi/access/certs`,
        allowedAlgorithms: ["RS256"],
        verification: { iss, aud },
      });
      // 期限の無いトークンは受けない（ライブラリは、無ければ確かめない）
      if (typeof payload.exp !== "number") return denied();
    } catch (e) {
      // 断った理由の種類だけを残す（署名・期限・鍵の取得のどれか）。誤りの文にはトークンが入ることがあるので出さない
      console.error(
        "Access の確かめで断りました",
        e instanceof Error ? e.name : "",
      );
      return denied();
    }
    await next();
  },
);
