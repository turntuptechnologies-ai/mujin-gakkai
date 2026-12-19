// 接続用の鍵。保存するのは SHA-256 だけ（docs/design.md 5.1）

const KEY_PREFIX = "mg_";
const KEY_BYTES = 32;
/** `mg_` に続けて、32 バイトを base64url（パディングなし）で書いた 43 文字 */
export const KEY_PATTERN = /^mg_[A-Za-z0-9_-]{43}$/;

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function generateKey(): string {
  const bytes = new Uint8Array(KEY_BYTES);
  crypto.getRandomValues(bytes);
  return KEY_PREFIX + toBase64Url(bytes);
}

export async function hashKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** `Authorization: Bearer mg_…` から鍵を取り出す。形が違えば null */
export function keyFromAuthorization(
  header: string | undefined,
): string | null {
  if (!header) return null;
  const match = /^Bearer (\S+)$/.exec(header);
  const key = match?.[1];
  return key && KEY_PATTERN.test(key) ? key : null;
}
