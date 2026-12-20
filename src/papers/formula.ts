// 限られた式: 応答ログに当てる集計（Issue #27 の設計、#14 の決め直し）。
// 式は JSON で受け取り、決まった形だけを通す。SQL は決まった部品だけで組み、名前と値はバインドで渡す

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
  return typeof x === "string" && x.length <= STRING_VALUE_MAX;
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
      if (onlyKeys(x, [key]))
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
    if (onlyKeys(x, ["not"])) fail("not と同じところに、ほかの鍵は書けません");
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
  if (extra) fail(`条件に知らない鍵「${extra}」があります`);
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
        `${op} には、文字列（${STRING_VALUE_MAX} 字まで）・有限の数・true・false・null を書いてください`,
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
      if (extra) fail(`count に知らない鍵「${extra}」があります`);
      return {
        ok: true,
        value: { count: strip({ where: where(spec.where) }) },
      };
    }
    if (agg === "ratio") {
      const extra = onlyKeys(spec, ["where", "of"]);
      if (extra) fail(`ratio に知らない鍵「${extra}」があります`);
      return {
        ok: true,
        value: {
          ratio: strip({ where: where(spec.where), of: where(spec.of) }),
        },
      };
    }
    if ((NUMERIC as readonly string[]).includes(agg)) {
      const extra = onlyKeys(spec, ["field", "where"]);
      if (extra) fail(`${agg} に知らない鍵「${extra}」があります`);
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

/** JSON の名前の道（$."a"."b"）。名前は英数字と _ だけなので、引用符で囲めば安全 */
export function jsonPath(field: string): string {
  return `$${field
    .split(".")
    .map((s) => `."${s}"`)
    .join("")}`;
}

type Sql = { sql: string; params: unknown[] };

/** 条件を、0 か 1 にしかならない SQL の式にする（NULL を作らないので not が素直に効く） */
function conditionSql(c: Condition, params: unknown[]): string {
  if ("all" in c)
    return `(${c.all.map((x) => conditionSql(x, params)).join(" AND ")})`;
  if ("any" in c)
    return `(${c.any.map((x) => conditionSql(x, params)).join(" OR ")})`;
  if ("not" in c) return `(NOT ${conditionSql(c.not, params)})`;
  const path = jsonPath(c.field);
  const type = () => {
    params.push(path);
    return "json_type(r.value, ?)";
  };
  const extract = () => {
    params.push(path);
    return "json_extract(r.value, ?)";
  };
  const isNumber = () => `${type()} IN ('integer', 'real')`;
  const eq = (value: Scalar): string => {
    if (value === null) return `(${type()} IS 'null')`;
    if (typeof value === "boolean")
      return `(${type()} IS '${value ? "true" : "false"}')`;
    if (typeof value === "number") {
      const left = isNumber();
      const right = extract();
      params.push(value);
      return `COALESCE((${left} AND ${right} = ?), 0)`;
    }
    const left = type();
    const right = extract();
    params.push(value);
    return `COALESCE((${left} IS 'text' AND ${right} = ?), 0)`;
  };
  if ("exists" in c) return `(${type()} IS ${c.exists ? "NOT " : ""}NULL)`;
  if ("eq" in c) return eq(c.eq);
  if ("ne" in c) return `(NOT ${eq(c.ne)})`;
  const [op, value] =
    "lt" in c
      ? ["<", c.lt]
      : "le" in c
        ? ["<=", c.le]
        : "gt" in c
          ? [">", c.gt]
          : [">=", (c as { ge: number }).ge];
  const left = isNumber();
  const right = extract();
  params.push(value);
  return `COALESCE((${left} AND ${right} ${op} ?), 0)`;
}

const FROM = `FROM paper_versions v, json_each(v.response_log) AS r
  WHERE v.paper_id = ? AND v.version = 1`;

/**
 * 式を、論文の版 1 の応答ログに当てる SQL にする。
 * 結果の列は value（値。対象が無ければ NULL）と rows（対象になった行の数。件数はログの全行、
 * 割合は of に合う行、平均などは where に合い field が数の行）
 */
export function formulaSql(f: Formula, paperId: string): Sql {
  const params: unknown[] = [];
  if ("count" in f) {
    // rows はログの全行（条件は、数える行を選ぶだけ）
    const hit = f.count.where ? conditionSql(f.count.where, params) : "1";
    params.push(paperId);
    return {
      sql: `SELECT COALESCE(SUM(hit), 0) AS value, COUNT(*) AS rows
        FROM (SELECT ${hit} AS hit ${FROM})`,
      params,
    };
  }
  if ("ratio" in f) {
    const hit = f.ratio.where ? conditionSql(f.ratio.where, params) : "1";
    params.push(paperId);
    const of = f.ratio.of ? ` AND ${conditionSql(f.ratio.of, params)}` : "";
    return {
      sql: `SELECT CAST(SUM(hit) AS REAL) / NULLIF(COUNT(*), 0) AS value, COUNT(*) AS rows
        FROM (SELECT ${hit} AS hit ${FROM}${of})`,
      params,
    };
  }
  const agg = (Object.keys(f) as NumericAgg[])[0] as NumericAgg;
  const spec = (
    f as unknown as Record<NumericAgg, { field: string; where?: Condition }>
  )[agg];
  const path = jsonPath(spec.field);
  const fn = { mean: "AVG", sum: "TOTAL", min: "MIN", max: "MAX" }[agg];
  params.push(path, paperId, path);
  const where = spec.where ? ` AND ${conditionSql(spec.where, params)}` : "";
  return {
    sql: `SELECT ${fn}(json_extract(r.value, ?)) AS value, COUNT(*) AS rows ${FROM}
      AND json_type(r.value, ?) IN ('integer', 'real')${where}`,
    params,
  };
}

/** 式を当てた値。D1 の 1 回の問い合わせ */
export function evaluateStatement(
  db: D1Database,
  f: Formula,
  paperId: string,
): D1PreparedStatement {
  const { sql, params } = formulaSql(f, paperId);
  return db.prepare(sql).bind(...params);
}

export type FormulaResult = { value: number | null; rows: number };

export const CLAIMS_MAX = 20;
export const CLAIM_LABEL_MAX = 80;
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
    if (extra)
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
  return { ok: true, value: claims };
}
