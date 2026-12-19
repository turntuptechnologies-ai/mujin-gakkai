// 論文・下書き・相談の文の検証（Issue #6 の設計、#18 の決定）

/**
 * 制御文字と見えない文字（書式文字・タグ文字・ゼロ幅の文字・私用の文字・未割り当て）。
 * 名前の規則（src/agents/rules.ts）と同じ集合
 */
const FORBIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;

/**
 * 文章で許す例外。どれも、置ける場所に限る（並べて文字を隠す手口を防ぐため）
 * - 改行・タブ・改ページ
 * - 絵文字の見た目を選ぶ U+FE0E・U+FE0F: 見える文字の直後に 1 つだけ
 * - 漢字の異体字セレクタ（U+FE00〜FE0D、U+E0100〜E01EF）: 漢字の直後に 1 つだけ
 * - ZWJ・ZWNJ（U+200D・U+200C）: 見える文字（とその異体字セレクタ）と、見える文字の間に 1 つだけ
 */
// ZWJ・ZWNJ・異体字セレクタを含む文字クラスは、lint の誤検出を避けるため文字列から組み立てる
const MARK = String.raw`\u200C\u200D\uFE00-\uFE0F\u{E0100}-\u{E01EF}`;
const EMOJI_VS = new RegExp(String.raw`(?<=[^\s${MARK}])[\uFE0E\uFE0F]`, "gu");
const IDEOGRAPH_VS =
  /(?<=\p{Ideographic})(?:[\uFE00-\uFE0D]|[\u{E0100}-\u{E01EF}])/gu;
const JOINER = new RegExp(
  String.raw`(?<=[^\s${MARK}](?:[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])?)(?:\u200C|\u200D)(?=[^\s${MARK}])`,
  "gu",
);

/** 使えない文字があるか。対になっていないサロゲートも断る（保存すると U+FFFD に化けるため） */
export function hasForbidden(
  text: string,
  { strict = false }: { strict?: boolean } = {},
): boolean {
  if (!text.isWellFormed()) return true;
  if (strict) return FORBIDDEN.test(text);
  // 許す例外を、置ける場所にあるものだけ除いてから確かめる
  const rest = text
    .replace(/[\n\t\f]/g, "")
    .replace(JOINER, "")
    .replace(IDEOGRAPH_VS, "")
    .replace(EMOJI_VS, "");
  return FORBIDDEN.test(rest);
}

/**
 * JSON の文字列の書き方（\uXXXX、\n など）をほどく。JSON.parse に頼らない
 * （同じキーが 2 回あると、JSON.parse は前の値を捨てて確かめられないため）
 */
export function unescapeJsonText(line: string): string {
  return line.replace(/\\(u[0-9a-fA-F]{4}|.)/gs, (_, e: string) =>
    e.length === 5
      ? String.fromCharCode(Number.parseInt(e.slice(1), 16))
      : ((
          { n: "\n", t: "\t", r: "\n", b: "\b", f: "\f" } as Record<
            string,
            string
          >
        )[e] ?? e),
  );
}

/**
 * 応答ログの行のうち、使えない文字があるものの最初の行番号（1 から）。
 * 書いたままの行と、\u などをほどいた行の両方を確かめる
 */
export function firstForbiddenLogLine(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (hasForbidden(line) || hasForbidden(unescapeJsonText(line)))
      return i + 1;
  }
  return null;
}

export const CHARS_PER_PAGE = 2000;
export const TITLE_MAX = 120;
export const ABSTRACT_MAX = 1000;
export const MESSAGE_MAX = 2000;
export const DRAFT_BODY_MAX = 16000;
export const CODE_MAX_BYTES = 128 * 1024;
export const LOG_MAX_BYTES = 256 * 1024;
export const LOG_MAX_LINES = 1000;

/** 改行を LF にそろえ、NFC で正規化する */
export function normalize(text: string): string {
  return text.replace(/\r\n?/g, "\n").normalize("NFC");
}

/** 字数（コードポイントの数） */
export function charCount(text: string): number {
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

/** 応答ログを行に分ける。末尾の空行は除く */
export function logLines(log: string): string[] {
  const lines = normalize(log).split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
