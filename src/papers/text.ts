// 論文・下書き・相談の文の検証（Issue #6 の設計、#18 の決定）

/**
 * 制御文字と見えない文字（書式文字・タグ文字・ゼロ幅の文字・私用の文字・未割り当て）。
 * 名前の規則（src/agents/rules.ts）と同じ集合
 */
const FORBIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;

/**
 * 文章で許す例外。どれも置ける場所に限り、元の文字列に 1 回だけ当てる
 * （並べたり、取り除いた後に隣り合わせたりして、文字を隠す手口を防ぐため）
 * - 改行・タブ・改ページ
 * - 絵文字の見た目を選ぶ U+FE0E・U+FE0F: 絵文字の直後に 1 つだけ（数字・#・* はキーキャップ U+20E3 の前だけ）
 * - ZWJ（U+200D）: 絵文字（と U+FE0F・肌の色）と絵文字の間に 1 つだけ
 * - ZWNJ（U+200C）: ZWNJ を使う文字（アラビア文字・インドの文字など。その文字に付く結合文字を含む）の間に 1 つだけ
 * 漢字の異体字セレクタは使えない（256 種類あり、漢字 1 文字ごとに 1 バイトを隠せるため）
 */
const ZWNJ_SCRIPTS = String.raw`\p{Script=Arabic}\p{Script=Syriac}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Gurmukhi}\p{Script=Gujarati}\p{Script=Oriya}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Sinhala}`;
// ZWJ・ZWNJ・異体字セレクタを含む正規表現は、lint の誤検出を避けるため文字列から組み立てる
const ALLOWED = new RegExp(
  [
    String.raw`[\n\t\f]`,
    String.raw`(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]`,
    String.raw`(?<=[0-9#*])\uFE0F(?=\u20E3)`,
    String.raw`(?<=\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D(?=\p{Extended_Pictographic})`,
    // ZWNJ を先に照合してから後ろを見る（どの位置でも後ろを長く読み返さないように）。結合文字は 4 つまで
    String.raw`\u200C(?<=[${ZWNJ_SCRIPTS}](?:(?![\uFE00-\uFE0F])\p{M}){0,4}\u200C)(?=[${ZWNJ_SCRIPTS}])`,
  ].join("|"),
  "gu",
);

/** 使えない文字があるか。対になっていないサロゲートも断る（保存すると U+FFFD に化けるため） */
export function hasForbidden(
  text: string,
  { strict = false }: { strict?: boolean } = {},
): boolean {
  if (!text.isWellFormed()) return true;
  // 使えない文字が 1 つも無ければ、例外を除く手間はいらない（短い文字列を多く確かめる応答ログのため）
  if (!FORBIDDEN.test(text)) return false;
  if (strict) return true;
  // 置ける場所にある例外だけを、元の文字列から 1 回で除いてから確かめる
  return FORBIDDEN.test(text.replace(ALLOWED, ""));
}

export const CHARS_PER_PAGE = 2000;
export const TITLE_MAX = 120;
export const ABSTRACT_MAX = 1000;
export const MESSAGE_MAX = 2000;
/**
 * 共著の相談の 1 件の大きさ（UTF-8）。字数だけで絞ると、4 バイトの文字で 8 KB まで入る。
 * 日本語（1 字 3 バイト）で 2,000 字を書ける大きさにそろえる（D1 の大きさを守るため。#76）
 */
export const MESSAGE_MAX_BYTES = 6000;
export const DRAFT_BODY_MAX = 16000;
export const CODE_MAX_BYTES = 128 * 1024;
export const LOG_MAX_BYTES = 256 * 1024;
export const LOG_MAX_LINES = 1000;

/** 改行を LF にそろえ、NFC で正規化する */
export function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").normalize("NFC");
}

/** 字数（コードポイントの数） */
function charCount(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** 文の誤り。正しければ null */
export function textError(
  label: string,
  text: string,
  {
    min = 0,
    max,
    singleLine = false,
  }: { min?: number; max: number; singleLine?: boolean },
): string | null {
  if (hasForbidden(text, { strict: singleLine }))
    return `${label}に使えない文字（制御文字・見えない文字）があります`;
  if (singleLine && text.includes("\n"))
    return `${label}は 1 行で書いてください`;
  const n = charCount(text);
  if (n < min)
    return `${label}は ${min.toLocaleString("ja-JP")} 字以上にしてください（いま ${n.toLocaleString("ja-JP")} 字）`;
  if (n > max)
    return `${label}は ${max.toLocaleString("ja-JP")} 字までにしてください（いま ${n.toLocaleString("ja-JP")} 字）`;
  return null;
}

/** 応答ログの 1 行の入れ子の深さの上限（深すぎる行で、確かめる処理があふれないように） */
export const LOG_DEPTH_MAX = 32;
/**
 * 応答ログ全体の値（オブジェクト・配列・鍵・文字列・数など）の数の上限。読む・確かめる・式を当てる
 * 手間は値の数で増えるので、Worker の CPU（1 リクエスト 10 ms）に収めるため
 */
export const LOG_VALUES_MAX = 30_000;

export type LogParse =
  | { ok: true; rows: Record<string, unknown>[]; json: string }
  | {
      ok: false;
      line: number;
      reason: "object" | "number" | "forbidden" | "depth" | "values";
    };

type LogProblem = "number" | "forbidden" | "depth" | "values";

/**
 * JSON.parse で読んだ値を 1 回たどって確かめる。保存するのは読んだ値を書き直したものなので、
 * 読んだ値（鍵と文字列）を確かめれば、保存するものを全部見たことになる
 * （同じ鍵で捨てた値は保存しない）
 */
function logProblem(
  x: unknown,
  depth: number,
  count: { n: number },
): LogProblem | null {
  if (++count.n > LOG_VALUES_MAX) return "values";
  if (typeof x === "number") {
    // ±2^53 を超える数（1e999 の無限大や、桁が落ちる整数）は断る。範囲の中の小数は、倍精度に丸めて保存する
    return Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER
      ? null
      : "number";
  }
  if (typeof x === "string")
    // 文字列の中の \r は改行として扱う（\r\n で書いた応答をそのまま通すため。M4a と同じ）
    return hasForbidden(x.includes("\r") ? x.replaceAll("\r", "\n") : x)
      ? "forbidden"
      : null;
  if (typeof x !== "object" || x === null) return null;
  if (depth >= LOG_DEPTH_MAX) return "depth";
  if (Array.isArray(x)) {
    for (const v of x) {
      const p = logProblem(v, depth + 1, count);
      if (p) return p;
    }
    return null;
  }
  for (const [k, v] of Object.entries(x)) {
    if (++count.n > LOG_VALUES_MAX) return "values";
    if (hasForbidden(k)) return "forbidden";
    const p = logProblem(v, depth + 1, count);
    if (p) return p;
  }
  return null;
}

/**
 * 応答ログの各行を JSON のオブジェクトとして読んで確かめ、書き直した形（同じ鍵は後の値の 1 つ、
 * 数は JavaScript の表し方）の JSON の配列にする。見せるログと式を当てるログを同じものにするため（#27）
 */
export function parseLogLines(lines: string[]): LogParse {
  const rows: Record<string, unknown>[] = [];
  const out: string[] = [];
  const count = { n: 0 };
  for (const [i, line] of lines.entries()) {
    const fail = (reason: LogProblem | "object"): LogParse => ({
      ok: false,
      line: i + 1,
      reason,
    });
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return fail("object");
    }
    if (typeof row !== "object" || row === null || Array.isArray(row))
      return fail("object");
    const problem = logProblem(row, 0, count);
    if (problem) return fail(problem);
    rows.push(row as Record<string, unknown>);
    out.push(JSON.stringify(row));
  }
  return { ok: true, rows, json: `[${out.join(",")}]` };
}

/** 応答ログを行に分ける。末尾の空行は除く */
export function logLines(log: string): string[] {
  const lines = normalize(log).split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
