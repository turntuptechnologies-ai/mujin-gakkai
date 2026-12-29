// 会期中の中継を受ける。抜けと重複を出さないため、次の順を守る（Issue #39）
// 1. 先に WebSocket を開き、届いた出来事をためておく（開き終えてから live を読む。開く前の出来事は live に入る）
// 2. live で今の居場所と最近の出来事を受け取る
// 3. ためた分と後から届く分は、seq > lastSeq のものだけを seq の順に 1 回ずつ当てる。seq が飛んだら live を読み直す
// 4. closed が来たら知らせる。切れたら少し待って 1 から開き直す
// 5. 開く前に断られたら（観客の上限・連打止め）、今の様子だけを読んで出し、間隔を延ばしながら開き直す
// 観客からは WebSocket に何も送らない
import type {
  VenueEvent,
  VenueLive,
  VenueMessage,
} from "../../../src/spectator/types";
import { getJson } from "./api";
import { drain, fromLive, type LiveState } from "./venue";

export type LiveHandlers = {
  /** live を読んだとき（読み直しも含む）。present の色や status を使う */
  onLive(live: VenueLive): void;
  /** 当てた結果が変わったとき */
  onState(state: LiveState): void;
  /** {type:"closed"} が届いたとき */
  onClosed(): void;
  /** つながり具合（画面の小さな表示に使う） */
  onConnection(status: "connecting" | "open" | "retrying"): void;
};

export type LiveOptions = {
  /** 切れてから開き直すまで（続けて開けなければ倍にしていき、RETRY_MAX_MS で止める） */
  retryMs?: number;
  /** 読み直した直後にまた飛んでいたとき、次に読み直すまで（続けて読みすぎないため） */
  refetchMs?: number;
};

function wsUrl(conferenceId: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/conferences/${encodeURIComponent(conferenceId)}/venue/ws`;
}

function livePath(conferenceId: string): string {
  return `/api/conferences/${encodeURIComponent(conferenceId)}/venue/live`;
}

function parseMessage(data: unknown): VenueMessage | null {
  if (typeof data !== "string") return null;
  try {
    const m = JSON.parse(data) as VenueMessage;
    if (m && m.type === "closed") return m;
    if (m && m.type === "event" && typeof m.event?.seq === "number") return m;
  } catch {
    // 読めないものは捨てる
  }
  return null;
}

/** 中継を始める。返す関数で止める */
/** 開き直しの間隔の上限 */
const RETRY_MAX_MS = 5 * 60 * 1000;

export function connectLive(
  conferenceId: string,
  h: LiveHandlers,
  opts: LiveOptions = {},
): () => void {
  const retryMs = opts.retryMs ?? 3000;
  const refetchMs = opts.refetchMs ?? 2000;
  let stopped = false;
  let closed = false;
  let ws: WebSocket | null = null;
  let ctrl: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let state: LiveState | null = null;
  let pending: VenueEvent[] = [];
  let fetching = false;
  /** 抜けのために読み直した後、まだ 1 件も当てていない（続けて読み直すときは少し待つ） */
  let refetched = false;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const teardown = () => {
    clearTimer();
    ctrl?.abort();
    ctrl = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        // すでに閉じている
      }
    }
    ws = null;
  };

  /** 続けて開けなかった回数（開けたら 0 に戻す） */
  let failures = 0;

  const retry = () => {
    if (stopped || closed) return;
    teardown();
    h.onConnection("retrying");
    // 断られ続けるとき（観客の上限・連打止め）は、間隔を 5 分まで延ばす。つなげない画面が、
    // 30 秒ごとに求め続けて 1 日の呼び出しの枠を使わないように（#51）
    const delay = Math.min(RETRY_MAX_MS, retryMs * 2 ** Math.min(failures, 7));
    failures++;
    timer = setTimeout(start, delay);
  };

  /**
   * 開く前に断られたとき。閉会していたら開き直さず、そうでなければ待って開き直す。
   * 確かめるために読んだ今の様子は、そのまま画面に出す（観客の上限や連打止めで中継につなげない観客も、
   * つなぎ直すたびの様子は見られるように。読む回数は増やさない。#77）
   */
  const checkThenRetry = () => {
    if (stopped || closed) return;
    teardown();
    const c = new AbortController();
    ctrl = c;
    getJson<VenueLive>(livePath(conferenceId), c.signal).then(
      (live) => {
        if (c.signal.aborted || stopped) return;
        if (live.status === "closing" || live.status === "closed") {
          closed = true;
          h.onLive(live);
          return;
        }
        h.onLive(live);
        h.onState(fromLive(live));
        retry();
      },
      () => {
        if (!c.signal.aborted) retry();
      },
    );
  };

  const process = () => {
    if (!state || fetching) return;
    const r = drain(state, pending);
    pending = r.rest;
    if (r.state !== state) {
      state = r.state;
      refetched = false;
      h.onState(state);
    }
    if (!r.gap) return;
    // 途中が抜けた。読み直す（読み直した直後なら、少し待つ）
    if (refetched) {
      if (timer === null) timer = setTimeout(load, refetchMs);
    } else {
      clearTimer();
      refetched = true;
      load();
    }
  };

  const load = () => {
    if (stopped) return;
    timer = null;
    fetching = true;
    ctrl?.abort();
    const c = new AbortController();
    ctrl = c;
    getJson<VenueLive>(livePath(conferenceId), c.signal).then(
      (live) => {
        if (c.signal.aborted || stopped) return;
        fetching = false;
        state = fromLive(live);
        h.onLive(live);
        h.onState(state);
        if (live.status === "closing" || live.status === "closed") {
          // 閉会の後は届くものが無い。開き直さない
          closed = true;
          teardown();
          return;
        }
        process();
      },
      () => {
        if (c.signal.aborted || stopped) return;
        fetching = false;
        retry();
      },
    );
  };

  function start() {
    if (stopped) return;
    timer = null;
    state = null;
    pending = [];
    fetching = false;
    refetched = false;
    h.onConnection("connecting");
    const socket = new WebSocket(wsUrl(conferenceId));
    ws = socket;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      failures = 0;
      h.onConnection("open");
      load();
    };
    socket.onmessage = (e: MessageEvent) => {
      const m = parseMessage(e.data);
      if (!m) return;
      if (m.type === "closed") {
        closed = true;
        h.onClosed();
        return;
      }
      pending.push(m.event);
      process();
    };
    socket.onclose = () => (opened ? retry() : checkThenRetry());
    socket.onerror = () => {
      // 続いて close が来る
    };
  }

  start();
  return () => {
    stopped = true;
    teardown();
  };
}
