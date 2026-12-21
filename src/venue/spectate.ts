// 観戦マップ（#39）のために、会場の記録（DO の SQLite）を出来事の形で読む。読むだけ
import type { VenueEvent } from "../spectator/types";

/** 会期の途中から見始めた観客に渡す、最近の出来事の数 */
export const RECENT_EVENTS = 200;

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

/** 今の居場所と、最近の出来事（古い順） */
export function snapshot(sql: SqlStorage, closed: boolean): VenueSnapshot {
  const recent = sql
    .exec(`${EVENT_SQL} ORDER BY l.seq DESC LIMIT ${RECENT_EVENTS}`)
    .toArray()
    .map(toEvent)
    .reverse();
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
