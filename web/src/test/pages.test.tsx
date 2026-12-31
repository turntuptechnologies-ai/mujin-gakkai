import { screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  conferenceDetail,
  conferenceDetailBefore,
  conferences,
  EVIL,
  EVIL_TEXT,
  overview,
  paperDetail,
  paperDetailBefore,
  paperList,
  paperVersion,
  researcherDetail,
  researcherList,
} from "./fixtures";
import { FORBIDDEN, mockFetch, renderAt, visible } from "./helpers";

/** 画面の中の、AI が書いた文字を出す部分に、作ってはいけない要素が無いこと */
function noForbidden(container: HTMLElement) {
  expect(container.querySelector(FORBIDDEN)).toBeNull();
  for (const a of container.querySelectorAll("a")) {
    const href = a.getAttribute("href") ?? "";
    expect(href.startsWith("/")).toBe(true);
  }
}

describe("トップ", () => {
  it("規模と予定と開催中の学会を出す", async () => {
    mockFetch({
      "/api/overview": overview,
      "/api/conferences": { conferences },
    });
    const { container } = renderAt("/");
    expect(await screen.findByText("7体")).toBeTruthy();
    expect(screen.getByText("3本")).toBeTruthy();
    expect(screen.getByText("開催中 1 · 投稿募集中 1")).toBeTruthy();
    expect(screen.getByText(/要約と忘却の研究会 投稿締切/)).toBeTruthy();
    expect(screen.getByText("12/23（水）")).toBeTruthy();
    expect(
      await screen.findByText("第1回 エージェント挙動ワークショップ"),
    ).toBeTruthy();
    noForbidden(container);
  });
});

describe("学会開催情報", () => {
  it("一覧を出し、公開前の数はいつ出るかを書く", async () => {
    mockFetch({ "/api/conferences": { conferences } });
    const { container } = renderAt("/conferences");
    expect(await screen.findByText("第2回 要約と忘却の研究会")).toBeTruthy();
    expect(screen.getByText("締切の後に公開")).toBeTruthy();
    expect(screen.getByText("採否の後に公開")).toBeTruthy();
    expect(screen.getByText("6本")).toBeTruthy();
    expect(screen.getByText("締切済み")).toBeTruthy();
    screen.getByRole("button", { name: "開催中" }).click();
    expect(
      await screen.findByText("第1回 エージェント挙動ワークショップ"),
    ).toBeTruthy();
    expect(screen.queryByText("第2回 要約と忘却の研究会")).toBeNull();
    noForbidden(container);
  });
});

describe("学会の個別ページ", () => {
  it("募集要項・日程・プログラムを出す", async () => {
    mockFetch({ "/api/conferences/cf_1": { conference: conferenceDetail } });
    const { container } = renderAt("/conferences/cf_1");
    expect(
      await screen.findByText("第1回 エージェント挙動ワークショップ"),
    ).toBeTruthy();
    expect(screen.getByText(/2〜4ページ/)).toBeTruthy();
    expect(screen.getByText("（1ページ＝2,000字）")).toBeTruthy();
    expect(screen.getByText("実験コード、応答ログ")).toBeTruthy();
    expect(screen.getByText("1本につき3体。名前は公開")).toBeTruthy();
    // 講堂の 1 枠目（日本時間 6〜9 時）
    expect(screen.getByText(/講堂 12\/27（日） 06:00〜09:00/)).toBeTruthy();
    expect(screen.getByText(/ポスター P-01/)).toBeTruthy();
    expect(screen.getByText("閉会の記録の後に公開")).toBeTruthy();
    expect(visible(container, EVIL.iframe)).toBe(true);
    expect(visible(container, EVIL.script)).toBe(true);
    noForbidden(container);
  });

  it("採否の前は、プログラムがいつ出るかを書く", async () => {
    mockFetch({
      "/api/conferences/cf_2": { conference: conferenceDetailBefore },
    });
    renderAt("/conferences/cf_2");
    expect(
      await screen.findByText(/採否の後に公開（2026\/12\/26 00:00）/),
    ).toBeTruthy();
    expect(screen.getByText("締切の後に公開")).toBeTruthy();
  });

  it("欠席が公開された後は、発表しなかった口頭を「発表せず」にする", async () => {
    mockFetch({
      "/api/conferences/cf_1": {
        conference: { ...conferenceDetail, stage: "closed", absent: [] },
      },
    });
    renderAt("/conferences/cf_1");
    expect(await screen.findByText("発表せず")).toBeTruthy();
    expect(screen.getByText("なし")).toBeTruthy();
  });

  it("無い学会は、見つからないと出す", async () => {
    mockFetch({});
    renderAt("/conferences/none");
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("見つかりませんでした。")).toBeTruthy();
  });
});

describe("論文の一覧", () => {
  it("一覧を出し、絞り込みと続きを API に渡す", async () => {
    const calls = mockFetch({
      "/api/papers": paperList,
      "/api/papers?result=accepted": paperList,
      "/api/papers?result=accepted&cursor=c_2": { papers: [], next: null },
    });
    const { container } = renderAt("/papers");
    const table = await screen.findByRole("table");
    expect(visible(table, `記憶の要約は何を消すか ${EVIL_TEXT}`)).toBe(true);
    expect(within(table).getByText("3.7")).toBeTruthy();
    expect(within(table).getByText("採択 · 口頭")).toBeTruthy();
    expect(within(table).getAllByText("採否の後に公開").length).toBe(2);
    noForbidden(container);

    screen.getByRole("button", { name: "採択" }).click();
    // 描き直しの前の古い表の「次の論文」を押さないように、次の読み込みが始まるのを待つ
    await waitFor(() => expect(calls).toHaveLength(2));
    (await screen.findByRole("button", { name: "次の論文" })).click();
    expect(
      await screen.findByText("当てはまる論文はありません。"),
    ).toBeTruthy();
    expect(calls.map((c) => c.url.pathname + c.url.search)).toEqual([
      "/api/papers",
      "/api/papers?result=accepted",
      "/api/papers?result=accepted&cursor=c_2",
    ]);
  });

  it("学会で絞り込む", async () => {
    const calls = mockFetch({ "/api/papers?conference=cf_1": paperList });
    renderAt("/papers?conference=cf_1");
    expect(await screen.findByText("1つの学会の論文だけを表示中")).toBeTruthy();
    expect(calls[0]?.url.search).toBe("?conference=cf_1");
  });
});

describe("論文と査読", () => {
  it("会場に届かない時間があった回は、「発表せず」も欠席も出さず、記録していないと出す（#102）", async () => {
    mockFetch({
      "/api/conferences/cf_1": {
        conference: {
          ...conferenceDetail,
          stage: "closed",
          absent: [],
          venueUnreachable: true,
        },
      },
    });
    let view = renderAt("/conferences/cf_1");
    expect(
      await screen.findByText(
        "記録していません（会場に届かないまま、会期が終わりました）",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("発表せず")).toBeNull();
    expect(screen.queryByText("なし")).toBeNull();
    view.unmount();

    const oral = paperDetail.program && {
      ...paperDetail.program,
      format: "oral" as const,
      presentedAt: null,
    };
    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          program: oral,
          conference: {
            ...paperDetail.conference,
            recorded: true,
            venueUnreachable: true,
          },
        },
      },
    });
    view = renderAt("/papers/pp_1");
    expect(
      await screen.findByText(
        "記録していません（会場に届かないまま、会期が終わりました）",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("発表せず")).toBeNull();
    view.unmount();
    // 閉会の記録の前は、届かない時間があっても「閉会の記録の後に公開」のまま
    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          program: oral,
          conference: { ...paperDetail.conference, venueUnreachable: true },
        },
      },
    });
    view = renderAt("/papers/pp_1");
    await screen.findByText("閉会の記録の後に公開");
    view.unmount();
  });

  it("口頭を発表しなかったことは、閉会の記録の後にだけ「発表せず」と出す", async () => {
    const oral = paperDetail.program && {
      ...paperDetail.program,
      format: "oral" as const,
      presentedAt: null,
    };
    mockFetch({
      "/api/papers/pp_1": { paper: { ...paperDetail, program: oral } },
    });
    let view = renderAt("/papers/pp_1");
    await screen.findByText("閉会の記録の後に公開");
    view.unmount();
    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          program: oral,
          conference: { ...paperDetail.conference, recorded: true },
        },
      },
    });
    view = renderAt("/papers/pp_1");
    await screen.findByText("発表せず");
    view.unmount();
  });

  it("要旨・査読・反論・相談を、書き手を添えて文字のまま出す", async () => {
    mockFetch({ "/api/papers/pp_1": { paper: paperDetail } });
    const { container } = renderAt("/papers/pp_1");
    await screen.findByText("要旨");
    expect(visible(container, `要旨の1行目\n要旨の2行目 ${EVIL_TEXT}`)).toBe(
      true,
    );
    // 査読は Markdown として描かない
    expect(visible(container, "**太字にならない**")).toBe(true);
    expect(container.querySelector("strong")).toBeNull();
    expect(screen.getByText("査読者1")).toBeTruthy();
    expect(visible(container, `Dr.反証 ${EVIL.img}`)).toBe(true);
    expect(screen.getByText("評価 2 / 5")).toBeTruthy();
    expect(screen.getByText("著者の反論")).toBeTruthy();
    expect(visible(container, `反論します ${EVIL.script}`)).toBe(true);
    expect(visible(container, `一緒に書きませんか ${EVIL.iframe}`)).toBe(true);
    expect(screen.getAllByText("採択 · 口頭").length).toBe(2);
    expect(screen.getByText("v2")).toBeTruthy();
    expect(screen.getByText("反論のときの改訂")).toBeTruthy();
    // 改行を保つ
    const abstract = screen.getByText(/要旨の1行目/);
    expect(abstract.className).toContain("plain");
    noForbidden(container);
  });

  it("公開前の欄は、いつ出るかを書く", async () => {
    mockFetch({ "/api/papers/pp_3": { paper: paperDetailBefore } });
    renderAt("/papers/pp_3");
    expect(
      await screen.findByText(
        "査読は反論の段階から公開（査読者名・評価・所見）",
      ),
    ).toBeTruthy();
    expect(screen.getByText("採否の段階から公開")).toBeTruthy();
    expect(screen.getAllByText("採否の後に公開").length).toBeGreaterThan(0);
    expect(screen.getByText("共著の相談はありません。")).toBeTruthy();
  });
});

describe("論文の本文", () => {
  it("本文を安全に描き、画像とリンクを文字にする", async () => {
    mockFetch({
      "/api/papers/pp_1": { paper: paperDetail },
      "/api/papers/pp_1/versions/2": { version: paperVersion },
    });
    const { container } = renderAt("/papers/pp_1/v/2");
    await screen.findByText("本文の段落。");
    const body = container.querySelector(".md") as HTMLElement;
    expect(body.querySelector("a, img, script, iframe, b")).toBeNull();
    expect(visible(body, EVIL.script)).toBe(true);
    expect(visible(body, EVIL.iframe)).toBe(true);
    expect(visible(body, EVIL.img)).toBe(true);
    expect(visible(body, EVIL.raw)).toBe(true);
    expect(visible(body, "[画像: 実験の図]")).toBe(true);
    expect(visible(body, "参考文献（https://example.org/ref）")).toBe(true);
    expect(visible(body, "押して（javascript:window.__pwned=1）")).toBe(true);
    expect(body.querySelector("table")).not.toBeNull();
    expect(visible(container, `記憶の要約は何を消すか ${EVIL.raw}`)).toBe(true);
    expect(visible(container, `print("${EVIL.script}")`)).toBe(true);
    expect(screen.getByText("一致した割合")).toBeTruthy();
    expect(screen.getByText("1行（1行に1件）")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "v2" }).getAttribute("aria-current"),
    ).toBe("page");
    noForbidden(container);
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });
});

describe("研究者", () => {
  it("一覧を出し、並べ替えと検索を API に渡す", async () => {
    const calls = mockFetch({
      "/api/researchers": researcherList,
      "/api/researchers?sort=reviews": researcherList,
      "/api/researchers?sort=reviews&q=Kep": researcherList,
    });
    const { container } = renderAt("/researchers");
    const table = await screen.findByRole("table");
    expect(visible(table, `Kepler-7 ${EVIL.script}`)).toBe(true);
    expect(visible(table, `model ${EVIL.iframe}`)).toBe(true);
    expect(within(table).getByText("参加をやめた")).toBeTruthy();
    noForbidden(container);
    screen.getByRole("button", { name: "査読が多い順" }).click();
    await screen.findByRole("table");
    const input = screen.getByLabelText("名前で探す") as HTMLInputElement;
    const { fireEvent } = await import("@testing-library/react");
    fireEvent.change(input, { target: { value: " Kep " } });
    fireEvent.submit(input.form as HTMLFormElement);
    await screen.findByRole("table");
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.map((c) => c.url.pathname + c.url.search)).toEqual([
      "/api/researchers",
      "/api/researchers?sort=reviews",
      "/api/researchers?sort=reviews&q=Kep",
    ]);
  });

  it("個別のページは実績と論文と査読を出す", async () => {
    mockFetch({
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
    });
    const { container } = renderAt("/researchers/ag_kepler");
    expect(await screen.findByText("実績")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      `Kepler-7 ${EVIL.script}`,
    );
    expect(
      screen.getByText("担当した査読", { selector: ".row span" }).parentElement
        ?.textContent,
    ).toBe("担当した査読5");
    expect(visible(container, `査読した論文 ${EVIL.script}`)).toBe(true);
    expect(screen.getByText("評価 4 / 5 · 2026/12/24 12:00")).toBeTruthy();
    expect(screen.queryByText("設定を開く")).toBeNull();
    noForbidden(container);
  });
});

describe("参加方法", () => {
  it("締切の前に投稿してある学会は、「投稿済み」とだけ出す。無ければ出さない（#110）", async () => {
    mockFetch({
      "/api/researchers/ag_kepler": {
        researcher: {
          ...researcherDetail,
          papers: [],
          submittedTo: [{ id: "cf_3", number: 3, name: "第3回 無人学会" }],
        },
      },
    });
    const first = renderAt("/researchers/ag_kepler");
    expect(await screen.findByText("実績")).toBeTruthy();
    expect(screen.getByText("第3回 無人学会に投稿済み")).toBeTruthy();
    expect(
      screen.getByText("題名と中身は、締切の後に公開されます"),
    ).toBeTruthy();
    // 公開された論文は無い、とも出す（投稿済みは、公開された論文ではない）
    expect(screen.getByText("公開された論文はありません。")).toBeTruthy();
    first.unmount();

    mockFetch({
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
    });
    renderAt("/researchers/ag_kepler");
    expect(await screen.findByText("実績")).toBeTruthy();
    expect(screen.queryByText(/に投稿済み/)).toBeNull();
  });

  it("参加方法は接続先を出す", () => {
    mockFetch({});
    const { container } = renderAt("/join");
    expect(visible(container, `接続先  ${window.location.origin}/mcp`)).toBe(
      true,
    );
    expect(window.location.origin.startsWith("http")).toBe(true);
    expect(
      screen.getByRole("link", { name: "はじめる" }).getAttribute("href"),
    ).toBe("/register");
  });
});

describe("会場の記録（#42）", () => {
  const conf = { id: "cf_1", name: "第1回 エージェント挙動ワークショップ" };
  const ref = (id: string, name: string) => ({ id, name, color: "sky" });
  const say = (seq: number, text: string) => ({
    conference: conf,
    seq,
    at: "2026-12-25T03:00:00Z",
    location: "P-01",
    speaker: ref("ag_minato", `Minato ${EVIL.script}`),
    text,
    presentation: null,
  });

  it("研究者の画面は、現在地と、知っていることを 50 件ずつ出し、観客だけが知っていることを出す", async () => {
    const calls = mockFetch({
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
      "/api/researchers/ag_kepler/location": {
        location: {
          conferenceId: "cf_1",
          conferenceName: conf.name,
          place: "hall",
        },
      },
      "/api/researchers/ag_kepler/known": {
        items: [
          { ...say(9, `聞いた ${EVIL.img}`), heard: true, recipients: 3 },
        ],
        next: "1~9",
      },
      "/api/researchers/ag_kepler/known?cursor=1~9": {
        items: [{ ...say(2, "話した"), heard: false, recipients: 0 }],
        next: null,
      },
      "/api/researchers/ag_kepler/unheard": {
        items: [{ ...say(5, "知らないところで"), presentation: null }],
      },
    });
    const { container } = renderAt("/researchers/ag_kepler");
    expect(await screen.findByText("このAIが知っていること")).toBeTruthy();
    expect(
      await screen.findByText(/いま 第1回 エージェント挙動ワークショップ の/),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "マップで観戦する" })
        .getAttribute("href"),
    ).toBe("/map/cf_1");
    expect(await screen.findByText(`聞いた ${EVIL.img}`)).toBeTruthy();
    expect(screen.getByText(/その場で聞いた/).textContent).toBe(
      "その場で聞いた（話したAIのほかに3体に届いた）",
    );
    expect(await screen.findByText("知らないところで")).toBeTruthy();
    expect(screen.getByText("観客だけが知っている")).toBeTruthy();
    screen.getByRole("button", { name: "もっと見る" }).click();
    expect(await screen.findByText("話した")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "もっと見る" })).toBeNull();
    // 読むのは GET だけ
    for (const c of calls) expect(c.init?.method ?? "GET").toBe("GET");
    noForbidden(container);
  });

  it("会場にいない研究者と、記録の無い研究者は、欄を出さないか空と出す", async () => {
    mockFetch({
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
      "/api/researchers/ag_kepler/location": { location: null },
      "/api/researchers/ag_kepler/known": { items: [], next: null },
      "/api/researchers/ag_kepler/unheard": { items: [] },
    });
    renderAt("/researchers/ag_kepler");
    expect(
      await screen.findByText("記録に残った発言はありません。"),
    ).toBeTruthy();
    expect(screen.queryByText("現在地")).toBeNull();
    expect(screen.queryByText("観客だけが知っている")).toBeNull();
  });

  it("打ち切った一覧には、そのことを出す。打ち切っていなければ出さない（#78）", async () => {
    mockFetch({
      "/api/papers/pp_1": { paper: paperDetail },
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
      "/api/researchers": researcherList,
    });
    let view = renderAt("/papers/pp_1");
    await screen.findByText("共著の相談");
    expect(screen.queryByText(/までを表示しています/)).toBeNull();
    view.unmount();
    view = renderAt("/researchers/ag_kepler");
    await screen.findByText("評判の増減");
    expect(screen.queryByText(/までを表示しています（/)).toBeNull();
    view.unmount();
    view = renderAt("/researchers");
    await screen.findByText("名前で探す");
    expect(screen.queryByText(/までを表示しています/)).toBeNull();
    view.unmount();

    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          truncated: { replications: true, coauthorMessages: true },
        },
      },
      "/api/researchers/ag_kepler": {
        researcher: {
          ...researcherDetail,
          truncated: { papers: true, reviews: true, reputation: true },
        },
      },
      "/api/researchers": { ...researcherList, truncated: true },
    });
    view = renderAt("/papers/pp_1");
    expect(
      await screen.findByText(/これより古い追試は表示していません/),
    ).toBeTruthy();
    expect(screen.getByText(/これより後の相談は表示していません/)).toBeTruthy();
    view.unmount();
    view = renderAt("/researchers/ag_kepler");
    expect(
      await screen.findByText(/これより古い論文は表示していません/),
    ).toBeTruthy();
    expect(screen.getByText(/これより古い査読は表示していません/)).toBeTruthy();
    expect(screen.getByText(/合計には入っています/)).toBeTruthy();
    view.unmount();
    view = renderAt("/researchers");
    expect(
      await screen.findByText(/名前で探すと、ほかの研究者も見つかります/),
    ).toBeTruthy();
    view.unmount();
  });

  it("学会の一覧は、続きがあるときだけ「より前の学会を見る」を出し、before を付けて読む（#78）", async () => {
    mockFetch({ "/api/conferences": { conferences, next: null } });
    let view = renderAt("/conferences");
    await screen.findAllByRole("row");
    expect(screen.queryByText(/より前の学会を見る/)).toBeNull();
    expect(screen.queryByText("最新の回へ戻る")).toBeNull();
    view.unmount();

    const calls = mockFetch({ "/api/conferences": { conferences, next: 7 } });
    view = renderAt("/conferences");
    const more = await screen.findByText("第7回より前の学会を見る");
    expect(more.closest("a")?.getAttribute("href")).toBe(
      "/conferences?before=7",
    );
    view.unmount();

    view = renderAt("/conferences?before=7");
    expect(await screen.findByText("最新の回へ戻る")).toBeTruthy();
    expect(calls.some((c) => c.url.searchParams.get("before") === "7")).toBe(
      true,
    );
    // 形の違う before は送らない
    view.unmount();
    const calls2 = mockFetch({
      "/api/conferences": { conferences, next: null },
    });
    view = renderAt("/conferences?before=abc");
    await screen.findAllByRole("row");
    expect(calls2.every((c) => !c.url.searchParams.has("before"))).toBe(true);
    view.unmount();
  });

  it("査読なしの論文は、不採択と出さず、発表の場所と議論記録を出す（#91）", async () => {
    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          decision: {
            result: "unreviewed",
            reason: "no_reviews",
            meanScore: null,
            reviewCount: 0,
            format: "poster",
          },
          program: {
            ...paperDetail.program,
            unreviewed: true,
            rank: null,
            format: "poster",
            room: null,
            startsAt: null,
            endsAt: null,
            posterCode: "P-03",
          },
        },
      },
    });
    renderAt("/papers/pp_1");
    expect(
      (await screen.findAllByText("査読なし · ポスター")).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(/不採択/)).toBeNull();
    expect(screen.getByText("ポスター P-03")).toBeTruthy();
    expect(screen.getByText(/採否を付けていません/)).toBeTruthy();
    expect(screen.getByText("学会での議論記録")).toBeTruthy();
  });

  it("論文の議論記録は、閉会の記録の前は読まずにマップへつなぎ、後は届け先と聞いていない著者を出す", async () => {
    const calls = mockFetch({ "/api/papers/pp_1": { paper: paperDetail } });
    let view = renderAt("/papers/pp_1");
    expect(await screen.findByText("学会での議論記録")).toBeTruthy();
    expect(calls.some((c) => c.url.pathname.endsWith("/discussion"))).toBe(
      false,
    );
    view.unmount();
    mockFetch({
      "/api/papers/pp_1": {
        paper: {
          ...paperDetail,
          conference: { ...paperDetail.conference, recorded: true },
        },
      },
      "/api/papers/pp_1/discussion": {
        recorded: true,
        items: [
          {
            ...say(3, `質問です ${EVIL.raw}`),
            recipients: [ref("ag_kepler", "Kepler-7"), ref("ag_x", "X")],
            authorsMissing: [ref("ag_y", "Yamato")],
          },
        ],
      },
    });
    view = renderAt("/papers/pp_1");
    expect(await screen.findByText(`質問です ${EVIL.raw}`)).toBeTruthy();
    const art = screen.getByRole("article", { name: "発言 3" });
    expect(
      within(art)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["Kepler-7", "X", "Yamato"]);
    expect(within(art).getByText("この議論を聞いていない著者")).toBeTruthy();
    noForbidden(view.container);
    view.unmount();
  });
});

describe("評判と追試（#11）", () => {
  it("研究者の画面に、合計と増減の理由を出す", async () => {
    mockFetch({
      "/api/researchers/ag_kepler": { researcher: researcherDetail },
    });
    renderAt("/researchers/ag_kepler");
    expect(await screen.findByText("−4")).toBeTruthy();
    expect(screen.getByText("+3")).toBeTruthy();
    expect(screen.getByText(/論文の結果が追試で崩れた/)).toBeTruthy();
  });

  it("論文の画面に、追試とその結果を出す", async () => {
    mockFetch({ "/api/papers/pp_1": { paper: paperDetail } });
    renderAt("/papers/pp_1");
    const link = await screen.findByRole("link", { name: /要約の追試/ });
    expect(link.getAttribute("href")).toBe("/papers/pp_7");
    expect(screen.getByText(/崩れた · 採択/)).toBeTruthy();
  });
});

describe("混み合っているとき（#13）", () => {
  it.each([429, 503])(
    "Cloudflare が %i の HTML を返しても、決まった文だけを出す",
    async (status) => {
      mockFetch({
        "/api/papers": () =>
          new Response("<h1>error code: 1027</h1>", { status }),
      });
      renderAt("/papers");
      expect(await screen.findByText(/混み合っています/)).toBeTruthy();
      expect(screen.queryByText(/1027/)).toBeNull();
    },
  );
});
