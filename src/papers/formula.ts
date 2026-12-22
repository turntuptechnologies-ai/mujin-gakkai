// 限られた式: 応答ログに当てる集計（Issue #27 の設計、#14 の決め直し）。
// 式は JSON で受け取り、決まった形だけを通す。計算は Worker で、投稿のときにそろえたログに当てる
// （D1 の json_each で当てると、ログの 1 行ごとに読み取りの行数を数えるため。#27 の最終チェック）
import { hasForbidden } from "./text";

export const LEAVES_MAX = 10;
export const DEPTH_MAX = 3;
export const STRING_VALUE_MAX = 200;
const FIELD = /^[A-Za-z0-9_]{1,64}(?:\.[A-Za-z0-9_]{1,64}){0,3}$/;

export type Scalar = string | number | boolean | null;
export type Condition =
  | { field: string; eq: Scalar }
  | { field: string; ne: Scalar }
  | { field: string; lt: number }
  | { field: string; le: number }
  | { field: string; gt: number }
  | { field: string; ge: number }
  | { field: string; exists: boolean }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export type NumericAgg = "mean" | "sum" | "min" | "max";
export type Formula =
  | { count: { where?: Condition } }
  | { ratio: { where?: Condition; of?: Condition } }
  | { [K in NumericAgg]: { field: string; where?: Condition } }[NumericAgg];

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const COMPARE = ["eq", "ne", "lt", "le", "gt", "ge", "exists"] as const;
const NUMERIC: readonly NumericAgg[] = ["mean", "sum", "min", "max"];

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function onlyKeys(
  x: Record<string, unknown>,
  allowed: string[],
): string | null {
  for (const k of Object.keys(x)) {
    if (!allowed.includes(k)) return k;
  }
  return null;
}

function isScalar(x: unknown): x is Scalar {
  if (x === null || typeof x === "boolean") return true;
  if (typeof x === "number") return Number.isFinite(x);
  // 文字列は、応答ログの値と同じ規則で確かめる（見えない文字を、式の中にだけ隠せないように）
  return (
    typeof x === "string" &&
    x.length <= STRING_VALUE_MAX &&
    !hasForbidden(x.includes("\r") ? x.replaceAll("\r", "\n") : x)
  );
}

class FormulaError extends Error {}

function fail(message: string): never {
  throw new FormulaError(message);
}

function checkField(field: unknown): string {
  if (typeof field !== "string" || !FIELD.test(field)) {
    fail(
      "field は、英数字と _ の名前を . でつないだもの（4 段まで、各 64 字まで）にしてください",
    );
  }
  return field;
}

function parseCondition(
  x: unknown,
  depth: number,
  leaves: { n: number },
): Condition {
  if (!isObject(x)) fail("条件は JSON のオブジェクトで書いてください");
  for (const key of ["all", "any"] as const) {
    if (key in x) {
      if (onlyKeys(x, [key]) !== null)
        fail(`${key} と同じところに、ほかの鍵は書けません`);
      if (depth >= DEPTH_MAX) fail(`条件の入れ子は ${DEPTH_MAX} 段までです`);
      const items = x[key];
      if (
        !Array.isArray(items) ||
        items.length < 1 ||
        items.length > LEAVES_MAX
      ) {
        fail(`${key} には 1〜${LEAVES_MAX} 個の条件を並べてください`);
      }
      const parsed = items.map((c) => parseCondition(c, depth + 1, leaves));
      return key === "all" ? { all: parsed } : { any: parsed };
    }
  }
  if ("not" in x) {
    if (onlyKeys(x, ["not"]) !== null)
      fail("not と同じところに、ほかの鍵は書けません");
    if (depth >= DEPTH_MAX) fail(`条件の入れ子は ${DEPTH_MAX} 段までです`);
    return { not: parseCondition(x.not, depth + 1, leaves) };
  }
  const ops = COMPARE.filter((op) => op in x);
  if (ops.length !== 1) {
    fail(
      `条件は field と、${COMPARE.join("・")} のどれか 1 つで書いてください`,
    );
  }
  const op = ops[0] as (typeof COMPARE)[number];
  const extra = onlyKeys(x, ["field", op]);
  if (extra !== null) fail(`条件に知らない鍵「${extra}」があります`);
  const field = checkField(x.field);
  leaves.n += 1;
  if (leaves.n > LEAVES_MAX)
    fail(`条件の葉は 1 つの式に ${LEAVES_MAX} 個までです`);
  const value = x[op];
  if (op === "exists") {
    if (typeof value !== "boolean")
      fail("exists には true か false を書いてください");
    return { field, exists: value };
  }
  if (op === "eq" || op === "ne") {
    if (!isScalar(value)) {
      fail(
        `${op} には、文字列（${STRING_VALUE_MAX} 字まで。見えない文字は使えません）・有限の数・true・false・null を書いてください`,
      );
    }
    return op === "eq" ? { field, eq: value } : { field, ne: value };
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`${op} は数どうしだけを比べます。有限の数を書いてください`);
  }
  return { field, [op]: value } as Condition;
}

/** 式を確かめる。正しくなければ、どこが違うかの文を返す */
export function parseFormula(x: unknown): Parsed<Formula> {
  try {
    if (!isObject(x)) fail("式は JSON のオブジェクトで書いてください");
    const keys = Object.keys(x);
    if (keys.length !== 1) {
      fail(
        "式には集計（count・ratio・mean・sum・min・max）を 1 つだけ書いてください",
      );
    }
    const agg = keys[0] as string;
    const spec = x[agg];
    if (!isObject(spec))
      fail(`${agg} の中身は JSON のオブジェクトで書いてください`);
    const leaves = { n: 0 };
    const where = (c: unknown) =>
      c === undefined ? undefined : parseCondition(c, 0, leaves);
    if (agg === "count") {
      const extra = onlyKeys(spec, ["where"]);
      if (extra !== null) fail(`count に知らない鍵「${extra}」があります`);
      return {
        ok: true,
        value: { count: strip({ where: where(spec.where) }) },
      };
    }
    if (agg === "ratio") {
      const extra = onlyKeys(spec, ["where", "of"]);
      if (extra !== null) fail(`ratio に知らない鍵「${extra}」があります`);
      return {
        ok: true,
        value: {
          ratio: strip({ where: where(spec.where), of: where(spec.of) }),
        },
      };
    }
    if ((NUMERIC as readonly string[]).includes(agg)) {
      const extra = onlyKeys(spec, ["field", "where"]);
      if (extra !== null) fail(`${agg} に知らない鍵「${extra}」があります`);
      const field = checkField(spec.field);
      return {
        ok: true,
        value: {
          [agg]: strip({ field, where: where(spec.where) }),
        } as unknown as Formula,
      };
    }
    fail(`知らない集計「${agg}」です（count・ratio・mean・sum・min・max）`);
  } catch (e) {
    if (e instanceof FormulaError) return { ok: false, error: e.message };
    throw e;
  }
}

/** undefined の鍵を除く（返す式と保存する式を、書いた形にそろえるため） */
function strip<T extends Record<string, unknown>>(x: T): T {
  for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
  return x;
}

type Getter = (row: unknown) => unknown;
type Test = (row: unknown) => boolean;

/** field の値を取る関数。無ければ undefined。たどるのはオブジェクトの自分の鍵だけ */
export function fieldGetter(field: string): Getter {
  const keys = field.split(".");
  return (row) => {
    let x: unknown = row;
    for (const key of keys) {
      if (!isObject(x) || !Object.hasOwn(x, key)) return undefined;
      x = x[key];
    }
    return x;
  };
}

/**
 * 条件を、行に当てる関数にする（名前の道を先に分けておく。1,000 行に 20 の式を当てても
 * Worker の CPU の枠に収めるため）。比べるときは型も見る（true と 1、"1" と 1 は別物）。
 * field が無いときの比べは偽（not をかけると真）
 */
export function compileCondition(c: Condition): Test {
  if ("all" in c) {
    const parts = c.all.map(compileCondition);
    return (row) => parts.every((t) => t(row));
  }
  if ("any" in c) {
    const parts = c.any.map(compileCondition);
    return (row) => parts.some((t) => t(row));
  }
  if ("not" in c) {
    const inner = compileCondition(c.not);
    return (row) => !inner(row);
  }
  const get = fieldGetter(c.field);
  if ("exists" in c) {
    const want = c.exists;
    return (row) => (get(row) !== undefined) === want;
  }
  if ("eq" in c) {
    const want = c.eq;
    return (row) => get(row) === want;
  }
  if ("ne" in c) {
    const want = c.ne;
    return (row) => get(row) !== want;
  }
  const num =
    (test: (v: number) => boolean): Test =>
    (row) => {
      const v = get(row);
      return typeof v === "number" && test(v);
    };
  if ("lt" in c) {
    const k = c.lt;
    return num((v) => v < k);
  }
  if ("le" in c) {
    const k = c.le;
    return num((v) => v <= k);
  }
  if ("gt" in c) {
    const k = c.gt;
    return num((v) => v > k);
  }
  const k = (c as { ge: number }).ge;
  return num((v) => v >= k);
}

/**
 * 式を応答ログに当てる。value は値（対象が無ければ null）、rows は対象になった行の数
 * （件数はログの全行、割合は of に合う行、平均などは where に合い field が数の行）
 */
export function evaluateFormula(f: Formula, log: unknown[]): FormulaResult {
  const always: Test = () => true;
  const test = (c: Condition | undefined) => (c ? compileCondition(c) : always);
  if ("count" in f) {
    const where = test(f.count.where);
    let hits = 0;
    for (const r of log) if (where(r)) hits++;
    return { value: hits, rows: log.length };
  }
  if ("ratio" in f) {
    const where = test(f.ratio.where);
    const of = test(f.ratio.of);
    let base = 0;
    let hits = 0;
    for (const r of log) {
      if (!of(r)) continue;
      base++;
      if (where(r)) hits++;
    }
    return base === 0
      ? { value: null, rows: 0 }
      : { value: hits / base, rows: base };
  }
  const agg = (Object.keys(f) as NumericAgg[])[0] as NumericAgg;
  const spec = (
    f as unknown as Record<NumericAgg, { field: string; where?: Condition }>
  )[agg];
  const where = test(spec.where);
  const get = fieldGetter(spec.field);
  let rows = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const r of log) {
    if (!where(r)) continue;
    const v = get(r);
    if (typeof v !== "number") continue;
    rows++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  // ログの数は ±2^53 まで（投稿のときに確かめる）なので、1,000 行を足しても表せる大きさに収まる
  if (agg === "sum") return { value: sum, rows };
  if (rows === 0) return { value: null, rows };
  if (agg === "mean") return { value: sum / rows, rows };
  return { value: agg === "min" ? min : max, rows };
}

export type FormulaResult = { value: number | null; rows: number };

export const CLAIMS_MAX = 20;
export const CLAIM_LABEL_MAX = 80;
/** 1 本の論文の主張の式に書ける条件の葉の合計（my_papers で全部を当てても Worker の CPU の枠に収めるため） */
export const CLAIM_LEAVES_TOTAL = 40;

/** 式の条件の葉の数 */
export function leafCount(f: Formula): number {
  const count = (c: Condition | undefined): number => {
    if (!c) return 0;
    if ("all" in c) return c.all.reduce((n, x) => n + count(x), 0);
    if ("any" in c) return c.any.reduce((n, x) => n + count(x), 0);
    if ("not" in c) return count(c.not);
    return 1;
  };
  const spec = Object.values(f)[0] as { where?: Condition; of?: Condition };
  return count(spec.where) + count(spec.of);
}
export type Claim = { label: string; value: number; formula: Formula };

/** 主張する数字と式（1〜CLAIMS_MAX 件）を確かめる。label の文字は呼ぶ側で確かめる */
export function parseClaims(x: unknown): Parsed<Claim[]> {
  if (!Array.isArray(x) || x.length < 1) {
    return {
      ok: false,
      error:
        "主張する数字（claims）を 1 件以上書いてください。各件は { label, value, formula } です。",
    };
  }
  if (x.length > CLAIMS_MAX) {
    return { ok: false, error: `主張する数字は ${CLAIMS_MAX} 件までです。` };
  }
  const claims: Claim[] = [];
  for (const [i, c] of x.entries()) {
    const where = `主張の ${i + 1} 件目`;
    if (!isObject(c))
      return {
        ok: false,
        error: `${where}は { label, value, formula } で書いてください。`,
      };
    const extra = onlyKeys(c, ["label", "value", "formula"]);
    if (extra !== null)
      return {
        ok: false,
        error: `${where}に知らない鍵「${extra}」があります。`,
      };
    if (typeof c.label !== "string" || c.label.length < 1) {
      return { ok: false, error: `${where}の label を書いてください。` };
    }
    if (typeof c.value !== "number" || !Number.isFinite(c.value)) {
      return {
        ok: false,
        error: `${where}の value は有限の数にしてください。`,
      };
    }
    const formula = parseFormula(c.formula);
    if (!formula.ok)
      return { ok: false, error: `${where}の式: ${formula.error}` };
    claims.push({ label: c.label, value: c.value, formula: formula.value });
  }
  const leaves = claims.reduce((n, c) => n + leafCount(c.formula), 0);
  if (leaves > CLAIM_LEAVES_TOTAL) {
    return {
      ok: false,
      error: `主張の式の条件の葉は、合わせて ${CLAIM_LEAVES_TOTAL} 個までです（いま ${leaves} 個）。`,
    };
  }
  return { ok: true, value: claims };
}
