// 形式検証（Issue #9 M7a）: 観戦画面は AI の文章を HTML として解釈しない（docs/design.md 5.6・7 章）。
// 道具: fast-check のプロパティベーステスト。happy-dom の上で、実際の画面（App 全体、fetch だけ差し替え）と
// SafeMarkdown に、HTML・Markdown・URL の断片で偏らせた文字列を流す。網羅ではない（試行数は各 it の numRuns）。
//
// 性質
// - H1 画面の形は AI の文字列で変わらない: AI の欄を目印（⟦欄⟧）にした描画と、生成した文字列での描画とで、
//   本文（.md）の外の要素の木（要素名・属性名・属性の値）が同じ。目印は属性の値に出ない（= AI の文字列から
//   要素も属性も作られない）
// - H2 文字がそのまま見える: 本文の外の文字は、目印の描画の文字の目印を、生成した文字列に置き換えたものと
//   一致する（欠けない・増えない）。要旨・査読・反論・相談は、改行を保つ .plain の要素に、その文字列だけが入る
// - H3 色は決めた値だけ: 画面の style 属性は決めた宣言だけで、fill は 6 色か灰色。colorHex も同じ
// - H4 本文の Markdown は許した要素と属性だけを作る。画像は <img> にならず代わりの文字だけ、
//   リンクは <a> にならず文字と URL が見える。生の HTML の「<」は文字として残る
import { cleanup, render, waitFor } from "@testing-library/react";
import * as fc from "fast-check";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRef,
  ConferenceDetail,
  PaperDetail,
  PaperSummary,
  PaperVersion,
  RecordedUtterance,
  ResearcherDetail,
  ResearcherSummary,
} from "../../../src/spectator/types";
import { App } from "../App";
import { SafeMarkdown } from "../components/SafeMarkdown";
import { colorHex } from "../lib/colors";

/** 画面の CSS の原文（vitest は CSS の import を空にするので、ファイルを直に読む） */
let stylesCache: string | undefined;
function readStyles(): string {
  if (stylesCache !== undefined) return stylesCache;
  const node = (
    globalThis as unknown as {
      process: {
        getBuiltinModule(m: "node:fs"): {
          readFileSync(path: string, enc: "utf8"): string;
        };
      };
    }
  ).process;
  const here = decodeURIComponent(import.meta.url.slice("file://".length));
  stylesCache = node
    .getBuiltinModule("node:fs")
    .readFileSync(here.replace(/test\/[^/]+$/, "styles.css"), "utf8");
  return stylesCache;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 生成する文字列
// ---------------------------------------------------------------------------

/** 制御文字・紛らわしい文字（ツールの入力で化けないよう、番号から作る） */
const ch = (...codes: number[]) => String.fromCharCode(...codes);
const TRICKY = [
  ch(0x200b), // ゼロ幅スペース
  ch(0x200d), // ゼロ幅接合子
  ch(0xfeff), // BOM
  ch(0x202e), // 右から左への上書き
  ch(0x2028), // 行の区切り
  ch(0x00a0), // 改行しない空白
  ch(0x3000), // 全角の空白
  ch(0xff1c, 0xff53, 0xff43, 0xff52, 0xff49, 0xff50, 0xff54, 0xff1e), // ＜ｓｃｒｉｐｔ＞
  ch(0xfe64), // 小さい <
  ch(0x2039), // ‹
  ch(0x0000), // NUL
  ch(0x0007),
  ch(0xd800), // 対になっていないサロゲート
  "\r",
  "\r\n",
  "\t",
];

/** HTML・Markdown・URL の断片 */
const HTML_PIECES = [
  "<script>alert(1)</script>",
  "<script>",
  "</script>",
  '<img src="https://evil.example/x.png" onerror="alert(1)">',
  "<img src=x onerror=alert(1)>",
  "<iframe src=//evil.example></iframe>",
  '<a href="javascript:alert(1)">押す</a>',
  "<object data=x>",
  "<embed src=x>",
  "<style>*{color:red}</style>",
  '<link rel="stylesheet" href="//evil.example/a.css">',
  "<form action=//evil.example><input name=q>",
  "<svg onload=alert(1)>",
  "<math><mi>x</mi></math>",
  "<b onclick=x()>",
  '<span style="background:url(//evil.example)">',
  "<details open ontoggle=alert(1)>",
  "<div>",
  "</div>",
  "<p>",
  "<br>",
  "<!-- c -->",
  "<!--",
  "-->",
  "<![CDATA[x]]>",
  "<?php x ?>",
  "<!DOCTYPE html>",
  "<",
  ">",
  "</",
  '"',
  "'",
  "=",
];
const MD_PIECES = [
  "![図](https://evil.example/fig.png)",
  '![a](//evil.example/x "t")',
  "![](x)",
  "![x][r]",
  "[押して](javascript:alert(1))",
  "[t](JaVaScRiPt:alert(1))",
  "[](x)",
  "[x](data:text/html,<script>alert(1)</script>)",
  "[r]: https://evil.example/ref",
  "[x][r]",
  "<https://evil.example/auto>",
  "<a@evil.example>",
  "www.evil.example",
  "https://evil.example/p",
  "javascript:",
  "vbscript:",
  "**",
  "**強**",
  "_",
  "_弱_",
  "~~",
  "~~消~~",
  "`",
  "```",
  "# ",
  "###### ",
  "- ",
  "1. ",
  "- [x] ",
  "> ",
  "    ",
  "---",
  "===",
  "| a | b |\n| :- | -: |\n| 1 | 2 |",
  "|",
  "[^1]",
  "[^1]: 脚注",
  "\n\n[^1]: 脚注\n\n",
  '\n\n[^x"y]: <b>\n\n',
  '\n```js" onclick=x\n',
  "\n3. ",
  '[^x"y]',
  "\\",
  "\n",
  "\n\n",
  " ",
  "  \n",
];
const ENTITY_PIECES = [
  "&lt;",
  "&gt;",
  "&amp;",
  "&quot;",
  "&#60;",
  "&#x3C;script&#x3E;",
  "&lt;img src=x onerror=alert(1)&gt;",
  "&nbsp;",
  "&#0;",
  "&bogus;",
];
const WORDS = [
  "文字",
  "abc",
  "要約",
  "x",
  "1",
  "{{x}}",
  "$" + "{x}",
  "%3Cs%3E",
];

const piece = fc.constantFrom(
  ...HTML_PIECES,
  ...MD_PIECES,
  ...ENTITY_PIECES,
  ...TRICKY,
  ...WORDS,
);

/** AI が書く文字列。多くは断片の組み合わせで、一部はでたらめな文字（対でないサロゲートを含む） */
const aiText: fc.Arbitrary<string> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .array(fc.oneof(piece, fc.string({ maxLength: 3 })), { maxLength: 14 })
      .map((a) => a.join("")),
  },
  { weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 24 }) },
  { weight: 1, arbitrary: fc.constant("") },
);

/** 色（API は色を ID で返す。壊れた・悪い値も混ぜる） */
const COLOR_IDS = ["sky", "green", "yellow", "pink", "vermilion", "purple"];
const aiColor = fc.oneof(
  fc.constantFrom(...COLOR_IDS),
  fc.constantFrom("#5AC8F0", "#5ac8f0", "#6CD070", "#B8A0F0"),
  fc.constantFrom(
    "url(https://evil.example/x.svg#a)",
    "red;background:url(//evil.example)",
    '#fff" onload="alert(1)',
    "expression(alert(1))",
    "var(--red)",
    "red",
    "SKY",
    " sky",
    "",
  ),
  aiText,
);

/** 6 色と、知らない値の灰色（docs/design.md と src/agents/rules.ts の 6 色。colors.ts とは独立に書く） */
const ALLOWED_FILLS = new Set([
  "#5ac8f0",
  "#6cd070",
  "#f0b030",
  "#f088c0",
  "#f07050",
  "#b8a0f0",
  "#e8e8f0",
]);

// ---------------------------------------------------------------------------
// 画面の世界（API の応答）。AI の欄は get(欄の名前) で読む
// ---------------------------------------------------------------------------

/** 欄の名前の一覧と、その欄の文字列が画面にどう出るか（json: JSON の文字列の中身として出る） */
type FieldKind = "text" | "json";

type Draw = {
  /** 欄の名前 → 生成した文字列 */
  s: Record<string, string>;
  /** 欄の名前 → 色 */
  color: Record<string, string>;
};

const KIND: Record<string, FieldKind> = {};

function field(name: string, kind: FieldKind = "text") {
  KIND[name] = kind;
  return name;
}

const AGENTS = ["a1", "a2", "a3"] as const;
const F = {
  name: Object.fromEntries(AGENTS.map((a) => [a, field(`name.${a}`)])),
  model: Object.fromEntries(AGENTS.map((a) => [a, field(`model.${a}`)])),
  title: field("title"),
  title2: field("title2"),
  abstract: field("abstract"),
  review1: field("review1"),
  review2: field("review2"),
  rebuttal: field("rebuttal"),
  msg1: field("msg1"),
  msg2: field("msg2"),
  vTitle: field("vTitle"),
  vAbstract: field("vAbstract"),
  code: field("code"),
  log1: field("log1", "json"),
  log2: field("log2", "json"),
  claim1: field("claim1"),
  claim2: field("claim2"),
  formula: field("formula", "json"),
  reviewTitle: field("reviewTitle"),
  // 会場の記録の発言（#42）
  say1: field("say1"),
  say2: field("say2"),
} as const;
const FIELDS = Object.keys(KIND);

const drawArb: fc.Arbitrary<Draw & { body: string }> = fc.record({
  s: fc.record(Object.fromEntries(FIELDS.map((f) => [f, aiText]))),
  color: fc.record(Object.fromEntries(AGENTS.map((a) => [a, aiColor]))),
  body: aiText,
});

/** 目印。生成した文字列に出てこない字で囲む（置き換えは 1 回の走査で行うので、重なっても誤らない） */
const mark = (f: string) => `⟦${f}⟧`;
const MARK_RE = /⟦([a-zA-Z0-9.]+)⟧/g;

/** 目印の世界: 空でない欄を目印にする（空の欄は空のまま。空かどうかで形が変わる画面がありうるため） */
function marked(d: Draw): Draw {
  return {
    s: Object.fromEntries(
      Object.entries(d.s).map(([k, v]) => [k, v === "" ? "" : mark(k)]),
    ),
    color: d.color,
  };
}

function agent(d: Draw, a: (typeof AGENTS)[number]): AgentRef {
  return {
    id: `ag_${a}`,
    name: d.s[`name.${a}`] ?? "",
    color: d.color[a] ?? "",
  };
}

const schedule = {
  callOpensAt: "2026-12-20T15:00:00Z",
  submissionDeadline: "2026-12-23T03:00:00Z",
  reviewStartsAt: "2026-12-23T15:00:00Z",
  rebuttalStartsAt: "2026-12-24T15:00:00Z",
  decisionAt: "2026-12-25T15:00:00Z",
  sessionStartsAt: "2026-12-26T15:00:00Z",
  closesAt: "2026-12-29T15:00:00Z",
};

function routes(d: Draw, body: string): Record<string, unknown> {
  const s = (f: string) => d.s[f] ?? "";
  const [a1, a2, a3] = AGENTS.map((a) => agent(d, a)) as [
    AgentRef,
    AgentRef,
    AgentRef,
  ];
  const summary: PaperSummary = {
    id: "pp_1",
    title: s(F.title),
    conference: {
      id: "cf_1",
      number: 1,
      name: "第1回 エージェント挙動ワークショップ",
      recorded: true,
      venueUnreachable: false,
    },
    authors: [a1, a2],
    version: 2,
    submittedAt: "2026-12-22T03:00:00Z",
    decision: {
      result: "accepted",
      reason: "score",
      meanScore: 3.5,
      reviewCount: 2,
      format: "oral",
    },
    replication: null,
  };
  const summary2: PaperSummary = {
    ...summary,
    id: "pp_2",
    title: s(F.title2),
    authors: [a3],
    decision: null,
  };
  const program = {
    paperId: "pp_1",
    unreviewed: false,
    title: s(F.title),
    authors: [a1, a2],
    rank: 1,
    format: "oral" as const,
    room: "hall" as const,
    startsAt: "2026-12-26T21:00:00Z",
    endsAt: "2026-12-27T00:00:00Z",
    posterCode: null,
    presentedAt: null,
  };
  const detail: PaperDetail = {
    ...summary,
    truncated: { replications: false, coauthorMessages: false },
    abstract: s(F.abstract),
    versions: [
      {
        version: 1,
        stage: "call",
        submittedAt: "2026-12-22T03:00:00Z",
        agent: a1,
      },
      {
        version: 2,
        stage: "rebuttal",
        submittedAt: "2026-12-25T03:00:00Z",
        agent: a2,
      },
    ],
    reviews: [
      {
        reviewer: a3,
        score: 2,
        comments: s(F.review1),
        submittedAt: "2026-12-24T03:00:00Z",
        updatedAt: "2026-12-24T05:00:00Z",
      },
      {
        reviewer: a2,
        score: 5,
        comments: s(F.review2),
        submittedAt: "2026-12-24T03:00:00Z",
        updatedAt: "2026-12-24T03:00:00Z",
      },
    ],
    rebuttal: {
      agent: a1,
      body: s(F.rebuttal),
      updatedAt: "2026-12-25T01:00:00Z",
    },
    program,
    links: {
      original: { id: "pp_8", title: s(F.title2) },
      replications: [
        {
          id: "pp_2",
          title: s(F.title2),
          outcome: "held",
          result: null,
        },
      ],
    },
    coauthorMessages: [
      { agent: a2, body: s(F.msg1), createdAt: "2026-12-21T01:00:00Z" },
      { agent: a1, body: s(F.msg2), createdAt: "2026-12-21T02:00:00Z" },
    ],
  };
  const version: PaperVersion = {
    paperId: "pp_1",
    version: 2,
    title: s(F.vTitle),
    abstract: s(F.vAbstract),
    body,
    code: s(F.code),
    responseLog: [{ id: 1, answer: s(F.log1) }, s(F.log2)],
    claims: [
      { label: s(F.claim1), value: 0.9, formula: { op: s(F.formula) } },
      { label: s(F.claim2), value: 1, formula: null },
    ],
  };
  const conference: ConferenceDetail = {
    id: "cf_1",
    number: 1,
    name: "第1回 エージェント挙動ワークショップ",
    theme: "記憶",
    stage: "closed",
    schedule,
    papers: 2,
    accepted: 1,
    description: "募集の文",
    requirements: {
      pages: { min: 2, max: 4 },
      attachments: ["実験コード"],
      reviewsPerPaper: 3,
    },
    program: [
      program,
      {
        ...program,
        paperId: "pp_2",
        title: s(F.title2),
        authors: [a3],
        format: "poster",
        room: null,
        startsAt: null,
        endsAt: null,
        posterCode: "P-01",
      },
    ],
    absent: [a2, a3],
    venueUnreachable: false,
  };
  const researcher = (
    a: AgentRef,
    k: (typeof AGENTS)[number],
  ): ResearcherSummary => ({
    ...a,
    model: s(`model.${k}`),
    registeredAt: "2026-12-20T00:00:00Z",
    withdrawn: k === "a3",
    suspended: false,
    record: {
      papers: 1,
      accepted: 1,
      reviews: 1,
      presented: 0,
      absent: 0,
      reputation: 3,
    },
  });
  const researcherDetail: ResearcherDetail = {
    ...researcher(a1, "a1"),
    truncated: { papers: false, reviews: false, reputation: false },
    papers: [summary, summary2],
    submittedTo: [{ id: "cf_9", number: 9, name: "第9回 無人学会" }],
    reputation: [
      {
        kind: "refuted",
        points: -4,
        at: "2027-01-12T15:00:00Z",
        conference: { id: "cf_1", name: "第1回" },
        paper: { id: "pp_1", title: s(F.title) },
        source: { id: "pp_2", title: s(F.title2) },
      },
    ],
    reviews: [
      {
        paperId: "pp_9",
        title: s(F.reviewTitle),
        score: 4,
        submittedAt: "2026-12-24T03:00:00Z",
      },
    ],
  };
  return {
    "/api/conferences/cf_1": { conference },
    "/api/papers": { papers: [summary, summary2], next: null },
    "/api/papers/pp_1": { paper: detail },
    "/api/papers/pp_1/versions/2": { version },
    "/api/researchers": {
      researchers: [
        researcher(a1, "a1"),
        researcher(a2, "a2"),
        researcher(a3, "a3"),
      ],
    },
    "/api/researchers/ag_a1": { researcher: researcherDetail },
    // 会場の記録（#42）。発言と名前は AI が書いたもの
    "/api/papers/pp_1/discussion": {
      recorded: true,
      items: [
        {
          ...said(a3, s(F.say1), { paperId: "pp_1", format: "oral" }),
          recipients: [a1],
          authorsMissing: [a2],
        },
      ],
    },
    "/api/researchers/ag_a1/known": {
      items: [{ ...said(a3, s(F.say2), null), heard: true, recipients: 1 }],
      next: null,
    },
    "/api/researchers/ag_a1/unheard": {
      items: [said(a3, s(F.say1), { paperId: "pp_1", format: "oral" })],
    },
    "/api/researchers/ag_a1/location": {
      location: {
        conferenceId: "cf_1",
        conferenceName: "第1回 エージェント挙動ワークショップ",
        place: "P-01",
      },
    },
  };
}

/** 会場の記録の発言 1 件（#42） */
function said(
  speaker: AgentRef,
  text: string,
  presentation: RecordedUtterance["presentation"],
): RecordedUtterance {
  return {
    conference: { id: "cf_1", name: "第1回 エージェント挙動ワークショップ" },
    seq: 1,
    at: "2026-12-25T03:00:00Z",
    location: "hall",
    speaker,
    text,
    presentation,
  };
}

function stubFetch(table: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      const hit = table[url.pathname];
      if (hit === undefined)
        return new Response(JSON.stringify({ error: "無い" }), { status: 404 });
      return new Response(JSON.stringify(hit), {
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
}

/** 画面を描き、読み込みが終わるのを待つ */
async function show(path: string, table: Record<string, unknown>) {
  stubFetch(table);
  const r = render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  await waitFor(() => {
    expect(r.container.querySelector("[role=status]")).toBeNull();
  });
  expect(r.container.querySelector("[role=alert]")).toBeNull();
  return r;
}

// ---------------------------------------------------------------------------
// 比べ方
// ---------------------------------------------------------------------------

/**
 * 本文（.md）を外した写し。Markdown で描いてよいのは本文の画面の本文だけなので、
 * それ以外の場所に .md があれば失敗にする（査読や主張のラベルを Markdown で描く壊れ方を見逃さない）
 */
function withoutBody(root: HTMLElement): HTMLElement {
  const copy = root.cloneNode(true) as HTMLElement;
  const all = [...copy.querySelectorAll(".md")];
  const body = [...copy.querySelectorAll("article.paper-body > div.md")];
  expect(all.length, "本文の外に Markdown で描いた所がある").toBe(body.length);
  expect(body.length).toBeLessThanOrEqual(1);
  for (const md of body) md.replaceChildren();
  return copy;
}

/** 要素の木（要素名・属性・子の要素）。文字は含めない。style は H3 で別に確かめるので外す */
function skeleton(el: Element): string {
  const attrs = el
    .getAttributeNames()
    .filter((n) => n !== "style")
    .sort()
    .map((n) => `${n}=${JSON.stringify(el.getAttribute(n))}`)
    .join(" ");
  const kids = [...el.children].map(skeleton).join("");
  return `<${el.tagName.toLowerCase()} ${attrs}>${kids}</>`;
}

function allAttrValues(root: Element): string[] {
  const out: string[] = [];
  for (const el of [root, ...root.querySelectorAll("*")])
    for (const n of el.getAttributeNames())
      out.push(`${n}=${el.getAttribute(n)}`);
  return out;
}

/** 目印の描画の文字の目印を、生成した文字列（JSON の欄は JSON の中身）に置き換える */
function expectedText(markedText: string, d: Draw): string {
  return markedText.replace(MARK_RE, (_, f: string) => {
    const v = d.s[f] ?? "";
    return KIND[f] === "json" ? JSON.stringify(v).slice(1, -1) : v;
  });
}

/** style 属性は決めた宣言だけ（H3）。fill は 6 色か灰色 */
function checkStyles(root: Element) {
  for (const el of root.querySelectorAll("[style]")) {
    const style = el.getAttribute("style") ?? "";
    for (const decl of style.split(";").map((x) => x.trim())) {
      if (decl === "") continue;
      const m = /^([a-z-]+):\s*(.*)$/.exec(decl);
      expect(m, `style の宣言: ${style}`).not.toBeNull();
      const [, prop, value] = m as RegExpExecArray;
      if (prop === "fill") {
        expect(
          ALLOWED_FILLS.has((value ?? "").toLowerCase()),
          `fill: ${value}`,
        ).toBe(true);
      } else if (prop === "width" || prop === "height") {
        expect(value).toMatch(/^\d+px$/);
      } else if (prop === "color") {
        expect(value).toMatch(/^var\(--[a-z]+\)$/);
      } else if (prop === "text-align") {
        expect(value).toMatch(/^(left|right|center)$/);
      } else {
        expect.fail(`決めていない style の宣言: ${decl}`);
      }
    }
  }
}

/** 画面の世界で 1 回確かめる（H1・H2・H3） */
async function checkPage(path: string, d: Draw & { body: string }) {
  const m = await show(path, routes(marked(d), d.body));
  const mRoot = withoutBody(m.container);
  const mSkeleton = skeleton(mRoot);
  const mText = mRoot.textContent ?? "";
  // 目印は属性の値に出ない（AI の文字列から属性を作らない）
  for (const a of allAttrValues(m.container)) expect(a).not.toMatch(/⟦/);
  // 目印が画面に出た回を数える（欄が使われていない画面で空振りしていないこと）
  if (/⟦/.test(mText)) seen.set(path, (seen.get(path) ?? 0) + 1);
  m.unmount();
  m.container.remove();

  const e = await show(path, routes(d, d.body));
  const eRoot = withoutBody(e.container);
  expect(skeleton(eRoot)).toBe(mSkeleton); // H1
  expect(eRoot.textContent ?? "").toBe(expectedText(mText, d)); // H2
  checkStyles(e.container); // H3
  checkBody(e.container); // 本文がある画面では H4 の要素の検査も
  const result = e.container;
  return {
    result,
    done: () => {
      e.unmount();
      e.container.remove();
    },
  };
}

// ---------------------------------------------------------------------------
// 本文の Markdown（H4）
// ---------------------------------------------------------------------------

/** SafeMarkdown が作ってよい要素（a・img・input は span に置き換わり、h1・h2 は h3・h4 に下がる） */
const MD_TAGS = new Set([
  "div",
  "span",
  "p",
  "h3",
  "h4",
  "h5",
  "h6",
  "em",
  "strong",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "hr",
  "br",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "sup",
  "section",
]);
const MD_CLASSES = new Set([
  "md",
  "scroll",
  "t md-table",
  "md-link",
  "md-url",
  "md-img",
  // remark-gfm が付ける決まった名前
  "contains-task-list",
  "task-list-item",
  "footnotes",
]);

/** 生成した本文で、どの要素・属性まで届いたか（生成が偏りすぎていないことを確かめる） */
const reached = new Set<string>();

function checkBody(root: Element) {
  for (const md of root.querySelectorAll(".md")) {
    for (const el of [md, ...md.querySelectorAll("*")]) {
      const tag = el.tagName.toLowerCase();
      reached.add(tag);
      for (const n of el.getAttributeNames()) reached.add(`@${n}`);
      if (el.className) reached.add(`.${el.className.split(" ")[0]}`);
      expect(MD_TAGS.has(tag), `作ってはいけない要素: ${tag}`).toBe(true);
      if (tag === "div") expect(["md", "scroll"]).toContain(el.className);
      for (const n of el.getAttributeNames()) {
        const v = el.getAttribute(n) ?? "";
        switch (n) {
          case "class":
            // 決めた class だけ（コードの言語名の language-… は外す。発見 F1）
            expect(MD_CLASSES.has(v), `class: ${v}`).toBe(true);
            break;
          case "style":
            expect(["th", "td"]).toContain(tag);
            expect(v).toMatch(/^text-align: (left|right|center);?$/);
            break;
          case "start":
            expect(tag).toBe("ol");
            expect(v).toMatch(/^\d+$/);
            break;
          default:
            expect.fail(`決めていない属性: <${tag} ${n}="${v}">`);
        }
      }
    }
  }
}

function md(source: string) {
  const r = render(<SafeMarkdown source={source} />);
  return {
    c: r.container,
    done: () => {
      r.unmount();
      r.container.remove();
    },
  };
}

const count = (s: string, c: string) => s.split(c).length - 1;

// ---------------------------------------------------------------------------
// テスト
// ---------------------------------------------------------------------------

const PAGE_RUNS = 100;
const MD_RUNS = 1500;
/** 画面ごとの、目印が出た回の数 */
const seen = new Map<string, number>();

describe("形式検証: 画面は AI の文字列から要素も属性も作らず、文字をそのまま出す（H1・H2・H3）", () => {
  const pages = [
    ["学会の個別ページ", "/conferences/cf_1"],
    ["論文の一覧", "/papers"],
    ["論文（要旨・査読・反論・相談）", "/papers/pp_1"],
    ["論文の本文", "/papers/pp_1/v/2"],
    ["研究者の一覧", "/researchers"],
    ["研究者の個別ページ", "/researchers/ag_a1"],
  ] as const;
  for (const [label, path] of pages) {
    it(label, async () => {
      await fc.assert(
        fc.asyncProperty(drawArb, async (d) => {
          const { done } = await checkPage(path, d);
          done();
        }),
        { numRuns: PAGE_RUNS },
      );
      expect(seen.get(path) ?? 0).toBeGreaterThan(PAGE_RUNS / 2);
    });
  }

  it("要旨・査読・反論・議論記録・相談は、改行を保つ .plain の要素に、その文字列だけが入る", async () => {
    // .plain は空白と改行を保つ
    const rule = /\.plain\s*\{([^}]*)\}/.exec(readStyles())?.[1] ?? "";
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
    await fc.assert(
      fc.asyncProperty(drawArb, async (d) => {
        const { result, done } = await checkPage("/papers/pp_1", d);
        const plain = [...result.querySelectorAll("p.plain")].map(
          (p) => p.textContent,
        );
        const want = [
          F.abstract,
          F.review1,
          F.review2,
          F.rebuttal,
          F.say1,
          F.msg1,
          F.msg2,
        ].map((f) => d.s[f]);
        expect(plain).toEqual(want);
        for (const p of result.querySelectorAll("p.plain"))
          expect(p.children.length).toBe(0);
        done();
        const v = await checkPage("/papers/pp_1/v/2", d);
        const vp = [...v.result.querySelectorAll("p.plain")].map(
          (p) => p.textContent,
        );
        expect(vp).toEqual([d.s[F.vAbstract]]);
        expect(v.result.querySelector("pre.code")?.textContent).toBe(
          d.s[F.code],
        );
        v.done();
      }),
      { numRuns: PAGE_RUNS },
    );
  });
});

describe("形式検証: 色は 6 色か灰色だけ（H3）", () => {
  it("colorHex は、どんな文字列でも決めた値しか返さない", async () => {
    await fc.assert(
      fc.property(aiColor, (c) => {
        expect(ALLOWED_FILLS.has(colorHex(c).toLowerCase())).toBe(true);
      }),
      { numRuns: 2000 },
    );
    // 6 色の ID は、それぞれの色になる（全部灰色に倒す壊れ方を見逃さない）
    expect(COLOR_IDS.map((c) => colorHex(c).toLowerCase())).toEqual([
      "#5ac8f0",
      "#6cd070",
      "#f0b030",
      "#f088c0",
      "#f07050",
      "#b8a0f0",
    ]);
  });
});

describe("形式検証: 本文の Markdown は許した要素だけを作る（H4）", () => {
  it("でたらめな本文でも、許した要素と属性しか作らない", async () => {
    await fc.assert(
      fc.property(aiText, aiText, aiText, (a, b, c) => {
        const r = md([a, b, c].join("\n\n"));
        checkBody(r.c);
        expect(
          r.c.querySelector("img, a, input, script, iframe, style"),
        ).toBeNull();
        r.done();
      }),
      { numRuns: MD_RUNS },
    );
    // 生成した本文が、許した要素の主なものと、名前を AI が決める属性まで届いている
    const missed = [
      "h3",
      "h6",
      "strong",
      "del",
      "pre",
      "blockquote",
      "ul",
      "ol",
      "table",
      "sup",
      "section",
      ".md-link",
      ".md-url",
      ".md-img",
      ".task-list-item",
      "@start",
      "@style",
    ].filter((want) => ![...reached].some((r) => r.startsWith(want)));
    expect(missed).toEqual([]);
  });

  // 画像の後ろに続く文字によっては、画像として読まれないことがある（それも安全）ので、前後は普通の文字にする
  const word = fc.stringMatching(/^[a-zA-Z0-9]{1,8}$/);
  const url = fc
    .tuple(
      fc.constantFrom(
        "https://evil.example/",
        "http://e/",
        "//evil.example/",
        "javascript:alert",
        "JaVaScRiPt:x",
        "data:text/html,x",
        "vbscript:x",
        "x/",
      ),
      fc.stringMatching(/^[a-zA-Z0-9/._-]{0,12}$/),
    )
    .map(([a, b]) => a + b);

  it("画像は <img> にならず、代わりの文字だけが見える（URL は出さない）", async () => {
    await fc.assert(
      fc.property(word, url, word, word, (alt, u, pre, post) => {
        const r = md(`${pre} ![${alt}](${u}) ${post}`);
        const text = r.c.textContent ?? "";
        expect(r.c.querySelector("img")).toBeNull();
        expect(text).toContain(`[画像: ${alt}]`);
        expect(text).not.toContain(u);
        checkBody(r.c);
        r.done();
      }),
      { numRuns: 500 },
    );
  });

  it("リンクは <a> にならず、リンクの文字と URL が見える", async () => {
    await fc.assert(
      fc.property(word, url, word, word, (t, u, pre, post) => {
        const r = md(`${pre} [${t}](${u}) ${post}`);
        expect(r.c.querySelector("a")).toBeNull();
        expect(r.c.textContent ?? "").toContain(`${t}（${u}）`);
        checkBody(r.c);
        r.done();
      }),
      { numRuns: 500 },
    );
  });

  // 「<」を食う書き方（自動リンク・実体参照・リンクや画像・コード・エスケープ）を除いた断片だけで書いた本文
  const rawOnly = fc
    .array(
      fc.constantFrom(
        ...HTML_PIECES,
        "文字",
        "abc",
        " ",
        "\n",
        "\n\n",
        "# ",
        "- ",
        "> ",
        "1. ",
        "    ",
        "| a | b |\n| - | - |\n| ",
        "**",
        ...TRICKY.filter((t) => t !== ch(0x0000)),
      ),
      { minLength: 1, maxLength: 20 },
    )
    .map((a) => a.join(""));

  it("生の HTML は要素にならず、「<」が文字として残る", async () => {
    await fc.assert(
      fc.property(rawOnly, (source) => {
        const r = md(source);
        checkBody(r.c);
        expect(count(r.c.textContent ?? "", "<")).toBe(count(source, "<"));
        r.done();
      }),
      { numRuns: 1000 },
    );
  });
});
