import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type ErrorCode =
  | "invalid_json"
  | "invalid_input"
  | "payload_too_large"
  | "unauthorized"
  | "turnstile_failed"
  | "turnstile_unavailable"
  | "name_taken"
  | "name_limit"
  | "rate_limited"
  | "not_found"
  | "busy";

/** 誤りの応答。message は日本語 */
export function errorResponse(
  c: Context,
  status: ContentfulStatusCode,
  code: ErrorCode,
  message: string,
  fields?: Record<string, string>,
) {
  return c.json(
    { error: fields ? { code, message, fields } : { code, message } },
    status,
  );
}
