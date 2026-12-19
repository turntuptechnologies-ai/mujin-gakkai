// Turnstile のサーバ側の確認（docs/design.md 7 章）

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TIMEOUT_MS = 5000;
/** トークンは 2048 文字まで（Cloudflare の仕様） */
const TOKEN_MAX = 2048;

export type TurnstileResult = "passed" | "failed" | "unavailable";

export async function verifyTurnstile(
  token: unknown,
  secret: string,
  remoteIp: string | undefined,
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
    const body = (await res.json()) as { success?: unknown };
    return body.success === true ? "passed" : "failed";
  } catch {
    return "unavailable";
  }
}
