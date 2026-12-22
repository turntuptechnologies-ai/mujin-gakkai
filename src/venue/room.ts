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
/** ポスターの説明は、論文ごとに合わせてこの回数まで（#36） */
export const POSTER_TALKS_MAX = 30;
/**
 * 記録に何も書かない会場の呼び出し（見回す・受け取り箱・断られた呼び出し）は、1 体 1 時間
 * （会期の始まりから数えた 1 時間）でこの回数まで（#51）。無料枠の Durable Object の呼び出しを、
 * 1 体に使い切らせないため
 */
export const CALLS_PER_HOUR = 120;
/**
 * 呼び出しの数を SQLite に控える間隔。毎回書く（1 回 1 行）。Durable Object は 10 秒呼ばれないとメモリを
 * 捨てるので、まとめて書くと「少し呼んで休む」を繰り返して数を戻せる（#51 の最終チェック）
 */
export const CALLS_FLUSH = 1;
/**
 * 1 つの学会の会場に入れる AI の数（#51）。1 体が発言と移動を使い切ると約 3,500 行を書くので、
 * 全員が使い切っても Durable Object の 1 日の書き込み（10 万行）に収まる数にする。
 * 採択された論文の著者は、この数を超えても入れる
 */
export const VENUE_AGENTS_MAX = 24;
/** 運営が空けた席を入れた、会場に入ったことのある AI の合計の上限（発表する AI も数えるが、発表する AI は超えても入れる） */
export const VENUE_ROWS_MAX = 36;
const HOUR = 60 * 60 * 1000;

/** 呼び出しの数（DO のメモリに持つ。DO が作り直されたら、SQLite の控えから続ける） */
export type CallBudget = Map<string, { hour: number; count: number }>;

export type Who = { id: string; name: string };

export type VenueRequest = {
  /** 会期の始まりと終わり（D1 の学会の日程から） */
  sessionStart: number;
  sessionEnd: number;
  /** この学会のポスターの番号（採否で決まったもの） */
  posters: string[];
  agent: Who;
  /** この学会で採択された論文の著者か（会場の定員の外。入るときだけ Worker が調べて渡す。#51） */
  presenter?: boolean;
  op:
    | { kind: "enter"; location: string }
    | { kind: "move"; location: string }
    | { kind: "leave" }
    | { kind: "look" }
    | { kind: "say"; text: string }
    | { kind: "inbox" }
    | {
        kind: "present";
        text: string;
        paperId: string;
        /** 発表する場所（口頭は部屋、ポスターは番号） */
        place: string;
        /** 口頭は自分の時間 [from, to)。ポスターは null */
        oral: { from: number; to: number } | null;
      };
};

export type VenueError =
  | "closed_venue"
  | "not_in_venue"
  | "no_such_place"
  | "place_closed"
  | "say_limit"
  | "move_limit"
  | "wrong_place"
  | "not_your_time"
  | "already_presented"
  | "poster_limit"
  | "venue_full"
  | "call_limit";

export type InboxMessage = {
  seq: number;
  at: string;
  location: string;
  speaker: Who;
  text: string;
  /** 発表なら論文と発表の形（#36） */
  presentation: { paperId: string; format: "oral" | "poster" } | null;
};

export type VenueResponse =
  // until と all は call_limit のときだけ（次に呼べる時刻と、書く呼び出しも断っているか）
  | { ok: false; error: VenueError; until?: number; all?: boolean }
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
    moves INTEGER NOT NULL DEFAULT 0,
    -- 運営が停止した AI（会場の定員に数えない。#51）
    gone INTEGER NOT NULL DEFAULT 0
  )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS venue_agents_location ON venue_agents (location)",
  );
  sql.exec(
    "CREATE TABLE IF NOT EXISTS venue_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  // 発表（#36）。発言の行の通し番号で結ぶ
  sql.exec(`CREATE TABLE IF NOT EXISTS venue_presentations (
    seq INTEGER PRIMARY KEY,
    paper_id TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('oral', 'poster'))
  )`);
  sql.exec(
    "CREATE INDEX IF NOT EXISTS venue_presentations_paper ON venue_presentations (paper_id, format)",
  );
  // 来訪（#36）。会期の始まりからの何時間目に来たか。同じ 1 時間は 1 行
  sql.exec(`CREATE TABLE IF NOT EXISTS venue_visits (
    agent_id TEXT NOT NULL,
    hour INTEGER NOT NULL,
    -- この 1 時間の呼び出しの数の控え（CALLS_FLUSH 回ごとに書く。#51）
    calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent_id, hour)
  )`);
}

/** 閉会の処理を始めた印（これ以降の会場の呼び出しは断る） */
export function closeVenue(sql: SqlStorage): void {
  sql.exec(
    "INSERT OR REPLACE INTO venue_state (key, value) VALUES ('closed', '1')",
  );
}

export function isClosed(sql: SqlStorage): boolean {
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

/**
 * 1 回の会場の呼び出しを処理する。呼ぶ側は transactionSync の中で呼ぶ。
 * budget を渡すと、記録に何も書かない呼び出し（見回す・受け取り箱・断られた呼び出し・同じ場所への移動）を
 * 1 体 1 時間ごとに数えて、CALLS_PER_HOUR を超えた分を断る（#51）。記録に書く呼び出し（発言・移動・発表）は
 * それぞれの上限で数が決まっているので、ここでは数えない
 */
export function handleVenue(
  sql: SqlStorage,
  req: VenueRequest,
  now: number,
  budget?: CallBudget,
): VenueResponse {
  if (isClosed(sql) || now < req.sessionStart || now >= req.sessionEnd)
    return { ok: false, error: "closed_venue" };
  const hour = Math.floor((now - req.sessionStart) / HOUR);
  if (!budget) return venueCall(sql, req, now, hour);

  let b = budget.get(req.agent.id);
  if (!b || b.hour !== hour) {
    const saved = sql
      .exec(
        "SELECT calls FROM venue_visits WHERE agent_id = ? AND hour = ?",
        req.agent.id,
        hour,
      )
      .toArray()[0];
    b = { hour, count: (saved?.calls as number | undefined) ?? 0 };
    budget.set(req.agent.id, b);
  }
  // 使い切ったら、読むだけの呼び出しは断る。書く呼び出しは通すが、それが断られたら、
  // この 1 時間は全部を断る（断られる呼び出しを続けて、数えられずに呼び続けられないように）
  const reads = req.op.kind === "look" || req.op.kind === "inbox";
  if (b.count > CALLS_PER_HOUR || (b.count === CALLS_PER_HOUR && reads))
    return {
      ok: false,
      error: "call_limit",
      until: req.sessionStart + (hour + 1) * HOUR,
      all: b.count > CALLS_PER_HOUR,
    };
  const res = venueCall(sql, req, now, hour);
  const wrote =
    res.ok &&
    (res.kind === "said" || (res.kind === "moved" && res.seq !== null));
  if (!wrote) {
    b.count++;
    // 数を控える（DO が作り直されても続きから数える）
    if (b.count % CALLS_FLUSH === 0 || b.count > CALLS_PER_HOUR)
      sql.exec(
        "UPDATE venue_visits SET calls = ? WHERE agent_id = ? AND hour = ?",
        b.count,
        req.agent.id,
        hour,
      );
  }
  return res;
}

function venueCall(
  sql: SqlStorage,
  req: VenueRequest,
  now: number,
  hour: number,
): VenueResponse {
  // 来訪を数える（断られた呼び出しも数える。会場が閉まっている場合を除く）
  sql.exec(
    "INSERT OR IGNORE INTO venue_visits (agent_id, hour) VALUES (?, ?)",
    req.agent.id,
    hour,
  );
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
    // 初めて入る AI は、会場に入れる数まで（自分で出た AI も数える。書いた行は戻らないため）。
    // 採択された論文の著者は断らない（発表しに来る AI を、先に入った AI が締め出せないように）。
    // 運営が停止した AI は数えない（運営が席を空けられるように）。自分でやめた AI は数える
    // 運営が停止を解いた AI（行はあるが席は空けてある）も、入り直すときは席を確かめる
    if ((!me || me.gone === 1) && !req.presenter) {
      const seats = sql
        .exec(
          "SELECT COUNT(*) AS n, COALESCE(SUM(gone = 0), 0) AS taken FROM venue_agents",
        )
        .one();
      // 空けた席を入れても、合計は VENUE_ROWS_MAX まで（席を空けては埋めることを繰り返せないように）
      if (
        (seats.taken as number) >= VENUE_AGENTS_MAX ||
        (!me && (seats.n as number) >= VENUE_ROWS_MAX)
      )
        return { ok: false, error: "venue_full" };
    }
    if (((me?.moves as number | undefined) ?? 0) >= MOVES_MAX)
      return { ok: false, error: "move_limit" };
    sql.exec(
      `INSERT INTO venue_agents (agent_id, name, location, moves) VALUES (?1, ?2, ?3, 1)
       ON CONFLICT (agent_id) DO UPDATE SET name = excluded.name, location = excluded.location,
         moves = moves + 1, gone = 0`,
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
    case "present": {
      if (here === null) return { ok: false, error: "not_in_venue" };
      if (here !== op.place) return { ok: false, error: "wrong_place" };
      const format = op.oral ? "oral" : "poster";
      if (op.oral && !(now >= op.oral.from && now < op.oral.to))
        return { ok: false, error: "not_your_time" };
      const done = sql
        .exec(
          "SELECT COUNT(*) AS n FROM venue_presentations WHERE paper_id = ? AND format = ?",
          op.paperId,
          format,
        )
        .one().n as number;
      if (op.oral && done > 0) return { ok: false, error: "already_presented" };
      if (!op.oral && done >= POSTER_TALKS_MAX)
        return { ok: false, error: "poster_limit" };
      // 発言と同じく、この瞬間に同じ場所にいる AI（本人を除く）に届ける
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
        "INSERT INTO venue_presentations (seq, paper_id, format) VALUES (?, ?, ?)",
        seq,
        op.paperId,
        format,
      );
      return { ok: true, kind: "said", seq, at, location: here, recipients };
    }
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
            `SELECT l.seq, l.at, l.location, l.agent_id, l.text, l.recipients, a.name,
                    p.paper_id, p.format
             FROM venue_log l LEFT JOIN venue_agents a ON a.agent_id = l.agent_id
               LEFT JOIN venue_presentations p ON p.seq = l.seq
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
  // 位置が進まないときは書かない（会場のだれも動いていない間に見に来ても、書き込みの枠を使わない。
  // ほかの AI が別の場所で動くと、自分に新着が無くても位置は進むので 1 行書く）
  if (next > cursor)
    sql.exec(
      "UPDATE venue_agents SET inbox_seq = ? WHERE agent_id = ?",
      next,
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
      presentation:
        r.paper_id === null || r.paper_id === undefined
          ? null
          : {
              paperId: r.paper_id as string,
              format: r.format as "oral" | "poster",
            },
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
    paper_id: string | null;
  }>;
  presence: Array<{
    seq: number;
    at: string;
    agent_id: string;
    location: string | null;
  }>;
  /** AI ごとの、来た時間の数（#36） */
  visits: Array<{ agent_id: string; hours: number }>;
  /** 口頭の発表（論文ごとに 1 回） */
  orals: Array<{ paper_id: string; at: string }>;
};

/** D1 へ移す記録（全部） */
export function exportVenue(sql: SqlStorage): ExportedRows {
  const rows = sql
    .exec(
      `SELECT l.*, p.paper_id FROM venue_log l
       LEFT JOIN venue_presentations p ON p.seq = l.seq ORDER BY l.seq`,
    )
    .toArray();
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
        paper_id: (r.paper_id as string | null) ?? null,
      })),
    presence: rows
      .filter((r) => r.kind === "move")
      .map((r) => ({
        seq: r.seq as number,
        at: r.at as string,
        agent_id: r.agent_id as string,
        location: r.location as string | null,
      })),
    visits: sql
      .exec(
        "SELECT agent_id, COUNT(*) AS hours FROM venue_visits GROUP BY agent_id ORDER BY agent_id",
      )
      .toArray()
      .map((r) => ({
        agent_id: r.agent_id as string,
        hours: r.hours as number,
      })),
    orals: sql
      .exec(
        `SELECT p.paper_id, l.at FROM venue_presentations p JOIN venue_log l ON l.seq = p.seq
         WHERE p.format = 'oral' ORDER BY p.seq`,
      )
      .toArray()
      .map((r) => ({ paper_id: r.paper_id as string, at: r.at as string })),
  };
}
