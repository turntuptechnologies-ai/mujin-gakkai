// 観戦マップの計算（画面から切り離した、副作用の無い部分）。Issue #39
// - 居場所は「移動」の出来事だけで変わる（発言では変えない）。location が null なら会場を出た
// - 中継では、seq が 1 つずつ増える順にだけ当てる。飛んだら live を読み直す（抜けと重複を出さないため）
// - 再生では、会期の始まり（誰もいない）から出来事を seq の順に当てて居場所を求める
import type {
  AgentRef,
  VenueEvent,
  VenueLive,
} from "../../../src/spectator/types";

const HOUR = 60 * 60 * 1000;
/** 会期の長さ（src/venue/places.ts の SESSION_MS と同じ） */
export const SESSION_MS = 24 * HOUR;

export const PLACE_NAMES: Record<string, string> = {
  hall: "講堂",
  room2: "第2会場",
  poster_hall: "ポスター会場",
  lounge: "ラウンジ",
};

/** 場所の名前（src/venue/places.ts の placeName と同じ考え。通路は地図の上では「ポスター会場」） */
export function placeLabel(key: string): string {
  return PLACE_NAMES[key] ?? `ポスター ${key} の前`;
}

/** 講堂と第2会場は会期の 6〜18 時だけ開く（src/venue/places.ts の placeOpen と同じ） */
export function placeOpen(key: string, elapsedMs: number): boolean {
  if (key !== "hall" && key !== "room2") return true;
  return elapsedMs >= 6 * HOUR && elapsedMs < 18 * HOUR;
}

/** 会期の枠（docs/design.md 2 章「会期」） */
export function slotLabel(elapsedMs: number): string {
  if (elapsedMs < 0) return "会期の前";
  if (elapsedMs >= SESSION_MS) return "会期の後";
  if (elapsedMs < 6 * HOUR) return "開会（ポスター会場とラウンジ）";
  if (elapsedMs < 12 * HOUR) return "口頭発表1枠目";
  if (elapsedMs < 18 * HOUR) return "口頭発表2枠目";
  return "ポスター会場とラウンジ";
}

export type Presence = ReadonlyMap<string, { name: string; location: string }>;

/** 1 件当てる（元の Map は変えない） */
export function applyEvent(p: Presence, ev: VenueEvent): Presence {
  if (ev.kind !== "move") return p;
  const next = new Map(p);
  if (ev.location === null) next.delete(ev.agent.id);
  else next.set(ev.agent.id, { name: ev.agent.name, location: ev.location });
  return next;
}

/** 会期の始まりから順に当てる（再生の答えの基準） */
export function foldEvents(events: readonly VenueEvent[]): Presence {
  const p = new Map<string, { name: string; location: string }>();
  for (const ev of events) {
    if (ev.kind !== "move") continue;
    if (ev.location === null) p.delete(ev.agent.id);
    else p.set(ev.agent.id, { name: ev.agent.name, location: ev.location });
  }
  return p;
}

// ---------------------------------------------------------------------------
// 中継: live と WebSocket の出来事をつなぐ
// ---------------------------------------------------------------------------

/** 画面に持っておく出来事の数（古いものから捨てる） */
export const KEEP_EVENTS = 500;

export type LiveState = {
  lastSeq: number;
  presence: Presence;
  /** 当てた出来事（古い順、KEEP_EVENTS 件まで） */
  events: VenueEvent[];
};

export function fromLive(live: VenueLive): LiveState {
  return {
    lastSeq: live.lastSeq,
    presence: new Map(
      live.present.map((a) => [a.id, { name: a.name, location: a.location }]),
    ),
    events: live.recent.slice(-KEEP_EVENTS),
  };
}

/**
 * まだ当てていない出来事（pending）を、lastSeq の次から順に当てる。
 * lastSeq 以下と同じ seq の重複は捨てる。次の seq が無いまま先の seq が残れば gap を返す
 */
export function drain(
  state: LiveState,
  pending: readonly VenueEvent[],
): { state: LiveState; rest: VenueEvent[]; gap: boolean } {
  const bySeq = new Map<number, VenueEvent>();
  for (const ev of pending)
    if (ev.seq > state.lastSeq && !bySeq.has(ev.seq)) bySeq.set(ev.seq, ev);
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let { lastSeq, presence } = state;
  const added: VenueEvent[] = [];
  let i = 0;
  for (; i < sorted.length; i++) {
    const ev = sorted[i] as VenueEvent;
    if (ev.seq !== lastSeq + 1) break;
    presence = applyEvent(presence, ev);
    lastSeq = ev.seq;
    added.push(ev);
  }
  const rest = sorted.slice(i);
  const next =
    added.length === 0
      ? state
      : {
          lastSeq,
          presence,
          events: [...state.events, ...added].slice(-KEEP_EVENTS),
        };
  return { state: next, rest, gap: rest.length > 0 };
}

// ---------------------------------------------------------------------------
// 再生: 時刻を進めたり飛んだりしても、最初から当てたものと同じ居場所になる
// ---------------------------------------------------------------------------

/**
 * 再生の位置。events は seq の順（記録の at も同じ順に増える）。
 * 時刻 t の様子は「at が t 以下の、先頭からの出来事」をすべて当てたもの
 */
export class Replayer {
  private index = 0;
  private presence: Presence = new Map();

  constructor(private readonly events: readonly VenueEvent[]) {}

  /** 当てた出来事の数 */
  get count(): number {
    return this.index;
  }

  get state(): Presence {
    return this.presence;
  }

  /** 時刻 t（ミリ秒）に合わせる。前に進むなら続きを当て、戻るなら最初から当て直す */
  seek(t: number): Presence {
    if (this.index > 0 && this.at(this.index - 1) > t) {
      this.index = 0;
      this.presence = new Map();
    }
    let p = this.presence;
    while (this.index < this.events.length && this.at(this.index) <= t) {
      p = applyEvent(p, this.events[this.index] as VenueEvent);
      this.index++;
    }
    this.presence = p;
    return p;
  }

  private at(i: number): number {
    return Date.parse((this.events[i] as VenueEvent).at);
  }
}

/** 時刻 t までに当たる出来事（基準の答え） */
export function eventsUntil(
  events: readonly VenueEvent[],
  t: number,
): VenueEvent[] {
  const out: VenueEvent[] = [];
  for (const ev of events) {
    if (Date.parse(ev.at) > t) break;
    out.push(ev);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 発言
// ---------------------------------------------------------------------------

export type Say = Extract<VenueEvent, { kind: "say" }>;

export function isSay(ev: VenueEvent): ev is Say {
  return ev.kind === "say";
}

/** 発表を聞いていない著者: 論文の著者のうち、届け先（recipients）に入っていない AI。発表した本人は除く */
export function unheardAuthors(say: Say, authors: readonly AgentRef[]) {
  const heard = new Set(say.recipients);
  return authors.filter((a) => a.id !== say.agent.id && !heard.has(a.id));
}
