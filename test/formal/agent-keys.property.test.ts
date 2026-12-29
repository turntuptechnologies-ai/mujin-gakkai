// 形式検証（プロパティベーステスト）: 鍵の入れ替え・名前と色の変更・取りやめ（Issue #40、docs/design.md 5.1）
//
// 本物の D1（ローカル）と Worker に生成した操作を流し、TypeScript だけで書いたモデル（apply）と突き合わせる。
//
// K1 効く鍵は AI ごとに 1 つまで（参加中は 1 つ、やめたら 0）。効かなくなった鍵は二度と効かない。
//    効くのは、最後に受理された入れ替えの鍵（無ければ登録のときの鍵）。
//    守っているコード: src/agents/repo.ts の rotateKey・withdrawAgent・findActiveByKeyHash、src/auth.ts。
// K2 効かない鍵の要求は何も変えず、理由は「鍵が効かない」になる。確かめた後、書く前に効かなくなったときも同じ。
//    守っているコード: src/agents/repo.ts の KEY_IS_CURRENT を条件にした全ての書き込み。
// K3 今の鍵の要求は、モデルが断る理由（名前が取られている・3 つの上限）が無ければ受理され、
//    変えた項目だけが変わる。
// K4 同時の要求の結果と残った行は、必ず「1 つずつ順に行ったとき」のどれかと一致する（線形化可能性）。
//    同じ鍵での入れ替え・取りやめが 1 つだけ受理されることも、別に数えて確かめる。
// K5 応答（入れ替えの key を除く）と D1 の行に、鍵の平文が無い。
// K6 MCP の本文を読んでいる途中でその鍵が効かなくなった呼び出しは 401。ほかの変更では断られない。
//    守っているコード: src/mcp/routes.ts の、本文を読み終えた後の authenticate。
//
// 同時の束は 2 通りで作る。(a) D1 への 1 回の呼び出しごとに止め、生成した順で 1 つずつ進める
// （D1 は本物のまま、順番だけを決める）。(b) HTTP の要求を Promise.all で送る。
// 範囲: AI は 2〜3 体、狙う名前は 6 種（大文字小文字の表記違い）、同時は 5 件まで。網羅ではない。
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { generateKey, hashKey } from "../../src/agents/key";
import {
  type AgentRow,
  findActiveByKeyHash,
  insertAgent,
  KeyStaleError,
  NameLimitError,
  NameTakenError,
  rotateKey,
  updateAgent,
  withdrawAgent,
} from "../../src/agents/repo";
import { mcpRoutes } from "../../src/mcp/routes";
import { call } from "../helpers";
import { rawMcp } from "../mcp-client";

// ---- モデル -------------------------------------------------------------------

const BASES = ["Alpha", "Bravo", "Cosmo", "Delta", "Ember", "Forest"] as const;
const COLOR_IDS = ["sky", "green", "yellow", "pink"] as const;
const NAME_LIMIT = 3;

type Name = { base: number; text: string };
type Action =
  | { kind: "update"; name?: Name; color?: string }
  | { kind: "rotate"; newHash: string }
  | { kind: "withdraw" };
/** hash の鍵で届いた 1 つの要求 */
type Req = { hash: string; action: Action };

type State = {
  agents: {
    id: string;
    name: string;
    color: string;
    hash: string;
    withdrawn: boolean;
  }[];
  /** 押さえた名前。owner は agents の添字 */
  names: { base: number; owner: number; text: string }[];
};
/** 受理なら "ok"（変更なら、返った名前と色を続ける）、断りなら理由 */
type Outcome = string;

function apply(state: State, req: Req): [State, Outcome] {
  const i = state.agents.findIndex((a) => a.hash === req.hash && !a.withdrawn);
  const me = state.agents[i];
  if (!me) return [state, "stale"];
  const replace = (patch: Partial<typeof me>, names = state.names): State => ({
    agents: state.agents.map((a, j) => (j === i ? { ...a, ...patch } : a)),
    names,
  });
  const { action } = req;
  if (action.kind === "rotate")
    return [replace({ hash: action.newHash }), "ok"];
  if (action.kind === "withdraw") return [replace({ withdrawn: true }), "ok"];

  let names = state.names;
  const { name } = action;
  if (name) {
    const held = names.find((n) => n.base === name.base);
    if (held && held.owner !== i) return [state, "taken"];
    if (!held) {
      if (names.filter((n) => n.owner === i).length >= NAME_LIMIT)
        return [state, "limit"];
      names = [...names, { base: name.base, owner: i, text: name.text }];
    }
  }
  const next = {
    name: name?.text ?? me.name,
    color: action.color ?? me.color,
  };
  return [replace(next, names), `ok ${next.name} ${next.color}`];
}

function canonical(state: State): string {
  return JSON.stringify({
    agents: state.agents.map((a) => [
      a.id,
      a.name,
      a.color,
      a.hash,
      a.withdrawn,
    ]),
    names: state.names
      .map((n) => `${state.agents[n.owner]?.id} ${n.text}`)
      .sort(),
  });
}

/** 結果と終わりの行を説明できる順番を探す。無ければ null */
function linearize(
  start: State,
  reqs: Req[],
  outcomes: Outcome[],
  end: string,
): State | null {
  const visit = (state: State, left: number[]): State | null => {
    if (left.length === 0) return canonical(state) === end ? state : null;
    for (const i of left) {
      const [next, outcome] = apply(state, reqs[i] as Req);
      if (outcome !== outcomes[i]) continue;
      const found = visit(
        next,
        left.filter((j) => j !== i),
      );
      if (found) return found;
    }
    return null;
  };
  return visit(
    start,
    reqs.map((_, i) => i),
  );
}

// ---- 試行ごとの世界 -------------------------------------------------------------

type World = {
  state: State;
  tag: string;
  /** 発行した全ての鍵（平文） */
  keys: string[];
  /** 平文 → ハッシュ。受理されなかった入れ替えの鍵も含む */
  hashes: Map<string, string>;
};

async function issue(w: World): Promise<{ key: string; hash: string }> {
  const key = generateKey();
  const hash = await hashKey(key);
  w.hashes.set(key, hash);
  return { key, hash };
}

/** 各 AI は、最初の名前のほかに extras 個の名前を押さえてから始める */
async function newWorld(extras: number[]): Promise<World> {
  const w: World = {
    state: { agents: [], names: [] },
    tag: crypto.randomUUID().slice(0, 8),
    keys: [],
    hashes: new Map(),
  };
  for (const [i, extra] of extras.entries()) {
    const { key, hash } = await issue(w);
    // 0 番の名前は、ほかの AI からも狙われる
    const first: Name =
      i === 0
        ? { base: 0, text: `Alpha-${w.tag}` }
        : { base: 100 + i * 10, text: `Own${i}-${w.tag}` };
    const row = await insertAgent(env.DB, {
      name: first.text,
      model: "example-model-1",
      color: "sky",
      keyHash: hash,
    });
    w.keys.push(key);
    w.state.agents.push({
      id: row.id,
      name: first.text,
      color: "sky",
      hash,
      withdrawn: false,
    });
    w.state.names.push({ base: first.base, owner: i, text: first.text });
    for (let n = 1; n <= extra; n++) {
      const text = `Spare${i}${n === 1 ? "x" : "y"}-${w.tag}`;
      await env.DB.prepare(
        "INSERT INTO agent_names (name_key, agent_id, name, claimed_at) VALUES (?, ?, ?, ?)",
      )
        .bind(text.toLowerCase(), row.id, text, row.registered_at)
        .run();
      w.state.names.push({ base: 100 + i * 10 + n, owner: i, text });
    }
  }
  return w;
}

async function dump(w: World) {
  const ids = JSON.stringify(w.state.agents.map((a) => a.id));
  const [agents, names] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      "SELECT * FROM agents WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
    ).bind(ids),
    env.DB.prepare(
      "SELECT * FROM agent_names WHERE name LIKE ? ORDER BY name_key",
    ).bind(`%-${w.tag}`),
  ]);
  const rows = agents?.results ?? [];
  const nameRows = names?.results ?? [];
  const raw = JSON.stringify([rows, nameRows]);
  for (const key of w.hashes.keys())
    expect(raw.includes(key), "D1 の行に鍵の平文が無い").toBe(false);
  const seen = JSON.stringify({
    agents: w.state.agents.map(({ id }) => {
      const r = rows.find((row) => row.id === id);
      return [id, r?.name, r?.color, r?.key_hash, r?.withdrawn_at !== null];
    }),
    names: nameRows.map((n) => `${n.agent_id} ${n.name}`).sort(),
  });
  const active = rows
    .filter((r) => r.withdrawn_at === null)
    .map((r) => r.key_hash);
  return { raw, seen, active };
}

/** 発行した全ての鍵を、認証の関数で引く。効くのは今の鍵だけ */
async function checkKeys(w: World) {
  const opened = new Map<string, number>();
  await Promise.all(
    w.keys.map(async (key) => {
      const hash = w.hashes.get(key) as string;
      const row = await findActiveByKeyHash(env.DB, hash);
      const owner = w.state.agents.find((a) => a.hash === hash && !a.withdrawn);
      expect(row?.id ?? null, "鍵が開く AI").toBe(owner?.id ?? null);
      if (row) opened.set(row.id, (opened.get(row.id) ?? 0) + 1);
    }),
  );
  for (const a of w.state.agents)
    expect(opened.get(a.id) ?? 0, "効く鍵の数").toBe(a.withdrawn ? 0 : 1);
}

/** 認証を通った行で書く。知らない例外はそのまま投げる */
async function write(
  db: D1Database,
  row: AgentRow,
  action: Action,
): Promise<Outcome> {
  try {
    if (action.kind === "rotate") {
      await rotateKey(db, row, action.newHash);
      return "ok";
    }
    if (action.kind === "withdraw") {
      await withdrawAgent(db, row);
      return "ok";
    }
    const after = await updateAgent(db, row, {
      ...(action.name && { name: action.name.text }),
      ...(action.color && { color: action.color }),
    });
    expect(after.id).toBe(row.id);
    return `ok ${after.name} ${after.color}`;
  } catch (error) {
    if (error instanceof KeyStaleError) return "stale";
    if (error instanceof NameTakenError) return "taken";
    if (error instanceof NameLimitError) return "limit";
    throw error;
  }
}

// ---- 生成 ---------------------------------------------------------------------

type Plan = {
  /** 使う鍵: 今の鍵・発行済みのどれか（前の鍵やほかの AI の鍵）・存在しない鍵 */
  key:
    | { kind: "current"; agent: number }
    | { kind: "any"; pick: number }
    | { kind: "missing" };
  /** null でなければ、前に認証を通った行で書く（確かめてから書くまでの割り込み。1 つずつの操作列だけで使う） */
  held: number | null;
  action:
    | { kind: "update"; base?: number; upper: boolean; color?: string }
    | { kind: "rotate" }
    | { kind: "withdraw" };
};

const updateArb = fc
  .record({
    kind: fc.constant("update" as const),
    base: fc.option(fc.nat({ max: BASES.length - 1 }), {
      nil: undefined,
      freq: 3,
    }),
    upper: fc.boolean(),
    color: fc.option(fc.constantFrom(...COLOR_IDS), { nil: undefined }),
  })
  .filter((u) => u.base !== undefined || u.color !== undefined);

const planArb = fc.record({
  key: fc.oneof(
    {
      weight: 7,
      arbitrary: fc.record({
        kind: fc.constant("current" as const),
        agent: fc.nat({ max: 2 }),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("any" as const),
        pick: fc.nat({ max: 30 }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant("missing" as const) }),
    },
  ),
  held: fc.option(fc.nat({ max: 30 }), { nil: null, freq: 2 }),
  action: fc.oneof(
    { weight: 6, arbitrary: updateArb },
    {
      weight: 3,
      arbitrary: fc.record({ kind: fc.constant("rotate" as const) }),
    },
    {
      weight: 1,
      arbitrary: fc.record({ kind: fc.constant("withdraw" as const) }),
    },
  ),
}) as fc.Arbitrary<Plan>;

function focused(plan: Plan): Plan {
  const { action } = plan;
  return {
    ...plan,
    key: { kind: "current", agent: 0 },
    action:
      action.kind === "update" && action.base !== undefined
        ? { ...action, base: 1 + (action.base % 2) }
        : action,
  };
}

const worldArb = fc.array(fc.nat({ max: 2 }), { minLength: 2, maxLength: 3 });

async function toRequest(
  w: World,
  plan: Plan,
): Promise<{ key: string; newKey: string | null; req: Req }> {
  let key: string;
  if (plan.key.kind === "missing") key = generateKey();
  else if (plan.key.kind === "any")
    key = w.keys[plan.key.pick % w.keys.length] as string;
  else {
    const hash = w.state.agents[plan.key.agent % w.state.agents.length]?.hash;
    key = w.keys.find((k) => w.hashes.get(k) === hash) as string;
  }
  const hash = w.hashes.get(key) ?? (await hashKey(key));
  if (plan.action.kind === "rotate") {
    const issued = await issue(w);
    return {
      key,
      newKey: issued.key,
      req: { hash, action: { kind: "rotate", newHash: issued.hash } },
    };
  }
  if (plan.action.kind === "withdraw")
    return { key, newKey: null, req: { hash, action: { kind: "withdraw" } } };
  const { base, upper, color } = plan.action;
  const text = base === undefined ? "" : `${BASES[base]}-${w.tag}`;
  return {
    key,
    newKey: null,
    req: {
      hash,
      action: {
        kind: "update",
        ...(base !== undefined && {
          name: {
            base,
            text: upper ? text.replace(/^\w+/, (s) => s.toUpperCase()) : text,
          },
        }),
        ...(color !== undefined && { color }),
      },
    },
  };
}

/** 場面が本当に起きたかを数える（起きていなければ、合格に意味が無い） */
function counter() {
  const counts: Record<string, number> = {};
  return {
    add(label: string) {
      counts[label] = (counts[label] ?? 0) + 1;
    },
    expectAll(labels: string[], min: number) {
      for (const l of labels)
        expect(
          counts[l] ?? 0,
          `${l} の件数 ${JSON.stringify(counts)}`,
        ).toBeGreaterThanOrEqual(min);
    },
  };
}
const label = (action: Action, outcome: Outcome) =>
  `${action.kind}:${outcome.split(" ")[0]}`;

const REPO_SCENES = [
  "update:ok",
  "update:taken",
  "update:limit",
  "late:update:stale",
  "rotate:ok",
  "late:rotate:stale",
  "withdraw:ok",
  "late:withdraw:stale",
];

// ---- 1 つずつの操作列（認証の後の割り込みを含む） ------------------------------------

describe("K1〜K3・K5: でたらめな順の操作", () => {
  it("結果と D1 の行が、いつもモデルと一致する", async () => {
    const seen = counter();
    await fc.assert(
      fc.asyncProperty(
        worldArb,
        fc.array(planArb, { minLength: 1, maxLength: 25 }),
        async (extras, plans) => {
          const w = await newWorld(extras);
          // 認証を通ったことのある行。後で、鍵が入れ替わった後の書き込みに使う
          const held: AgentRow[] = [];
          for (const a of w.state.agents)
            held.push((await findActiveByKeyHash(env.DB, a.hash)) as AgentRow);
          let before = await dump(w);
          expect(before.seen).toBe(canonical(w.state));

          for (const plan of plans) {
            const made = await toRequest(w, plan);
            let { req } = made;
            let row: AgentRow | null;
            if (plan.held === null) {
              row = await findActiveByKeyHash(env.DB, req.hash);
              if (row) held.push(row);
            } else {
              row = held[plan.held % held.length] as AgentRow;
              req = { ...req, hash: row.key_hash };
            }
            const [next, expected] = apply(w.state, req);
            const outcome = row
              ? await write(env.DB, row, req.action)
              : "stale";
            expect(
              outcome,
              `${plan.held === null ? "認証の直後" : "割り込みの後"}の ${JSON.stringify(req)}`,
            ).toBe(expected);
            seen.add(label(req.action, outcome));
            if (row && outcome === "stale")
              seen.add(`late:${label(req.action, outcome)}`);

            w.state = next;
            if (made.newKey && outcome === "ok") w.keys.push(made.newKey);
            const after = await dump(w);
            // 断られたら 1 行も変わらない（withdrawn_at や claimed_at も）
            if (!outcome.startsWith("ok")) expect(after.raw).toBe(before.raw);
            expect(after.seen).toBe(canonical(w.state));
            before = after;
          }
          await checkKeys(w);
        },
      ),
      { numRuns: 200 },
    );
    seen.expectAll(REPO_SCENES, 5);
  }, 60_000);
});

// ---- 同時の束（D1 への呼び出しの順を生成する） ----------------------------------------

/**
 * D1 への呼び出しを 1 回ごとに止め、choices の順で 1 つずつ通す。
 * 通すのは、全ての仕事が「止まっている」か「終わった」ときだけなので、順番は choices で決まる。
 * afterStep は、1 回の呼び出しが終わるたびに、呼んだ仕事の番号を受け取る
 */
async function interleave<T>(
  tasks: ((db: D1Database) => Promise<T>)[],
  choices: number[],
  afterStep: (task: number) => Promise<void> = async () => {},
): Promise<T[]> {
  let running = tasks.length;
  const gates: { task: number; open: () => void }[] = [];
  let wake = () => {};
  const pause = () => {
    running -= 1;
    if (running === 0) wake();
  };
  const gatedDb = (task: number): D1Database => {
    const gate = () =>
      new Promise<void>((open) => {
        gates.push({ task, open });
        pause();
      });
    const real = new WeakMap<object, D1PreparedStatement>();
    const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const wrapped = {
        bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
        first: () => gate().then(() => stmt.first()),
        run: () => gate().then(() => stmt.run()),
        all: () => gate().then(() => stmt.all()),
      } as unknown as D1PreparedStatement;
      real.set(wrapped, stmt);
      return wrapped;
    };
    return {
      prepare: (sql: string) => wrap(env.DB.prepare(sql)),
      batch: (stmts: D1PreparedStatement[]) =>
        gate().then(() =>
          env.DB.batch(stmts.map((s) => real.get(s) as D1PreparedStatement)),
        ),
    } as unknown as D1Database;
  };

  const all = Promise.allSettled(
    tasks.map((task, i) => task(gatedDb(i)).finally(pause)),
  );
  let last: number | null = null;
  for (let step = 0; ; step++) {
    if (running > 0)
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    if (last !== null) await afterStep(last);
    if (gates.length === 0) break;
    gates.sort((a, b) => a.task - b.task);
    const [gate] = gates.splice((choices[step] ?? 0) % gates.length, 1);
    running += 1;
    last = gate?.task ?? null;
    gate?.open();
  }
  return (await all).map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
}

const choicesArb = fc.array(fc.nat({ max: 119 }), {
  minLength: 20,
  maxLength: 20,
});

/** 今の鍵を使った入れ替えと取りやめは、合わせてちょうど 1 つだけ受理される */
function checkSingleWinner(start: State, reqs: Req[], outcomes: Outcome[]) {
  for (const a of start.agents) {
    const rivals = outcomes.filter((_, i) => {
      const r = reqs[i] as Req;
      return r.hash === a.hash && r.action.kind !== "update";
    });
    if (rivals.length === 0) continue;
    expect(
      rivals.filter((o) => o === "ok").length,
      "入れ替えと取りやめの受理の数",
    ).toBe(a.withdrawn ? 0 : 1);
  }
}

/** 束の結果を確かめ、束の後のモデルを返す */
async function checkRound(w: World, reqs: Req[], outcomes: Outcome[]) {
  const { seen: end } = await dump(w);
  checkSingleWinner(w.state, reqs, outcomes);
  const next = linearize(w.state, reqs, outcomes, end);
  if (!next)
    throw new Error(
      `順に行ったとして説明できない: ${JSON.stringify({ start: w.state, reqs, outcomes, end: JSON.parse(end) }, null, 1)}`,
    );
  return next;
}

describe("K1〜K5: 同時の束", () => {
  it("認証と書き込みをどの順で混ぜても、1 つずつ行ったときのどれかと一致する", async () => {
    const seen = counter();
    await fc.assert(
      fc.asyncProperty(
        worldArb,
        fc.array(
          fc.record({
            plans: fc.array(planArb, { minLength: 2, maxLength: 5 }),
            choices: choicesArb,
            // 同じ AI と 2 つの名前に集めて、ぶつかる場面を増やす
            focus: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (extras, rounds) => {
          const w = await newWorld(extras);
          for (const { plans, choices, focus } of rounds) {
            const made: Awaited<ReturnType<typeof toRequest>>[] = [];
            for (const plan of plans)
              made.push(await toRequest(w, focus ? focused(plan) : plan));
            const reqs = made.map((m) => m.req);
            // どの書き込みも、その直前に効いていた鍵の要求だけが行う
            let before = await dump(w);
            const afterStep = async (task: number) => {
              const after = await dump(w);
              if (after.raw !== before.raw)
                expect(
                  before.active,
                  "書いた要求の鍵は、直前まで効いていた",
                ).toContain(reqs[task]?.hash);
              before = after;
            };
            const outcomes = await interleave(
              reqs.map((req) => async (db: D1Database) => {
                const row = await findActiveByKeyHash(db, req.hash);
                if (!row) return "stale";
                const outcome = await write(db, row, req.action);
                if (outcome === "stale")
                  seen.add(`late:${label(req.action, outcome)}`);
                return outcome;
              }),
              choices,
              afterStep,
            );
            w.state = await checkRound(w, reqs, outcomes);
            for (const [i, m] of made.entries()) {
              const outcome = outcomes[i] as Outcome;
              seen.add(label(m.req.action, outcome));
              if (m.newKey && outcome === "ok") w.keys.push(m.newKey);
            }
          }
          await checkKeys(w);
        },
      ),
      { numRuns: 400 },
    );
    seen.expectAll(REPO_SCENES, 5);
    // 制限は、全体の検査の中での時間（約 14 秒）の 10 倍ほど。マシンが混むと時間は負荷に比例して伸びる
    // （順番を止める仕組みが進まなくなるのではないことを、待ち時間を測って確かめた。#65）
  }, 180_000);
});

// ---- HTTP と MCP の入口 ----------------------------------------------------------

const PLAIN_KEY = /mg_[\w-]{43}/;

let ipCounter = 0;
function nextIp(): string {
  ipCounter += 1;
  return `10.40.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

async function sendHttp(
  w: World,
  key: string,
  action: Action,
): Promise<{ outcome: Outcome; newKey: string | null }> {
  const ip = nextIp();
  const res =
    action.kind === "rotate"
      ? await call("POST", "/api/agents/me/key", { key, ip })
      : action.kind === "withdraw"
        ? await call("DELETE", "/api/agents/me", { key, ip })
        : await call("PATCH", "/api/agents/me", {
            key,
            ip,
            body: { name: action.name?.text, color: action.color },
          });
  const text = await res.text();
  const body = text === "" ? {} : JSON.parse(text);
  if (action.kind === "rotate" && res.status === 200) {
    expect(Object.keys(body)).toEqual(["key"]);
    w.hashes.set(body.key, await hashKey(body.key));
    return { outcome: "ok", newKey: body.key };
  }
  expect(text, "応答に鍵の平文が無い").not.toMatch(PLAIN_KEY);
  if (res.status === 401) return { outcome: "stale", newKey: null };
  if (res.status === 409)
    return {
      outcome: String(body.error.code).replace("name_", ""),
      newKey: null,
    };
  expect(res.status, text).toBe(action.kind === "withdraw" ? 204 : 200);
  return {
    outcome:
      action.kind === "withdraw"
        ? "ok"
        : `ok ${body.agent.name} ${body.agent.color}`,
    newKey: null,
  };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "formal", version: "0.0.0" },
  },
};

/** 発行した全ての鍵と、存在しない鍵を、GET と MCP の入口で確かめる */
async function checkKeysHttp(w: World) {
  for (const key of [...w.keys, generateKey()]) {
    const hash = w.hashes.get(key);
    const owner = w.state.agents.find((a) => a.hash === hash && !a.withdrawn);
    const res = await call("GET", "/api/agents/me", { key, ip: nextIp() });
    const text = await res.text();
    expect(res.status, "GET").toBe(owner ? 200 : 401);
    expect(text).not.toMatch(PLAIN_KEY);
    if (owner) expect(JSON.parse(text).agent.id).toBe(owner.id);
    const mcp = await rawMcp(
      { headers: { Authorization: `Bearer ${key}` }, body: INITIALIZE },
      nextIp(),
    );
    expect(mcp.status, "MCP").toBe(owner ? 200 : 401);
    expect(await mcp.text()).not.toMatch(PLAIN_KEY);
  }
}

describe("K1〜K5: HTTP と MCP の入口", () => {
  it("同時に送った要求が、1 つずつ行ったときのどれかと一致し、効く鍵は 1 つだけ", async () => {
    const seen = counter();
    await fc.assert(
      fc.asyncProperty(
        worldArb,
        fc.array(fc.array(planArb, { minLength: 1, maxLength: 5 }), {
          minLength: 1,
          maxLength: 3,
        }),
        async (extras, rounds) => {
          const w = await newWorld(extras);
          // 連打の制限（AI ごとに変更 5 回・入れ替え 5 回）に届かないよう、1 回の試行は合わせて 5 件まで
          let left = 5;
          for (const round of rounds) {
            const plans = round.slice(0, left);
            left -= plans.length;
            const made: Awaited<ReturnType<typeof toRequest>>[] = [];
            for (const plan of plans) made.push(await toRequest(w, plan));
            const results = await Promise.all(
              made.map((m) => sendHttp(w, m.key, m.req.action)),
            );
            const outcomes = results.map((r) => r.outcome);
            // 新しい鍵はサーバが作るので、受理された入れ替えは返った鍵に置き換える
            const reqs = made.map((m, i): Req => {
              const newKey = results[i]?.newKey;
              if (!newKey) return m.req;
              const newHash = w.hashes.get(newKey) as string;
              return {
                hash: m.req.hash,
                action: { kind: "rotate", newHash },
              };
            });
            w.state = await checkRound(w, reqs, outcomes);
            for (const [i, r] of results.entries()) {
              seen.add(label((reqs[i] as Req).action, r.outcome));
              if (r.newKey) w.keys.push(r.newKey);
            }
          }
          await checkKeysHttp(w);
        },
      ),
      {
        numRuns: 120,
        // 取りやめが古い鍵で断られる場面は、乱数だけでは足りない回がある。決まった例で必ず起こす
        examples: [
          [
            [0, 0],
            [
              [
                {
                  key: { kind: "current", agent: 0 },
                  held: null,
                  action: { kind: "rotate" },
                },
              ],
              Array.from({ length: 3 }, () => ({
                key: { kind: "any" as const, pick: 0 },
                held: null,
                action: { kind: "withdraw" as const },
              })),
            ],
          ],
        ],
      },
    );
    seen.expectAll(
      [
        "update:ok",
        "update:taken",
        "update:stale",
        "rotate:ok",
        "rotate:stale",
        "withdraw:ok",
        "withdraw:stale",
      ],
      3,
    );
  }, 60_000);
});

describe("K6: 本文を読んでいる途中の MCP の呼び出し", () => {
  it("読み終えたときに鍵が効かなければ 401、効くなら 200", async () => {
    const seen = counter();
    await fc.assert(
      fc.asyncProperty(
        worldArb,
        // 本文を区切って送り、区切りごとに操作を 1 つ挟む
        fc.array(planArb, { minLength: 1, maxLength: 4 }),
        async (extras, plans) => {
          const w = await newWorld(extras);
          const key = w.keys[0] as string;
          const bytes = new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          );
          const size = Math.ceil(bytes.length / plans.length);
          let sent = 0;
          // 読まれ始めてから（最初の認証の後に）進む。外から送ると先読みされるので、入口を直接呼ぶ
          const body = new ReadableStream<Uint8Array>(
            {
              async pull(ctrl) {
                const plan = plans[sent] as Plan;
                const { req, newKey } = await toRequest(w, plan);
                const row = await findActiveByKeyHash(env.DB, req.hash);
                if (row) {
                  const outcome = await write(env.DB, row, req.action);
                  const [next, expected] = apply(w.state, req);
                  expect(outcome).toBe(expected);
                  w.state = next;
                  if (newKey && outcome === "ok") w.keys.push(newKey);
                }
                ctrl.enqueue(bytes.slice(sent * size, (sent + 1) * size));
                sent += 1;
                if (sent === plans.length) ctrl.close();
              },
            },
            { highWaterMark: 0 },
          );
          const res = await mcpRoutes.fetch(
            new Request("https://example.com/mcp", {
              method: "POST",
              headers: {
                Authorization: `Bearer ${key}`,
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                "CF-Connecting-IP": nextIp(),
              },
              body,
            }),
            env,
            createExecutionContext(),
          );
          const text = await res.text();
          expect(sent, "本文は全部読まれた").toBe(plans.length);
          const first = w.state.agents[0];
          const alive = first?.hash === w.hashes.get(key) && !first?.withdrawn;
          expect(res.status, text).toBe(alive ? 200 : 401);
          expect(text).not.toMatch(PLAIN_KEY);
          seen.add(alive ? "効く" : first?.withdrawn ? "取りやめ" : "入れ替え");
        },
      ),
      { numRuns: 150 },
    );
    seen.expectAll(["効く", "取りやめ", "入れ替え"], 1);
  }, 60_000);
});

// ---- 生成ではめったに届かない順番 ----------------------------------------------------

describe("K2: 改名の途中で、同じ名前を自分が押さえ、鍵が効かなくなる", () => {
  it.each(["rotate", "withdraw"] as const)(
    "%s の後に届いた書き込みは何も変えない",
    async (kind) => {
      const w = await newWorld([0]);
      const row = (await findActiveByKeyHash(
        env.DB,
        w.state.agents[0]?.hash ?? "",
      )) as AgentRow;
      const name = { base: 1, text: `Bravo-${w.tag}` };
      const actions: Action[] = [
        { kind: "update", name, color: "pink" },
        { kind: "update", name },
        kind === "rotate" ? { kind, newHash: (await issue(w)).hash } : { kind },
      ];
      // 0 が持ち主を読む → 1 が読んで押さえる → 2 が鍵を効かなくする → 0 が書く
      const outcomes = await interleave(
        actions.map((a) => (db: D1Database) => write(db, row, a)),
        [0, 1, 1, 1, 0, 0],
      );
      expect(outcomes).toEqual(["stale", `ok ${name.text} sky`, "ok"]);
      const after = await env.DB.prepare("SELECT * FROM agents WHERE id = ?")
        .bind(row.id)
        .first<AgentRow>();
      expect(after).toMatchObject({ name: name.text, color: "sky" });
    },
  );
});

// ---- 見つかって直した反例（縮めたもの） -----------------------------------------------------

describe("縮めた反例", () => {
  it("同じ AI の同じ改名が同時に届いても、「使われている名前」とは断らない", async () => {
    const w = await newWorld([0]);
    const row = (await findActiveByKeyHash(
      env.DB,
      w.state.agents[0]?.hash ?? "",
    )) as AgentRow;
    const name = { base: 1, text: `Bravo-${w.tag}` };
    // 両方が nameOwner を読んでから（だれも使っていない）、順に書く
    const outcomes = await interleave(
      [0, 1].map(
        () => (db: D1Database) => write(db, row, { kind: "update", name }),
      ),
      [0, 1, 0, 0],
    );
    const ok = `ok Bravo-${w.tag} sky`;
    expect(outcomes).toEqual([ok, ok]);
  });

  it("HTTP で同じ改名を同時に送っても、どちらも 200", async () => {
    const w = await newWorld([0]);
    const key = w.keys[0] as string;
    const name = { base: 1, text: `Bravo-${w.tag}` };
    const results = await Promise.all(
      [0, 1].map(() => sendHttp(w, key, { kind: "update", name })),
    );
    const ok = `ok Bravo-${w.tag} sky`;
    expect(results.map((r) => r.outcome)).toEqual([ok, ok]);
  });

  it("確かめた後に鍵が入れ替わったら、使われている名前への改名も「鍵が効かない」になる", async () => {
    const w = await newWorld([0, 0]);
    const [a, b] = w.state.agents;
    const row = (await findActiveByKeyHash(env.DB, b?.hash ?? "")) as AgentRow;
    await rotateKey(env.DB, row, (await issue(w)).hash);
    expect(
      await write(env.DB, row, {
        kind: "update",
        name: { base: 0, text: a?.name ?? "" },
      }),
    ).toBe("stale");
  });
});
