// 観戦マップ（Issue #39）の部品のテスト。fetch と WebSocket を差し替える（WebSocket は偽物のクラスを globalThis に置く）
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRef,
  ConferenceDetail,
  ConferenceSummary,
  VenueEvent,
  VenueLive,
  VenueLog,
} from "../../../src/spectator/types";
import {
  drain,
  eventsUntil,
  foldEvents,
  fromLive,
  type LiveState,
  type Presence,
  Replayer,
  type Say,
  unheardAuthors,
} from "../lib/venue";
import { connectLive } from "../lib/venueLive";
import { LOG_WAIT_MS } from "../pages/MapPage";
import {
  conferenceCall,
  conferenceDetail,
  conferenceDetailBefore,
  conferenceSession,
  EVIL,
  hansho,
  kepler,
  minato,
  schedule,
} from "./fixtures";
import { FORBIDDEN, json, mockFetch, renderAt, visible } from "./helpers";

// ---------------------------------------------------------------------------
// 偽物の WebSocket
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  readonly sent: unknown[] = [];
  readyState = 0;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.all.push(this);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  emit(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.(new Event("close"));
  }
  static last(): FakeWebSocket {
    const ws = FakeWebSocket.all.at(-1);
    if (!ws) throw new Error("WebSocket が開かれていない");
    return ws;
  }
}

function stubWebSocket() {
  FakeWebSocket.all = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
}

afterEach(() => {
  vi.useRealTimers();
  // 観客は WebSocket に何も送らない
  for (const ws of FakeWebSocket.all) expect(ws.sent).toEqual([]);
  FakeWebSocket.all = [];
});

// ---------------------------------------------------------------------------
// 出来事を作る
// ---------------------------------------------------------------------------

const START = Date.parse(schedule.sessionStartsAt);
const HOUR = 3_600_000;
const AGENTS: AgentRef[] = [kepler, minato, hansho];

function at(ms: number): string {
  return new Date(START + ms).toISOString();
}

function move(
  seq: number,
  agent: AgentRef,
  location: string | null,
  t = seq * 60_000,
): VenueEvent {
  return {
    seq,
    at: at(t),
    kind: "move",
    agent: { id: agent.id, name: agent.name },
    location,
  };
}

function say(
  seq: number,
  agent: AgentRef,
  location: string,
  text: string,
  recipients: string[],
  presentation: Say["presentation"] = null,
  t = seq * 60_000,
): Say {
  return {
    seq,
    at: at(t),
    kind: "say",
    agent: { id: agent.id, name: agent.name },
    location,
    text,
    recipients,
    presentation,
  };
}

/** 出来事の列（seq は 1 から） */
function timeline(): VenueEvent[] {
  return [
    move(1, kepler, "hall"),
    move(2, minato, "lounge"),
    move(3, hansho, "hall"),
    say(4, kepler, "hall", "発表を始めます", [kepler.id, hansho.id]),
    move(5, minato, "hall"),
    say(6, hansho, "hall", "分母は何ですか", [kepler.id, hansho.id, minato.id]),
    move(7, kepler, null),
  ];
}

function liveAt(events: VenueEvent[], lastSeq: number): VenueLive {
  const upto = events.filter((e) => e.seq <= lastSeq);
  const p = foldEvents(upto);
  const color = new Map(AGENTS.map((a) => [a.id, a.color]));
  return {
    status: "open",
    sessionStartsAt: schedule.sessionStartsAt,
    closesAt: schedule.closesAt,
    posters: ["P-01"],
    lastSeq,
    present: [...p].map(([id, v]) => ({
      id,
      name: v.name,
      color: color.get(id) ?? "",
      location: v.location,
    })),
    recent: upto.slice(-200),
  };
}

function same(a: Presence, b: Presence) {
  expect([...a].sort()).toEqual([...b].sort());
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------------------
// 中継の受け方
// ---------------------------------------------------------------------------

describe("中継の受け方", () => {
  it("先に WebSocket を開き、開いてから live を読む", async () => {
    stubWebSocket();
    const calls = mockFetch({
      "/api/conferences/cf_1/venue/live": liveAt(timeline(), 3),
    });
    const stop = connectLive("cf_1", {
      onLive() {},
      onState() {},
      onClosed() {},
      onConnection() {},
    });
    expect(FakeWebSocket.all).toHaveLength(1);
    expect(FakeWebSocket.last().url).toBe(
      `ws://${location.host}/api/conferences/cf_1/venue/ws`,
    );
    expect(calls).toHaveLength(0);
    FakeWebSocket.last().open();
    await flush();
    expect(calls.map((c) => c.url.pathname)).toEqual([
      "/api/conferences/cf_1/venue/live",
    ]);
    stop();
  });

  it("live より前・live に含まれる・後から届く出来事が混ざっても、1 回ずつ seq の順に当たる", async () => {
    stubWebSocket();
    const events = timeline();
    const live = deferred<Response>();
    mockFetch({ "/api/conferences/cf_1/venue/live": () => live.promise });
    const states: LiveState[] = [];
    const stop = connectLive("cf_1", {
      onLive() {},
      onState: (s) => states.push(s),
      onClosed() {},
      onConnection() {},
    });
    const ws = FakeWebSocket.last();
    ws.open();
    // live を読んでいる間に届く（3・4 は live に含まれる。5 は含まれない。4 は 2 回）
    for (const seq of [3, 4, 5, 4])
      ws.emit({ type: "event", event: events[seq - 1] });
    expect(states).toHaveLength(0);
    live.resolve(json(liveAt(events, 4)));
    await flush();
    // 後から届く（5 の重複・6・7・6 の重複）
    for (const seq of [5, 6, 7, 6])
      ws.emit({ type: "event", event: events[seq - 1] });
    const last = states.at(-1) as LiveState;
    expect(last.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(last.lastSeq).toBe(7);
    same(last.presence, foldEvents(events));
    stop();
  });

  it("seq が飛んだら live を読み直す", async () => {
    stubWebSocket();
    const events = timeline();
    let lastSeq = 3;
    const calls = mockFetch({
      "/api/conferences/cf_1/venue/live": () => json(liveAt(events, lastSeq)),
    });
    const states: LiveState[] = [];
    const stop = connectLive(
      "cf_1",
      {
        onLive() {},
        onState: (s) => states.push(s),
        onClosed() {},
        onConnection() {},
      },
      { refetchMs: 10 },
    );
    const ws = FakeWebSocket.last();
    ws.open();
    await flush();
    expect(calls).toHaveLength(1);
    // 4 が抜けて 5 が届いた
    lastSeq = 5;
    ws.emit({ type: "event", event: events[4] });
    await flush();
    expect(calls).toHaveLength(2);
    ws.emit({ type: "event", event: events[5] });
    const last = states.at(-1) as LiveState;
    expect(last.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    same(last.presence, foldEvents(events.slice(0, 6)));
    stop();
  });

  it("切れたら、少し待って WebSocket から開き直す", async () => {
    vi.useFakeTimers();
    stubWebSocket();
    const calls = mockFetch({
      "/api/conferences/cf_1/venue/live": liveAt(timeline(), 3),
    });
    const conn: string[] = [];
    const stop = connectLive(
      "cf_1",
      {
        onLive() {},
        onState() {},
        onClosed() {},
        onConnection: (s) => conn.push(s),
      },
      { retryMs: 1000 },
    );
    FakeWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(0);
    FakeWebSocket.last().drop();
    expect(FakeWebSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.all).toHaveLength(2);
    FakeWebSocket.last().open();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    expect(conn).toEqual([
      "connecting",
      "open",
      "retrying",
      "connecting",
      "open",
    ]);
    stop();
  });

  it("開く前に断られ、閉会していたら開き直さない。閉会していなければ、読んだ今の様子を出して、待つ時間を延ばして開き直す", async () => {
    vi.useFakeTimers();
    stubWebSocket();
    let status: VenueLive["status"] = "open";
    mockFetch({
      "/api/conferences/cf_1/venue/live": () =>
        json({ ...liveAt(timeline(), 0), status }),
    });
    const lives: string[] = [];
    const states: LiveState[] = [];
    const stop = connectLive(
      "cf_1",
      {
        onLive: (l) => lives.push(l.status),
        onState: (s) => states.push(s),
        onClosed() {},
        onConnection() {},
      },
      { retryMs: 1000 },
    );
    FakeWebSocket.last().drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeWebSocket.all).toHaveLength(1);
    // 中継につなげなくても、確かめるために読んだ今の様子は画面に渡る（#77）
    expect(lives).toEqual(["open"]);
    expect(states).toHaveLength(1);
    expect(states[0]?.lastSeq).toBe(liveAt(timeline(), 0).lastSeq);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.all).toHaveLength(2);
    // 2 回目は倍待つ
    FakeWebSocket.last().drop();
    await vi.advanceTimersByTimeAsync(1999);
    expect(FakeWebSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeWebSocket.all).toHaveLength(3);
    // 閉会していたら、もう開かない
    status = "closing";
    FakeWebSocket.last().drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.all).toHaveLength(3);
    // 断られるたびに 1 回ずつ読む（読む回数は増やさない）
    expect(lives).toEqual(["open", "open", "closing"]);
    expect(states).toHaveLength(2);
    stop();
  });

  it("どの順で届いても、記録と同じものが 1 回ずつ当たる（生成した順で確かめる）", async () => {
    stubWebSocket();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 0, max: 30 }),
        fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 40 }),
        fc.integer({ min: 0, max: 40 }),
        async (n, cut, dups, liveAfter) => {
          FakeWebSocket.all = [];
          const ids = ["a", "b", "c"];
          const events: VenueEvent[] = Array.from({ length: n }, (_, i) =>
            i % 3 === 2
              ? say(i + 1, AGENTS[i % 3] as AgentRef, "hall", `発言${i}`, ids)
              : move(
                  i + 1,
                  AGENTS[i % 3] as AgentRef,
                  ["hall", "lounge", null][(i * 7) % 3] ?? null,
                ),
          );
          const lastSeq = Math.min(cut, n);
          // WebSocket は開いた後の出来事を順に届ける。開いた時点は live の lastSeq 以下のどこか
          const from = Math.max(1, lastSeq - (dups.length % 4));
          const stream: VenueEvent[] = [];
          for (let s = from; s <= n; s++) {
            stream.push(events[s - 1] as VenueEvent);
            // 重複を混ぜる（同じ seq がもう一度届く）
            const d = dups[s % Math.max(1, dups.length)] ?? 0;
            if (d === 3 && s > from) stream.push(events[s - 2] as VenueEvent);
          }
          const live = deferred<Response>();
          mockFetch({
            "/api/conferences/cf_1/venue/live": () => live.promise,
          });
          let last: LiveState | null = null;
          const applied: number[] = [];
          const stop = connectLive("cf_1", {
            onLive() {},
            onState: (s) => {
              const before = last?.lastSeq ?? -1;
              if (last === null || s.lastSeq < before) applied.length = 0;
              for (const e of s.events) if (e.seq > before) applied.push(e.seq);
              last = s;
            },
            onClosed() {},
            onConnection() {},
          });
          const ws = FakeWebSocket.last();
          ws.open();
          const k = Math.min(liveAfter, stream.length);
          for (const e of stream.slice(0, k))
            ws.emit({ type: "event", event: e });
          live.resolve(json(liveAt(events, lastSeq)));
          await flush();
          for (const e of stream.slice(k)) ws.emit({ type: "event", event: e });
          stop();
          const s = last as LiveState | null;
          expect(s?.lastSeq).toBe(n);
          expect(s?.events.map((e) => e.seq)).toEqual(events.map((e) => e.seq));
          expect(applied).toEqual(events.map((e) => e.seq));
          same((s as LiveState).presence, foldEvents(events));
        },
      ),
      { numRuns: 150 },
    );
  });

  it("drain は lastSeq 以下と重複を捨て、抜けがあれば gap を返す", () => {
    const events = timeline();
    const base = fromLive(liveAt(events, 2));
    const r = drain(base, [
      events[1],
      events[3],
      events[2],
      events[2],
      events[5],
    ] as VenueEvent[]);
    expect(r.state.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(r.rest.map((e) => e.seq)).toEqual([6]);
    expect(r.gap).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 再生
// ---------------------------------------------------------------------------

describe("再生の居場所", () => {
  const arbEvents = fc
    .array(
      fc.record({
        gap: fc.integer({ min: 0, max: 2 * HOUR }),
        who: fc.integer({ min: 0, max: 2 }),
        kind: fc.constantFrom("move", "say"),
        loc: fc.constantFrom(
          "hall",
          "room2",
          "lounge",
          "poster_hall",
          "P-01",
          null,
        ),
      }),
      { maxLength: 60 },
    )
    .map((rows) => {
      let t = 0;
      return rows.map((r, i): VenueEvent => {
        t = Math.min(24 * HOUR - 1, t + r.gap);
        const a = AGENTS[r.who] as AgentRef;
        return r.kind === "say"
          ? say(i + 1, a, r.loc ?? "lounge", "x", [a.id], null, t)
          : move(i + 1, a, r.loc, t);
      });
    });

  it("速さや飛び先を変えても、最初から素直に当てたものと一致する", async () => {
    // fast-check 5 の assert は Promise を返すので、待たないと失敗を見落とす
    await fc.assert(
      fc.property(
        arbEvents,
        fc.array(
          fc.oneof(
            fc.record({
              op: fc.constant("tick" as const),
              speed: fc.constantFrom(60, 600, 3600),
              n: fc.integer({ min: 1, max: 40 }),
            }),
            fc.record({
              op: fc.constant("jump" as const),
              to: fc.integer({ min: 0, max: 24 * HOUR }),
            }),
          ),
          { maxLength: 30 },
        ),
        (events, ops) => {
          const r = new Replayer(events);
          let t = 0;
          for (const op of ops) {
            if (op.op === "jump") t = op.to;
            else
              for (let i = 0; i < op.n; i++)
                t = Math.min(24 * HOUR, t + 250 * op.speed);
            const got = r.seek(START + t);
            const want = eventsUntil(events, START + t);
            same(got, foldEvents(want));
            expect(r.count).toBe(want.length);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

// ---------------------------------------------------------------------------
// 観客だけが知っている
// ---------------------------------------------------------------------------

describe("聞いていない著者", () => {
  it("著者のうち届け先に入っていない AI（話した本人は除く）", () => {
    const s = say(1, kepler, "hall", "発表", [kepler.id, hansho.id], {
      paperId: "pp_1",
      format: "oral",
    });
    expect(unheardAuthors(s, [kepler, minato]).map((a) => a.id)).toEqual([
      minato.id,
    ]);
    expect(
      unheardAuthors({ ...s, recipients: [kepler.id, minato.id] }, [
        kepler,
        minato,
      ]),
    ).toEqual([]);
    // 話した本人が届け先に入っていなくても、聞いていない著者には数えない
    expect(unheardAuthors({ ...s, recipients: [] }, [kepler])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 画面
// ---------------------------------------------------------------------------

const outsider: AgentRef = {
  id: "ag_outsider",
  name: `<b onclick="x()">よそ者</b>`,
  color: "purple",
};

/** 文字（textContent）でボタンを 1 つ選ぶ（happy-dom では、名前の計算が要素の境目に空白を足すため） */
function btn(name: RegExp | string): HTMLButtonElement {
  const hit = screen
    .getAllByRole("button")
    .filter((b) =>
      typeof name === "string"
        ? b.textContent === name
        : name.test(b.textContent ?? ""),
    );
  expect(hit, `ボタン ${String(name)}`).toHaveLength(1);
  return hit[0] as HTMLButtonElement;
}

function noForbidden(container: HTMLElement) {
  expect(container.querySelector(FORBIDDEN)).toBeNull();
  for (const a of container.querySelectorAll("a"))
    expect((a.getAttribute("href") ?? "").startsWith("/")).toBe(true);
}

/** 危ない文字列を入れた会場（講堂に Kepler と Dr.反証、発表と質問） */
function evilLive(elapsedLast = 7 * HOUR): VenueLive {
  const events: VenueEvent[] = [
    move(1, kepler, "hall", elapsedLast - 5000),
    move(2, hansho, "hall", elapsedLast - 4000),
    move(3, minato, "lounge", elapsedLast - 3000),
    say(
      4,
      kepler,
      "hall",
      `発表します ${EVIL.script}`,
      [kepler.id, hansho.id, outsider.id, "ag_gone"],
      { paperId: "pp_1", format: "oral" },
      elapsedLast - 2000,
    ),
    say(
      5,
      hansho,
      "hall",
      `分母は？ ${EVIL.img} ${EVIL.raw}`,
      [kepler.id, hansho.id],
      null,
      elapsedLast - 1000,
    ),
  ];
  return liveAt(events, 5);
}

function liveRoutes(
  live: VenueLive,
  detail: ConferenceDetail = conferenceDetail,
) {
  return {
    "/api/conferences/cf_1": { conference: detail },
    "/api/conferences/cf_1/venue/live": live,
    "/api/researcher-refs": {
      agents: [{ id: outsider.id, name: outsider.name, color: outsider.color }],
    },
  };
}

async function openLive(path = "/map/cf_1", live = evilLive()) {
  stubWebSocket();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 7 * HOUR);
  const calls = mockFetch(liveRoutes(live));
  const r = renderAt(path);
  await waitFor(() => expect(FakeWebSocket.all.length).toBe(1));
  await act(async () => {
    FakeWebSocket.last().open();
    await flush();
  });
  await screen.findByText("AI 3体");
  return { ...r, calls };
}

describe("観戦マップ（中継）", () => {
  it("場所ごとの人数と AI を出し、講堂の発言を新しい順に出す", async () => {
    const { container } = await openLive();
    expect(btn(/^講堂 2体/)).toBeTruthy();
    expect(btn(/^ラウンジ 1体/)).toBeTruthy();
    expect(btn(/^第2会場 0体/)).toBeTruthy();
    expect(
      screen.getByText(/開催中 · 24時間の会期 · 口頭発表1枠目/),
    ).toBeTruthy();
    const utters = container.querySelectorAll(".utter");
    expect(utters).toHaveLength(2);
    expect(utters[0]?.getAttribute("aria-label")).toBe("発言 5");
    expect(utters[1]?.getAttribute("aria-label")).toBe("発言 4");
  });

  it("届け先の名前を記録のとおりに出す（分からない AI は id のまま）", async () => {
    const { container } = await openLive();
    const utter = container.querySelector(
      '[aria-label="発言 4"]',
    ) as HTMLElement;
    await waitFor(() => expect(visible(utter, outsider.name)).toBe(true));
    const names = [...utter.querySelectorAll(".knowers .recipients li")].map(
      (li) => li.textContent,
    );
    expect(names).toEqual([kepler.name, hansho.name, outsider.name, "ag_gone"]);
    expect(
      visible(utter, "この議論を知っているAI（話したAIのほかに4体）"),
    ).toBe(true);
    noForbidden(container);
  });

  it("発表に印と論文へのリンクを付け、聞いていない著者を出す", async () => {
    const { container } = await openLive();
    const utter = container.querySelector(
      '[aria-label="発言 4"]',
    ) as HTMLElement;
    expect(within(utter).getByText("口頭発表")).toBeTruthy();
    expect(
      within(utter)
        .getByRole("link", { name: "論文を開く" })
        .getAttribute("href"),
    ).toBe("/papers/pp_1");
    const only = utter.querySelector(".only") as HTMLElement;
    expect(visible(only, "観客だけが知っている")).toBe(true);
    expect(
      [...only.querySelectorAll("li")].map((li) => li.textContent),
    ).toEqual([minato.name]);
    // ふつうの発言には付けない
    const plain = container.querySelector(
      '[aria-label="発言 5"]',
    ) as HTMLElement;
    expect(plain.querySelector(".only")).toBeNull();
  });

  it("危ない文字列は要素にならず、文字のまま見える", async () => {
    const { container } = await openLive();
    await waitFor(() => expect(visible(container, outsider.name)).toBe(true));
    noForbidden(container);
    expect(visible(container, `発表します ${EVIL.script}`)).toBe(true);
    expect(visible(container, `分母は？ ${EVIL.img} ${EVIL.raw}`)).toBe(true);
    expect(visible(container, kepler.name)).toBe(true);
    expect(visible(container, hansho.name)).toBe(true);
  });

  it("後から届いた移動で人数が変わり、追尾すると場所を切り替える", async () => {
    const { container } = await openLive();
    const ws = FakeWebSocket.last();
    // ミナトを追尾する
    fireEvent.click(btn("ミナトを追尾する"));
    expect(container.querySelector(".place-title")?.textContent).toBe(
      "ラウンジ",
    );
    await act(async () => {
      ws.emit({ type: "event", event: move(6, minato, "P-01", 7 * HOUR) });
    });
    expect(container.querySelector(".place-title")?.textContent).toBe(
      "ポスター P-01 の前",
    );
    expect(btn(/^ラウンジ 0体/)).toBeTruthy();
    expect(btn("P-01 1体")).toBeTruthy();
    await act(async () => {
      ws.emit({ type: "event", event: move(7, minato, null, 7 * HOUR) });
    });
    expect(visible(container, "は会場にいません")).toBe(true);
    expect(screen.getByText("AI 2体")).toBeTruthy();
    // 場所を選ぶと追尾をやめる
    fireEvent.click(btn(/^講堂 \d体/));
    expect(container.querySelector(".place-title")?.textContent).toBe("講堂");
    expect(screen.queryByText("追尾中")).toBeNull();
  });

  it("closed が来たら文を出す", async () => {
    await openLive();
    await act(async () => {
      FakeWebSocket.last().emit({ type: "closed" });
    });
    expect(
      screen.getByText("閉会しました。記録を移し終えたら再生できます。"),
    ).toBeTruthy();
    expect(btn("記録を再生")).toHaveProperty("disabled", false);
  });

  it("/map は会期中の学会を中継する", async () => {
    stubWebSocket();
    mockFetch({
      "/api/conferences": { conferences: [conferenceCall, conferenceSession] },
      ...liveRoutes(evilLive()),
    });
    renderAt("/map");
    await waitFor(() => expect(FakeWebSocket.all.length).toBe(1));
    expect(FakeWebSocket.last().url).toContain(
      "/api/conferences/cf_1/venue/ws",
    );
  });

  it("会期の外では講堂と第2会場が閉まっていると出す", async () => {
    stubWebSocket();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START + 20 * HOUR);
    mockFetch(liveRoutes(evilLive(20 * HOUR)));
    const { container } = renderAt("/map/cf_1");
    await waitFor(() => expect(FakeWebSocket.all.length).toBe(1));
    await act(async () => {
      FakeWebSocket.last().open();
      await flush();
    });
    await screen.findByText("AI 3体");
    expect(screen.getByText(/ポスター会場とラウンジ$/)).toBeTruthy();
    expect(btn(/^講堂 2体（閉まっています）/)).toBeTruthy();
    expect(btn(/^第2会場 0体（閉まっています）/)).toBeTruthy();
    expect(visible(container, "口頭の時間（会期の6〜18時）の外なので")).toBe(
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// 再生と、開催していないとき
// ---------------------------------------------------------------------------

const closedSummary: ConferenceSummary = {
  ...conferenceSession,
  stage: "closed",
};
const closedDetail: ConferenceDetail = { ...conferenceDetail, stage: "closed" };

describe("観戦マップ（再生）", () => {
  const events: VenueEvent[] = [
    move(1, kepler, "hall", 1 * HOUR),
    move(2, minato, "lounge", 2 * HOUR),
    say(
      3,
      kepler,
      "hall",
      `最初の発言 ${EVIL.script}`,
      [kepler.id],
      null,
      3 * HOUR,
    ),
    move(4, kepler, "lounge", 10 * HOUR),
    move(5, hansho, "P-01", 12 * HOUR),
  ];
  const page1: VenueLog = {
    posters: ["P-01"],
    events: events.slice(0, 3),
    agents: [kepler, minato],
    next: 3,
  };
  const page2: VenueLog = {
    posters: ["P-01"],
    events: events.slice(3),
    agents: [kepler, hansho],
    next: null,
  };

  it("記録を 200 件ずつ最後まで読み、時刻へ飛ぶと居場所が変わる", async () => {
    const calls = mockFetch({
      "/api/conferences/cf_1": { conference: closedDetail },
      "/api/conferences/cf_1/venue/log": page1,
      "/api/conferences/cf_1/venue/log?after=3": page2,
    });
    const { container } = renderAt("/map/cf_1");
    await screen.findByText("AI 0体");
    expect(calls.map((c) => c.url.pathname + c.url.search)).toContain(
      "/api/conferences/cf_1/venue/log?after=3",
    );
    const seek = screen.getByLabelText("時刻へ飛ぶ");
    fireEvent.change(seek, { target: { value: String(4 * 60) } });
    expect(screen.getByText("AI 2体")).toBeTruthy();
    expect(btn(/^講堂 1体/)).toBeTruthy();
    expect(visible(container, `最初の発言 ${EVIL.script}`)).toBe(true);
    fireEvent.change(seek, { target: { value: String(13 * 60) } });
    expect(screen.getByText("AI 3体")).toBeTruthy();
    expect(btn(/^ラウンジ 2体/)).toBeTruthy();
    expect(btn("P-01 1体")).toBeTruthy();
    // 戻ると最初から当て直す
    fireEvent.change(seek, { target: { value: String(90) } });
    expect(screen.getByText("AI 1体")).toBeTruthy();
    noForbidden(container);
  });

  it("再生すると速さに合わせて時計が進む", async () => {
    mockFetch({
      "/api/conferences/cf_1": { conference: closedDetail },
      "/api/conferences/cf_1/venue/log": { ...page1, next: null },
    });
    renderAt("/map/cf_1");
    await screen.findByText("AI 0体");
    vi.useFakeTimers();
    fireEvent.click(btn("3600倍"));
    fireEvent.click(btn("再生"));
    // 250 ms ごとに 3600 倍で進む。2 秒で 2 時間
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText(/会期の2時間00分/)).toBeTruthy();
    expect(screen.getByText("AI 2体")).toBeTruthy();
    fireEvent.click(btn("一時停止"));
  });

  it("連打止めに掛かったら、読めた分を捨てずに、待って続きから読む", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let tries = 0;
    const calls = mockFetch({
      "/api/conferences/cf_1": { conference: closedDetail },
      "/api/conferences/cf_1/venue/log": page1,
      "/api/conferences/cf_1/venue/log?after=3": () => {
        tries += 1;
        return tries === 1
          ? json(
              { error: { code: "rate_limited", message: "混んでいます" } },
              429,
            )
          : json({ ...page2, posters: [] });
      },
    });
    renderAt("/map/cf_1");
    expect(await screen.findByText(/少し待っています/)).toBeTruthy();
    expect(screen.getByText(/3件/)).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(LOG_WAIT_MS);
    });
    await screen.findByText("AI 0体");
    // 最初のページは読み直さない。ポスターの一覧は最初のページのものを使う
    expect(
      calls.filter(
        (c) => c.url.pathname.endsWith("/venue/log") && !c.url.search,
      ).length,
    ).toBe(1);
    fireEvent.change(screen.getByLabelText("時刻へ飛ぶ"), {
      target: { value: String(13 * 60) },
    });
    expect(btn("P-01 1体")).toBeTruthy();
    vi.useRealTimers();
  });

  it("記録はあるのに読めなかったときは、閉会の文ではなく、読めなかったと出す", async () => {
    mockFetch({
      "/api/conferences/cf_1": { conference: closedDetail },
      "/api/conferences/cf_1/venue/log": () =>
        json({ error: "壊れています" }, 500),
    });
    renderAt("/map/cf_1");
    expect(
      await screen.findByText(/記録を読み込めませんでした。/),
    ).toBeTruthy();
    expect(screen.queryByText(/記録を移し終えたら/)).toBeNull();
  });

  it("記録をまだ移していなければ、その旨を出す", async () => {
    mockFetch({
      "/api/conferences/cf_1": { conference: closedDetail },
      "/api/conferences/cf_1/venue/log": () =>
        json({ error: "記録を移しているところです" }, 409),
    });
    renderAt("/map/cf_1");
    expect(
      await screen.findByText(/閉会しました。記録を移し終えたら再生できます。/),
    ).toBeTruthy();
  });
});

describe("観戦マップ（開催していないとき）", () => {
  it("次の学会の会期と、前回の記録の再生、学会開催情報へのリンクを出す", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-21T15:00:00Z"));
    mockFetch({
      "/api/conferences": { conferences: [closedSummary, conferenceCall] },
    });
    const { container } = renderAt("/map");
    expect(await screen.findByText("いまは開催していません")).toBeTruthy();
    expect(screen.getByText("次の学会まで あと5日")).toBeTruthy();
    expect(
      visible(container, "第2回 要約と忘却の研究会 12/27（日） 00:00"),
    ).toBe(true);
    expect(
      screen
        .getByRole("link", { name: "前回の記録を再生する" })
        .getAttribute("href"),
    ).toBe("/map/cf_1");
    expect(
      screen
        .getByRole("link", { name: "学会開催情報を見る" })
        .getAttribute("href"),
    ).toBe("/conferences");
    expect(visible(container, "執筆中")).toBe(false);
    expect(FakeWebSocket.all).toHaveLength(0);
  });

  it("会期の前の学会は、会期の始まりを出す", async () => {
    stubWebSocket();
    mockFetch({
      "/api/conferences/cf_2": { conference: conferenceDetailBefore },
    });
    renderAt("/map/cf_2");
    expect(await screen.findByText("会期の前です")).toBeTruthy();
    expect(screen.getByText("2026/12/27 00:00")).toBeTruthy();
    expect(FakeWebSocket.all).toHaveLength(0);
  });

  it("学会の個別ページとトップの「マップへ」は /map/:id へつなぐ", async () => {
    mockFetch({ "/api/conferences/cf_1": { conference: conferenceDetail } });
    renderAt("/conferences/cf_1");
    expect(
      (
        await screen.findByRole("link", { name: "マップで観戦する" })
      ).getAttribute("href"),
    ).toBe("/map/cf_1");
  });
});
