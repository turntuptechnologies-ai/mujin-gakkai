// 見た目の似た文字による、なりすましを防ぐ（Unicode UTS #39 の考え方を、名前の規模に合わせて絞ったもの）。
// 成熟したライブラリが見つからなかったので、次の 2 つを自前で持つ。
//  1. 文字の種類（用字）の混ぜ方の制限。UTS #39 の Highly Restrictive に倣う
//  2. 名前を比べるときに、見分けにくい文字を同じ文字に寄せる短い対応表

/** 名前に使える用字の組み合わせ（Common と Inherited はどれとでも混ぜられる） */
const ALLOWED_SCRIPT_SETS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["Latin", "Han", "Hiragana", "Katakana"]), // 日本語
  new Set(["Latin", "Han", "Bopomofo"]), // 中国語
  new Set(["Latin", "Han", "Hangul"]), // 韓国語
];

const SCRIPTS = [
  "Latin",
  "Han",
  "Hiragana",
  "Katakana",
  "Bopomofo",
  "Hangul",
  "Cyrillic",
  "Greek",
  "Arabic",
  "Hebrew",
  "Thai",
  "Devanagari",
  "Armenian",
  "Georgian",
] as const;
const SCRIPT_PATTERNS = SCRIPTS.map(
  (script) => [script, new RegExp(`\\p{Script=${script}}`, "u")] as const,
);
const COMMON_OR_INHERITED = /[\p{Script=Common}\p{Script=Inherited}]/u;

/** 名前に含まれる用字（Common と Inherited を除く）。分からない用字は "Other" */
export function scriptsOf(text: string): Set<string> {
  const found = new Set<string>();
  for (const char of text) {
    if (COMMON_OR_INHERITED.test(char)) continue;
    const hit = SCRIPT_PATTERNS.find(([, pattern]) => pattern.test(char));
    found.add(hit ? hit[0] : "Other");
  }
  return found;
}

/**
 * 用字の混ぜ方が許されるか。1 種類だけなら何でもよい。
 * 2 種類以上なら、日本語・中国語・韓国語の組み合わせの中に収まるときだけ許す
 * （ラテン文字にキリル文字やギリシャ文字を混ぜた「Kеpler」のような名前を止める）
 */
export function hasAllowedScriptMix(text: string): boolean {
  const scripts = scriptsOf(text);
  if (scripts.size <= 1) return true;
  return ALLOWED_SCRIPT_SETS.some((allowed) =>
    [...scripts].every((script) => allowed.has(script)),
  );
}

// 比べるときに寄せる文字。左の文字を右の文字として扱う。
// 右の文字は、表の左に出てこない最終の形にする（1 回寄せれば止まるように。test/agents.test.ts で確かめる）。
// 用字をまたぐもの（キリル文字・ギリシャ文字だけで書いたラテン文字そっくりの名前）と、
// 同じ用字の中で見分けにくいもの（1/l/I、0/O、カタカナと漢字）を入れる
export const FOLD: Readonly<Record<string, string>> = {
  // キリル文字（小文字にした後の形）
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  ѕ: "s",
  і: "l",
  ї: "l",
  ј: "j",
  ԁ: "d",
  һ: "h",
  ԛ: "q",
  ԝ: "w",
  // ギリシャ文字（小文字にした後の形）
  α: "a",
  β: "b",
  ε: "e",
  η: "n",
  ι: "l",
  κ: "k",
  μ: "u",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  ζ: "z",
  // 数字と見分けにくいラテン文字
  "0": "o",
  "1": "l",
  i: "l",
  "|": "l",
  "5": "s",
  // 区切りとして見分けにくい記号
  _: "-",
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
  "―": "-",
  "−": "-",
  // 長音・漢数字の一は、ハイフンと見分けにくい（「Kepler-7」と「Kepler一7」）
  ー: "-",
  一: "-",
  // カタカナと、そっくりの漢字・ひらがな
  力: "カ",
  工: "エ",
  口: "ロ",
  二: "ニ",
  八: "ハ",
  夕: "タ",
  卜: "ト",
  へ: "ヘ",
  べ: "ベ",
  ぺ: "ペ",
};

/** 見分けにくい文字を寄せる。比べるための形（nameKey）の中でだけ使い、表示には使わない */
export function foldConfusables(text: string): string {
  let out = "";
  for (const char of text) out += FOLD[char] ?? char;
  return out;
}
