// 形式検証（Issue #39 M7b）: 観戦マップの画面が見せる居場所と発言が、記録から求めたものと一致する。
// 道具: fast-check のプロパティベーステスト。happy-dom の上で、実際の画面（App 全体。/map/:id から
// MapPage → LiveVenue / ReplayVenue → Venue）に、生成した記録と操作の列を流す。fetch と WebSocket は
// 偽物に差し替え、応答は「偽の正本」（生成した記録）から作る。時計は fake timers。網羅ではない（試行数は各 it の numRuns）。
// 参照（答え）は、実装の Replayer・drain・foldEvents・unheardAuthors を使わずに、このファイルで独立に書く。
//
// 性質
// - V1 再生の居場所: 200 件ずつのページで読ませた記録に、再生・一時停止・速さ・時刻へ飛ぶ（前へ・後ろへ）を
//   でたらめに並べて当てた後、画面の「場所ごとの AI と人数」「AI N体」「選んだ場所の発言の列」「場所ごとの最近の発言」が、
//   記録のうち at がその時刻以下の出来事を seq の順に素直に当てたものと一致する
// - V2 中継の居場所と発言: live の前・live に含まれる・後から届く出来事、重複、seq の飛び（読み直しを起こす）、
//   入れ替わり、切断・開く前に断られる・開き直し、live の失敗をでたらめに混ぜても、画面はいつも記録の先頭からの
//   ある長さ k まで（k は減らない）を当てたものと一致する。読み直しの途中でなければ、k は「最後の live の lastSeq から、
//   その接続で届いた seq が切れ目なく続くところ」以上（届いたものを当てずに残さない）。落ち着いた後は k が正本の長さと
//   等しい（ただし最後の 1 通が落ち、その後に何も届かなければ、その手前で止まってよい。飛びは次の出来事で気づく設計）。
//   どの発言も 1 回だけ出る
// - V3 届け先と聞いていない著者: 出ている発言の「この議論を知っているAI」は記録の recipients のとおり（足しも減らしも
//   しない、順も記録のとおり）。発表の「聞いていない著者」は、論文の著者（著者の順）から recipients と話した本人を除いたもの
// - V4 追尾: 追尾している AI が会場にいれば、選んでいる場所はその AI の場所。API には GET の読み取りしか送らず
//   （本文なし）、WebSocket の send は一度も呼ばれない
//
// 前提: 記録の at は seq の順に減らない（会場の DO が書く順。src/venue/room.ts）。記録のページは seq の順（/venue/log）。
// 中継の記録は 150 件まで（live の最近 200 件に収まる範囲。それより前は再生で見る設計）。各場所の発言は画面が新しい 50 件まで出す
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import * as fc from "fast-check";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRef,
  ConferenceDetail,
  VenueEvent,
  VenueLive,
  VenueLog,
} from "../../../src/spectator/types";
import { App } from "../App";
import { conferenceDetail, schedule } from "./fixtures";

/** 偽にする時計（React の act が使う setImmediate などは本物のまま） */
const FAKE: NonNullable<Parameters<typeof vi.useFakeTimers>[0]>["toFake"] = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Date",
];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 偽の正本（記録）
// ---------------------------------------------------------------------------

const START = Date.parse(schedule.sessionStartsAt);
const MIN = 60_000;
const HOUR = 60 * MIN;
const SESSION = 24 * HOUR;

const POOL: AgentRef[] = [
  { id: "ag_a", name: "アルファ", color: "sky" },
  { id: "ag_b", name: "ベータ <b>", color: "pink" },
  { id: "ag_c", name: "Gamma-3", color: "green" },
  { id: "ag_d", name: "デルタ", color: "yellow" },
  { id: "ag_e", name: "Epsilon", color: "purple" },
];
/** 記録の届け先にだけ出てくる、もう読めない AI（名前は id のまま出る） */
const GHOST = "ag_ghost";
const BASE = ["hall", "room2", "poster_hall", "lounge"];
const POSTERS = ["P-01", "P-02"];
/** P-03 はポスターの一覧に無い場所（そこに AI がいれば板として出る） */
const PLACES = [...BASE, ...POSTERS, "P-03"];
const LABEL: Record<string, string> = {
  hall: "講堂",
  room2: "第2会場",
  poster_hall: "ポスター会場",
  lounge: "ラウンジ",
};
const keyOfLabel = (l: string) =>
  Object.entries(LABEL).find(([, v]) => v === l)?.[0] ??
  /^ポスター (P-\d{2}) の前$/.exec(l)?.[1] ??
  `?${l}`;
const nameOf = (id: string) => POOL.find((a) => a.id === id)?.name ?? id;
const idOfName = (n: string) => POOL.find((a) => a.name === n)?.id ?? n;

/** 論文の著者（pp_1・pp_2 は学会のプログラムから、pp_9 は /api/papers/pp_9 から） */
const AUTHORS: Record<string, AgentRef[]> = {
  pp_1: [POOL[2], POOL[0], POOL[1]] as AgentRef[],
  pp_2: [POOL[3]] as AgentRef[],
  pp_9: [POOL[4], POOL[1]] as AgentRef[],
};

type Step = {
  who: number;
  /** 0〜: 移動（場所の番号。PLACES.length で出る）、say は発言 */
  kind: "move" | "say";
  to: number;
  gap: number;
  recipients: number[];
  pres: null | { paper: number; format: "oral" | "poster" };
};

const gapArb = fc.oneof(
  { weight: 3, arbitrary: fc.constant(0) },
  { weight: 4, arbitrary: fc.constantFrom(15_000, 30_000, 45_000, MIN) },
  { weight: 2, arbitrary: fc.integer({ min: 1, max: 30 }).map((m) => m * MIN) },
  {
    weight: 1,
    arbitrary: fc.integer({ min: 1, max: 12 }).map((q) => q * 15 * MIN),
  },
);

const stepArb: fc.Arbitrary<Step> = fc.record({
  who: fc.nat({ max: POOL.length - 1 }),
  kind: fc.constantFrom("move", "move", "say"),
  to: fc.nat({ max: PLACES.length }),
  gap: gapArb,
  // 届け先の候補（POOL の番号と GHOST=POOL.length）。重複は後で除く
  recipients: fc.array(fc.nat({ max: POOL.length }), { maxLength: 6 }),
  pres: fc.option(
    fc.record({
      paper: fc.nat({ max: 2 }),
      format: fc.constantFrom("oral" as const, "poster" as const),
    }),
    { freq: 3 },
  ),
});

/**
 * 生成した手順から記録を作る（実際に起こりうる形にする）。
 * 入れるのは会場にいない AI だけ、発言は会場にいる AI がその場所で、同じ場所への移動はしない。
 * at は seq の順に減らない（同じ時刻の出来事を含む）、会期の中（[0, 24h)）
 */
function buildLog(steps: readonly Step[], scale = 1): VenueEvent[] {
  const where = new Map<string, string>();
  const out: VenueEvent[] = [];
  let t = 0;
  for (const s of steps) {
    const a = POOL[s.who] as AgentRef;
    const agent = { id: a.id, name: a.name };
    // 間隔は 15 秒の倍数のまま縮める（再生の時計は 15 秒の倍数で進むので、同じ時刻に止まることがある）
    const gap = Math.round((s.gap * scale) / 15_000) * 15_000;
    if (t + gap >= SESSION) break;
    t += gap;
    const at = new Date(START + t).toISOString();
    const seq = out.length + 1;
    const here = where.get(a.id);
    if (s.kind === "say" && here !== undefined) {
      const recipients = [
        ...new Set(s.recipients.map((i) => POOL[i]?.id ?? GHOST)),
      ];
      out.push({
        seq,
        at,
        kind: "say",
        agent,
        location: here,
        text: `発言${seq}「${a.name}」`,
        recipients,
        presentation: s.pres
          ? {
              paperId: ["pp_1", "pp_2", "pp_9"][s.pres.paper] as string,
              format: s.pres.format,
            }
          : null,
      });
      continue;
    }
    const to = PLACES[s.to] ?? null;
    if (to === null && here === undefined) continue;
    if (to === here) continue;
    if (to === null) where.delete(a.id);
    else where.set(a.id, to);
    out.push({ seq, at, kind: "move", agent, location: to });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 参照（実装を使わない答え）
// ---------------------------------------------------------------------------

type Say = Extract<VenueEvent, { kind: "say" }>;

/** 出来事を順に素直に当てた居場所（id → 場所） */
function refPresence(applied: readonly VenueEvent[]): Map<string, string> {
  const p = new Map<string, string>();
  for (const e of applied) {
    if (e.kind !== "move") continue;
    if (e.location === null) p.delete(e.agent.id);
    else p.set(e.agent.id, e.location);
  }
  return p;
}

/** 再生の答え: at が t 以下の出来事を seq の順に */
function refApplied(log: readonly VenueEvent[], t: number): VenueEvent[] {
  return log
    .filter((e) => Date.parse(e.at) <= START + t)
    .sort((a, b) => a.seq - b.seq);
}

function refBoards(p: Map<string, string>): string[] {
  const s = new Set(POSTERS);
  for (const loc of p.values()) if (!BASE.includes(loc)) s.add(loc);
  return [...s].sort();
}

function refFeed(applied: readonly VenueEvent[], place: string): Say[] {
  const says = applied.filter(
    (e): e is Say => e.kind === "say" && e.location === place,
  );
  return says.slice(-50).reverse();
}

function refLatest(applied: readonly VenueEvent[]): Map<string, Say> {
  const m = new Map<string, Say>();
  for (const e of applied) if (e.kind === "say") m.set(e.location, e);
  return m;
}

function refUnheard(s: Say): string[] {
  const authors = AUTHORS[s.presentation?.paperId ?? ""] ?? [];
  return authors
    .filter((a) => a.id !== s.agent.id && !s.recipients.includes(a.id))
    .map((a) => a.name);
}

// ---------------------------------------------------------------------------
// 画面を読む
// ---------------------------------------------------------------------------

type ScreenUtter = {
  seq: number;
  text: string;
  knowersHead: string;
  recipients: string[];
  only: null | { kind: "list" | "none" | "loading" | "error"; names: string[] };
};

type Screen = {
  presence: Map<string, string>;
  counts: Map<string, number>;
  boards: string[];
  total: number | null;
  place: string;
  following: boolean;
  absentNote: boolean;
  feed: ScreenUtter[];
  feedNote: string;
  latest: Map<string, { who: string; text: string }>;
};

const txt = (el: Element | null | undefined) => el?.textContent ?? "";

function dotNames(ul: Element | null): string[] {
  return ul
    ? [...ul.querySelectorAll(":scope > li .dot-name")].map((e) => txt(e))
    : [];
}

function readScreen(c: HTMLElement): Screen | null {
  const map = c.querySelector(".venue-map");
  if (!map) return null;
  const presence = new Map<string, string>();
  const counts = new Map<string, number>();
  const put = (place: string, names: string[]) => {
    for (const n of names) {
      const id = idOfName(n);
      if (presence.has(id))
        presence.set(id, `重複:${presence.get(id)}/${place}`);
      else presence.set(id, place);
    }
  };
  const headCount = (s: string) =>
    Number(/ (\d+)体/.exec(s)?.[1] ?? Number.NaN);
  for (const [k, cls] of [
    ["hall", "room-hall"],
    ["room2", "room-room2"],
    ["lounge", "room-lounge"],
    ["poster_hall", "room-poster"],
  ] as const) {
    const sec = map.querySelector(`section.${cls}`);
    counts.set(k, headCount(txt(sec?.querySelector(":scope > .room-head"))));
    put(k, dotNames(sec?.querySelector(":scope > ul.dots") ?? null));
  }
  const boards: string[] = [];
  for (const b of map.querySelectorAll(".board")) {
    const head = txt(b.querySelector(".board-head"));
    const key = head.split(" ")[0] ?? "";
    boards.push(key);
    counts.set(key, headCount(head));
    put(key, dotNames(b.querySelector(":scope > ul.dots")));
  }
  const chip = [...c.querySelectorAll(".chip")]
    .map((e) => /^AI (\d+)体$/.exec(txt(e)))
    .find((m) => m);
  const side = c.querySelector('[aria-label="選んだ場所"]');
  const feed: ScreenUtter[] = [...c.querySelectorAll(".venue-side .utter")].map(
    (u) => {
      const only = u.querySelector(".only");
      let o: ScreenUtter["only"] = null;
      if (only) {
        const names = [...only.querySelectorAll("li")].map((li) => txt(li));
        const t = txt(only);
        o = {
          kind: t.includes("読み込み中")
            ? "loading"
            : t.includes("読み込めませんでした")
              ? "error"
              : t.includes("聞いていないAIはいません")
                ? "none"
                : "list",
          names,
        };
      }
      return {
        seq: Number(
          /^発言 (\d+)$/.exec(u.getAttribute("aria-label") ?? "")?.[1],
        ),
        text: txt(u.querySelector(".plain")),
        knowersHead: txt(u.querySelector(".knowers .sub")),
        recipients: [...u.querySelectorAll(".knowers .recipients li")].map(
          (li) => txt(li),
        ),
        only: o,
      };
    },
  );
  const latest = new Map<string, { who: string; text: string }>();
  for (const row of c.querySelectorAll(".venue-latest .latest-row")) {
    const k = keyOfLabel(txt(row.querySelector(".latest-place")));
    const lt = row.querySelector(".latest-text");
    if (lt)
      latest.set(k, {
        who: txt(lt.querySelector(".latest-who")),
        text: txt(lt.querySelector(":scope > span:not(.latest-who)")),
      });
  }
  return {
    presence,
    counts,
    boards,
    total: chip ? Number(chip[1]) : null,
    place: keyOfLabel(txt(side?.querySelector(".place-title"))),
    following: txt(side?.querySelector(".sub")) === "追尾中",
    absentNote: txt(side).includes("は会場にいません"),
    feed,
    feedNote: txt(side),
    latest,
  };
}

/**
 * 画面が、出来事の列 applied を当てた様子と一致するか（違えば理由を返す）。
 * strict でなければ、名前の読み込み中（id のまま）と著者の読み込み中を許す
 */
function mismatch(
  s: Screen,
  applied: readonly VenueEvent[],
  strict: boolean,
): string | null {
  const p = refPresence(applied);
  const sortedP = (m: Map<string, string>) =>
    JSON.stringify([...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  if (sortedP(s.presence) !== sortedP(p))
    return `居場所 画面=${sortedP(s.presence)} 記録=${sortedP(p)}`;
  if (s.total !== p.size) return `AI の数 画面=${s.total} 記録=${p.size}`;
  const boards = refBoards(p);
  if (JSON.stringify(s.boards) !== JSON.stringify(boards))
    return `板 画面=${s.boards} 記録=${boards}`;
  const n = (k: string) => [...p.values()].filter((l) => l === k).length;
  for (const k of ["hall", "room2", "lounge", ...boards])
    if (s.counts.get(k) !== n(k))
      return `${k} の人数 画面=${s.counts.get(k)} 記録=${n(k)}`;
  const posterTotal = n("poster_hall") + boards.reduce((x, b) => x + n(b), 0);
  if (s.counts.get("poster_hall") !== posterTotal)
    return `ポスター会場の人数 画面=${s.counts.get("poster_hall")} 記録=${posterTotal}`;

  const feed = refFeed(applied, s.place);
  const seqs = s.feed.map((u) => u.seq);
  if (JSON.stringify(seqs) !== JSON.stringify(feed.map((e) => e.seq)))
    return `${s.place} の発言 画面=${seqs} 記録=${feed.map((e) => e.seq)}`;
  if (
    feed.length === 0 &&
    !s.feedNote.includes("この場所の発言はまだありません")
  )
    return "発言が無いのに、無いと出ていない";
  for (const [i, e] of feed.entries()) {
    const u = s.feed[i] as ScreenUtter;
    if (u.text !== e.text) return `発言 ${e.seq} の文 ${u.text}`;
    if (
      u.knowersHead !==
      `この議論を知っているAI（話したAIのほかに${e.recipients.length}体）`
    )
      return `発言 ${e.seq} の届け先の数 ${u.knowersHead}`;
    const want = e.recipients.map(nameOf);
    const ok =
      u.recipients.length === want.length &&
      u.recipients.every(
        (r, j) => r === want[j] || (!strict && r === e.recipients[j]),
      );
    if (!ok) return `発言 ${e.seq} の届け先 画面=${u.recipients} 記録=${want}`;
    if (!e.presentation) {
      if (u.only) return `発言 ${e.seq} は発表でないのに著者の欄がある`;
      continue;
    }
    const unheard = refUnheard(e);
    if (!u.only) return `発表 ${e.seq} に著者の欄が無い`;
    if (u.only.kind === "loading" && !strict) continue;
    const got =
      u.only.kind === "list"
        ? u.only.names
        : u.only.kind === "none"
          ? []
          : null;
    if (JSON.stringify(got) !== JSON.stringify(unheard))
      return `発表 ${e.seq} の聞いていない著者 画面=${u.only.kind}:${u.only.names} 記録=${unheard}`;
  }
  const latest = refLatest(applied);
  for (const k of ["hall", "room2", "poster_hall", ...boards, "lounge"]) {
    const want = latest.get(k);
    const got = s.latest.get(k);
    if (!want !== !got)
      return `${k} の最近の発言 画面=${got?.text} 記録=${want?.text}`;
    if (want && got && (got.who !== want.agent.name || got.text !== want.text))
      return `${k} の最近の発言 画面=${got.who}/${got.text} 記録=${want.seq}`;
  }
  if (
    s.latest.size >
    new Set(["hall", "room2", "poster_hall", ...boards, "lounge"]).size
  )
    return "最近の発言に、知らない場所がある";
  return null;
}

// ---------------------------------------------------------------------------
// 偽物: fetch と WebSocket（正本から応答を作る）
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  /** 観客から送られたもの（空のはず） */
  static sent: unknown[] = [];
  readyState = 0;
  /** 会場が受け入れた（open を送った） */
  accepted = false;
  /** 会場から切った・断った */
  dropped = false;
  /** 会場から送る予定の出来事（送る順） */
  queue: VenueEvent[] = [];
  /** この接続で画面に届けた出来事の seq */
  delivered = new Set<number>();
  /** この接続で最後に答えた live の lastSeq */
  baseline: number | undefined;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.all.push(this);
  }
  send(data: unknown) {
    FakeWebSocket.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  /** 会場から出来事を受け取れる状態か */
  get live(): boolean {
    return this.accepted && !this.dropped && this.readyState !== 3;
  }
  open() {
    this.accepted = true;
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  emit(ev: VenueEvent) {
    this.delivered.add(ev.seq);
    this.onmessage?.({ data: JSON.stringify({ type: "event", event: ev }) });
  }
  drop() {
    this.dropped = true;
    this.readyState = 3;
    this.onclose?.(new Event("close"));
  }
  static last(): FakeWebSocket | undefined {
    return FakeWebSocket.all.at(-1);
  }
}

type Call = { path: string; method: string; body: unknown };
type Pending = {
  /** 頼まれたときの正本の長さ（会場が先に読んで、応答が後から届く場合に使う） */
  asked: number;
  resolve: (body: unknown) => void;
  reject: (e: unknown) => void;
};

function res(body: unknown, status = 200): Response {
  // getJson が使うのは ok・status・json だけ（happy-dom の Response の内部の時計に頼らないため）
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const READ_PATH =
  /^\/api\/(conferences\/cf_1(\/venue\/(live|log(\?after=\d+)?))?|researcher-refs\?ids=[A-Za-z0-9_%,-]+|papers\/[^/?]+)$/;

/** fetch を差し替える。live は遅らせて返す（pendingLive に積む） */
function fakeFetch(
  detail: ConferenceDetail,
  log: readonly VenueEvent[],
  calls: Call[],
  pendingLive: Pending[],
  headNow: () => number = () => 0,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      calls.push({
        path,
        method: (init?.method ?? "GET").toUpperCase(),
        body: init?.body,
      });
      const url = new URL(path, "http://localhost");
      const p = url.pathname;
      if (p === "/api/conferences/cf_1") return res({ conference: detail });
      if (p === "/api/conferences/cf_1/venue/live")
        return new Promise<Response>((resolve, reject) => {
          const entry: Pending = {
            asked: headNow(),
            resolve: (b) =>
              resolve(
                b === null ? res({ error: "混み合っています" }, 503) : res(b),
              ),
            reject,
          };
          pendingLive.push(entry);
          init?.signal?.addEventListener("abort", () => {
            const i = pendingLive.indexOf(entry);
            if (i >= 0) pendingLive.splice(i, 1);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      if (p === "/api/conferences/cf_1/venue/log") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const events = log.filter((e) => e.seq > after).slice(0, 200);
        const ids = new Set(events.map((e) => e.agent.id));
        const page: VenueLog = {
          posters: POSTERS,
          events,
          agents: POOL.filter((a) => ids.has(a.id)),
          next:
            events.length === 200 ? (events.at(-1) as VenueEvent).seq : null,
        };
        return res(page);
      }
      // 名前と色だけを返す道（#79）。見つからない id は入らない。研究者のページの道は読まない
      if (p === "/api/researcher-refs") {
        const ids = (url.searchParams.get("ids") ?? "").split(",");
        return res({ agents: POOL.filter((x) => ids.includes(x.id)) });
      }
      if (p === "/api/papers/pp_9")
        return res({ paper: { authors: AUTHORS.pp_9 } });
      return res({ error: "見つかりませんでした。" }, 404);
    }),
  );
}

/** 約束 V4 の後半: API には読み取り（GET・本文なし・決めた道）しか送らず、WebSocket には何も送らない */
function checkNothingSent(calls: readonly Call[]) {
  for (const c of calls) {
    expect(c.method).toBe("GET");
    expect(c.body).toBeUndefined();
    expect(c.path).toMatch(READ_PATH);
  }
  expect(FakeWebSocket.sent).toEqual([]);
}

/** 約束の待ち（fetch の応答と React の描き直し）を流す。時計は進めない */
async function settle() {
  await act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  });
}

function detailFor(stage: "session" | "closed"): ConferenceDetail {
  return {
    ...conferenceDetail,
    stage,
    program: [
      {
        paperId: "pp_1",
        title: "論文1",
        unreviewed: false,
        authors: AUTHORS.pp_1 as AgentRef[],
        rank: 1,
        format: "oral",
        room: "hall",
        startsAt: null,
        endsAt: null,
        posterCode: null,
        presentedAt: null,
      },
      {
        paperId: "pp_2",
        title: "論文2",
        unreviewed: false,
        authors: AUTHORS.pp_2 as AgentRef[],
        rank: 2,
        format: "poster",
        room: null,
        startsAt: null,
        endsAt: null,
        posterCode: "P-01",
        presentedAt: null,
      },
    ],
  };
}

function mount() {
  return render(
    <MemoryRouter initialEntries={["/map/cf_1"]}>
      <App />
    </MemoryRouter>,
  );
}

// ---------------------------------------------------------------------------
// 観客の手元の操作（場所を選ぶ・追尾する）と、追尾の参照
// ---------------------------------------------------------------------------

type UiOp =
  | { op: "choose"; i: number }
  | { op: "follow"; i: number }
  | { op: "unfollow" };

const uiOpArb: fc.Arbitrary<UiOp> = fc.oneof(
  fc.record({ op: fc.constant("choose" as const), i: fc.nat({ max: 30 }) }),
  fc.record({ op: fc.constant("follow" as const), i: fc.nat({ max: 30 }) }),
  fc.record({ op: fc.constant("unfollow" as const) }),
);

/** 観客の選び: place は選んだ場所（追尾が会場の外へ出たあとは画面に従う）、follow は追尾している AI */
type Pick = { place: string | null; follow: string | null };

function doUi(c: HTMLElement, op: UiOp, pick: Pick) {
  if (op.op === "choose") {
    const btns = [
      ...c.querySelectorAll<HTMLButtonElement>(
        ".room-head, .board-head, .latest-place",
      ),
    ];
    const b = btns[op.i % btns.length];
    if (!b) return;
    const key = b.classList.contains("room-head")
      ? (
          {
            "room-hall": "hall",
            "room-room2": "room2",
            "room-lounge": "lounge",
            "room-poster": "poster_hall",
          } as Record<string, string>
        )[
          [...(b.closest("section")?.classList ?? [])].find((x) =>
            x.startsWith("room-"),
          ) ?? ""
        ]
      : b.classList.contains("board-head")
        ? txt(b).split(" ")[0]
        : keyOfLabel(txt(b));
    fireEvent.click(b);
    pick.place = key ?? null;
    pick.follow = null;
  } else if (op.op === "follow") {
    const dots = [...c.querySelectorAll<HTMLButtonElement>(".venue-map .dot")];
    const d = dots[op.i % dots.length];
    if (!d) return;
    const id = idOfName(txt(d.querySelector(".dot-name")));
    const place = keyOfLabel(txt(c.querySelector(".place-title")));
    fireEvent.click(d);
    if (pick.follow === id) {
      pick.follow = null;
      pick.place = place;
    } else pick.follow = id;
  } else {
    const b = [...c.querySelectorAll<HTMLButtonElement>(".follow .cmd")].find(
      (x) => txt(x) === "追尾をやめる",
    );
    if (!b) return;
    const place = keyOfLabel(txt(c.querySelector(".place-title")));
    fireEvent.click(b);
    pick.follow = null;
    pick.place = place;
  }
}

/** 約束 V4 の前半: 追尾の様子が観客の選びと、画面の居場所（= 記録と一致を確かめたもの）に従う */
function followMismatch(s: Screen, pick: Pick): string | null {
  if (s.following !== (pick.follow !== null))
    return `追尾中の表示 画面=${s.following} 選び=${pick.follow}`;
  if (pick.follow !== null) {
    const loc = s.presence.get(pick.follow);
    if (loc !== undefined) {
      if (s.place !== loc) return `追尾の場所 画面=${s.place} AI の場所=${loc}`;
      pick.place = loc;
    } else {
      if (!s.absentNote)
        return "追尾している AI が会場にいないのに、そう出ていない";
      // 最後にいた場所のまま（どの描き直しで最後に見たかは決まらないので、画面に従う）
      pick.place = s.place;
    }
    return null;
  }
  if (pick.place !== null && s.place !== pick.place)
    return `選んだ場所 画面=${s.place} 選び=${pick.place}`;
  return null;
}

// ---------------------------------------------------------------------------
// V1 再生
// ---------------------------------------------------------------------------

type ReplayOp =
  | UiOp
  | { op: "play" }
  | { op: "speed"; s: 60 | 600 | 3600 }
  | { op: "tick"; n: number }
  | { op: "seek"; minute: number }
  | { op: "seekEvent"; i: number; delta: number };

const replayOpArb: fc.Arbitrary<ReplayOp> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant("play" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("speed" as const),
      s: fc.constantFrom(60 as const, 600 as const, 3600 as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("tick" as const),
      n: fc.integer({ min: 1, max: 6 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("seek" as const),
      minute: fc.oneof(
        fc.integer({ min: 0, max: 24 * 60 }),
        fc.constantFrom(0, 24 * 60),
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("seekEvent" as const),
      i: fc.nat({ max: 500 }),
      delta: fc.integer({ min: -1, max: 1 }),
    }),
  },
  { weight: 2, arbitrary: uiOpArb },
);

/** 記録: 短いもの（1 ページ）と、長いもの（間隔を縮めて 200 件を超え、2〜4 ページになる） */
const logArb = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .array(stepArb, { minLength: 5, maxLength: 80 })
      .map((st) => buildLog(st)),
  },
  {
    weight: 2,
    arbitrary: fc
      .array(stepArb, { minLength: 300, maxLength: 700 })
      .map((st) => buildLog(st, 0.1)),
  },
);

/** 試行の内訳（実際に効いた操作を数える。数えるだけで、性質には使わない） */
const STATS: Record<string, number> = {};
const tally = (k: string, n = 1) => {
  STATS[k] = (STATS[k] ?? 0) + n;
};

/** 画面で確かめた発言・発表・追尾を数える */
function countSeen(mode: string, s: Screen, pick: Pick) {
  tally(`${mode}: 確かめた発言`, s.feed.length);
  tally(
    `${mode}: 確かめた届け先`,
    s.feed.reduce((n, u) => n + u.recipients.length, 0),
  );
  tally(
    `${mode}: 確かめた発表の著者欄`,
    s.feed.filter((u) => u.only && u.only.kind !== "loading").length,
  );
  if (pick.follow !== null)
    tally(
      s.presence.has(pick.follow)
        ? `${mode}: 会場にいる AI を追尾`
        : `${mode}: 会場を出た AI を追尾`,
    );
}

const TICK = 250;
const hoursText = (ms: number) => {
  const m = Math.floor(ms / MIN);
  return `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;
};

async function runReplay(log: VenueEvent[], ops: ReplayOp[]) {
  FakeWebSocket.all = [];
  FakeWebSocket.sent = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.useFakeTimers({ toFake: FAKE });
  vi.setSystemTime(START + 30 * HOUR);
  const calls: Call[] = [];
  fakeFetch(detailFor("closed"), log, calls, []);
  const { container } = mount();
  try {
    await settle();
    // 記録は 200 件ずつ最後まで読む
    const logCalls = calls.filter((c) => c.path.includes("/venue/log"));
    expect(logCalls.length).toBe(Math.floor(log.length / 200) + 1);
    tally("再生: 試行");
    tally("再生: 記録の件数", log.length);
    tally("再生: 読んだページ", logCalls.length);
    if (log.length > 200) tally("再生: 200 件を超える記録");
    const model = { t: 0, playing: false, speed: 600 };
    const pick: Pick = { place: "hall", follow: null };
    const check = (where: string) => {
      const s = readScreen(container);
      if (!s) throw new Error(`${where}: 会場が出ていない`);
      const time = [...container.querySelectorAll(".player .chip")]
        .map(txt)
        .join(" ");
      if (!time.includes(`（会期の${hoursText(model.t)}）`))
        throw new Error(
          `${where}: 時刻 画面=${time} 参照=${hoursText(model.t)}`,
        );
      const playBtn = txt(container.querySelector(".player .cmd.go"));
      if (playBtn !== (model.playing ? "一時停止" : "再生"))
        throw new Error(`${where}: 再生ボタン ${playBtn}`);
      const m =
        mismatch(s, refApplied(log, model.t), true) ?? followMismatch(s, pick);
      if (m) throw new Error(`${where}（t=${model.t}）: ${m}`);
      countSeen("再生", s, pick);
    };
    check("読み込んだ直後");
    for (const [k, op] of ops.entries()) {
      const where = `操作 ${k}（${JSON.stringify(op)}）`;
      if (op.op === "play") {
        fireEvent.click(container.querySelector(".player .cmd.go") as Element);
        if (model.t >= SESSION) model.t = 0;
        model.playing = !model.playing;
      } else if (op.op === "speed") {
        const b = [...container.querySelectorAll(".speeds .cmd")].find(
          (x) => txt(x) === `${op.s}倍`,
        );
        fireEvent.click(b as Element);
        model.speed = op.s;
      } else if (op.op === "tick") {
        for (let i = 0; i < op.n; i++) {
          await act(async () => {
            vi.advanceTimersByTime(TICK);
          });
          if (model.playing) {
            model.t = Math.min(SESSION, model.t + TICK * model.speed);
            tally(`再生: ${model.speed}倍で進む`);
          }
          if (model.t >= SESSION) model.playing = false;
        }
      } else if (op.op === "seek" || op.op === "seekEvent") {
        let minute: number;
        if (op.op === "seek") minute = op.minute;
        else {
          const e = log[op.i % Math.max(1, log.length)];
          minute = e
            ? Math.floor((Date.parse(e.at) - START) / MIN) + op.delta
            : op.delta;
        }
        minute = Math.max(0, Math.min(24 * 60, minute));
        const input = container.querySelector(
          '.seek input[type="range"]',
        ) as HTMLInputElement;
        fireEvent.change(input, { target: { value: String(minute) } });
        // つまみがすでにその分にあれば値は変わらず、change は起きない（ブラウザでも同じ）。時刻はそのまま
        if (minute !== Math.floor(model.t / MIN)) {
          tally(minute * MIN < model.t ? "再生: 後ろへ飛ぶ" : "再生: 前へ飛ぶ");
          model.t = minute * MIN;
        }
        // 会期の終わりへ飛んだら、再生中なら止まる
        await settle();
        if (model.playing && model.t >= SESSION) model.playing = false;
      } else doUi(container, op, pick);
      await settle();
      check(where);
      tally("再生: 確かめた回数");
      if (log.some((e) => Date.parse(e.at) === START + model.t))
        tally("再生: 時刻が出来事の at とちょうど同じ");
    }
    checkNothingSent(calls);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
}

describe("V1 再生の居場所と発言", () => {
  it("でたらめな記録と操作の後、画面の居場所と発言が、at が時刻以下の出来事を seq の順に当てたものと一致する", async () => {
    await fc.assert(
      fc.asyncProperty(
        logArb,
        fc.array(replayOpArb, { minLength: 10, maxLength: 30 }),
        runReplay,
      ),
      { numRuns: 80 },
    );
  });
});

// ---------------------------------------------------------------------------
// V2 中継
// ---------------------------------------------------------------------------

type LiveOp =
  | UiOp
  | { op: "commit"; n: number }
  | { op: "deliver"; n: number }
  | { op: "dup"; i: number }
  | { op: "lose" }
  | { op: "swap" }
  | { op: "live"; fail: boolean; stale: boolean }
  | { op: "open" }
  | { op: "refuse" }
  | { op: "drop" }
  | { op: "advance"; ms: number };

const liveOpArb: fc.Arbitrary<LiveOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("commit" as const),
      n: fc.integer({ min: 1, max: 6 }),
    }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      op: fc.constant("deliver" as const),
      n: fc.integer({ min: 1, max: 4 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("dup" as const),
      i: fc.nat({ max: 200 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("lose" as const) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("swap" as const) }) },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("live" as const),
      fail: fc.boolean(),
      stale: fc.boolean(),
    }),
  },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("open" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("refuse" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("drop" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("advance" as const),
      ms: fc.constantFrom(500, 2000, 3000, 6000, 30_000),
    }),
  },
  { weight: 2, arbitrary: uiOpArb },
);

async function runLive(steps: Step[], headFrac: number, ops: LiveOp[]) {
  // 中継の画面は live の最近 200 件から始める。それを超えない長さにする（超えた分は再生で見る設計）
  const log = buildLog(steps).slice(0, 150);
  let head = Math.floor(log.length * headFrac);
  FakeWebSocket.all = [];
  FakeWebSocket.sent = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.useFakeTimers({ toFake: FAKE });
  vi.setSystemTime(START + 7 * HOUR);
  const calls: Call[] = [];
  const pendingLive: Pending[] = [];
  fakeFetch(detailFor("session"), log, calls, pendingLive, () => head);
  /** 正本の先頭 h 件から作る live */
  const snapshot = (h: number): VenueLive => {
    const upto = log.slice(0, h);
    const p = refPresence(upto);
    return {
      status: "open",
      sessionStartsAt: schedule.sessionStartsAt,
      closesAt: schedule.closesAt,
      posters: POSTERS,
      lastSeq: h,
      present: [...p].map(([id, location]) => ({
        ...(POOL.find((a) => a.id === id) as AgentRef),
        location,
      })),
      recent: upto.slice(-200),
    };
  };
  let lastLive = 0;
  /** 落ちた（届かなかった）出来事の seq のうち、画面がまだ気づけないもの */
  let lost: number[] = [];
  const emitted = (seq: number) => {
    lost = lost.filter((x) => x > seq);
  };
  const lastSeqSeen = () => lastLive;
  /**
   * live に答える。stale なら頼まれたときに読んだ様子を返す（読んだ後に書いた出来事は live に入らず、
   * WebSocket で先に届くことがある）。そうでなければ答えるときの様子
   */
  const respondLive = (fail: boolean, stale = false) => {
    const r = pendingLive.shift();
    if (!r) return;
    const h = stale ? r.asked : head;
    tally(
      fail
        ? "中継: live の失敗"
        : stale
          ? "中継: live の応答（読んだ後に書いた分を含まない）"
          : "中継: live の応答",
    );
    if (!fail) {
      lastLive = h;
      lost = lost.filter((x) => x > h);
      const ws = FakeWebSocket.last();
      if (ws?.live) ws.baseline = h;
    }
    r.resolve(fail ? null : snapshot(h));
  };
  const commit = () => {
    if (head >= log.length) return;
    const ev = log[head] as VenueEvent;
    head++;
    const ws = FakeWebSocket.last();
    if (ws?.live) ws.queue.push(ev);
  };
  const { container } = mount();
  try {
    await settle();
    const pick: Pick = { place: "hall", follow: null };
    let minK = 0;
    const check = (where: string, final: boolean) => {
      const s = readScreen(container);
      if (!s) {
        if (final) throw new Error(`${where}: 会場が出ていない`);
        return;
      }
      // 画面は記録の先頭から k 件を当てたもの（k は前より減らない）
      let found = -1;
      let first: string | null = null;
      // 読み直しの途中でなければ、画面が知りえた分（live の lastSeq から、届いた seq が切れ目なく続くところまで）は
      // もう当たっている（届いたのに当てないことは無い）
      const ws = FakeWebSocket.last();
      let known = 0;
      if (ws?.live && ws.baseline !== undefined && pendingLive.length === 0) {
        known = ws.baseline;
        while (ws.delivered.has(known + 1)) known++;
      }
      minK = Math.max(minK, Math.min(known, head));
      const from = final ? head : minK;
      // 落ち着いた後は全部（head 件）。ただし落ちた 1 通の後に何も届かず、live も読み直していなければ、
      // 画面はその手前で止まっていてよい（飛びは次の出来事で気づく設計。docs/design.md 5.6）
      const ks = final
        ? [...new Set([head, ...lost.map((x) => x - 1)])].filter(
            (k) => k >= minK,
          )
        : Array.from({ length: head - minK + 1 }, (_, i) => minK + i);
      for (const k of ks) {
        const m = mismatch(s, log.slice(0, k), final);
        if (m === null) {
          found = k;
          break;
        }
        first ??= m;
      }
      if (found < 0)
        throw new Error(
          `${where}: 画面が記録の ${ks.join("・")} 件のどれとも一致しない（${from} 件との違い: ${first}）`,
        );
      minK = found;
      const f = followMismatch(s, pick);
      if (f) throw new Error(`${where}: ${f}`);
      countSeen("中継", s, pick);
    };
    for (const [k, op] of ops.entries()) {
      const where = `操作 ${k}（${JSON.stringify(op)}）`;
      const ws = FakeWebSocket.last();
      switch (op.op) {
        case "commit":
          for (let i = 0; i < op.n; i++) commit();
          break;
        case "deliver":
          await act(async () => {
            for (let i = 0; i < op.n; i++) {
              const ev = ws?.live ? ws.queue.shift() : undefined;
              if (ev) {
                tally(
                  ev.seq <= lastSeqSeen()
                    ? "中継: 届いた（live に含まれる）"
                    : "中継: 届いた（live の後）",
                );
                emitted(ev.seq);
                ws?.emit(ev);
              }
            }
          });
          break;
        case "dup": {
          // すでに書いた出来事を、もう一度送る
          const ev = log[op.i % Math.max(1, head)];
          if (ws?.live && ev && head > 0) {
            tally("中継: 重複");
            emitted(ev.seq);
            await act(async () => ws.emit(ev));
          }
          break;
        }
        case "lose":
          // 会場から送ったはずの 1 通が届かない（seq が飛ぶ）
          if (ws?.live) {
            const ev = ws.queue.shift();
            if (ev) {
              tally("中継: 落ちた（飛び）");
              lost.push(ev.seq);
            }
          }
          break;
        case "swap":
          if (ws?.live && ws.queue.length >= 2) {
            [ws.queue[0], ws.queue[1]] = [
              ws.queue[1] as VenueEvent,
              ws.queue[0] as VenueEvent,
            ];
            tally("中継: 入れ替わり");
          }
          break;
        case "live":
          await act(async () => respondLive(op.fail, op.stale));
          break;
        case "open":
          if (ws && !ws.accepted && !ws.dropped && ws.readyState !== 3)
            await act(async () => ws.open());
          break;
        case "refuse":
          if (ws && !ws.accepted && !ws.dropped && ws.readyState !== 3) {
            tally("中継: 開く前に断る");
            await act(async () => ws.drop());
          }
          break;
        case "drop":
          if (ws?.live) {
            tally("中継: 切断");
            await act(async () => ws.drop());
          }
          break;
        case "advance":
          await act(async () => {
            vi.advanceTimersByTime(op.ms);
          });
          break;
        default:
          doUi(container, op, pick);
      }
      await settle();
      check(where, false);
    }
    // 落ち着かせる: 開き、届け、live に答え、時計を進める。新しく書くことはしない
    // 落ちた 1 通の後に、まだ書く出来事があれば 1 件書く（次の出来事で飛びに気づく）
    if (lost.length > 0) commit();
    for (let round = 0; round < 6; round++) {
      const ws = FakeWebSocket.last();
      if (ws && !ws.accepted && !ws.dropped && ws.readyState !== 3)
        await act(async () => ws.open());
      await act(async () => {
        while (ws?.live && ws.queue.length > 0) {
          const ev = ws.queue.shift() as VenueEvent;
          emitted(ev.seq);
          ws.emit(ev);
        }
      });
      await settle();
      while (pendingLive.length > 0) {
        await act(async () => respondLive(false));
        await settle();
      }
      await act(async () => {
        vi.advanceTimersByTime(31_000);
      });
      await settle();
    }
    expect(pendingLive).toEqual([]);
    check("落ち着いた後", true);
    tally("中継: 試行");
    tally("中継: 記録の件数", log.length);
    tally("中継: 最初に書いてあった件数", Math.floor(log.length * headFrac));
    tally("中継: 落ち着いた時の件数", head);
    tally("中継: WebSocket を開いた回数", FakeWebSocket.all.length);
    checkNothingSent(calls);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
}

describe("V2 中継の居場所と発言", () => {
  it("live の前後・重複・飛び・入れ替わり・切断を混ぜても、画面は記録の先頭からの一続きと一致し、落ち着くと全部に追いつく", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 60, maxLength: 300 }),
        fc.integer({ min: 0, max: 10 }).map((x) => x / 10),
        fc.array(liveOpArb, { minLength: 30, maxLength: 80 }),
        runLive,
      ),
      { numRuns: 250 },
    );
  });
});
