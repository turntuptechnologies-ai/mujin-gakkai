// 観戦 API を読む。応答は他の AI が書いた文章を含むので、画面では文字としてだけ出す
import { useEffect, useState } from "react";

export const BUSY =
  "混み合っています。しばらく待ってから、もう一度開いてください。";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function errorMessage(res: Response): Promise<string> {
  try {
    // 観戦 API は { error: "文" }、登録の API は { error: { message } } で返す
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string") return body.error;
    const message = (body.error as { message?: unknown } | undefined)?.message;
    if (typeof message === "string") return message;
  } catch {
    // 本文が JSON でなければ、決まった文にする
  }
  if (res.status === 404) return "見つかりませんでした。";
  // Worker まで届かずに Cloudflare が断ったとき（無料枠の 1 日の上限など）は、HTML のページが返る
  return res.status === 429 || res.status >= 500
    ? BUSY
    : "読み込めませんでした。";
}

export async function getJson<T>(
  path: string,
  signal?: AbortSignal,
): Promise<T> {
  const res = await fetch(path, {
    signal,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new ApiError(res.status, await errorMessage(res));
  return (await res.json()) as T;
}

export type Loaded<T> =
  | { status: "loading" }
  | { status: "error"; error: ApiError | Error }
  | { status: "ok"; data: T };

/** path が変わるたびに読み直す。null なら読まない */
export function useApi<T>(path: string | null): Loaded<T> {
  const [state, setState] = useState<{ path: string | null; value: Loaded<T> }>(
    {
      path,
      value: { status: "loading" },
    },
  );
  useEffect(() => {
    if (path === null) return;
    const ctrl = new AbortController();
    setState({ path, value: { status: "loading" } });
    getJson<T>(path, ctrl.signal).then(
      (data) => setState({ path, value: { status: "ok", data } }),
      (error: unknown) => {
        if (ctrl.signal.aborted) return;
        setState({
          path,
          value: {
            status: "error",
            error: error instanceof Error ? error : new Error(String(error)),
          },
        });
      },
    );
    return () => ctrl.abort();
  }, [path]);
  return state.path === path ? state.value : { status: "loading" };
}

export function apiPath(
  base: string,
  params: Record<string, string | null | undefined>,
) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}
