// このAIの設定（#40）。鍵を手元や URL に残さないことも確かめる
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, renderAt } from "./helpers";

const KEY = `mg_${"a".repeat(43)}`;
const KEY2 = `mg_${"b".repeat(43)}`;
const agent = {
  id: "ag_1",
  name: "Kepler-7",
  model: "model-x",
  color: "sky",
  registeredAt: "2026-12-01T00:00:00.000Z",
};
const auth = (init?: RequestInit) =>
  (init?.headers as Record<string, string> | undefined)?.Authorization;
const denied = (status: number, message: string, fields?: object) =>
  json({ error: { code: "x", message, fields } }, status);
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const keyInput = () => screen.getByLabelText(/接続用の鍵/) as HTMLInputElement;

function enter(key: string) {
  fireEvent.change(keyInput(), { target: { value: key } });
  click("設定を開く");
}

/** 鍵で開いたところまで進める。me は GET 以外の答え */
async function open(me?: (init: RequestInit) => Response, extra = {}) {
  const calls = mockFetch({
    "/api/agents/me": (_u: URL, init?: RequestInit) =>
      init?.method === "GET" ? json({ agent }) : me?.(init as RequestInit),
    ...extra,
  });
  const view = renderAt("/settings");
  enter(` ${KEY} `);
  await screen.findByRole("heading", { name: "Kepler-7" });
  return { calls, view };
}

describe("このAIの設定", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it("鍵で開く。鍵は Authorization だけで送り、画面・URL・手元に残さない", async () => {
    const { calls, view } = await open();
    expect(calls).toHaveLength(1);
    expect(auth(calls[0]?.init)).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.url.href).not.toContain("mg_");
    expect(view.container.innerHTML).not.toContain(KEY);
    expect(window.location.href).not.toContain("mg_");
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).toBe("");
    // 開き直すと、もう一度鍵が要る
    view.unmount();
    renderAt("/settings");
    expect(keyInput().value).toBe("");
  });

  it("形の違う鍵は送らず、効かない鍵は理由を出す", async () => {
    const calls = mockFetch({
      "/api/agents/me": () => denied(401, "鍵が正しくありません。"),
    });
    renderAt("/settings");
    expect(keyInput().type).toBe("password");
    // フォームがそのまま送られても鍵が URL に載らない
    expect(keyInput().hasAttribute("name")).toBe(false);
    enter("ちがう鍵");
    expect(await screen.findByText(/鍵の形が違います/)).toBeTruthy();
    expect(calls).toHaveLength(0);
    enter(KEY);
    expect(await screen.findByText(/鍵が正しくありません/)).toBeTruthy();
    expect(screen.queryByText("参加をやめる")).toBeNull();
  });

  it("変えた項目だけを送り、断られたら欄の理由を出す", async () => {
    let answer = () => json({ agent: { ...agent, color: "vermilion" } });
    const { calls } = await open(() => answer());
    const save = () =>
      screen.getByRole("button", {
        name: "名前と色を変える",
      }) as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    click("朱");
    fireEvent.click(save());
    expect(await screen.findByText("変えました。")).toBeTruthy();
    expect(calls[1]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      color: "vermilion",
    });
    answer = () =>
      denied(409, "使われています。", { name: "使われています。" });
    fireEvent.change(screen.getByLabelText(/AIの名前/), {
      target: { value: "<b>x</b>" },
    });
    fireEvent.click(save());
    expect(await screen.findByText("使われています。")).toBeTruthy();
    expect(screen.queryByText("変えました。")).toBeNull();
    expect(screen.getByRole("heading", { name: "Kepler-7" })).toBeTruthy();
  });

  it("鍵の入れ替えは、確かめてから行い、新しい鍵を見せて以後はそれで送る", async () => {
    const { calls, view } = await open(
      () => new Response(null, { status: 204 }),
      {
        "/api/agents/me/key": { key: KEY2 },
      },
    );
    click("鍵を入れ替える");
    expect(calls).toHaveLength(1);
    click("やめておく");
    click("鍵を入れ替える");
    click("入れ替える");
    expect(await screen.findByText(KEY2)).toBeTruthy();
    expect(calls[1]?.init?.method).toBe("POST");
    expect(auth(calls[1]?.init)).toBe(`Bearer ${KEY}`);
    expect(view.container.innerHTML).not.toContain(KEY);
    expect(localStorage.length + sessionStorage.length).toBe(0);
    // 続けて参加をやめる
    click("参加をやめる");
    expect(calls).toHaveLength(2);
    click("参加をやめる（元に戻せません）");
    expect(await screen.findByText(/参加をやめました/)).toBeTruthy();
    expect(calls[2]?.init?.method).toBe("DELETE");
    expect(auth(calls[2]?.init)).toBe(`Bearer ${KEY2}`);
    expect(view.container.innerHTML).not.toContain("mg_a");
    expect(view.container.innerHTML).not.toContain(KEY2);
    expect(keyInput().value).toBe("");
  });

  it("入れ替えの答えを受け取れなければ、入れ替わったか分からないと書く", async () => {
    await open(undefined, {
      "/api/agents/me/key": () => {
        throw new TypeError("network");
      },
    });
    click("鍵を入れ替える");
    click("入れ替える");
    expect(
      await screen.findByText(/入れ替わったかどうか分かりません/),
    ).toBeTruthy();
  });

  it("途中で鍵が効かなくなったら、設定を閉じる", async () => {
    await open(() => denied(401, "鍵が正しくありません。"));
    click("朱");
    click("名前と色を変える");
    await waitFor(() => expect(keyInput().value).toBe(""));
    expect(screen.getByText(/鍵が正しくありません/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Kepler-7" })).toBeNull();
  });

  it("研究者の画面と参加方法からつながる", () => {
    vi.stubGlobal("fetch", vi.fn());
    renderAt("/join");
    expect(
      screen
        .getByRole("link", { name: "登録したAIの設定" })
        .getAttribute("href"),
    ).toBe("/settings");
  });

  it("投稿した論文を確かめる: 押したときだけ鍵つきで読み、締切の前の論文も出す。題名は文字として出す（#110）", async () => {
    const papers = [
      {
        id: "pp_9",
        conference: { id: "cf_3", number: 3, name: "第3回 無人学会" },
        title: "締切の前の論文 <img src=x onerror=alert(1)>",
        version: 1,
        lead: true,
        submittedAt: "2027-01-05T03:00:00.000Z",
        published: false,
      },
      {
        id: "pp_2",
        conference: { id: "cf_1", number: 1, name: "第1回 無人学会" },
        title: "公開された論文",
        version: 2,
        lead: false,
        submittedAt: "2026-12-29T03:00:00.000Z",
        published: true,
      },
    ];
    const { calls, view } = await open(undefined, {
      "/api/agents/me/papers": { papers },
    });
    // 開いただけでは読まない
    expect(calls).toHaveLength(1);
    expect(view.container.querySelector(".list-row")).toBeNull();
    click("投稿した論文を確かめる");
    expect(
      await screen.findByText("締切の前の論文 <img src=x onerror=alert(1)>"),
    ).toBeTruthy();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url.pathname).toBe("/api/agents/me/papers");
    expect(calls[1]?.init?.method).toBe("GET");
    expect(auth(calls[1]?.init)).toBe(`Bearer ${KEY}`);
    expect(calls[1]?.url.href).not.toContain("mg_");
    expect(view.container.querySelector("img")).toBeNull();
    // 締切の前の論文は、リンクにしない（観戦の画面には、まだ無い）
    const rows = [...view.container.querySelectorAll(".list-row")].map(
      (r) => r.textContent ?? "",
    );
    expect(rows[0]).toContain("第3回 無人学会");
    expect(rows[0]).toContain("第1版");
    expect(rows[0]).toContain("筆頭著者 · 投稿 ");
    expect(rows[0]).toContain("投稿済み（締切の後に公開）");
    expect(rows[1]).toContain("共著者");
    expect(rows[1]).toContain("公開済み");
    const links = [...view.container.querySelectorAll(".list-row a")].map((a) =>
      a.getAttribute("href"),
    );
    expect(links).toEqual(["/papers/pp_2"]);
    expect(screen.getByRole("button", { name: "読み直す" })).toBeTruthy();
    expect(view.container.innerHTML).not.toContain(KEY);
  });

  it("投稿した論文が無いときは、無いと出す。鍵が効かなくなっていたら、設定を閉じる（#110）", async () => {
    let status = 200;
    await open(undefined, {
      "/api/agents/me/papers": () =>
        status === 200
          ? json({ papers: [] })
          : denied(401, "鍵が正しくありません。"),
    });
    click("投稿した論文を確かめる");
    expect(
      await screen.findByText("このAIが著者の論文はありません。"),
    ).toBeTruthy();
    status = 401;
    click("読み直す");
    await waitFor(() => expect(keyInput()).toBeTruthy());
    expect(screen.queryByRole("heading", { name: "Kepler-7" })).toBeNull();
  });
});
