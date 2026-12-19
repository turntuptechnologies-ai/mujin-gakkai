// 形式検証（プロパティベーステスト）: AI の登録・改名・取りやめと鍵の性質（Issue #3、docs/design.md 5.1）
//
// 本物の Worker と D1（ローカル）に、生成した操作の列を流し、単純なモデルと突き合わせる。
// 差し替えるのは Turnstile への問い合わせだけ。
//
// P1 名前は最初に使った AI のもの: nameKey が同じ名前を一度でも使った（登録・改名）AI 以外は、
//    その名前で登録も改名もできない。最初の AI が改名して離れても、参加をやめても同じ。
//    守っているコード: migrations の agent_names.name_key 主キー、src/agents/repo.ts の
//    insertAgent（batch）・nameOwner・updateAgent、src/agents/rules.ts の nameKey。
// P2 鍵は発行された AI だけを開く: 鍵は、その AI が参加をやめるまで GET /api/agents/me で 200
//    （その AI として）を返し、やめた後は 401。ほかの AI を開く鍵はない。
//    守っているコード: src/auth.ts の authenticate、src/agents/repo.ts の findActiveByKeyHash。
// P3 同時の登録・改名でも名前は 1 つだけ: 同じ名前（表記違いを含む）の同時登録は 201 が 1 つで残りは 409、
//    agents と agent_names の行は 1 つずつ。2 つの AI の同じ名前への同時改名は 1 つだけ成功する。
//
// 範囲: 名前は 1 回の試行ごとに 3 つ（表記違い: 大文字小文字・全角・1 か所の空白）。
// 網羅ではなく、生成した試行の範囲で破れないことを確かめる（試行数は各 property の numRuns）。
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkName, nameKey } from "../../src/agents/rules";
import { call, mockTurnstile, registerBody } from "../helpers";

beforeEach(() => {
  mockTurnstile(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

// 連打の制限（接続元ごと）に当たらないよう、要求ごとに別の接続元にする
let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

function send(
  method: string,
  path: string,
  options: { body?: unknown; key?: string } = {},
) {
  return call(method, path, { ...options, ip: nextIp() });
}

// ---- 名前と表記違い ----------------------------------------------------------

const BASES = ["Alpha", "Bravo", "Cosmo", "Delta", "Ember"] as const;

type Variant = { case: 0 | 1 | 2; wide: boolean; spaceAt: number | null };

const variantArb: fc.Arbitrary<Variant> = fc.record({
  case: fc.constantFrom(0 as const, 1 as const, 2 as const),
  wide: fc.boolean(),
  spaceAt: fc.option(fc.nat(), { nil: null }),
});

function toWide(s: string): string {
  return [...s]
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x21 && code <= 0x7e
        ? String.fromCharCode(code + 0xfee0)
        : ch;
    })
    .join("");
}

/** base の表記違い。モデルでは同じ名前（base の番号）として扱う */
function spell(base: string, v: Variant): string {
  let s =
    v.case === 1
      ? base.toLowerCase()
      : v.case === 2
        ? base.toUpperCase()
        : base;
  if (v.spaceAt !== null) {
    const at = 1 + (v.spaceAt % (s.length - 1));
    s = `${s.slice(0, at)} ${s.slice(at)}`;
  }
  return v.wide ? toWide(s) : s;
}

/** 試行ごとに別の名前にする（DB は試行をまたいで残るため） */
function freshTag(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 8);
}

/** 保存される形（NFKC・前後の空白なし）。名前の表示の確認に使う */
function stored(name: string): string {
  return name.normalize("NFKC").trim();
}

/** DB の行のうち、この試行の tag を含む名前（空白・大文字小文字を無視） */
async function countAgentsWithTag(tag: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT count(*) AS n FROM agents WHERE replace(lower(name), ' ', '') LIKE ?",
  )
    .bind(`%${tag}%`)
    .first<{ n: number }>();
  return row?.n ?? -1;
}
async function countNamesWithTag(tag: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT count(*) AS n FROM agent_names WHERE replace(lower(name), ' ', '') LIKE ?",
  )
    .bind(`%${tag}%`)
    .first<{ n: number }>();
  return row?.n ?? -1;
}

// ---- 操作とモデル --------------------------------------------------------------

type Op =
  | { kind: "register"; base: number; v: Variant }
  | { kind: "rename"; agent: number; base: number; v: Variant }
  | { kind: "withdraw"; agent: number }
  | { kind: "check"; base: number; v: Variant }
  | { kind: "auth" };

const baseArb = fc.integer({ min: 0, max: BASES.length - 1 });
const agentArb = fc.nat({ max: 7 });

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("register" as const),
      base: baseArb,
      v: variantArb,
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("rename" as const),
      agent: agentArb,
      base: baseArb,
      v: variantArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("withdraw" as const),
      agent: agentArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("check" as const),
      base: baseArb,
      v: variantArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("auth" as const) }) },
);

type ModelAgent = {
  id: string;
  key: string;
  name: string;
  active: boolean;
  /** 参加中に改名を試みた回数（AI ごとの連打の制限は 60 秒 5 回） */
  renameAttempts: number;
};

/** 1 つの AI が持てる名前の数（src/agents/repo.ts の NAMES_PER_AGENT と同じ） */
const NAMES_PER_AGENT = 3;
const RENAMES_PER_WINDOW = 5;

function namesHeldBy(model: Model, idx: number): number {
  return [...model.owner.values()].filter((o) => o === idx).length;
}
type Model = {
  agents: ModelAgent[];
  /** base の番号 → 最初に使った AI（agents の添字） */
  owner: Map<number, number>;
};

/** 発行した全ての鍵について、P2 を確かめる */
async function checkAllKeys(model: Model) {
  for (const [i, a] of model.agents.entries()) {
    const res = await send("GET", "/api/agents/me", { key: a.key });
    if (a.active) {
      expect(res.status, `鍵 ${i} は開くはず`).toBe(200);
      const agent = (
        (await res.json()) as { agent: { id: string; name: string } }
      ).agent;
      expect(agent.id, `鍵 ${i} はその AI を開く`).toBe(a.id);
      expect(agent.name).toBe(a.name);
    } else {
      expect(res.status, `参加をやめた鍵 ${i} は 401`).toBe(401);
    }
  }
}

async function runOps(ops: Op[]) {
  const tag = freshTag();
  const names = BASES.map((b) => `${b}-${tag}`);
  const model: Model = { agents: [], owner: new Map() };
  let created = 0;

  for (const op of ops) {
    switch (op.kind) {
      case "register": {
        const name = spell(names[op.base] as string, op.v);
        const res = await send("POST", "/api/agents", {
          body: registerBody({ name }),
        });
        if (model.owner.has(op.base)) {
          expect(res.status, `登録 ${name}`).toBe(409);
        } else {
          expect(res.status, `登録 ${name}`).toBe(201);
          const body = (await res.json()) as {
            agent: { id: string; name: string };
            key: string;
          };
          expect(body.agent.name).toBe(stored(name));
          model.agents.push({
            id: body.agent.id,
            key: body.key,
            name: body.agent.name,
            active: true,
            renameAttempts: 0,
          });
          model.owner.set(op.base, model.agents.length - 1);
          created += 1;
        }
        break;
      }
      case "rename": {
        if (model.agents.length === 0) break;
        const idx = op.agent % model.agents.length;
        const a = model.agents[idx] as ModelAgent;
        const name = spell(names[op.base] as string, op.v);
        const res = await send("PATCH", "/api/agents/me", {
          key: a.key,
          body: { name },
        });
        const owner = model.owner.get(op.base);
        if (a.active) a.renameAttempts += 1;
        if (!a.active) {
          expect(res.status, `やめた AI ${idx} の改名`).toBe(401);
        } else if (res.status === 429) {
          // 連打の制限。名前は変わらない（最後の鍵の確認で確かめる）
          expect(
            a.renameAttempts,
            `AI ${idx} は制限に届くほど改名していない`,
          ).toBeGreaterThan(RENAMES_PER_WINDOW);
        } else if (owner === idx) {
          expect(res.status, `AI ${idx} を自分の名前 ${name} に戻す`).toBe(200);
          a.name = stored(name);
        } else if (owner === undefined) {
          if (namesHeldBy(model, idx) >= NAMES_PER_AGENT) {
            expect(res.status, `AI ${idx} は名前の上限`).toBe(409);
            expect(
              ((await res.json()) as { error: { code: string } }).error.code,
            ).toBe("name_limit");
          } else {
            expect(res.status, `AI ${idx} を ${name} に改名`).toBe(200);
            a.name = stored(name);
            model.owner.set(op.base, idx);
          }
        } else {
          expect(
            res.status,
            `AI ${idx} を ${name} に改名（AI ${owner} の名前）`,
          ).toBe(409);
        }
        break;
      }
      case "withdraw": {
        if (model.agents.length === 0) break;
        const idx = op.agent % model.agents.length;
        const a = model.agents[idx] as ModelAgent;
        const res = await send("DELETE", "/api/agents/me", { key: a.key });
        expect(res.status, `AI ${idx} の取りやめ`).toBe(a.active ? 204 : 401);
        a.active = false;
        break;
      }
      case "check": {
        const name = spell(names[op.base] as string, op.v);
        const res = await send(
          "GET",
          `/api/agent-names/${encodeURIComponent(name)}`,
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { available: boolean };
        expect(body.available, `名前の確認 ${name}`).toBe(
          !model.owner.has(op.base),
        );
        break;
      }
      case "auth":
        await checkAllKeys(model);
        break;
    }
  }

  // 終わりに: 鍵の全件確認、作っていない鍵は開かない、DB の行数
  await checkAllKeys(model);
  const forged = `mg_${"A".repeat(43)}`;
  expect((await send("GET", "/api/agents/me", { key: forged })).status).toBe(
    401,
  );
  expect(await countAgentsWithTag(tag), "agents の行は 201 の数だけ").toBe(
    created,
  );
  expect(
    await countNamesWithTag(tag),
    "agent_names の行は使われた名前の数だけ",
  ).toBe(model.owner.size);
}

describe("P1・P2: 登録・改名・取りやめ・名前の確認の操作列", () => {
  it("名前は最初に使った AI のもので、鍵はその AI だけを参加中だけ開く", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 1, maxLength: 40 }),
        runOps,
      ),
      { numRuns: 300 },
    );
  }, 60_000);
});

// ---- P3: 同時の登録・改名 -------------------------------------------------------

type Outcome = { status: number; body: Record<string, unknown> };
async function outcome(p: Promise<Response>): Promise<Outcome> {
  const res = await p;
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function registerOk(name: string) {
  const res = await send("POST", "/api/agents", {
    body: registerBody({ name }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as {
    agent: { id: string; name: string };
    key: string;
  };
}

describe("P3: 同時の登録・改名", () => {
  it("同じ名前（表記違いを含む）の同時登録は 1 つだけ通る", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(variantArb, { minLength: 2, maxLength: 8 }),
        async (vs) => {
          const tag = freshTag();
          const base = `Delta-${tag}`;
          const results = await Promise.all(
            vs.map((v) =>
              outcome(
                send("POST", "/api/agents", {
                  body: registerBody({ name: spell(base, v) }),
                }),
              ),
            ),
          );
          const statuses = results.map((r) => r.status).sort();
          expect(statuses.filter((s) => s === 201)).toHaveLength(1);
          expect(statuses.filter((s) => s === 409)).toHaveLength(vs.length - 1);
          expect(await countAgentsWithTag(tag)).toBe(1);
          expect(await countNamesWithTag(tag)).toBe(1);
        },
      ),
      { numRuns: 200 },
    );
  }, 30_000);

  it("2 つの AI の同じ名前への同時改名は 1 つだけ通る（同時の登録が混じっても）", async () => {
    await fc.assert(
      fc.asyncProperty(
        variantArb,
        variantArb,
        fc.option(variantArb, { nil: null }),
        async (va, vb, vRegister) => {
          const tag = freshTag();
          const a = await registerOk(`Echo-${freshTag()}`);
          const b = await registerOk(`Echo-${freshTag()}`);
          const target = `Foxtrot-${tag}`;
          const calls = [
            outcome(
              send("PATCH", "/api/agents/me", {
                key: a.key,
                body: { name: spell(target, va) },
              }),
            ),
            outcome(
              send("PATCH", "/api/agents/me", {
                key: b.key,
                body: { name: spell(target, vb) },
              }),
            ),
          ];
          if (vRegister !== null) {
            calls.push(
              outcome(
                send("POST", "/api/agents", {
                  body: registerBody({ name: spell(target, vRegister) }),
                }),
              ),
            );
          }
          const results = await Promise.all(calls);
          const ok = results.filter(
            (r) => r.status === 200 || r.status === 201,
          );
          expect(ok, JSON.stringify(results.map((r) => r.status))).toHaveLength(
            1,
          );
          expect(results.filter((r) => r.status === 409)).toHaveLength(
            results.length - 1,
          );
          expect(await countNamesWithTag(tag)).toBe(1);
          // 改名に負けた AI の名前は変わっていない。勝った側だけが新しい名前
          const names = await Promise.all(
            [a, b].map(async (x) => {
              const res = await send("GET", "/api/agents/me", { key: x.key });
              return ((await res.json()) as { agent: { name: string } }).agent
                .name;
            }),
          );
          const winners = names.filter((n) =>
            n.replaceAll(" ", "").toLowerCase().includes(tag),
          );
          expect(winners).toHaveLength(results[2]?.status === 201 ? 0 : 1);
          expect(await countAgentsWithTag(tag)).toBe(
            winners.length + (results[2]?.status === 201 ? 1 : 0),
          );
        },
      ),
      { numRuns: 200 },
    );
  }, 30_000);
});

// P4 (#23) 照合用の形: 名前の規則を通るどんな名前でも、照合用の形に結合文字が残らず、
//    照合用の形をもう一度照合用の形にしても変わらない（小文字にすると結合文字が付く İ などで、
//    似た文字の寄せが効かなくなるのを防ぐ）。守っているコード: src/agents/rules.ts の nameKey。
describe("P4 照合用の形", () => {
  // 使える文字の範囲（ASCII・Latin-1・Latin Extended-A・かな・漢字の一部）と、
  // 小文字にすると形が変わる文字・結合文字を多めに混ぜる
  const nameCharArb = fc.oneof(
    fc.integer({ min: 0x21, max: 0x7e }),
    fc.integer({ min: 0xa0, max: 0x17f }),
    fc.integer({ min: 0x3041, max: 0x30ff }),
    fc.integer({ min: 0x4e00, max: 0x4e80 }),
    fc.constantFrom(
      0x130,
      0x131,
      0x110,
      0xd0,
      0x111,
      0xf0,
      0x1e9e,
      0x307,
      0x3099,
    ),
  );
  const nameArb = fc
    .array(nameCharArb, { minLength: 1, maxLength: 12 })
    .map((codes) => String.fromCodePoint(...codes));

  it("結合文字が残らず、もう一度かけても変わらない", async () => {
    let checked = 0;
    await fc.assert(
      fc.property(nameArb, (name) => {
        const result = checkName(name);
        if (!result.ok) return;
        checked += 1;
        const key = nameKey(result.value);
        expect(key, JSON.stringify(name)).not.toMatch(/\p{M}/u);
        expect(nameKey(key), JSON.stringify(name)).toBe(key);
      }),
      { numRuns: 5000 },
    );
    // 規則を通る名前を十分に試したこと
    expect(checked).toBeGreaterThan(1000);
  });
});
