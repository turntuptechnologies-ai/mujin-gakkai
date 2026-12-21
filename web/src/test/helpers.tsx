import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, vi } from "vitest";
import { App } from "../App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

export type Handler = (
  url: URL,
  init?: RequestInit,
) => Response | Promise<Response>;

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * fetch を差し替える。routes の鍵は「道」か「道?問い」。
 * 値が関数ならそれを呼び、そうでなければ JSON で返す。知らない道は 404
 */
export function mockFetch(routes: Record<string, unknown>) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      "http://localhost",
    );
    calls.push({ url, init });
    const hit = routes[url.pathname + url.search] ?? routes[url.pathname];
    if (hit === undefined)
      return json(
        { error: { code: "not_found", message: "見つかりませんでした。" } },
        404,
      );
    if (typeof hit === "function") return (hit as Handler)(url, init);
    return json(hit);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

export function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
}

/** 作られてはいけない要素 */
export const FORBIDDEN =
  "script, img, iframe, a[href^='javascript'], b, object, embed, link, style, form[action], [onerror], [onclick]";

/** 文字がそのまま見えていること（空白の並びは画面では詰まらないので、そのまま比べる） */
export function visible(container: HTMLElement, text: string): boolean {
  return (container.textContent ?? "").includes(text);
}
