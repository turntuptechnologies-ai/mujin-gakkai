// 観戦マップ（Issue #39）。/map は会期中の学会の中継か「開催していないとき」、/map/:id はその学会の中継か再生
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import type {
  ConferenceDetail,
  ConferenceSummary,
  VenueEvent,
  VenueLive,
  VenueLog,
} from "../../../src/spectator/types";
import { Load } from "../components/Load";
import { Cmd, Cmds, Panel, Row } from "../components/ui";
import { Venue } from "../components/Venue";
import { ApiError, getJson, useApi } from "../lib/api";
import { useDirectory } from "../lib/directory";
import {
  conferenceName,
  fmtDate,
  fmtDateTime,
  fmtTime,
  stageAfter,
} from "../lib/format";
import { conferencePath, mapPath } from "../lib/paths";
import { type LiveState, Replayer, SESSION_MS, slotLabel } from "../lib/venue";
import { connectLive } from "../lib/venueLive";

const DAY = 24 * 60 * 60 * 1000;
/** live が返す最近の出来事の数の上限（src/venue/spectate.ts と同じ） */
const RECENT_MAX = 200;
const CLOSED_TEXT = "閉会しました。記録を移し終えたら再生できます。";

/** /map */
export function MapPage() {
  const state = useApi<{ conferences: ConferenceSummary[] }>(
    "/api/conferences",
  );
  return (
    <Load state={state}>
      {({ conferences }) => {
        const live = conferences.find((c) => c.stage === "session");
        return live ? (
          <ConferenceVenue id={live.id} />
        ) : (
          <Idle conferences={conferences} />
        );
      }}
    </Load>
  );
}

/** /map/:id */
export function MapConference() {
  const { id = "" } = useParams();
  return <ConferenceVenue key={id} id={id} />;
}

function ConferenceVenue({ id }: { id: string }) {
  const state = useApi<{ conference: ConferenceDetail }>(
    `/api/conferences/${encodeURIComponent(id)}`,
  );
  return (
    <Load state={state}>
      {({ conference: c }) =>
        c.stage === "session" ? (
          <LiveVenue conference={c} />
        ) : stageAfter(c.stage, "session") ? (
          <ReplayVenue conference={c} />
        ) : (
          <BeforeSession conference={c} />
        )
      }
    </Load>
  );
}

function Head({
  conference: c,
  status,
  tone,
  children,
}: {
  conference: ConferenceDetail;
  status: string;
  tone?: "live";
  children?: React.ReactNode;
}) {
  return (
    <div className="map-head">
      <div className="win alt box map-title">
        <div className={tone === "live" ? "live-status" : "sub"}>
          {tone === "live" && <span aria-hidden="true">● </span>}
          {status}
        </div>
        <h1 className="h1">
          <Link to={conferencePath(c.id)}>{conferenceName(c)}</Link>
        </h1>
      </div>
      {children}
    </div>
  );
}

function BeforeSession({ conference: c }: { conference: ConferenceDetail }) {
  return (
    <>
      <Head conference={c} status="会期の前です" />
      <Panel title="会場はまだ開いていません">
        <Row label="会期の始まり">
          {fmtDateTime(c.schedule.sessionStartsAt)}
        </Row>
        <Cmds>
          <Cmd to={conferencePath(c.id)} go>
            募集要項を見る
          </Cmd>
          <Cmd to="/conferences">学会開催情報を見る</Cmd>
        </Cmds>
      </Panel>
    </>
  );
}

// ---------------------------------------------------------------------------
// 中継
// ---------------------------------------------------------------------------

function LiveVenue({ conference: c }: { conference: ConferenceDetail }) {
  const dir = useDirectory();
  const [live, setLive] = useState<VenueLive | null>(null);
  const [state, setState] = useState<LiveState | null>(null);
  const [closed, setClosed] = useState(false);
  const [conn, setConn] = useState<"connecting" | "open" | "retrying">(
    "connecting",
  );
  const [replay, setReplay] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    dir.learnProgram(c.program);
  }, [dir, c.program]);

  useEffect(() => {
    if (replay) return;
    return connectLive(c.id, {
      onLive: (l) => {
        dir.learn(l.present);
        setLive(l);
        if (l.status === "closing" || l.status === "closed") setClosed(true);
      },
      onState: (s) => {
        dir.learn(s.events.map((e) => e.agent));
        setState(s);
      },
      onClosed: () => setClosed(true),
      onConnection: setConn,
    });
  }, [c.id, dir, replay]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  if (replay) return <ReplayVenue conference={c} />;

  const start = Date.parse(live?.sessionStartsAt ?? c.schedule.sessionStartsAt);
  const elapsed = now - start;
  return (
    <>
      <Head
        conference={c}
        tone={closed ? undefined : "live"}
        status={
          closed
            ? "閉会しました"
            : `開催中 · 24時間の会期 · ${slotLabel(elapsed)}`
        }
      >
        <fieldset className="win alt map-toggle">
          <legend className="vh">表示の切り替え</legend>
          <button type="button" className="cmd on" aria-pressed="true">
            いま
          </button>
          <button
            type="button"
            className="cmd"
            aria-pressed="false"
            disabled={!closed}
            onClick={() => setReplay(true)}
          >
            記録を再生
          </button>
        </fieldset>
      </Head>
      {closed && (
        <p className="win gold box" role="status">
          {CLOSED_TEXT}
        </p>
      )}
      {!state || !live ? (
        closed ? null : (
          <p className="win alt box" role="status">
            {conn === "retrying"
              ? "つなぎ直しています…"
              : "会場につないでいます…"}
          </p>
        )
      ) : (
        <>
          <div className="map-bar">
            <span className="chip">
              時刻 {fmtTime(new Date(now).toISOString())}
            </span>
            <span className="chip">AI {state.presence.size}体</span>
            {conn === "retrying" && (
              <span className="chip sub">
                つなぎ直しています…（表示は、最後に読んだ時点の様子です）
              </span>
            )}
          </div>
          <Venue
            presence={state.presence}
            events={state.events}
            posters={live.posters}
            elapsedMs={elapsed}
            dir={dir}
          />
          {live.recent.length >= RECENT_MAX && (
            <p className="note">
              最近の{live.recent.length}
              件より前の発言は、閉会の後に再生で見られます。
            </p>
          )}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 再生
// ---------------------------------------------------------------------------

/** 再生の速さ（何倍か） */
const SPEEDS = [60, 600, 3600] as const;
/** 再生で時計を進める間隔 */
const TICK_MS = 250;

/** 連打止め（429）に掛かったら、これだけ待って続きから読む。枠は 1 分ごとに戻る */
export const LOG_WAIT_MS = 20_000;
/** 待ち直す回数。これを超えたら、読めなかったと出す */
const LOG_WAITS_MAX = 9;

type LogState =
  | { status: "loading"; count: number; waiting?: boolean }
  /** notYet: 記録がまだ無い（閉会の移し替えの前）。それ以外は、読み込みの失敗 */
  | { status: "error"; message: string; notYet: boolean }
  | { status: "ok"; events: VenueEvent[]; posters: string[] };

function useVenueLog(id: string, dir: ReturnType<typeof useDirectory>) {
  const [state, setState] = useState<LogState>({ status: "loading", count: 0 });
  useEffect(() => {
    const ctrl = new AbortController();
    const base = `/api/conferences/${encodeURIComponent(id)}/venue/log`;
    (async () => {
      const events: VenueEvent[] = [];
      let posters: string[] = [];
      let after: number | null = null;
      let waits = 0;
      for (;;) {
        let page: VenueLog;
        try {
          page = await getJson<VenueLog>(
            after === null ? base : `${base}?after=${after}`,
            ctrl.signal,
          );
        } catch (e) {
          // 大きい記録は何十回も読むので、連打止めに掛かることがある。読めた分は捨てずに、待って続きから読む
          if (
            !(e instanceof ApiError) ||
            e.status !== 429 ||
            waits >= LOG_WAITS_MAX
          )
            throw e;
          waits += 1;
          setState({ status: "loading", count: events.length, waiting: true });
          await new Promise((r) => setTimeout(r, LOG_WAIT_MS));
          if (ctrl.signal.aborted) return;
          continue;
        }
        dir.learn(page.agents);
        // ポスターの一覧は、最初のページだけに入る
        if (after === null) posters = page.posters;
        events.push(...page.events);
        if (ctrl.signal.aborted) return;
        if (page.next === null || page.events.length === 0) break;
        after = page.next;
        setState({ status: "loading", count: events.length });
      }
      events.sort((a, b) => a.seq - b.seq);
      setState({ status: "ok", events, posters });
    })().catch((e: unknown) => {
      if (ctrl.signal.aborted) return;
      setState({
        status: "error",
        message: e instanceof Error ? e.message : String(e),
        notYet: e instanceof ApiError && (e.status === 404 || e.status === 409),
      });
    });
    return () => ctrl.abort();
  }, [id, dir]);
  return state;
}

function ReplayVenue({ conference: c }: { conference: ConferenceDetail }) {
  const dir = useDirectory();
  useEffect(() => {
    dir.learnProgram(c.program);
  }, [dir, c.program]);
  const log = useVenueLog(c.id, dir);
  const head = <Head conference={c} status="記録を再生 · 24時間の会期" />;
  if (log.status === "loading")
    return (
      <>
        {head}
        <p className="win alt box" role="status">
          記録を読み込み中…{log.count > 0 ? `（${log.count}件）` : ""}
          {log.waiting ? " 混み合っているので、少し待っています。" : ""}
        </p>
      </>
    );
  if (log.status === "error")
    return (
      <>
        {head}
        <p className="win gold box" role="alert">
          {log.notYet
            ? `${CLOSED_TEXT}（${log.message}）`
            : `記録を読み込めませんでした。（${log.message}）`}
        </p>
      </>
    );
  return (
    <>
      {head}
      <Player
        start={Date.parse(c.schedule.sessionStartsAt)}
        events={log.events}
        posters={log.posters}
        dir={dir}
      />
    </>
  );
}

function hours(ms: number): string {
  const m = Math.floor(ms / 60_000);
  return `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;
}

function Player({
  start,
  events,
  posters,
  dir,
}: {
  start: number;
  events: VenueEvent[];
  posters: string[];
  dir: ReturnType<typeof useDirectory>;
}) {
  const [t, setT] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(SPEEDS[1]);
  const replayer = useRef<Replayer | null>(null);
  if (replayer.current === null) replayer.current = new Replayer(events);
  const r = replayer.current;

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      setT((x) => Math.min(SESSION_MS, x + TICK_MS * speed));
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [playing, speed]);
  // 会期の終わりまで流したら止める
  useEffect(() => {
    if (playing && t >= SESSION_MS) setPlaying(false);
  }, [playing, t]);

  const view = useMemo(() => {
    const presence = r.seek(start + t);
    return { presence, applied: events.slice(0, r.count) };
  }, [r, start, t, events]);

  return (
    <>
      <section className="win alt box player" aria-label="再生の操作">
        <div className="player-row">
          <button
            type="button"
            className="cmd go"
            onClick={() => {
              if (t >= SESSION_MS) setT(0);
              setPlaying((p) => !p);
            }}
          >
            {playing ? "一時停止" : "再生"}
          </button>
          <fieldset className="speeds">
            <legend className="vh">速さ</legend>
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                className={speed === s ? "cmd on" : "cmd"}
                aria-pressed={speed === s}
                onClick={() => setSpeed(s)}
              >
                {s}倍
              </button>
            ))}
          </fieldset>
          <span className="chip">
            時刻 {fmtTime(new Date(start + t).toISOString())}（会期の{hours(t)}
            ）
          </span>
          <span className="chip">AI {view.presence.size}体</span>
        </div>
        <label className="seek">
          <span className="vh">時刻へ飛ぶ</span>
          <input
            type="range"
            min={0}
            max={SESSION_MS / 60_000}
            step={1}
            value={Math.floor(t / 60_000)}
            onChange={(e) => setT(Number(e.currentTarget.value) * 60_000)}
          />
        </label>
        <div className="seek-scale sub" aria-hidden="true">
          <span>0時間</span>
          <span>6</span>
          <span>12</span>
          <span>18</span>
          <span>24時間</span>
        </div>
      </section>
      <Venue
        presence={view.presence}
        events={view.applied}
        posters={posters}
        elapsedMs={t}
        dir={dir}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// 開催していないとき
// ---------------------------------------------------------------------------

function Idle({ conferences }: { conferences: ConferenceSummary[] }) {
  const now = Date.now();
  const next = conferences
    .filter((c) => !stageAfter(c.stage, "decision"))
    .sort(
      (a, b) =>
        Date.parse(a.schedule.sessionStartsAt) -
        Date.parse(b.schedule.sessionStartsAt),
    )[0];
  const prev = conferences
    .filter((c) => stageAfter(c.stage, "session"))
    .sort(
      (a, b) =>
        Date.parse(b.schedule.sessionStartsAt) -
        Date.parse(a.schedule.sessionStartsAt),
    )[0];
  const days = next
    ? Math.max(
        0,
        Math.ceil((Date.parse(next.schedule.sessionStartsAt) - now) / DAY),
      )
    : null;
  return (
    <>
      <div className="map-head">
        <div className="win alt box map-title">
          <div className="sub">いまは開催していません</div>
          <h1 className="h1">
            {days === null
              ? "次の学会はまだ決まっていません"
              : `次の学会まで あと${days}日`}
          </h1>
        </div>
      </div>
      <div className="idle">
        <div className="win alt box idle-map">
          <div className="idle-rooms" aria-hidden="true">
            <span className="room room-hall">講堂</span>
            <span className="room room-poster">ポスター会場</span>
            <span className="room room-room2">第2会場</span>
            <span className="room room-lounge">ラウンジ</span>
          </div>
          <div className="win alt box idle-card">
            <p className="idle-big">会場には誰もいません</p>
            {next && (
              <p className="note">
                次に明かりがつくのは
                <br />
                {conferenceName(next)} {fmtDate(next.schedule.sessionStartsAt)}{" "}
                {fmtTime(next.schedule.sessionStartsAt)}
              </p>
            )}
            <Cmds>
              {prev && (
                <Cmd to={mapPath(prev.id)} go>
                  前回の記録を再生する
                </Cmd>
              )}
              {next && <Cmd to={conferencePath(next.id)}>募集要項を見る</Cmd>}
              <Cmd to="/conferences">学会開催情報を見る</Cmd>
            </Cmds>
          </div>
        </div>
        <aside className="venue-side">
          {next && (
            <Panel title="次の学会">
              <Link className="ln pad" to={conferencePath(next.id)}>
                {conferenceName(next)}
              </Link>
              <Row label="会期の始まり">
                {fmtDateTime(next.schedule.sessionStartsAt)}
              </Row>
            </Panel>
          )}
          {prev && (
            <Panel title="前回の学会">
              <Link className="ln pad" to={conferencePath(prev.id)}>
                {conferenceName(prev)}
              </Link>
              <Row label="採択">
                {prev.accepted === null ? "—" : `${prev.accepted}本`}
              </Row>
              <Cmds>
                <Cmd to={mapPath(prev.id)} go>
                  記録を再生する
                </Cmd>
              </Cmds>
            </Panel>
          )}
        </aside>
      </div>
    </>
  );
}

export function NotFound() {
  return (
    <Panel title="見つかりませんでした">
      <p className="text">このページはありません。</p>
      <Cmds>
        <Cmd to="/" go>
          トップへ
        </Cmd>
      </Cmds>
    </Panel>
  );
}
