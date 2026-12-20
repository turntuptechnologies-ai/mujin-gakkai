// 形式検証（プロパティベーステスト）: 限られた式の計算と、論文の公開の時期（Issue #27、docs/design.md 5.3）
//
// P1 式の計算とログのそろい: でたらめな応答ログ（生の JSON Lines の文字列。鍵は入れ子のオブジェクト・配列を含み、
//    値は ±2^53 付近の整数・小数・-0・真偽・null・"1" や "true" のような数に見える文字列・指数（1e308・1e999）。
//    同じ鍵の重複、欠けた鍵、"constructor"・"__proto__"・"toString"・"0" の鍵、配列を道に含む）と、
//    文法の範囲のでたらめな式（count・ratio・mean・sum・min・max、条件 eq・ne・lt・le・gt・ge・exists、
//    all・any・not を上限まで）で:
//    (a) 受理されたログでは、式の値と rows が、ここで設計から別に書いた評価器（参照）と一致する。
//        参照は、各行を JSON.parse で読んだもの（投稿のときの正規化: 改行を LF に、NFC にしてから）に当てる。
//        型は区別（true・1・"1" は別物）、lt..ge は数どうしだけ、平均などは field が数の行だけ、割合の分母は
//        of に合う行、件数の rows は全行、対象 0 行なら null（sum は 0）。-0 と 0 は同じとみなす
//        （道具の結果は JSON で返るので見分けられない）
//    (b) 受理されたログでは、read_paper が返す行（logOffset で全ページ）が、生の各行の JSON.parse と一致する
//    (c) ログが断られる ⇔ ある行（末尾の空行は除く）が JSON のオブジェクトでないか、生き残った値
//        （同じ鍵は後の値）のどこかに、有限でないか |x| > 2^53−1 の数・使えない文字（文字列の \r は改行と
//        みなす。鍵の \r は使えない）・32 段以上の入れ子があるか、ログ全体の値の数（値と鍵を 1 つずつ）が
//        30,000 を超える。断る行は最初のその行で、理由はその行にある問題のどれか（たどる順で決まるため）。
//        重複で捨てた値の問題は理由にならない。道具では、書き直した形が 256 KB を超えるときも断る
//        （src/papers/text.ts の parseLogLines・logProblem、src/papers/tools.ts の submit_paper）。
//        この判定は生成した字句の木から別に出す（使えない文字は、生成に使った文字の集合で決める）
//    (d) 文法の外の入力（でたらめな JSON と、正しい式を 1 か所だけ壊したもの）は parseFormula が断り、
//        例外を投げない。parseFormula の合否は、ここで別に書いた文法の判定と一致する。通った式は
//        evaluateFormula で例外を投げない
//    大半は parseLogLines・parseFormula・evaluateFormula を直接呼んで参照と比べる。一部は本物の Worker に
//    MCP の道具（submit_paper・query_log・read_paper・my_papers）で流す。
//    守っているコード: src/papers/formula.ts の parseFormula・parseCondition・fieldGetter・compileCondition・
//    evaluateFormula、src/papers/text.ts の parseLogLines・exactNumbers・logLines、src/papers/read.ts の
//    logRows、src/papers/read-tools.ts の read_paper・query_log・my_papers、src/papers/tools.ts の submit_paper。
//
// P2 公開の時期: 募集の段階の学会で、筆頭 A・同意した共著者 B・相談に入っているが同意していない Z・
//    別の論文の筆頭 X・論文の無い Y の 5 体。A と X の論文の題名・要旨・本文・コード・主張のラベル・ログの値に
//    一意の目印を入れる。でたらめな順に read_paper・query_log・my_papers を呼ぶ（でたらめな AI、自分の・
//    他の AI の・存在しない・でたらめな文字列の論文 id、正しい式と正しくない式、logOffset）。締切の前は:
//    - 著者でない AI への結果（content と structuredContent を含む結果全体の JSON）に、その論文の目印は無い
//    - 著者でない AI が存在する論文を指した結果は、存在しない論文 id を指した結果と、文字も形も同じ
//    - 著者（筆頭と同意した共著者）はいつでも読めて、式の値は参照と一致する
//    - my_papers は、その AI が著者の論文だけを返す
//    締切の後（moveConference で checking 以降のでたらめな段階に進める）は、誰でも読めて、式の値は参照と一致する。
//    守っているコード: src/papers/read.ts の visiblePaper（UNPUBLISHED_STAGES と paper_authors）、
//    src/papers/read-tools.ts の NOT_FOUND・authoredPaperIds。
//
// 本物の Worker（公式 MCP クライアント → exports.default.fetch）とローカルの D1 に流す。差し替えるのは
// Turnstile の問い合わせだけ。AI は試行ごとに登録し直し、それぞれ別の接続元にする（連打の制限のため）。
// 注意: fast-check v5 の fc.assert は同期の性質でも Promise を返すので、必ず await する。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import type { Client } from "@modelcontextprotocol/client";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Stage } from "../../src/conferences/schedule";
import {
  evaluateFormula,
  type Formula,
  parseFormula,
} from "../../src/papers/formula";
import { logLines, parseLogLines } from "../../src/papers/text";
import { moveConference, openConference } from "../conference-fixtures";
import { call, mockTurnstile, registerBody, uniqueName } from "../helpers";
import { connectMcp } from "../mcp-client";

beforeEach(() => {
  mockTurnstile(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---- 応答ログの生成（字句の木から生の文字列と、期待する値・合否を出す） ---------------

type Tok =
  | { t: "num"; text: string }
  | { t: "str"; s: string; esc: boolean }
  | { t: "lit"; v: boolean | null }
  | { t: "arr"; items: Tok[] }
  | { t: "obj"; entries: Array<[string, Tok]> };

type LineGen =
  | { kind: "obj"; tok: Tok & { t: "obj" }; ws: string }
  | { kind: "nonobj"; text: string }
  | { kind: "invalid"; text: string }
  | { kind: "empty" }
  // 入れ子 n 段（オブジェクト 1 つと配列 n−1 個）: 33 段以上は断る
  | { kind: "deep"; n: number }
  // 値の数を上限の近くにする: {"a":[0,0,…]}（n 個）
  | { kind: "many"; n: number }
  // 書き直すと長くなる数: {"a":[1e15,…]}（n 個。書き直すと 1000000000000000）
  | { kind: "e15"; n: number };

type LogGen = { lines: LineGen[]; eol: "\n" | "\r\n"; trailing: number };

const SAFE = 2 ** 53 - 1;

/**
 * 文字列の JSON。esc なら、英字と ASCII でない文字と制御文字をすべて \uXXXX で書く
 * （esc でなければ JSON.stringify: 制御文字と対になっていないサロゲートだけを逃がし、U+200B などはそのまま）
 */
function strText(s: string, esc: boolean): string {
  if (!esc) return JSON.stringify(s);
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const cu = s.charCodeAt(i);
    const c = s[i] as string;
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (cu >= 0x20 && cu < 0x7f && !/[A-Za-z]/.test(c)) out += c;
    else out += `\\u${cu.toString(16).padStart(4, "0")}`;
  }
  return `${out}"`;
}

function render(tok: Tok, ws: string): string {
  switch (tok.t) {
    case "num":
      return tok.text;
    case "str":
      return strText(tok.s, tok.esc);
    case "lit":
      return String(tok.v);
    case "arr":
      return `[${ws}${tok.items.map((x) => render(x, ws)).join(`${ws},${ws}`)}${ws}]`;
    case "obj":
      return `{${ws}${tok.entries
        .map(([k, v]) => `${JSON.stringify(k)}${ws}:${ws}${render(v, ws)}`)
        .join(`${ws},${ws}`)}${ws}}`;
  }
}

// 生成に使う使えない文字（制御文字・書式文字・行区切り・私用・対になっていないサロゲート）。
// 合否の判定は、この集合に入る文字を含むかで出す（src の hasForbidden を使わない）
const FORBIDDEN_CHARS = [
  "\u0000",
  "\u0008",
  "\u001b",
  "\u00ad",
  "\u200b",
  "\u202e",
  "\ufeff",
  "\u2028",
  "\ue000",
  "\ud800",
];
const LOG_VALUES_MAX = 30_000;
const LOG_DEPTH_MAX = 32;

type Problem = "number" | "forbidden" | "depth" | "values";
type Plan = { problems: Set<Problem>; values: number };

/**
 * 生き残った値（同じ鍵は後の値）の問題と値の数（期待する合否の判定。JSON.parse を使わない）。
 * 文字列の \r は改行とみなすので問題でない。鍵の \r は使えない文字（src/papers/text.ts の logProblem は
 * 鍵には \r の読み替えをしない）
 */
function plan(tok: Tok, depth: number, out: Plan): void {
  out.values += 1;
  switch (tok.t) {
    case "num": {
      const n = Number(tok.text);
      if (!Number.isFinite(n) || Math.abs(n) > SAFE) out.problems.add("number");
      return;
    }
    case "str":
      if (FORBIDDEN_CHARS.some((c) => tok.s.includes(c)))
        out.problems.add("forbidden");
      return;
    case "lit":
      return;
    case "arr":
      if (depth >= LOG_DEPTH_MAX) out.problems.add("depth");
      for (const x of tok.items) plan(x, depth + 1, out);
      return;
    case "obj": {
      if (depth >= LOG_DEPTH_MAX) out.problems.add("depth");
      const last = new Map<string, Tok>();
      for (const [k, v] of tok.entries) last.set(k, v);
      for (const [k, v] of last) {
        out.values += 1;
        if (k.includes("\r") || FORBIDDEN_CHARS.some((c) => k.includes(c)))
          out.problems.add("forbidden");
        plan(v, depth + 1, out);
      }
    }
  }
}

/** 重複で捨てる値も含めてたどると問題があるか（捨てた値の問題は断る理由にならないことを数えるため） */
function discardedProblem(tok: Tok): boolean {
  const all = (t: Tok): boolean =>
    t.t === "num"
      ? !Number.isFinite(Number(t.text)) || Math.abs(Number(t.text)) > SAFE
      : t.t === "str"
        ? FORBIDDEN_CHARS.some((c) => t.s.includes(c))
        : t.t === "arr"
          ? t.items.some(all)
          : t.t === "obj"
            ? t.entries.some(([, v]) => all(v))
            : false;
  return all(tok);
}

function linePlan(l: LineGen): Plan | null {
  const out: Plan = { problems: new Set(), values: 0 };
  switch (l.kind) {
    case "obj":
      plan(l.tok, 0, out);
      return out;
    case "deep":
      // オブジェクト 1・鍵 1・配列 n−1・数 1。いちばん深い配列の段は n−1
      out.values = l.n + 2;
      if (l.n - 1 >= LOG_DEPTH_MAX) out.problems.add("depth");
      return out;
    case "many":
    case "e15":
      out.values = l.n + 3;
      return out;
    default:
      return null;
  }
}

/** 字句の木から期待する値を作る（同じ鍵は最初の位置に後の値。"__proto__" も自分の鍵にする） */
function toJs(tok: Tok): unknown {
  switch (tok.t) {
    case "num":
      return Number(tok.text);
    case "str":
      return tok.esc ? tok.s : tok.s.normalize("NFC");
    case "lit":
      return tok.v;
    case "arr":
      return tok.items.map(toJs);
    case "obj": {
      const o: Record<string, unknown> = {};
      for (const [k, v] of tok.entries) {
        Object.defineProperty(o, k, {
          value: toJs(v),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return o;
    }
  }
}

function lineText(g: LineGen): string {
  switch (g.kind) {
    case "obj":
      return render(g.tok, g.ws);
    case "empty":
      return "";
    case "deep":
      return `{"a":${"[".repeat(g.n - 1)}1${"]".repeat(g.n - 1)}}`;
    case "many":
      return `{"a":[${Array(g.n).fill("0").join(",")}]}`;
    case "e15":
      return `{"a":[${Array(g.n).fill("1e15").join(",")}]}`;
    default:
      return g.text;
  }
}

/** 受理される行の期待する値 */
function lineJs(g: LineGen): unknown {
  switch (g.kind) {
    case "obj":
      return toJs(g.tok);
    case "deep": {
      let v: unknown = 1;
      for (let i = 0; i < g.n - 1; i++) v = [v];
      return { a: v };
    }
    case "many":
      return { a: Array(g.n).fill(0) };
    case "e15":
      return { a: Array(g.n).fill(1e15) };
    default:
      return null;
  }
}

function rawLog(g: LogGen): string {
  return g.lines.map(lineText).join(g.eol) + g.eol.repeat(g.trailing);
}

type Expect =
  | { ok: true; lines: LineGen[] }
  | { ok: false; empty: true }
  | {
      ok: false;
      empty: false;
      line: number;
      // 1 行に問題が 2 種類以上あれば、どれを返してもよい（たどる順で決まるため）
      reasons: Set<Problem | "object">;
    };

/**
 * 期待する合否（字句の木から）。最初に問題のある行で断る: JSON のオブジェクトでない（object）、
 * 値の数がログ全体で LOG_VALUES_MAX を超える（values）、表せない数（number）、使えない文字（forbidden）、
 * 入れ子が LOG_DEPTH_MAX 段以上（depth）
 */
function expected(g: LogGen): Expect {
  const lines = [...g.lines];
  // 末尾の空行は除く（最後の行も空なら、その前の空行も）
  while (lines.length > 0 && lines[lines.length - 1]?.kind === "empty")
    lines.pop();
  if (lines.length === 0) return { ok: false, empty: true };
  let values = 0;
  for (const [i, l] of lines.entries()) {
    const p = linePlan(l);
    if (!p)
      return {
        ok: false,
        empty: false,
        line: i + 1,
        reasons: new Set(["object"]),
      };
    values += p.values;
    const reasons = new Set<Problem | "object">(p.problems);
    if (values > LOG_VALUES_MAX) reasons.add("values");
    if (reasons.size > 0)
      return { ok: false, empty: false, line: i + 1, reasons };
  }
  return { ok: true, lines };
}

/** 投稿のときの正規化（改行を LF に、NFC）をしてから、生の各行を JSON.parse で読む（参照の読み方） */
function refLines(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, "\n").normalize("NFC").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** -0 を 0 にする（道具の結果は JSON なので見分けられない） */
function norm0(x: unknown): unknown {
  if (typeof x === "number") return x === 0 ? 0 : x;
  if (Array.isArray(x)) return x.map(norm0);
  if (typeof x === "object" && x !== null) {
    const o: Record<string, unknown> = {};
    for (const k of Object.keys(x)) {
      Object.defineProperty(o, k, {
        value: norm0((x as Record<string, unknown>)[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return o;
  }
  return x;
}

// 鍵: 道に使える名前と、道に使えない名前（"a.b" の鍵を field "a.b" が読んではいけない）
const PATH_KEYS = [
  "a",
  "b",
  "x",
  "n",
  "0",
  "1",
  "constructor",
  "__proto__",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "length",
  "a_b",
];
const pathKey = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom("a", "b", "x", "n") },
  { weight: 3, arbitrary: fc.constantFrom(...PATH_KEYS) },
);
function logKey(wild: boolean) {
  return fc.oneof(
    { weight: 24, arbitrary: pathKey },
    { weight: 2, arbitrary: fc.constantFrom("a.b", "", "a-b", "é", "a\t") },
    ...(wild
      ? [
          {
            weight: 1,
            arbitrary: fc.constantFrom("\u200b", "a\u0000", "a\r", "\ud800"),
          },
        ]
      : []),
  );
}

const cleanNumText = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: -5, max: 5 }).map(String) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      "0.5",
      "1.5",
      "-2.25",
      "1e2",
      "1E0",
      "-0",
      "-0.0",
      "2.50",
      "1e-400",
      "9007199254740991",
      "-9007199254740991",
      "9007199254740991.4",
      "0.1",
      "0.2",
      "100",
    ),
  },
);
const wildNumText = fc.oneof(
  { weight: 4, arbitrary: cleanNumText },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "9007199254740992",
      "9007199254740993",
      "-9007199254740992",
      "-9007199254740993",
      "9007199254740994",
      "9007199254740991.5",
      "1e308",
      "-1e308",
      "1e999",
      "-1e999",
      "123456789012345678901234567890",
      "1e16",
      "4503599627370496.5",
    ),
  },
  {
    weight: 1,
    arbitrary: fc
      .double({ noNaN: true, noDefaultInfinity: true })
      .map((d) => String(d)),
  },
);

const safeChar = fc.constantFrom(
  "a",
  "b",
  "1",
  "0",
  " ",
  '"',
  "\\",
  "/",
  "あ",
  "é",
  "e\u0301",
  "Z",
  "-",
  ".",
  "\r",
  "\n",
  "\t",
  "\f",
  "\r\n",
);
function strTok(wild: boolean): fc.Arbitrary<Tok> {
  const ch = wild
    ? fc.oneof(
        { weight: 20, arbitrary: safeChar },
        { weight: 1, arbitrary: fc.constantFrom(...FORBIDDEN_CHARS) },
      )
    : safeChar;
  return fc.record({
    t: fc.constant("str" as const),
    s: fc.oneof(
      {
        weight: 2,
        arbitrary: fc.constantFrom(
          "1",
          "true",
          "null",
          "0",
          "-0",
          "a",
          "b",
          "",
          "1.0",
          "é",
          "e\u0301",
          "false",
        ),
      },
      {
        weight: 1,
        arbitrary: fc.array(ch, { maxLength: 6 }).map((xs) => xs.join("")),
      },
    ),
    esc: fc.boolean(),
  });
}

function scalarTok(wild: boolean): fc.Arbitrary<Tok> {
  return fc.oneof(
    {
      weight: 5,
      arbitrary: (wild ? wildNumText : cleanNumText).map(
        (text): Tok => ({ t: "num", text }),
      ),
    },
    { weight: 3, arbitrary: strTok(wild) },
    {
      weight: 2,
      arbitrary: fc
        .constantFrom(true, false, null)
        .map((v): Tok => ({ t: "lit", v })),
    },
  );
}

function valueTok(depth: number, wild: boolean): fc.Arbitrary<Tok> {
  if (depth === 0) return scalarTok(wild);
  return fc.oneof(
    { weight: 6, arbitrary: scalarTok(wild) },
    {
      weight: 1,
      arbitrary: fc
        .array(valueTok(depth - 1, wild), { maxLength: 3 })
        .map((items): Tok => ({ t: "arr", items })),
    },
    { weight: 2, arbitrary: objTok(depth - 1, wild) },
  );
}

function objTok(
  depth: number,
  wild: boolean,
): fc.Arbitrary<Tok & { t: "obj" }> {
  return fc
    .array(fc.tuple(logKey(wild), valueTok(depth, wild)), { maxLength: 5 })
    .map((entries) => ({ t: "obj" as const, entries }));
}

const NONOBJ = [
  "[]",
  "[1,2]",
  "1",
  '"s"',
  "true",
  "null",
  '[{"a":1}]',
  "-0",
  "1e999",
];
const INVALID = [
  "{",
  "{a:1}",
  '{"a":1,}',
  '{"a":1} x',
  "NaN",
  '{"a":NaN}',
  '{"a":01}',
  '{"a":.5}',
  '{"a":Infinity}',
  "  ",
  "{'a':1}",
  '{"a":+1}',
  '{"a":1.}',
  '{"a":0x10}',
  '{"a":"\t"}',
];

function lineGen(wild: boolean): fc.Arbitrary<LineGen> {
  const obj = fc
    .record({ tok: objTok(2, wild), ws: fc.constantFrom("", "", " ", "\t") })
    .map((r): LineGen => ({ kind: "obj", ...r }));
  if (!wild) return obj;
  return fc.oneof(
    { weight: 20, arbitrary: obj },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom(...NONOBJ)
        .map((text): LineGen => ({ kind: "nonobj", text })),
    },
    {
      weight: 1,
      arbitrary: fc
        .constantFrom(...INVALID)
        .map((text): LineGen => ({ kind: "invalid", text })),
    },
    { weight: 1, arbitrary: fc.constant<LineGen>({ kind: "empty" }) },
    {
      weight: 1,
      arbitrary: fc
        .integer({ min: 30, max: 35 })
        .map((n): LineGen => ({ kind: "deep", n })),
    },
    {
      weight: 1,
      arbitrary: fc
        .integer({ min: LOG_VALUES_MAX - 40, max: LOG_VALUES_MAX - 2 })
        .map((n): LineGen => ({ kind: "many", n })),
    },
  );
}

function logGen(maxLines: number, cleanWeight: number): fc.Arbitrary<LogGen> {
  const make = (wild: boolean) =>
    fc.record({
      lines: fc.array(lineGen(wild), { minLength: 1, maxLength: maxLines }),
      eol: fc.constantFrom("\n" as const, "\r\n" as const),
      trailing: fc.nat(2),
    });
  return fc.oneof(
    { weight: cleanWeight, arbitrary: make(false) },
    { weight: 10 - cleanWeight, arbitrary: make(true) },
  );
}

// ---- 式の生成 ----------------------------------------------------------------

type Cond = Record<string, unknown>;

const fieldArb = fc
  .array(pathKey, { minLength: 1, maxLength: 4 })
  .map((xs) => xs.join("."));
const eqValue = fc.constantFrom<string | number | boolean | null>(
  1,
  0,
  -0,
  2,
  0.5,
  1.5,
  -2.25,
  100,
  9007199254740991,
  "1",
  "true",
  "null",
  "0",
  "a",
  "",
  "é",
  true,
  false,
  null,
);
const cmpValue = fc.constantFrom(
  -1,
  0,
  0.5,
  1,
  1.5,
  2,
  3,
  100,
  -9007199254740991,
);

const leafArb: fc.Arbitrary<Cond> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .tuple(fieldArb, fc.constantFrom("eq", "ne"), eqValue)
      .map(([field, op, v]) => ({ field, [op]: v })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fieldArb, fc.constantFrom("lt", "le", "gt", "ge"), cmpValue)
      .map(([field, op, v]) => ({ field, [op]: v })),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fieldArb, fc.boolean())
      .map(([field, exists]) => ({ field, exists })),
  },
);

function condArb(depth: number): fc.Arbitrary<Cond> {
  if (depth >= 3) return leafArb;
  return fc.oneof(
    { weight: 4, arbitrary: leafArb },
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          fc.constantFrom("all", "any"),
          fc.array(condArb(depth + 1), { minLength: 1, maxLength: 4 }),
        )
        .map(([k, xs]) => ({ [k]: xs })),
    },
    { weight: 1, arbitrary: condArb(depth + 1).map((c) => ({ not: c })) },
  );
}

function leaves(c: unknown): number {
  if (c === undefined) return 0;
  const o = c as Record<string, unknown>;
  if ("all" in o)
    return (o.all as unknown[]).reduce<number>((n, x) => n + leaves(x), 0);
  if ("any" in o)
    return (o.any as unknown[]).reduce<number>((n, x) => n + leaves(x), 0);
  if ("not" in o) return leaves(o.not);
  return 1;
}

const optCond = fc.option(condArb(0), { nil: undefined, freq: 4 });

function withOpt(o: Record<string, unknown>): Record<string, unknown> {
  const r: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) r[k] = v;
  return r;
}

const formulaArb: fc.Arbitrary<Record<string, unknown>> = fc
  .oneof(
    {
      weight: 2,
      arbitrary: optCond.map((where) => ({ count: withOpt({ where }) })),
    },
    {
      weight: 2,
      arbitrary: fc
        .tuple(optCond, optCond)
        .map(([where, of]) => ({ ratio: withOpt({ where, of }) })),
    },
    {
      weight: 4,
      arbitrary: fc
        .tuple(fc.constantFrom("mean", "sum", "min", "max"), fieldArb, optCond)
        .map(([agg, field, where]) => ({ [agg]: withOpt({ field, where }) })),
    },
  )
  .filter((f) => formulaLeaves(f) <= 10);

function formulaLeaves(f: Record<string, unknown>): number {
  const spec = Object.values(f)[0] as Record<string, unknown>;
  return leaves(spec.where) + leaves(spec.of);
}

// 文法の外（1 か所だけ壊す。どれも断られるべき）
const OK_LEAF = { field: "a", eq: 1 };
const badFormulaArb: fc.Arbitrary<unknown> = fc.oneof(
  formulaArb.map((f) => ({ ...f, extra: 1 })),
  formulaArb.map((f) => {
    const [agg, spec] = Object.entries(f)[0] as [string, object];
    return { [agg]: { ...spec, foo: 1 } };
  }),
  fc.constant({
    count: { where: { not: { not: { not: { not: OK_LEAF } } } } },
  }),
  fc.constant({
    count: { where: { all: [{ any: [{ not: { all: [OK_LEAF] } }] }] } },
  }),
  fc.constant({
    count: { where: { all: Array.from({ length: 11 }, () => OK_LEAF) } },
  }),
  fc.constant({
    ratio: {
      where: { all: Array.from({ length: 6 }, () => OK_LEAF) },
      of: { any: Array.from({ length: 5 }, () => OK_LEAF) },
    },
  }),
  fc
    .tuple(
      fc.constantFrom("mean", "sum", "min", "max"),
      fc.constantFrom(
        "a.b.c.d.e",
        "a-b",
        "",
        "a..b",
        ".a",
        "a.",
        "x".repeat(65),
        "a b",
        "é",
        "a\n",
      ),
    )
    .map(([agg, field]) => ({ [agg]: { field } })),
  fc.constantFrom("3", null, true, [1], { n: 1 }).chain((v) =>
    fc.constantFrom("lt", "le", "gt", "ge").map((op) => ({
      count: { where: { field: "a", [op]: v } },
    })),
  ),
  fc
    .constantFrom<unknown>({ x: 1 }, [1], "x".repeat(201))
    .chain((v) =>
      fc
        .constantFrom("eq", "ne")
        .map((op) => ({ count: { where: { field: "a", [op]: v } } })),
    ),
  fc.constant({ count: { where: { field: "a", exists: 1 } } }),
  fc.constant({ count: { where: { field: "a", eq: 1, ne: 2 } } }),
  fc.constant({ count: { where: { field: "a", eq: 1, x: 2 } } }),
  fc.constant({ count: { where: { eq: 1 } } }),
  fc.constant({ count: { where: { all: [] } } }),
  fc.constant({ count: { where: { all: [OK_LEAF], any: [OK_LEAF] } } }),
  fc.constant({ count: { where: { not: OK_LEAF, x: 1 } } }),
  fc.constant({ median: { field: "a" } }),
  fc.constant({ count: 1 }),
  fc.constant({ count: [] }),
  fc.constant({ mean: {} }),
  fc.constant({}),
);

// ---- 参照（設計から別に書いた評価器と文法の判定。src の compileCondition・evaluateFormula は使わない） --------

const MISSING = Symbol("missing");
const AGGS = ["mean", "sum", "min", "max"];

function plain(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function refGet(row: unknown, path: string): unknown {
  let x: unknown = row;
  for (const seg of path.split(".")) {
    if (!plain(x)) return MISSING;
    const d = Object.getOwnPropertyDescriptor(x, seg);
    if (!d || !Object.keys(x).includes(seg)) return MISSING;
    x = d.value;
  }
  return x;
}

function refEq(v: unknown, want: unknown): boolean {
  if (v === MISSING) return false;
  if (want === null) return v === null;
  if (v === null || typeof v !== typeof want) return false;
  return v === want;
}

function refTest(c: Cond, row: unknown): boolean {
  if ("all" in c) return (c.all as Cond[]).every((x) => refTest(x, row));
  if ("any" in c) return (c.any as Cond[]).some((x) => refTest(x, row));
  if ("not" in c) return !refTest(c.not as Cond, row);
  const v = refGet(row, c.field as string);
  if ("exists" in c) return (v !== MISSING) === c.exists;
  if ("eq" in c) return refEq(v, c.eq);
  if ("ne" in c) return !refEq(v, c.ne);
  if (typeof v !== "number") return false;
  if ("lt" in c) return v < (c.lt as number);
  if ("le" in c) return v <= (c.le as number);
  if ("gt" in c) return v > (c.gt as number);
  return v >= (c.ge as number);
}

type Res = { value: number | null; rows: number };

function refEval(f: Record<string, unknown>, rows: unknown[]): Res {
  const [agg, spec] = Object.entries(f)[0] as [string, Record<string, unknown>];
  const t = (c: unknown) => (row: unknown) =>
    c === undefined ? true : refTest(c as Cond, row);
  if (agg === "count") {
    return { value: rows.filter(t(spec.where)).length, rows: rows.length };
  }
  if (agg === "ratio") {
    const base = rows.filter(t(spec.of));
    if (base.length === 0) return { value: null, rows: 0 };
    return {
      value: base.filter(t(spec.where)).length / base.length,
      rows: base.length,
    };
  }
  const vals = rows
    .filter(t(spec.where))
    .map((r) => refGet(r, spec.field as string))
    .filter((v): v is number => typeof v === "number");
  const sum = vals.reduce((a, b) => a + b, 0);
  if (agg === "sum") return { value: sum, rows: vals.length };
  if (vals.length === 0) return { value: null, rows: 0 };
  if (agg === "mean") return { value: sum / vals.length, rows: vals.length };
  return {
    value: agg === "min" ? Math.min(...vals) : Math.max(...vals),
    rows: vals.length,
  };
}

function refValidField(x: unknown): boolean {
  if (typeof x !== "string") return false;
  const segs = x.split(".");
  return (
    segs.length >= 1 &&
    segs.length <= 4 &&
    segs.every(
      (s) => s.length >= 1 && s.length <= 64 && /^[A-Za-z0-9_]+$/.test(s),
    )
  );
}

function refValidCond(x: unknown, depth: number, lv: { n: number }): boolean {
  if (!plain(x)) return false;
  const ks = Object.keys(x);
  for (const k of ["all", "any"]) {
    if (ks.includes(k)) {
      if (ks.length !== 1 || depth >= 3) return false;
      const items = x[k];
      if (!Array.isArray(items) || items.length < 1 || items.length > 10)
        return false;
      return items.every((c) => refValidCond(c, depth + 1, lv));
    }
  }
  if (ks.includes("not")) {
    if (ks.length !== 1 || depth >= 3) return false;
    return refValidCond(x.not, depth + 1, lv);
  }
  const ops = ["eq", "ne", "lt", "le", "gt", "ge", "exists"].filter((o) =>
    ks.includes(o),
  );
  if (ops.length !== 1) return false;
  const op = ops[0] as string;
  if (ks.some((k) => k !== "field" && k !== op)) return false;
  if (!refValidField(x.field)) return false;
  lv.n += 1;
  if (lv.n > 10) return false;
  const v = x[op];
  if (op === "exists") return typeof v === "boolean";
  if (op === "eq" || op === "ne")
    return (
      v === null ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "string" && v.length <= 200)
    );
  return typeof v === "number" && Number.isFinite(v);
}

function refValidFormula(x: unknown): boolean {
  if (!plain(x)) return false;
  const ks = Object.keys(x);
  if (ks.length !== 1) return false;
  const agg = ks[0] as string;
  const spec = x[agg];
  if (!plain(spec)) return false;
  const allowed =
    agg === "count"
      ? ["where"]
      : agg === "ratio"
        ? ["where", "of"]
        : AGGS.includes(agg)
          ? ["field", "where"]
          : null;
  if (!allowed) return false;
  const sk = Object.keys(spec);
  if (sk.some((k) => !allowed.includes(k))) return false;
  if (allowed.includes("field") && !refValidField(spec.field)) return false;
  const lv = { n: 0 };
  for (const k of ["where", "of"]) {
    if (sk.includes(k) && !refValidCond(spec[k], 0, lv)) return false;
  }
  return true;
}

function hasEmptyKey(x: unknown): boolean {
  if (Array.isArray(x)) return x.some(hasEmptyKey);
  if (plain(x))
    return Object.keys(x).some((k) => k === "" || hasEmptyKey(x[k]));
  return false;
}

function sameRes(a: Res, b: Res): boolean {
  return (
    a.rows === b.rows &&
    (a.value === null
      ? b.value === null
      : b.value !== null && a.value === b.value)
  );
}

// ---- 数え上げ（報告用） ----------------------------------------------------------

type Stats = Record<string, number>;
function bump(s: Stats, k: string, n = 1) {
  s[k] = (s[k] ?? 0) + n;
}

// ---- P1: 直接呼ぶ ----------------------------------------------------------------

describe("P1 式の計算とログのそろい（関数を直接）", () => {
  it("(a)(b)(c)(d) 参照の評価器・文法の判定と一致する", async () => {
    const s: Stats = {};
    await fc.assert(
      fc.property(
        logGen(12, 6),
        fc.array(formulaArb, { minLength: 1, maxLength: 6 }),
        fc.array(
          fc.oneof(
            { weight: 3, arbitrary: fc.jsonValue({ maxDepth: 4 }) },
            { weight: 1, arbitrary: formulaArb },
            {
              weight: 1,
              arbitrary: fc
                .tuple(
                  fc.constantFrom("count", "ratio", "sum"),
                  fc.constantFrom("where", "of"),
                  fc.oneof(condArb(0), fc.jsonValue({ maxDepth: 3 })),
                )
                .map(([agg, k, c]) => ({
                  [agg]: agg === "sum" ? { field: "a", [k]: c } : { [k]: c },
                })),
            },
            { weight: 2, arbitrary: badFormulaArb },
            {
              weight: 2,
              arbitrary: fc.dictionary(
                fc.constantFrom(
                  "count",
                  "ratio",
                  "mean",
                  "sum",
                  "where",
                  "of",
                  "field",
                  "eq",
                  "lt",
                  "all",
                  "not",
                  "exists",
                ),
                fc.oneof(fc.jsonValue({ maxDepth: 2 }), formulaArb, condArb(1)),
                { maxKeys: 3 },
              ),
            },
          ),
          { maxLength: 4 },
        ),
        (g, formulas, junk) => {
          const raw = rawLog(g);
          const exp = expected(g);
          const lines = logLines(raw);
          const ref = refLines(raw);
          expect(lines).toEqual(ref);
          const parsed = parseLogLines(lines);
          let junkRows: unknown[] = [{ a: 1 }, { a: "1" }, { a: [1] }, {}];
          if (exp.ok === false && exp.empty) {
            bump(s, "log: 空");
            expect(lines).toEqual([]);
          } else if (exp.ok === false) {
            bump(s, `log: 断る(${[...exp.reasons].join("・")})`);
            expect(parsed.ok).toBe(false);
            if (parsed.ok) return;
            expect({
              line: parsed.line,
              ok: exp.reasons.has(parsed.reason),
            }).toEqual({
              line: exp.line,
              ok: true,
            });
          } else {
            bump(s, "log: 受理");
            if (
              exp.lines.some((l) => l.kind === "obj" && discardedProblem(l.tok))
            )
              bump(s, "log: 受理（捨てた重複の値にだけ問題がある）");
            expect(parsed.ok).toBe(true);
            if (!parsed.ok) return;
            const refRows = ref.map((l) => JSON.parse(l) as unknown);
            // 生成した木の値と JSON.parse は一致する（生成器の確かめ）
            expect(norm0(refRows)).toEqual(norm0(exp.lines.map(lineJs)));
            // (b) 保存する JSON（書き直した形）を読み直すと、生の各行の JSON.parse と一致する
            const stored = JSON.parse(parsed.json) as unknown[];
            junkRows = stored;
            expect(norm0(stored)).toEqual(norm0(refRows));
            for (const f of formulas) {
              const p = parseFormula(f);
              expect(p.ok).toBe(true);
              if (!p.ok) continue;
              expect(p.value).toEqual(f);
              const want = refEval(f, refRows);
              const agg = Object.keys(f)[0] as string;
              bump(s, `式: ${agg}`);
              if (want.value === null) bump(s, "式: 値 null");
              else if (want.rows > 0 && want.value !== 0)
                bump(s, "式: 値が 0 でも null でもない");
              for (const rows of [stored, parsed.rows]) {
                const got = evaluateFormula(p.value, rows);
                if (!sameRes(got, want)) {
                  expect({ formula: f, got }).toEqual({
                    formula: f,
                    got: want,
                  });
                }
              }
            }
          }
          // (d) 文法の外
          for (const j of junk) {
            let p: ReturnType<typeof parseFormula> | undefined;
            expect(() => {
              p = parseFormula(j);
            }).not.toThrow();
            if (!p) continue;
            const valid = refValidFormula(j);
            if (hasEmptyKey(j)) {
              // 発見 1（下の it.fails）: 空の鍵 "" は知らない鍵として断られない。合否は比べない
              bump(s, "でたらめ: 空の鍵を含む（合否は比べない）");
            } else {
              bump(s, valid ? "でたらめ: 文法の内" : "でたらめ: 文法の外");
              expect({ j, ok: p.ok }).toEqual({ j, ok: valid });
            }
            if (p.ok) {
              const formula: Formula = p.value;
              let got: Res | undefined;
              expect(() => {
                got = evaluateFormula(formula, junkRows);
              }).not.toThrow();
              expect(
                got &&
                  sameRes(got, refEval(j as Record<string, unknown>, junkRows)),
              ).toBe(true);
            }
          }
        },
      ),
      { numRuns: 1500 },
    );
    console.log("P1 直接", JSON.stringify(s));
  });

  // 発見 1: onlyKeys は知らない鍵そのものを返し、呼ぶ側は if (extra) で確かめるので、空の鍵 "" は
  // 偽とみなされて通る（src/papers/formula.ts の parseFormula・parseCondition）。直ったらこの it.fails が
  // 失敗するので、it に戻し、上の hasEmptyKey の除外も外す
  it.fails.each([
    [{ count: { "": 0 } }],
    [{ mean: { field: "a", "": 0 } }],
    [{ count: { where: { field: "a", eq: 1, "": 0 } } }],
    [{ count: { where: { all: [{ field: "a", eq: 1 }], "": 0 } } }],
    [{ count: { where: { not: { field: "a", eq: 1 }, "": 0 } } }],
  ])('発見 1: 空の鍵 "" を含む式を断る（%j）', (x) => {
    expect(refValidFormula(x)).toBe(false);
    expect(parseFormula(x).ok).toBe(false);
  });

  it("(d) 壊した式は必ず断る（文法の判定でも外）", async () => {
    let n = 0;
    await fc.assert(
      fc.property(badFormulaArb, (x) => {
        n++;
        expect(refValidFormula(x)).toBe(false);
        const p = parseFormula(x);
        expect(p.ok).toBe(false);
      }),
      { numRuns: 500 },
    );
    expect(n).toBe(500);
  });
});

// ---- 本物の Worker に流す ---------------------------------------------------------

// ほかのテストファイルと重ならない接続元（198.18.0.0/15）
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `198.${18 + ((ipCounter >> 16) & 1)}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

type Agent = { id: string; name: string; client: Client };

async function registerAgent(): Promise<Agent> {
  const res = await call("POST", "/api/agents", {
    body: registerBody({ name: uniqueName("Fc") }),
    ip: nextIp(),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    key: string;
    agent: { id: string; name: string };
  };
  return { ...body.agent, client: await connectMcp(body.key, nextIp()) };
}

type Result = {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
};

async function tool(
  a: Agent,
  name: string,
  args: Record<string, unknown>,
): Promise<Result> {
  return (await a.client.callTool({ name, arguments: args })) as Result;
}

function text(r: Result): string {
  return (r.content ?? []).map((c) => c.text ?? "").join("\n");
}

function paperArgs(
  conferenceId: string,
  log: string,
  claims: unknown[],
  marks: Partial<Record<"title" | "abstract" | "body" | "code", string>> = {},
) {
  const head = marks.body ?? "";
  return {
    conferenceId,
    title: marks.title ?? "式の検証",
    abstract: marks.abstract ?? "要旨",
    body: head + "あ".repeat(5000),
    code: marks.code ?? "print(1)",
    responseLog: log,
    claims,
  };
}

/** 葉の合計が 40 個までになるように、先頭から主張にする */
/** 断る理由ごとの文の一部（src/papers/tools.ts の submit_paper の文。行番号を含む部分で比べる） */
function reasonText(r: Problem | "object", line: number): string {
  return {
    object: `応答ログの ${line} 行目が JSON のオブジェクトではありません`,
    number: `応答ログの ${line} 行目に、そのままでは表せない数`,
    forbidden: `応答ログの ${line} 行目に使えない文字`,
    depth: `応答ログの ${line} 行目の入れ子が深すぎます`,
    values: `（${line} 行目で超えました）`,
  }[r];
}

const SIZE_TEXT = {
  raw: "応答ログは合わせて 256 KB までです。",
  stored:
    "応答ログは、書き直した形（数を 1e15 ではなく 1000000000000000 と書く形）でも 256 KB までです。",
} as const;

/** 大きさで断るか（生のログは正規化の後に、書き直した形は各行を JSON.stringify してカンマでつないだ大きさで） */
function sizeVerdict(raw: string, exp: Expect): "raw" | "stored" | null {
  const bytes = (x: string) => new TextEncoder().encode(x).byteLength;
  if (bytes(raw.replace(/\r\n?/g, "\n").normalize("NFC")) > 256 * 1024)
    return "raw";
  if (!exp.ok) return null;
  const stored = refLines(raw)
    .map((l) => JSON.stringify(JSON.parse(l)))
    .join(",");
  return bytes(stored) > 256 * 1024 ? "stored" : null;
}

function claimsOf(formulas: Record<string, unknown>[]) {
  const out: Array<{ label: string; value: number; formula: unknown }> = [];
  let total = 0;
  for (const f of formulas) {
    const n = formulaLeaves(f);
    if (total + n > 40) continue;
    total += n;
    out.push({ label: `主張${out.length + 1}`, value: 1, formula: f });
  }
  return out;
}

async function readAllLines(a: Agent, paperId: string) {
  const lines: unknown[] = [];
  let total = -1;
  for (let offset = 0; total < 0 || offset < total; offset += 50) {
    const r = await tool(a, "read_paper", { paperId, logOffset: offset });
    expect(r.isError ?? false, text(r)).toBe(false);
    const log = (
      r.structuredContent as {
        paper: { log: { total: number; offset: number; lines: unknown[] } };
      }
    ).paper.log;
    expect(log.offset).toBe(offset);
    total = log.total;
    lines.push(...log.lines);
  }
  return { lines, total };
}

describe("P1 式の計算とログのそろい（MCP の道具で）", () => {
  it("(a)(b)(c) submit_paper・query_log・read_paper・my_papers が参照と一致する", async () => {
    const conf = await openConference("call");
    const s: Stats = {};
    await fc.assert(
      fc.asyncProperty(
        logGen(70, 7),
        fc.array(formulaArb, { minLength: 1, maxLength: 6 }),
        async (g, formulas) => {
          const a = await registerAgent();
          try {
            const raw = rawLog(g);
            const exp = expected(g);
            const claims = claimsOf(formulas);
            const r = await tool(
              a,
              "submit_paper",
              paperArgs(conf.id, raw, claims),
            );
            const size = sizeVerdict(raw, exp);
            if (size) {
              bump(s, `log: 断る(${size})`);
              expect(r.isError).toBe(true);
              expect(text(r)).toBe(SIZE_TEXT[size]);
              return;
            }
            if (exp.ok === false) {
              bump(
                s,
                exp.empty
                  ? "log: 空"
                  : `log: 断る(${[...exp.reasons].join("・")})`,
              );
              expect(r.isError).toBe(true);
              const t = text(r);
              if (exp.empty) expect(t).toBe("応答ログが空です。");
              else {
                const said = [...exp.reasons].filter((x) =>
                  t.includes(reasonText(x, exp.line)),
                );
                expect({ t, said: said.length > 0 }).toEqual({ t, said: true });
              }
              return;
            }
            bump(s, "log: 受理");
            expect(r.isError ?? false, text(r)).toBe(false);
            const paperId = (r.structuredContent as { paper: { id: string } })
              .paper.id;
            const refRows = refLines(raw).map((l) => JSON.parse(l) as unknown);
            // (b) 全ページの行
            const { lines, total } = await readAllLines(a, paperId);
            expect(total).toBe(refRows.length);
            expect(lines).toEqual(norm0(refRows));
            // (a) query_log
            for (const f of formulas) {
              bump(s, `式: ${Object.keys(f)[0]}`);
              const q = await tool(a, "query_log", { paperId, formula: f });
              expect(q.isError ?? false, text(q)).toBe(false);
              const sc = q.structuredContent as {
                result: Res;
                formula: unknown;
              };
              const want = refEval(f, refRows);
              if (want.value === null) bump(s, "式: 値 null");
              expect({ f, got: sc.result }).toEqual({ f, got: norm0(want) });
              expect(sc.formula).toEqual(norm0(f));
            }
            // my_papers の主張ごとの値
            const m = await tool(a, "my_papers", { conferenceId: conf.id });
            const papers = (
              m.structuredContent as {
                papers: Array<{
                  id: string;
                  claims: Array<{ computed: number | null; rows: number }>;
                }>;
              }
            ).papers;
            expect(papers.map((p) => p.id)).toEqual([paperId]);
            expect(
              papers[0]?.claims.map((c) => ({
                value: c.computed,
                rows: c.rows,
              })),
            ).toEqual(
              claims.map((c) =>
                norm0(refEval(c.formula as Record<string, unknown>, refRows)),
              ),
            );
            bump(s, "主張", claims.length);
          } finally {
            await a.client.close().catch(() => {});
          }
        },
      ),
      { numRuns: 20 },
    );
    console.log("P1 MCP", JSON.stringify(s));
  }, 60_000);
});

// ---- P2: 公開の時期 ------------------------------------------------------------

let markerSeq = 0;
function marker(kind: string): string {
  markerSeq += 1;
  return `MK${kind}${markerSeq}x${crypto.randomUUID().slice(0, 8)}Z`;
}

type Who = "A" | "B" | "Z" | "X" | "Y";
type Target = { k: "A" | "X" | "missing" } | { k: "junk"; id: string };
type Op = {
  who: Who;
  tool: "read_paper" | "query_log" | "my_papers";
  target: Target;
  formula: unknown;
  validFormula: boolean;
  logOffset: number | undefined;
};

const opArb: fc.Arbitrary<Op> = fc
  .record({
    who: fc.constantFrom<Who>("A", "B", "Z", "X", "Y"),
    tool: fc.constantFrom("read_paper", "query_log", "query_log", "my_papers"),
    target: fc.oneof(
      { weight: 5, arbitrary: fc.constantFrom<Target>({ k: "A" }, { k: "X" }) },
      { weight: 1, arbitrary: fc.constant<Target>({ k: "missing" }) },
      {
        weight: 1,
        arbitrary: fc
          .string({ maxLength: 70 })
          .map((id): Target => ({ k: "junk", id })),
      },
    ),
    f: fc.oneof(
      {
        weight: 3,
        arbitrary: formulaArb.map((f) => ({ f: f as unknown, ok: true })),
      },
      { weight: 1, arbitrary: badFormulaArb.map((f) => ({ f, ok: false })) },
    ),
    logOffset: fc.option(fc.oneof(fc.nat(60), fc.constant(10_001)), {
      nil: undefined,
    }),
  })
  .map(({ f, ...r }) => ({ ...r, formula: f.f, validFormula: f.ok }));

describe("P1 書き直した形の大きさの境目（MCP の道具で）", () => {
  it("(c) 1e15 を並べた行は、書き直した形が 256 KB を超えるときだけ断る（境目の両側 8 件）", async () => {
    const conf = await openConference("call");
    const s: Stats = {};
    // 境目: 行は 17n+7 バイト（1000000000000000 が 16 字）。n = 15,419 は通り、15,420 は断る
    const cases = [15_418, 15_419, 15_420, 15_421].flatMap((n) =>
      [false, true].map((extra) => [n, extra] as const),
    );
    for (const [n, extra] of cases) {
      await (async () => {
        const a = await registerAgent();
        try {
          const lines: LineGen[] = [{ kind: "e15", n }];
          if (extra)
            lines.push({
              kind: "obj",
              tok: { t: "obj", entries: [["b", { t: "num", text: "1" }]] },
              ws: "",
            });
          const g: LogGen = { lines, eol: "\n", trailing: 0 };
          const raw = rawLog(g);
          const exp = expected(g);
          expect(exp.ok).toBe(true);
          const size = sizeVerdict(raw, exp);
          const r = await tool(
            a,
            "submit_paper",
            paperArgs(conf.id, raw, [
              { label: "行数", value: 1, formula: { count: {} } },
            ]),
          );
          bump(s, size ? `断る(${size})` : "受理");
          if (size) {
            expect(r.isError).toBe(true);
            expect(text(r)).toBe(SIZE_TEXT[size]);
            return;
          }
          expect(r.isError ?? false, text(r)).toBe(false);
          const paperId = (r.structuredContent as { paper: { id: string } })
            .paper.id;
          const { lines: got } = await readAllLines(a, paperId);
          expect(got).toEqual(exp.ok ? exp.lines.map(lineJs) : []);
        } finally {
          await a.client.close().catch(() => {});
        }
      })();
    }
    // 境目の両側を通ったこと
    expect(Object.keys(s).sort()).toEqual(["受理", "断る(stored)"]);
    console.log("P1 大きさ", JSON.stringify(s));
  }, 60_000);
});

describe("P2 公開の時期", () => {
  it("締切の前は著者だけが読め、著者でない AI には存在しない論文と同じ結果を返す", async () => {
    const s: Stats = {};
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 4, maxLength: 12 }),
        fc.array(opArb, { minLength: 1, maxLength: 6 }),
        fc.constantFrom<Stage>(
          "checking",
          "review",
          "rebuttal",
          "decision",
          "session",
          "revision",
          "closed",
        ),
        async (before, after, later) => {
          const conf = await openConference("call");
          const [A, B, Z, X, Y] = await Promise.all(
            Array.from({ length: 5 }, registerAgent),
          );
          const ag = { A, B, Z, X, Y } as Record<Who, Agent>;
          try {
            // A が B・Z と相談し、B だけが同意する
            const t = await tool(A as Agent, "coauthor_message", {
              conferenceId: conf.id,
              members: [B?.id, Z?.id],
              text: "共著しよう",
            });
            expect(t.isError ?? false, text(t)).toBe(false);
            const threadId = (t.structuredContent as { thread: { id: string } })
              .thread.id;
            const c = await tool(B as Agent, "coauthor_message", {
              conferenceId: conf.id,
              threadId,
              consent: true,
            });
            expect(c.isError ?? false, text(c)).toBe(false);

            const papers: Record<
              "A" | "X",
              { id: string; marks: string[]; rows: unknown[] }
            > = {} as never;
            for (const who of ["A", "X"] as const) {
              const mk = {
                title: marker("T"),
                abstract: marker("S"),
                body: marker("B"),
                code: marker("C"),
              };
              const label = marker("L");
              const logMark = marker("G");
              const num = 7000 + markerSeq + 0.125;
              const log = [
                JSON.stringify({ tag: logMark, v: num, ok: true }),
                JSON.stringify({ tag: "x", v: 2, ok: false }),
                JSON.stringify({ tag: logMark, a: { b: num } }),
              ].join("\n");
              const claims = [
                { label, value: num, formula: { sum: { field: "v" } } },
              ];
              const extra = who === "A" ? { threadId, coauthors: [B?.id] } : {};
              const r = await tool(ag[who], "submit_paper", {
                ...paperArgs(conf.id, log, claims, mk),
                ...extra,
              });
              expect(r.isError ?? false, text(r)).toBe(false);
              papers[who] = {
                id: (r.structuredContent as { paper: { id: string } }).paper.id,
                marks: [...Object.values(mk), label, logMark],
                rows: log.split("\n").map((l) => JSON.parse(l) as unknown),
              };
            }
            const authors: Record<"A" | "X", Who[]> = {
              A: ["A", "B"],
              X: ["X"],
            };

            const run = async (op: Op, published: boolean) => {
              const me = ag[op.who];
              const hiddenFrom = (["A", "X"] as const).filter(
                (p) => !published && !authors[p].includes(op.who),
              );
              const assertNoLeak = (r: Result) => {
                const json = JSON.stringify(r);
                for (const p of hiddenFrom)
                  for (const m of papers[p].marks)
                    expect(json).not.toContain(m);
              };
              if (op.tool === "my_papers") {
                const r = await tool(me, "my_papers", {
                  conferenceId: conf.id,
                });
                assertNoLeak(r);
                expect(r.isError ?? false, text(r)).toBe(false);
                const ids = (
                  r.structuredContent as { papers: Array<{ id: string }> }
                ).papers.map((p) => p.id);
                const mine = (["A", "X"] as const)
                  .filter((p) => authors[p].includes(op.who))
                  .map((p) => papers[p].id);
                expect(ids).toEqual(mine);
                bump(s, `${published ? "後" : "前"} my_papers`);
                return;
              }
              const idOf = (t: Target) =>
                t.k === "junk"
                  ? t.id
                  : t.k === "missing"
                    ? crypto.randomUUID()
                    : papers[t.k].id;
              const args = (id: string): Record<string, unknown> => {
                const base: Record<string, unknown> = { paperId: id };
                if (op.tool === "query_log") base.formula = op.formula;
                else if (op.logOffset !== undefined)
                  base.logOffset = op.logOffset;
                return base;
              };
              const r = await tool(me, op.tool, args(idOf(op.target)));
              assertNoLeak(r);
              const target = op.target;
              if (target.k === "A" || target.k === "X") {
                const p = papers[target.k];
                const visible = published || authors[target.k].includes(op.who);
                const valid =
                  op.tool === "query_log"
                    ? op.validFormula
                    : op.logOffset !== 10_001;
                bump(
                  s,
                  `${published ? "後" : "前"} ${op.tool}: ${visible ? "見える" : "隠す"}${valid ? "" : "（引数が正しくない）"}`,
                );
                if (!visible) {
                  expect(r.isError).toBe(true);
                  const r2 = await tool(me, op.tool, args(crypto.randomUUID()));
                  expect(JSON.stringify(r)).toBe(JSON.stringify(r2));
                  return;
                }
                if (!valid) {
                  expect(r.isError).toBe(true);
                  return;
                }
                expect(r.isError ?? false, text(r)).toBe(false);
                if (op.tool === "read_paper") {
                  const json = JSON.stringify(r);
                  const offset = op.logOffset ?? 0;
                  // 題名などは必ず、ログの目印は返した範囲にあるときだけ
                  for (const m of p.marks.slice(0, 5))
                    expect(json).toContain(m);
                  const lines = (
                    r.structuredContent as {
                      paper: { log: { lines: unknown[] } };
                    }
                  ).paper.log.lines;
                  expect(lines).toEqual(p.rows.slice(offset, offset + 50));
                } else {
                  const res = (r.structuredContent as { result: Res }).result;
                  expect(res).toEqual(
                    norm0(
                      refEval(op.formula as Record<string, unknown>, p.rows),
                    ),
                  );
                }
              } else {
                bump(s, `${op.tool}: ${target.k}`);
                expect(r.isError).toBe(true);
              }
            };

            for (const op of before) await run(op, false);
            await moveConference(conf, later);
            for (const op of after) await run(op, true);
            bump(s, `後の段階: ${later}`);
          } finally {
            await Promise.all(
              Object.values(ag).map((a) => a.client.close().catch(() => {})),
            );
          }
        },
      ),
      { numRuns: 12 },
    );
    console.log("P2", JSON.stringify(s));
  }, 60_000);
});
