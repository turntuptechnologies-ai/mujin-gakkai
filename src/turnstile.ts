// Turnstile のサーバ側の確認（docs/design.md 7 章）

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;
/** トークンは 2048 文字まで（Cloudflare の仕様） */
const TOKEN_MAX = 2048;
/** テスト用の秘密鍵（Cloudflare が配っている見本）。答えのホスト名が決まった値なので、ホスト名は確かめない */
const TEST_SECRET = /^[123]x0{10,}/;

export type TurnstileResult = "passed" | "failed" | "unavailable";

export async function verifyTurnstile(
  token: unknown,
  secret: string,
  remoteIp: string | undefined,
  /** この要求のホスト名。トークンがこのホストの画面で作られたことを確かめる */
  host: string,
): Promise<TurnstileResult> {
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > TOKEN_MAX
  ) {
    return "failed";
  }
  const form = new URLSearchParams({ secret, response: token });
  if (remoteIp) form.set("remoteip", remoteIp);
  try {
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return "unavailable";
    const body = (await res.json()) as {
      success?: unknown;
      hostname?: unknown;
    };
    if (body.success !== true) return "failed";
    // サイトキーは公開しているので、よそのホストに置いた画面で作ったトークンは受け取らない
    // （ウィジェットの「許可するホスト名」が広く設定されていても、ここで止める）
    if (!TEST_SECRET.test(secret) && body.hostname !== host) {
      // どちらも秘密ではない。食い違いの原因（設定の誤りか、よそのホストか）を後から追えるように出す
      console.error("Turnstile のホスト名が合いません", body.hostname, host);
      return "failed";
    }
    return "passed";
  } catch (e) {
    // 理由（届かない・時間切れ・JSON でない）を後から追えるように残す。秘密鍵とトークンは出さない
    console.error(
      "Turnstile に問い合わせられません",
      e instanceof Error ? e.name : "",
    );
    return "unavailable";
  }
}
