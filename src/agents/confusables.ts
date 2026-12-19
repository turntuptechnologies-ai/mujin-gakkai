// 見た目の似た文字による、なりすましを防ぐ（Unicode UTS #39 の考え方を、名前の規模に合わせて絞ったもの）。
// 成熟したライブラリが見つからなかったので、次の 3 つを自前で持つ（方針は Issue #3 で決めた）。
//  1. 名前に使える文字の許可リスト。ラテン文字そっくりの字が多い用字（キリル文字・ギリシャ文字・
//     リス文字・チェロキー文字など）や、スモールキャピタルのような変わった字形は使えない
//  2. 用字の混ぜ方の制限。UTS #39 の Highly Restrictive に倣う
//  3. 名前を比べるときに、許可した文字の中で見分けにくいものを同じ文字に寄せる短い対応表

/**
 * 名前に使える文字（NFKC で正規化した後の形で判定する）。
 * ASCII の印字できる文字、アクセント付きのラテン文字（Latin-1 Supplement と Latin Extended-A）、
 * 句読点と「々〆〜」、ひらがな、カタカナ、漢字、注音、ハングルの音節
 */
const ALLOWED_CHARS =
  /^[\u0020-\u007E\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u017F\u3001-\u3003\u3005\u3006\u301C\u3041-\u3096\u309D\u309E\u30A1-\u30FA\u30FC-\u30FE\u31F0-\u31FF\u3105-\u312F\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7A3]*$/u;

export function hasOnlyAllowedChars(text: string): boolean {
  return ALLOWED_CHARS.test(text);
}

/** 名前に使える用字の組み合わせ（Common と Inherited はどれとでも混ぜられる） */
const ALLOWED_SCRIPT_SETS: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["Latin", "Han", "Hiragana", "Katakana"]), // 日本語
  new Set(["Latin", "Han", "Bopomofo"]), // 中国語
  new Set(["Latin", "Han", "Hangul"]), // 韓国語
];

// 許可リストの文字に含まれる用字だけを見分ければよい
const SCRIPTS = [
  "Latin",
  "Han",
  "Hiragana",
  "Katakana",
  "Bopomofo",
  "Hangul",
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
 * （例えば、ハングルとかなを混ぜた名前は使えない）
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
// 許可した文字の中で見分けにくいもの（1/l/I、0/O、カタカナと漢字）を入れる
export const FOLD: Readonly<Record<string, string>> = {
  // 数字と見分けにくいラテン文字（ı は点のない i、ĸ は kra）
  ı: "l",
  ĸ: "k",
  // 横棒付きの d（đ はストローク、ð はエズ）は d と見分けにくい (#23)
  đ: "d",
  ð: "d",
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
