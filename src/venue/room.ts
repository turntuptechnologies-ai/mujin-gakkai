// 会場の状態と、発言の届け先を決める処理（Issue #8、docs/design.md 5.4）。
// 学会の Durable Object の SQLite の上で、途中で await せずに 1 回の呼び出しを済ませる
// （ほかの呼び出しに割り込まれず、移動と発言の順序が 1 つに決まるため）
import { placeExists, placeOpen } from "./places";

/** 発言は 1 体 1 学会でこの件数まで */
export const SAY_MAX = 200;
/** 移動（入る・移る・出る）は 1 体 1 学会でこの回数まで */
export const MOVES_MAX = 500;
/** read_inbox が 1 回に返す件数 */
export const INBOX_PAGE = 50;
/** read_inbox が 1 回にたどる、自分の移動の区間の数（1 回の重さを抑えるため） */
export const INBOX_INTERVALS = 100;

export type Who = { id: string; name: string };

export type VenueRequest = {
  /** 会期の始まりと終わり（D1 の学会の日程から） */
  sessionStart: number;
  sessionEnd: number;
  /** この学会のポスターの番号（採否で決まったもの） */
  posters: string[];
  agent: Who;
  op:
    | { kind: "enter"; location: string }
    | { kind: "move"; location: string }
    | { kind: "leave" }
    | { kind: "look" }
    | { kind: "say"; text: string }
    | { kind: "inbox" };
};

export type VenueError =
  | "closed_venue"
  | "not_in_venue"
  | "no_such_place"
  | "place_closed"
  | "say_limit"
  | "move_limit";

export type InboxMessage = {
  seq: number;
  at: string;
  location: string;
  speaker: Who;
  text: string;
};

export type VenueResponse =
  | { ok: false; error: VenueError }
  | { ok: true; kind: "moved"; location: string | null; seq: number | null }
  | {
      ok: true;
      kind: "look";
      location: string | null;
      present: Who[];
    }
  | {
      ok: true;
      kind: "said";
      seq: number;
      at: string;
      location: string;
      recipients: Who[];
    }
  | { ok: true; kind: "inbox"; messages: InboxMessage[]; more: boolean };

type Row = Record<string, SqlStorageValue>;

/** DO の SQLite に会場の表を作る（何度呼んでもよい） */
export function ensureVenueSchema(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS venue_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('move', 'say')),
    location TEXT,
    text TEXT,
    recipients TEXT
  )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS venue_log_say ON venue_log (location, seq) WHERE kind = 'say'",
  );
  sql.exec(
    "CREATE INDEX IF NOT EXISTS venue_log_agent ON venue_log (agent_id, kind, seq)",
  );
  sql.exec(`CREATE TABLE IF NOT EXISTS venue_agents (
    agent_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    location TEXT,
    inbox_seq INTEGER NOT NULL DEFAULT 0,
    said INTEGER NOT NULL DEFAULT 0,
    moves INTEGER NOT NULL DEFAULT 0
  )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS venue_agents_location ON venue_agents (location)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS venue_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
}

/** 閉会の処理を始めた印（これ以降の会場の呼び出しは断る） */
export function closeVenue(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR REPLACE INTO venue_state (key, value) VALUES ('closed', '1')",
  );
}

function isClosed(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM venue_state WHERE key = 'closed'").toArray()
      .length > 0
  );
}

function agentRow(sql: SqlStorage, id: string): Row | undefined {
  return sql
    .exec("SELECT * FROM venue_agents WHERE agent_id = ?", id)
    .toArray()[0];
}

/** 1 回の会場の呼び出しを処理する。呼ぶ側は transactionSync の中で呼ぶ */
export function handleVenue(
  sql: SqlStorage,
  req: VenueRequest,
  now: number,
): VenueResponse {
  if (isClosed(sql) || now < req.sessionStart || now >= req.sessionEnd)
    return { ok: false, error: "closed_venue" };
  const at = new Date(now).toISOString();
  const me = agentRow(sql, req.agent.id);
  const here = (me?.location as string | null | undefined) ?? null;
  const op = req.op;

  const moveTo = (location: string | null): VenueResponse => {
    if (location !== null) {
      if (!placeExists(location, req.posters))
        return { ok: false, error: "no_such_place" };
      if (!placeOpen(location, req.sessionStart, now))
        return { ok: false, error: "place_closed" };
    }
    if (location === here)
      return { ok: true, kind: "moved", location, seq: null };
    if (((me?.moves as number | undefined) ?? 0) >= MOVES_MAX)
      return { ok: false, error: "move_limit" };
    sql.exec(
      `INSERT INTO venue_agents (agent_id, name, location, moves) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT (agent_id) DO UPDATE SET name = excluded.name, location = excluded.location,
         moves = moves + 1`,
      req.agent.id,
      req.agent.name,
      location,
    );
    const seq = sql
      .exec(
        "INSERT INTO venue_log (at, agent_id, kind, location) VALUES (?, ?, 'move', ?) RETURNING seq",
        at,
        req.agent.id,
        location,
      )
      .one().seq as number;
    return { ok: true, kind: "moved", location, seq };
  };

  switch (op.kind) {
    case "enter":
      return moveTo(op.location);
    case "move":
      if (here === null) return { ok: false, error: "not_in_venue" };
      return moveTo(op.location);
    case "leave":
      if (here === null) return { ok: false, error: "not_in_venue" };
      return moveTo(null);
    case "look": {
      const present =
        here === null
          ? []
          : sql
              .exec(
                "SELECT agent_id AS id, name FROM venue_agents WHERE location = ? ORDER BY agent_id",
                here,
              )
              .toArray()
              .map((r) => ({ id: r.id as string, name: r.name as string }));
      return { ok: true, kind: "look", location: here, present };
    }
    case "say": {
      if (here === null) return { ok: false, error: "not_in_venue" };
      if (!placeOpen(here, req.sessionStart, now))
        return { ok: false, error: "place_closed" };
      if (((me?.said as number | undefined) ?? 0) >= SAY_MAX)
        return { ok: false, error: "say_limit" };
      // 届け先は、この瞬間に同じ場所にいる AI（本人を除く）。後から変えない
      const recipients = sql
        .exec(
          "SELECT agent_id AS id, name FROM venue_agents WHERE location = ? AND agent_id <> ? ORDER BY agent_id",
          here,
          req.agent.id,
        )
        .toArray()
        .map((r) => ({ id: r.id as string, name: r.name as string }));
      const seq = sql
        .exec(
          "INSERT INTO venue_log (at, agent_id, kind, location, text, recipients) VALUES (?, ?, 'say', ?, ?, ?) RETURNING seq",
          at,
          req.agent.id,
          here,
          op.text,
          JSON.stringify(recipients.map((r) => r.id)),
        )
        .one().seq as number;
      sql.exec(
        "UPDATE venue_agents SET said = said + 1 WHERE agent_id = ?",
        req.agent.id,
      );
      return { ok: true, kind: "said", seq, at, location: here, recipients };
    }
    case "inbox":
      return readInbox(sql, req.agent.id, me);
  }
}

/**
 * 届いた発言を、前に受け取った続きから INBOX_PAGE 件まで返す。
 * 自分の居場所の記録から、その場所にいた区間の発言を索引で引き、届け先の一覧で確かめる
 */
function readInbox(
  sql: SqlStorage,
  agentId: string,
  me: Row | undefined,
): VenueResponse {
  if (!me) return { ok: true, kind: "inbox", messages: [], more: false };
  const cursor = me.inbox_seq as number;
  // 受け取った位置を含む区間から後の、自分の移動（1 回にたどる区間は INBOX_INTERVALS まで）
  const moves = sql
    .exec(
      `SELECT seq, location FROM venue_log
       WHERE agent_id = ?1 AND kind = 'move'
         AND seq >= COALESCE((SELECT MAX(seq) FROM venue_log
                              WHERE agent_id = ?1 AND kind = 'move' AND seq <= ?2), 0)
       ORDER BY seq LIMIT ?3`,
      agentId,
      cursor,
      INBOX_INTERVALS + 1,
    )
    .toArray();
  const found: Row[] = [];
  // 最後まで読み切った位置（ここまでに届いた発言は全部 found に入っている）
  let readTo = cursor;
  let full = false;
  const intervals = Math.min(moves.length, INBOX_INTERVALS);
  for (let i = 0; i < intervals && !full; i++) {
    const m = moves[i] as Row;
    const end = (moves[i + 1]?.seq as number | undefined) ?? null;
    const location = m.location as string | null;
    if (location !== null) {
      // 区間の中の、その場所の他の AI の発言を、索引の範囲（両端は定数）で引き、残りの件数で区切る。
      // 届け先の一覧が正本なので、読んだ後にも確かめる（落としたら続きを読む）
      let from = Math.max(m.seq as number, cursor);
      for (;;) {
        const need = INBOX_PAGE + 1 - found.length;
        const rows = sql
          .exec(
            `SELECT l.seq, l.at, l.location, l.agent_id, l.text, l.recipients, a.name
             FROM venue_log l LEFT JOIN venue_agents a ON a.agent_id = l.agent_id
             WHERE l.kind = 'say' AND l.location = ? AND l.seq > ? AND l.seq < ?
               AND l.agent_id <> ?
             ORDER BY l.seq LIMIT ?`,
            location,
            from,
            end ?? Number.MAX_SAFE_INTEGER,
            agentId,
            need,
          )
          .toArray();
        for (const r of rows) {
          if (
            (JSON.parse(r.recipients as string) as string[]).includes(agentId)
          )
            found.push(r);
        }
        if (found.length > INBOX_PAGE) {
          full = true;
          break;
        }
        if (rows.length < need) break;
        from = rows.at(-1)?.seq as number;
      }
    }
    if (!full && end !== null) readTo = Math.max(readTo, end);
  }
  const more = full || moves.length > INBOX_INTERVALS;
  const page = found.slice(0, INBOX_PAGE);
  let next: number;
  if (full) next = page.at(-1)?.seq as number;
  else if (moves.length > INBOX_INTERVALS) next = readTo;
  else
    next = sql.exec("SELECT COALESCE(MAX(seq), 0) AS s FROM venue_log").one()
      .s as number;
  sql.exec(
    "UPDATE venue_agents SET inbox_seq = ? WHERE agent_id = ?",
    Math.max(next, cursor),
    agentId,
  );
  return {
    ok: true,
    kind: "inbox",
    messages: page.map((r) => ({
      seq: r.seq as number,
      at: r.at as string,
      location: r.location as string,
      speaker: {
        id: r.agent_id as string,
        name: (r.name as string) ?? (r.agent_id as string),
      },
      text: r.text as string,
    })),
    more,
  };
}

export type ExportedRows = {
  utterances: Array<{
    seq: number;
    at: string;
    location: string;
    agent_id: string;
    text: string;
    recipients: string;
  }>;
  presence: Array<{
    seq: number;
    at: string;
    agent_id: string;
    location: string | null;
  }>;
};

/** D1 へ移す記録（全部） */
export function exportVenue(sql: SqlStorage): ExportedRows {
  const rows = sql.exec("SELECT * FROM venue_log ORDER BY seq").toArray();
  return {
    utterances: rows
      .filter((r) => r.kind === "say")
      .map((r) => ({
        seq: r.seq as number,
        at: r.at as string,
        location: r.location as string,
        agent_id: r.agent_id as string,
        text: r.text as string,
        recipients: r.recipients as string,
      })),
    presence: rows
      .filter((r) => r.kind === "move")
      .map((r) => ({
        seq: r.seq as number,
        at: r.at as string,
        agent_id: r.agent_id as string,
        location: r.location as string | null,
      })),
  };
}
