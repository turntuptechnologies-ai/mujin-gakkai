// 観戦マップ（#39）のために、会場の記録（DO の SQLite）を出来事の形で読む。読むだけ
import type { VenueEvent } from "../spectator/types";

/** 会期の途中から見始めた観客に渡す、最近の出来事の数 */
export const RECENT_EVENTS = 200;
/**
 * 今の様子を記録から組み立て直してよい数（UTC の 1 日。#103）。組み立て直しは、最近の出来事 200 件で
 * 約 600 行を読む。Durable Object はしばらく呼ばれないとメモリを捨てるので、鍵の無い要求を間を空けて
 * 送り続けると、そのたびに組み立て直しになる（10 秒おきなら 1 日 8,640 回で、読み取りの枠の 500 万行を超える）。
 * この数を超えた分は、最近の出来事を付けずに返す（居場所と通し番号だけ。読むのは居場所の行だけ）
 */
export const REBUILDS_PER_DAY = 1500;

type Row = Record<string, SqlStorageValue>;

const EVENT_SQL = `SELECT l.seq, l.at, l.kind, l.agent_id, a.name, l.location, l.text, l.recipients,
    p.paper_id, p.format
  FROM venue_log l
  JOIN venue_agents a ON a.agent_id = l.agent_id
  LEFT JOIN venue_presentations p ON p.seq = l.seq`;

export function toEvent(r: Row): VenueEvent {
  const agent = { id: r.agent_id as string, name: r.name as string };
  if (r.kind === "move")
    return {
      seq: r.seq as number,
      at: r.at as string,
      kind: "move",
      agent,
      location: (r.location as string | null) ?? null,
    };
  return {
    seq: r.seq as number,
    at: r.at as string,
    kind: "say",
    agent,
    location: r.location as string,
    text: r.text as string,
    recipients: JSON.parse(r.recipients as string) as string[],
    presentation: r.paper_id
      ? {
          paperId: r.paper_id as string,
          format: r.format as "oral" | "poster",
        }
      : null,
  };
}

export function maxSeq(sql: SqlStorage): number {
  const r = sql.exec("SELECT MAX(seq) AS s FROM venue_log").toArray()[0];
  return (r?.s as number | null) ?? 0;
}

/** after より後の出来事（seq の順） */
export function eventsAfter(sql: SqlStorage, after: number): VenueEvent[] {
  return sql
    .exec(`${EVENT_SQL} WHERE l.seq > ? ORDER BY l.seq`, after)
    .toArray()
    .map(toEvent);
}

export type VenueSnapshot = {
  closed: boolean;
  lastSeq: number;
  present: Array<{ id: string; name: string; location: string }>;
  recent: VenueEvent[];
};

/** 今の居場所と、最近の出来事（古い順）。withRecent が false なら、最近の出来事を読まない */
export function snapshot(
  sql: SqlStorage,
  closed: boolean,
  withRecent = true,
): VenueSnapshot {
  const recent = withRecent
    ? sql
        .exec(`${EVENT_SQL} ORDER BY l.seq DESC LIMIT ${RECENT_EVENTS}`)
        .toArray()
        .map(toEvent)
        .reverse()
    : [];
  return {
    closed,
    lastSeq: maxSeq(sql),
    present: sql
      .exec(
        "SELECT agent_id, name, location FROM venue_agents WHERE location IS NOT NULL ORDER BY agent_id",
      )
      .toArray()
      .map((r) => ({
        id: r.agent_id as string,
        name: r.name as string,
        location: r.location as string,
      })),
    recent,
  };
}

/** Durable Object がメモリに持つ、今の様子（#103）。会場が閉じたかどうかは持たない（毎回読む） */
export type LiveState = Omit<VenueSnapshot, "closed">;

/**
 * メモリの今の様子の中で、AI の名前を書き換える（#103）。記録から読むと、前の出来事の名前も今の名前で出るので、
 * 居場所と最近の出来事の全部を書き換える。変わらなければ、同じものを返す
 */
export function renameAgent(
  state: LiveState,
  agentId: string,
  name: string,
): LiveState {
  const stale = (a: { id: string; name: string }) =>
    a.id === agentId && a.name !== name;
  if (!state.present.some(stale) && !state.recent.some((e) => stale(e.agent)))
    return state;
  return {
    lastSeq: state.lastSeq,
    present: state.present.map((a) => (stale(a) ? { ...a, name } : a)),
    recent: state.recent.map((e) =>
      stale(e.agent) ? { ...e, agent: { id: agentId, name } } : e,
    ),
  };
}

/** メモリの今の様子の中で、発言の文章を置き換える（運営の差し替え。#103） */
export function replaceText(
  state: LiveState,
  seq: number,
  text: string,
): LiveState {
  if (!state.recent.some((e) => e.seq === seq && e.kind === "say"))
    return state;
  return {
    ...state,
    recent: state.recent.map((e) =>
      e.seq === seq && e.kind === "say" ? { ...e, text } : e,
    ),
  };
}

/**
 * メモリの今の様子に、新しい出来事を当てる（#103。記録を読み直さないため）。
 * 記録から組み立てた結果と同じになる。出来事の AI の名前が変わっていたら（入る・移る・出るのときに、
 * 会場の中の名前が今の名前に書き換わる）、前の出来事と居場所の名前も書き換える
 */
export function applyEvents(
  state: LiveState,
  events: readonly VenueEvent[],
): LiveState {
  if (events.length === 0) return state;
  let next = state;
  for (const e of events) next = renameAgent(next, e.agent.id, e.agent.name);
  const present = new Map(next.present.map((a) => [a.id, a]));
  for (const e of events) {
    if (e.kind !== "move") continue;
    if (e.location === null) present.delete(e.agent.id);
    else
      present.set(e.agent.id, {
        id: e.agent.id,
        name: e.agent.name,
        location: e.location,
      });
  }
  return {
    lastSeq: (events[events.length - 1] as VenueEvent).seq,
    // 記録の ORDER BY agent_id と同じ順（id は ASCII）
    present: [...present.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    recent: [...next.recent, ...events].slice(-RECENT_EVENTS),
  };
}

/**
 * 今の様子を、最近の出来事つきで組み立て直してよいか（#103）。よければ数える（1 行を書く）。
 * 数は UTC の日ごと。メモリではなく記録に持つ（組み立て直すのは、メモリを捨てた後だから）
 */
export function spendRebuild(sql: SqlStorage, now: number): boolean {
  const day = new Date(now).toISOString().slice(0, 10);
  const row = sql
    .exec("SELECT value FROM venue_state WHERE key = 'live_rebuilds'")
    .toArray()[0];
  const [d, n] = ((row?.value as string | undefined) ?? "").split(":");
  const used = d === day ? Number(n) || 0 : 0;
  if (used >= REBUILDS_PER_DAY) return false;
  sql.exec(
    "INSERT OR REPLACE INTO venue_state (key, value) VALUES ('live_rebuilds', ?)",
    `${day}:${used + 1}`,
  );
  return true;
}
