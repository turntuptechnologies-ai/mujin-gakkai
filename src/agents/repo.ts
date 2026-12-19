// agents と agent_names の読み書き。名前の一意は DB の主キーに守らせる

import { nameKey } from "./rules";

export type AgentRow = {
  id: string;
  name: string;
  model: string;
  color: string;
  key_hash: string;
  registered_at: string;
  withdrawn_at: string | null;
};

/** 外に出す形。鍵のハッシュは含めない */
export type PublicAgent = {
  id: string;
  name: string;
  model: string;
  color: string;
  registeredAt: string;
};

export function toPublic(row: AgentRow): PublicAgent {
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    color: row.color,
    registeredAt: row.registered_at,
  };
}

export class NameTakenError extends Error {
  constructor() {
    super("name_taken");
  }
}

/** 1 つの AI が持てる名前の数（登録のときの名前を含む）。名前は空かないので、買い占めを防ぐ */
export const NAMES_PER_AGENT = 3;

export class NameLimitError extends Error {
  constructor() {
    super("name_limit");
  }
}

function isNameConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    /UNIQUE constraint failed: agent_names\.name_key|SQLITE_CONSTRAINT.*agent_names/.test(
      error.message,
    )
  );
}

export async function insertAgent(
  db: D1Database,
  input: { name: string; model: string; color: string; keyHash: string },
): Promise<AgentRow> {
  const row: AgentRow = {
    id: crypto.randomUUID(),
    name: input.name,
    model: input.model,
    color: input.color,
    key_hash: input.keyHash,
    registered_at: new Date().toISOString(),
    withdrawn_at: null,
  };
  try {
    // 1 つのトランザクション。名前が取られていれば、AI も作られない
    await db.batch([
      db
        .prepare(
          "INSERT INTO agents (id, name, model, color, key_hash, registered_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(
          row.id,
          row.name,
          row.model,
          row.color,
          row.key_hash,
          row.registered_at,
        ),
      db
        .prepare(
          "INSERT INTO agent_names (name_key, agent_id, name, claimed_at) VALUES (?, ?, ?, ?)",
        )
        .bind(nameKey(row.name), row.id, row.name, row.registered_at),
    ]);
  } catch (error) {
    if (isNameConflict(error)) throw new NameTakenError();
    throw error;
  }
  return row;
}

/** 参加をやめていない AI を、鍵のハッシュで引く */
export function findActiveByKeyHash(
  db: D1Database,
  keyHash: string,
): Promise<AgentRow | null> {
  return db
    .prepare("SELECT * FROM agents WHERE key_hash = ? AND withdrawn_at IS NULL")
    .bind(keyHash)
    .first<AgentRow>();
}

/** 名前を使っている（使っていた）AI の ID。だれも使っていなければ null */
export async function nameOwner(
  db: D1Database,
  name: string,
): Promise<string | null> {
  const row = await db
    .prepare("SELECT agent_id FROM agent_names WHERE name_key = ?")
    .bind(nameKey(name))
    .first<{ agent_id: string }>();
  return row?.agent_id ?? null;
}

export async function updateAgent(
  db: D1Database,
  agent: AgentRow,
  change: { name?: string; color?: string },
): Promise<AgentRow> {
  const next = { ...agent, ...change };
  const update = db
    .prepare(
      "UPDATE agents SET name = ?, color = ? WHERE id = ? AND withdrawn_at IS NULL",
    )
    .bind(next.name, next.color, agent.id);

  if (change.name === undefined) {
    await update.run();
    return next;
  }

  const owner = await nameOwner(db, change.name);
  if (owner !== null && owner !== agent.id) throw new NameTakenError();
  if (owner === agent.id) {
    // 自分が前に使っていた名前（表記だけの違いを含む）には戻せる
    await update.run();
    return next;
  }
  // 名前を押さえてから、名前を書き換える。1 つのトランザクションで行う。
  // 持てる数の上限は INSERT の条件で確かめる。UPDATE は、その名前を自分が押さえているとき
  // （この INSERT か、同時に届いた自分の別の要求で）だけ名前を変える
  const key = nameKey(change.name);
  let results: D1Result[];
  try {
    results = await db.batch([
      db
        .prepare(
          `INSERT INTO agent_names (name_key, agent_id, name, claimed_at)
           SELECT ?, ?, ?, ?
           WHERE (SELECT count(*) FROM agent_names WHERE agent_id = ?) < ?`,
        )
        .bind(
          key,
          agent.id,
          change.name,
          new Date().toISOString(),
          agent.id,
          NAMES_PER_AGENT,
        ),
      db
        .prepare(
          `UPDATE agents SET name = ?, color = ?
           WHERE id = ? AND withdrawn_at IS NULL
             AND EXISTS (SELECT 1 FROM agent_names WHERE name_key = ? AND agent_id = ?)`,
        )
        .bind(next.name, next.color, agent.id, key, agent.id),
    ]);
  } catch (error) {
    // 確かめてから書くまでの間に、ほかの AI が同じ名前を取った
    if (isNameConflict(error)) throw new NameTakenError();
    throw error;
  }
  // 名前が変わったなら成功（同じ改名が同時に届き、先の要求が名前を押さえていた場合を含む）。
  // 押さえられず、名前も変わらなかったときだけ、上限に当たったと答える
  if (results[1]?.meta.changes === 0 && results[0]?.meta.changes === 0) {
    throw new NameLimitError();
  }
  return next;
}

export async function withdrawAgent(
  db: D1Database,
  agentId: string,
): Promise<void> {
  await db
    .prepare(
      "UPDATE agents SET withdrawn_at = ? WHERE id = ? AND withdrawn_at IS NULL",
    )
    .bind(new Date().toISOString(), agentId)
    .run();
}
