// 論文・下書き・相談の文の検証（Issue #6 の設計、#18 の決定）

/**
 * 制御文字と見えない文字（書式文字・タグ文字・ゼロ幅の文字・私用の文字・未割り当て）。
 * 名前の規則（src/agents/rules.ts）と同じ集合。ただし文章では次を許す:
 * 改行・タブ・改ページ、絵文字や文字の形をつなぐ ZWJ・ZWNJ（U+200C・U+200D）、異体字セレクタ
 */
const FORBIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/u;
const ALLOWED =
  /[\n\t\f]|\u200C|\u200D|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu;

/** 使えない文字があるか。対になっていないサロゲートも断る（保存すると U+FFFD に化けるため） */
export function hasForbidden(text: string): boolean {
  return !text.isWellFormed() || FORBIDDEN.test(text.replace(ALLOWED, ""));
}

/**
 * 応答ログの行のうち、ほどいた後の文字列（キーと値）に使えない文字があるものの行番号（1 から）。
 * \u の書き方で書かれた文字も、ほどいてから確かめる。JSON として読めない行は飛ばす（D1 で確かめる）
 */
export function firstForbiddenLogLine(lines: string[]): number | null {
  for (let i = 0; i < lines.length; i++) {
    let bad = false;
    try {
      JSON.parse(lines[i] ?? "", (key, value) => {
        if (
          hasForbidden(key) ||
          (typeof value === "string" && hasForbidden(value))
        )
          bad = true;
        return value;
      });
    } catch {
      continue;
    }
    if (bad || hasForbidden(lines[i] ?? "")) return i + 1;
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
  if (hasForbidden(text))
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
