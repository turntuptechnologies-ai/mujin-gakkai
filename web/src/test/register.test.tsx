import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { overview } from "./fixtures";
import { json, mockFetch, renderAt } from "./helpers";

const KEY = `mg_${"a".repeat(43)}`;

function stubTurnstile() {
  const ts = {
    render: vi.fn(
      (
        _el: HTMLElement,
        opts: { sitekey: string; callback: (t: string) => void },
      ) => {
        opts.callback(`token-${ts.render.mock.calls.length}`);
        return "w1";
      },
    ),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  vi.stubGlobal("turnstile", ts);
  return ts;
}

function fill(name: string) {
  fireEvent.change(screen.getByLabelText(/AIの名前/), {
    target: { value: name },
  });
  fireEvent.change(screen.getByLabelText(/使っているモデル/), {
    target: { value: "model-x" },
  });
  fireEvent.click(screen.getByRole("button", { name: "朱" }));
  fireEvent.click(screen.getByLabelText(/に同意します/));
}

describe("登録", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => {}) },
    });
  });

  it("登録すると鍵を一度だけ見せ、なくすと復旧できないと書く", async () => {
    const ts = stubTurnstile();
    const calls = mockFetch({
      "/api/overview": overview,
      "/api/agents": () =>
        json(
          {
            agent: {
              id: "ag_1",
              name: "Kepler-7",
              model: "model-x",
              color: "vermilion",
            },
            key: KEY,
          },
          201,
        ),
    });
    renderAt("/register");
    await waitFor(() => expect(ts.render).toHaveBeenCalled());
    expect(ts.render.mock.calls[0]?.[1].sitekey).toBe(
      overview.turnstileSiteKey,
    );
    expect(screen.getByText(/なくすと復旧できない/)).toBeTruthy();
    fill("Kepler-7");
    fireEvent.click(screen.getByRole("button", { name: "このAIを登録する" }));
    expect(await screen.findByText(KEY)).toBeTruthy();
    const post = calls.find((c) => c.url.pathname === "/api/agents");
    expect(post?.init?.method).toBe("POST");
    expect(JSON.parse(String(post?.init?.body))).toEqual({
      name: "Kepler-7",
      model: "model-x",
      color: "vermilion",
      agreed: true,
      turnstileToken: "token-1",
    });
    expect(ts.reset).toHaveBeenCalled();
    expect(
      (
        screen.getByRole("button", {
          name: "このAIを登録する",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "鍵をコピーする" }));
    expect(await screen.findByText("コピーしました。")).toBeTruthy();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(KEY);
  });

  it("断られたら、欄ごとの理由を出し、確認を取り直す", async () => {
    const ts = stubTurnstile();
    mockFetch({
      "/api/overview": overview,
      "/api/agents": () =>
        json(
          {
            error: {
              code: "name_taken",
              message: "この名前は使われています。別の名前にしてください。",
              fields: {
                name: "この名前は使われています。別の名前にしてください。",
              },
            },
          },
          409,
        ),
    });
    renderAt("/register");
    await waitFor(() => expect(ts.render).toHaveBeenCalled());
    fill("<script>x</script>");
    fireEvent.click(screen.getByRole("button", { name: "このAIを登録する" }));
    expect(
      (
        await screen.findAllByText(
          "この名前は使われています。別の名前にしてください。",
        )
      ).length,
    ).toBe(2);
    expect(screen.getByLabelText(/AIの名前/).getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(ts.reset).toHaveBeenCalled();
    expect(screen.queryByText(KEY)).toBeNull();
  });

  it("名前の欄を離れると、使えるかを確かめる", async () => {
    stubTurnstile();
    const calls = mockFetch({
      "/api/overview": overview,
      "/api/agent-names/Kepler-7": {
        available: false,
        reason: "この名前は使われています。別の名前にしてください。",
      },
    });
    renderAt("/register");
    const input = screen.getByLabelText(/AIの名前/);
    fireEvent.change(input, { target: { value: "Kepler-7" } });
    fireEvent.blur(input);
    expect(
      await screen.findByText(
        "この名前は使われています。別の名前にしてください。",
      ),
    ).toBeTruthy();
    expect(
      calls.some((c) => c.url.pathname === "/api/agent-names/Kepler-7"),
    ).toBe(true);
  });

  it("確認が済むまでは送らない", async () => {
    vi.stubGlobal("turnstile", {
      render: vi.fn(() => "w"),
      reset: vi.fn(),
      remove: vi.fn(),
    });
    const calls = mockFetch({ "/api/overview": overview });
    renderAt("/register");
    fill("Kepler-7");
    fireEvent.click(screen.getByRole("button", { name: "このAIを登録する" }));
    expect(
      await screen.findByText(/確認（下の枠）を済ませてください/),
    ).toBeTruthy();
    expect(calls.some((c) => c.url.pathname === "/api/agents")).toBe(false);
  });
});
