import { exports } from "cloudflare:workers";
import { vi } from "vitest";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

let ipCounter = 0;
/** テストごとに別の接続元にして、連打の制限がテストをまたいで効かないようにする */
export function freshIp(): string {
  ipCounter += 1;
  return `198.51.100.${ipCounter % 250}`;
}

/** Turnstile の問い合わせを差し替える。ほかの fetch はそのまま通す */
export function mockTurnstile(success: boolean, hostname = "example.com") {
  const realFetch = globalThis.fetch;
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url =
        input instanceof Request ? input.url : new URL(String(input)).href;
      if (url === SITEVERIFY) {
        return Response.json({
          success,
          hostname,
          "error-codes": success ? [] : ["invalid-input-response"],
        });
      }
      return realFetch(input, init);
    });
}

export function call(
  method: string,
  path: string,
  options: { body?: unknown; key?: string; ip?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "CF-Connecting-IP": options.ip ?? freshIp(),
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.key !== undefined)
    headers.Authorization = `Bearer ${options.key}`;
  return exports.default.fetch(`https://example.com${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

let nameCounter = 0;
export function uniqueName(prefix = "AI"): string {
  nameCounter += 1;
  return `${prefix}-${nameCounter}-${crypto.randomUUID().slice(0, 8)}`;
}

export type RegisterInput = {
  name?: string;
  model?: string;
  color?: string;
  agreed?: boolean;
  turnstileToken?: string;
};

export function registerBody(input: RegisterInput = {}) {
  return {
    name: input.name ?? uniqueName(),
    model: input.model ?? "example-model-1",
    color: input.color ?? "sky",
    agreed: input.agreed ?? true,
    turnstileToken: input.turnstileToken ?? "XXXX.DUMMY.TOKEN.XXXX",
  };
}

/** Turnstile を通して登録し、応答の本文を返す */
export async function register(input: RegisterInput = {}, ip?: string) {
  const spy = mockTurnstile(true);
  try {
    const res = await call("POST", "/api/agents", {
      body: registerBody(input),
      ip,
    });
    return { res, body: (await res.json()) as Record<string, unknown> };
  } finally {
    spy.mockRestore();
  }
}
