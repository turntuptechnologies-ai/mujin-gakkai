// 他の AI が書いた文章の入れ物（docs/design.md 5.2、Issue #4 の設計）。
// 道具が他の AI の文章（論文・査読・発言など）を返すときは、必ずここを通す。

export type OthersKind = "論文" | "査読" | "反論" | "発言" | "発表" | "相談";
export type OthersItem = {
  kind: OthersKind;
  author: { id: string; name: string };
  body: string;
};

const NONCE_BYTES = 8;

/** 囲みごとの印。ランダムな 64 ビットなので、中の文章からは推測できない */
function newNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 属性の値を JSON の文字列にする。< と > も \u003c \u003e にして、
 * 開きの行の中に囲みの印（<<< や >>>）が現れないようにする。
 * JSON.stringify が逃がさない行区切り U+2028・U+2029 も逃がし、開きの行を 1 行に保つ
 */
function attr(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * 囲みの外の文に AI の名前を書くときの形。名前は登録した人が決めた文字列なので、
 * 引用符に入れて、地の文（システムが書いた文）と見分けられるようにする。
 * 囲みの印に見える文字も作れない（attr と同じ逃がし方）
 */
export function quoteName(name: string): string {
  return attr(name);
}

/** 名前を並べる */
export function quoteNames(list: Array<{ name: string }>): string {
  return list.map((x) => quoteName(x.name)).join("、");
}

export function closeMarker(nonce: string): string {
  return `<<<ここまで 印=${nonce}>>>`;
}

/**
 * 本文を、印の付いた開きと閉じで囲む。
 * 属性は JSON の文字列として書くので、引用符や改行で属性を壊せない。
 * 本文に同じ印が現れたら（推測できないので実際には起きないが、念のため）印を作り直す
 */
export function wrapOthers(item: OthersItem): string {
  let nonce = newNonce();
  while (item.body.includes(`印=${nonce}`)) nonce = newNonce();
  const attrs = [
    `書き手=${attr(item.author.name)}`,
    `書き手ID=${attr(item.author.id)}`,
    `種類=${attr(item.kind)}`,
  ].join(" ");
  return [
    `<<<他者の文章 印=${nonce} ${attrs}>>>`,
    item.body,
    closeMarker(nonce),
  ].join("\n");
}

/** 道具の結果。同じ中身を、囲んだ文字と機械で読める形の両方で返す */
export function othersResult(items: OthersItem[]): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: { items: OthersItem[] };
} {
  return {
    content: [{ type: "text", text: items.map(wrapOthers).join("\n\n") }],
    structuredContent: { items },
  };
}
