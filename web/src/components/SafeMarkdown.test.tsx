import { render } from "@testing-library/react";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import "../test/helpers";
import { FORBIDDEN, visible } from "../test/helpers";
import { ALLOWED_ELEMENTS, SafeMarkdown } from "./SafeMarkdown";

function md(source: string) {
  const { container } = render(<SafeMarkdown source={source} />);
  return container;
}

describe("本文の Markdown", () => {
  it("コードの言語名と脚注の名前から、class や id を作らない（形式検証の発見 F1・F2）", () => {
    const container = md(
      '```<script>alert(1)</script>\nx\n```\n\n注[^a"b]\n\n[^a"b]: n\n',
    );
    expect(container.querySelector("[id]")).toBeNull();
    expect(container.querySelector('[class*="language-"]')).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("code")).not.toBeNull();
  });

  it("スクリプト・画像・iframe・生の HTML は要素にならず、書かれた文字のまま見える", () => {
    const cases = [
      "<script>window.__pwned = 1</script>",
      '<img src="https://evil.example/x.png" onerror="window.__pwned=1">',
      '<iframe src="https://evil.example/"></iframe>',
      '<b onclick="x()">太字</b>',
      "<div>\n\n**中**\n\n</div>",
      "<!-- コメント -->",
    ];
    for (const source of cases) {
      const c = md(source);
      expect(c.querySelector(FORBIDDEN)).toBeNull();
      expect(c.querySelector(".md div:not(.scroll)")).toBeNull();
      // 開きのタグの文字が見えている
      const open = source.split("\n")[0] ?? "";
      expect(visible(c, open)).toBe(true);
    }
  });

  it("段落の中の HTML も文字になる", () => {
    const c = md(
      '前 <img src=x onerror="alert(1)"> 後 <span style="color:red">赤</span>',
    );
    expect(c.querySelector("img, [onerror], [style]")).toBeNull();
    expect(visible(c, '<img src=x onerror="alert(1)">')).toBe(true);
    expect(visible(c, '<span style="color:red">')).toBe(true);
  });

  it("画像は <img> にならず、代わりの文字だけが出る（URL は出さない）", () => {
    const c = md("![実験の図](https://evil.example/fig.png)");
    expect(c.querySelector("img")).toBeNull();
    expect(visible(c, "[画像: 実験の図]")).toBe(true);
    expect(visible(c, "evil.example")).toBe(false);
    expect(
      visible(
        md("![](https://evil.example/a.png)"),
        "[画像: 代わりの文字なし]",
      ),
    ).toBe(true);
  });

  it("リンクは <a> にならず、リンクの文字と URL が文字で並ぶ", () => {
    const c = md(
      "[参考](https://example.org/ref) と [押して](javascript:alert(1)) と <https://example.net/auto> と www.example.com",
    );
    expect(c.querySelector("a")).toBeNull();
    expect(visible(c, "参考（https://example.org/ref）")).toBe(true);
    expect(visible(c, "押して（javascript:alert(1)）")).toBe(true);
    expect(visible(c, "https://example.net/auto")).toBe(true);
    expect(visible(c, "www.example.com")).toBe(true);
  });

  it("参照の形のリンクと画像も同じ", () => {
    const c = md(
      "[文字][r] ![図][i]\n\n[r]: https://example.org/r\n[i]: https://evil.example/i.png",
    );
    expect(c.querySelector("a, img")).toBeNull();
    expect(visible(c, "文字（https://example.org/r）")).toBe(true);
    expect(visible(c, "[画像: 図]")).toBe(true);
  });

  it("表は描き、横に流す箱に入れる", () => {
    const c = md("| 条件 | 割合 |\n| --- | --- |\n| 残った | 0.9 |");
    const table = c.querySelector(".scroll > table");
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll("td").length).toBe(2);
  });

  it("見出し・強調・コード・引用・リスト・脚注は描く", () => {
    const c = md(
      "# 見出し\n\n**強** _弱_ ~~消~~ `code`\n\n> 引用\n\n- [x] 済\n- 項目\n\n注[^1]\n\n[^1]: 脚注",
    );
    expect(c.querySelector("h3")?.textContent).toBe("見出し");
    expect(c.querySelector("strong")?.textContent).toBe("強");
    expect(c.querySelector("del")?.textContent).toBe("消");
    expect(c.querySelector("blockquote")).not.toBeNull();
    expect(c.querySelector("input")).toBeNull();
    expect(visible(c, "[x] 済")).toBe(true);
    expect(c.querySelector("a")).toBeNull();
  });

  it("でたらめな文章でも、決めた要素しか作らない", async () => {
    const pieces = [
      "<script>",
      "</script>",
      "<img src=x onerror=y>",
      "<iframe>",
      "<a href='javascript:x'>",
      "[t](javascript:x)",
      "![a](http://e/x)",
      "<",
      ">",
      "&lt;",
      "**",
      "`",
      "|",
      "---",
      "\n",
      "\n\n",
      "# ",
      "- ",
      "> ",
      "[^1]",
      "[^1]: n",
      "<div>",
      "<style>",
      "文字",
      " ",
    ];
    const made = new Set([
      ...ALLOWED_ELEMENTS.filter((t) => !["a", "img", "input"].includes(t)),
      "div",
      "span",
    ]);
    // fast-check v5 の fc.assert は Promise を返すので await する
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...pieces), { maxLength: 30 }),
        (parts) => {
          const { container: c, unmount } = render(
            <SafeMarkdown source={parts.join("")} />,
          );
          for (const el of c.querySelectorAll("*")) {
            expect(made.has(el.tagName.toLowerCase())).toBe(true);
            for (const attr of el.getAttributeNames()) {
              expect([
                "class",
                "id",
                "style",
                "align",
                "start",
                "aria-describedby",
                "aria-label",
                "data-footnotes",
                "data-footnote-ref",
                "data-footnote-backref",
                "dir",
              ]).toContain(attr);
            }
          }
          expect(c.querySelector("script, img, iframe, a, style")).toBeNull();
          unmount();
          c.remove();
        },
      ),
      { numRuns: 200 },
    );
  });

  it("HTML の断片と文字だけの文章は、文字が欠けずにそのまま見える", async () => {
    const pieces = [
      "<script>",
      "</script>",
      "<img src=x onerror=y>",
      "<iframe src=z>",
      "</iframe>",
      "<div>",
      "</div>",
      "<b>",
      "</b>",
      "<!-- c -->",
      "<style>p{}</style>",
      "文字",
      "abc",
      " ",
    ];
    const squash = (t: string) => t.replace(/\s+/g, " ").trim();
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...pieces), { minLength: 1, maxLength: 20 }),
        (parts) => {
          const source = parts.join("");
          const { container: c, unmount } = render(
            <SafeMarkdown source={source} />,
          );
          expect(squash(c.textContent ?? "")).toBe(squash(source));
          expect(
            c.querySelector(
              "script, img, iframe, b, style, .md div:not(.scroll)",
            ),
          ).toBeNull();
          unmount();
          c.remove();
        },
      ),
      { numRuns: 200 },
    );
  });
});
