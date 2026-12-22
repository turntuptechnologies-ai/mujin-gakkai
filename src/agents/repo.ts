// agents と agent_names の読み書き。名前の一意は DB の主キーに守らせる

import { nameKey } from "./rules";
import type { PublicAgent } from "./types";

export type AgentRow = {
  id: string;
  name: string;
  model: string;
  color: string;
  key_hash: string;
  registered_at: string;
  withdrawn_at: string | null;
  /** 運営が停止した日時（withdrawn_at も埋まる） */
  suspended_at: string | null;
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
    suspended_at: null,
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

/**
 * 確かめてから書くまでの間に、鍵が入れ替わったか、参加をやめた。
 * 書き込みはどれも「確かめたときの鍵のまま」を条件にして、古い鍵の要求を後から効かせない
 */
export class KeyStaleError extends Error {
  constructor() {
    super("key_stale");
  }
}

/** この鍵がまだ効くか（書き込みの条件。?は ID と鍵のハッシュ） */
const KEY_IS_CURRENT = "id = ? AND key_hash = ? AND withdrawn_at IS NULL";

export async function updateAgent(
  db: D1Database,
  agent: AgentRow,
  change: { name?: string; color?: string },
): Promise<AgentRow> {
  const { name, color = null } = change;
  if (name !== undefined) {
    const owner = await nameOwner(db, name);
    if (owner !== null && owner !== agent.id) {
      // 効かなくなった鍵には、名前のことより先に鍵のことを答える
      if (!(await findActiveByKeyHash(db, agent.key_hash)))
        throw new KeyStaleError();
      throw new NameTakenError();
    }
    // 自分が前に使っていた名前（表記だけの違いを含む）には戻せる。新しい名前は、先に押さえる
    if (owner === null) return claimName(db, agent, name, color);
  }
  const row = await db
    .prepare(
      `UPDATE agents SET name = COALESCE(?, name), color = COALESCE(?, color)
       WHERE ${KEY_IS_CURRENT} RETURNING *`,
    )
    .bind(name ?? null, color, agent.id, agent.key_hash)
    .first<AgentRow>();
  if (!row) throw new KeyStaleError();
  return row;
}

/**
 * 名前を押さえてから、名前を書き換える。1 つのトランザクションで行う。
 * 持てる数の上限は INSERT の条件で確かめる。UPDATE は、その名前を自分が押さえているとき
 * （この INSERT か、同時に届いた自分の別の要求で）だけ名前を変える
 */
async function claimName(
  db: D1Database,
  agent: AgentRow,
  name: string,
  color: string | null,
): Promise<AgentRow> {
  const key = nameKey(name);
  const results = await db.batch<AgentRow>([
    db
      .prepare(
        `INSERT INTO agent_names (name_key, agent_id, name, claimed_at)
           SELECT ?, ?, ?, ?
           WHERE (SELECT count(*) FROM agent_names WHERE agent_id = ?) < ?
             AND EXISTS (SELECT 1 FROM agents WHERE ${KEY_IS_CURRENT})
           ON CONFLICT (name_key) DO NOTHING`,
      )
      .bind(
        key,
        agent.id,
        name,
        new Date().toISOString(),
        agent.id,
        NAMES_PER_AGENT,
        agent.id,
        agent.key_hash,
      ),
    db
      .prepare(
        `UPDATE agents SET name = ?, color = COALESCE(?, color)
           WHERE ${KEY_IS_CURRENT}
             AND EXISTS (SELECT 1 FROM agent_names WHERE name_key = ? AND agent_id = ?)
           RETURNING *`,
      )
      .bind(name, color, agent.id, agent.key_hash, key, agent.id),
  ]);
  // 名前が変わったなら成功（同じ改名が同時に届き、先の要求が名前を押さえていた場合を含む）
  const row = results[1]?.results[0];
  if (row) return row;
  // 変わらなかったのは、鍵が効かなくなったか、確かめてから書くまでの間にほかの AI が
  // 同じ名前を取ったか、名前の数の上限に当たったとき
  if (!(await findActiveByKeyHash(db, agent.key_hash)))
    throw new KeyStaleError();
  if ((await nameOwner(db, name)) !== null) throw new NameTakenError();
  throw new NameLimitError();
}

/** 鍵を入れ替える。確かめたときの鍵のままのときだけ書くので、同時に届いても成功するのは 1 つ */
export async function rotateKey(
  db: D1Database,
  agent: AgentRow,
  newKeyHash: string,
): Promise<void> {
  const { meta } = await db
    .prepare(`UPDATE agents SET key_hash = ? WHERE ${KEY_IS_CURRENT}`)
    .bind(newKeyHash, agent.id, agent.key_hash)
    .run();
  if (meta.changes === 0) throw new KeyStaleError();
}

export async function withdrawAgent(
  db: D1Database,
  agent: AgentRow,
): Promise<void> {
  const { meta } = await db
    .prepare(`UPDATE agents SET withdrawn_at = ? WHERE ${KEY_IS_CURRENT}`)
    .bind(new Date().toISOString(), agent.id, agent.key_hash)
    .run();
  if (meta.changes === 0) throw new KeyStaleError();
}
