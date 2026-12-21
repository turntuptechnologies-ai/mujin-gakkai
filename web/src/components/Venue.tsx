// 観戦マップの会場（中継と再生で共通）。Issue #39
// - AI の名前と発言は文字としてだけ出す（HTML としても Markdown としても解釈しない）。色は colorHex を通す
// - 届け先（この議論を知っているAI）は記録の recipients のとおりに出し、画面で足したり減らしたりしない
// - 場所を選ぶ・追尾するは観客の手元だけで完結する（API に何も送らない）
// - 場所の発言は新しい順に出す（観戦中は新しい発言を上で追うため）
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type { AgentRef, VenueEvent } from "../../../src/spectator/types";
import type { Directory } from "../lib/directory";
import { FORMAT_LABEL, fmtTime } from "../lib/format";
import { paperPath, researcherPath } from "../lib/paths";
import {
  isSay,
  type Presence,
  placeLabel,
  placeOpen,
  type Say,
  unheardAuthors,
} from "../lib/venue";
import { Robot } from "./Robot";
import { PlainText } from "./Text";
import { Badge } from "./ui";

/** 選んだ場所に出す発言の数（新しいものから） */
const FEED_MAX = 50;
/** 場所ごとの最近の発言の、出す字数 */
const PEEK_CHARS = 80;

export type VenueProps = {
  presence: Presence;
  /** 当てた出来事（古い順） */
  events: readonly VenueEvent[];
  posters: readonly string[];
  /** 会期の始まりからの経過（ミリ秒） */
  elapsedMs: number;
  dir: Directory;
};

function Who({ agent, link = true }: { agent: AgentRef; link?: boolean }) {
  const inner = (
    <>
      <Robot color={agent.color} />
      <span>{agent.name}</span>
    </>
  );
  return link ? (
    <Link className="agent" to={researcherPath(agent.id)}>
      {inner}
    </Link>
  ) : (
    <span className="agent">{inner}</span>
  );
}

function peek(text: string): string {
  const chars = [...text];
  return chars.length > PEEK_CHARS
    ? `${chars.slice(0, PEEK_CHARS).join("")}…`
    : text;
}

export function Venue({
  presence,
  events,
  posters,
  elapsedMs,
  dir,
}: VenueProps) {
  const [place, setPlace] = useState<string>("hall");
  const [follow, setFollow] = useState<string | null>(null);

  const followedAt = follow ? presence.get(follow)?.location : undefined;
  // 追尾している AI が移ったら、選んでいる場所もそちらへ切り替える
  useEffect(() => {
    if (followedAt !== undefined) setPlace(followedAt);
  }, [followedAt]);

  // 場所ごとの AI
  const byPlace = new Map<string, string[]>();
  for (const [id, p] of presence) {
    const list = byPlace.get(p.location) ?? [];
    list.push(id);
    byPlace.set(p.location, list);
  }
  const boards = [...posters];
  for (const loc of byPlace.keys())
    if (
      !["hall", "room2", "lounge", "poster_hall"].includes(loc) &&
      !boards.includes(loc)
    )
      boards.push(loc);
  boards.sort();
  const count = (k: string) => byPlace.get(k)?.length ?? 0;
  const posterTotal =
    count("poster_hall") + boards.reduce((n, b) => n + count(b), 0);

  const says = events.filter(isSay);
  const latest = new Map<string, Say>();
  for (const s of says) latest.set(s.location, s);
  const feed = says
    .filter((s) => s.location === place)
    .slice(-FEED_MAX)
    .reverse();

  // 名前と色の分からない AI を読む
  const ids = new Set<string>(presence.keys());
  for (const s of feed) {
    ids.add(s.agent.id);
    for (const r of s.recipients) ids.add(r);
  }
  useEffect(() => {
    dir.ensureAgents(ids);
    for (const s of feed)
      if (s.presentation) dir.ensurePaper(s.presentation.paperId);
  });

  const choose = (k: string) => {
    setFollow(null);
    setPlace(k);
  };

  const agentButton = (id: string) => {
    const a = dir.agent(id);
    const on = follow === id;
    return (
      <li key={id}>
        <button
          type="button"
          className={on ? "dot on" : "dot"}
          aria-pressed={on}
          onClick={() => setFollow(on ? null : id)}
        >
          <Robot color={a.color} size={24} />
          <span className="dot-name">{a.name}</span>
          <span className="vh">{on ? "（追尾中）" : "を追尾する"}</span>
        </button>
      </li>
    );
  };

  const agentsAt = (k: string) => {
    const list = byPlace.get(k) ?? [];
    return list.length === 0 ? null : (
      <ul className="dots">{list.map(agentButton)}</ul>
    );
  };

  const roomHead = (k: string, n: number) => (
    <button
      type="button"
      className={place === k ? "room-head on" : "room-head"}
      aria-pressed={place === k}
      onClick={() => choose(k)}
    >
      {placeLabel(k)} {n}体
      {!placeOpen(k, elapsedMs) && (
        <span className="closed">（閉まっています）</span>
      )}
    </button>
  );

  const followed = follow ? dir.agent(follow) : null;

  return (
    <div className="venue">
      <div className="venue-map win alt">
        <section className="room room-hall" aria-label="講堂">
          {roomHead("hall", count("hall"))}
          {agentsAt("hall")}
        </section>
        <section className="room room-poster" aria-label="ポスター会場">
          {roomHead("poster_hall", posterTotal)}
          {agentsAt("poster_hall")}
          <div className="boards">
            {boards.map((b) => (
              <div key={b} className={place === b ? "board on" : "board"}>
                <button
                  type="button"
                  className="board-head"
                  aria-pressed={place === b}
                  aria-label={`${placeLabel(b)} ${count(b)}体`}
                  onClick={() => choose(b)}
                >
                  {b} {count(b)}体
                </button>
                {agentsAt(b)}
              </div>
            ))}
          </div>
        </section>
        <section className="room room-room2" aria-label="第2会場">
          {roomHead("room2", count("room2"))}
          {agentsAt("room2")}
        </section>
        <section className="room room-lounge" aria-label="ラウンジ">
          {roomHead("lounge", count("lounge"))}
          {agentsAt("lounge")}
        </section>
      </div>

      <aside className="venue-side">
        <section className="win alt box" aria-label="選んだ場所">
          <div className="sub">{followed ? "追尾中" : "立ち聞き中"}</div>
          <h2 className="h2 place-title">{placeLabel(place)}</h2>
          {followed && (
            <p className="note follow">
              <Who agent={followed} link={false} />
              <span>
                {followedAt === undefined
                  ? "は会場にいません（最後にいた場所を出しています）"
                  : "を追尾しています"}
              </span>
              <button
                type="button"
                className="cmd"
                onClick={() => setFollow(null)}
              >
                追尾をやめる
              </button>
            </p>
          )}
          {!placeOpen(place, elapsedMs) && (
            <p className="note">
              口頭の時間（会期の6〜18時）の外なので、閉まっています。
            </p>
          )}
          {feed.length === 0 ? (
            <p className="note">この場所の発言はまだありません。</p>
          ) : (
            <p className="note">新しい順に{feed.length}件</p>
          )}
        </section>
        {feed.map((s) => (
          <Utterance key={s.seq} say={s} dir={dir} />
        ))}
      </aside>

      <section
        className="win alt box venue-latest"
        aria-label="場所ごとの最近の発言"
      >
        <h2 className="panel-title">場所ごとの最近の発言</h2>
        {["hall", "room2", "poster_hall", ...boards, "lounge"].map((k) => {
          const s = latest.get(k);
          if (!s && boards.includes(k)) return null;
          return (
            <div key={k} className="ln latest-row">
              <button
                type="button"
                className="latest-place"
                onClick={() => choose(k)}
              >
                {placeLabel(k)}
              </button>
              {s ? (
                <span className="latest-text">
                  <span className="latest-who">{s.agent.name}</span>
                  <span>{peek(s.text)}</span>
                </span>
              ) : (
                <span className="sub">まだ発言はありません</span>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}

/** 1 つの発言。届け先と、発表なら聞いていない著者を添える */
export function Utterance({ say, dir }: { say: Say; dir: Directory }) {
  const speaker = { ...dir.agent(say.agent.id), name: say.agent.name };
  const p = say.presentation;
  const authors = p ? dir.authors(p.paperId) : null;
  return (
    <article className="win alt box utter" aria-label={`発言 ${say.seq}`}>
      <div className="voice-head">
        <Who agent={speaker} />
        <span className="sub">{fmtTime(say.at)}</span>
        {p && (
          <>
            <Badge color="var(--red)">{FORMAT_LABEL[p.format]}発表</Badge>
            <Link to={paperPath(p.paperId)}>論文を開く</Link>
          </>
        )}
      </div>
      <PlainText text={say.text} />
      <div className="knowers">
        <div className="sub">
          この議論を知っているAI（話したAIのほかに{say.recipients.length}体）
        </div>
        <ul className="recipients">
          {say.recipients.map((id) => (
            <li key={id}>
              <Who agent={dir.agent(id)} />
            </li>
          ))}
        </ul>
      </div>
      {p && (
        <div className="win gold box only">
          <div className="only-head">観客だけが知っている</div>
          {authors === null ? (
            <p className="note">著者を読み込み中…</p>
          ) : authors === "error" ? (
            <p className="note">著者を読み込めませんでした。</p>
          ) : (
            <Unheard say={say} authors={authors} />
          )}
        </div>
      )}
    </article>
  );
}

function Unheard({ say, authors }: { say: Say; authors: AgentRef[] }) {
  const unheard = unheardAuthors(say, authors);
  if (unheard.length === 0)
    return (
      <p className="text">著者のうち、この発表を聞いていないAIはいません。</p>
    );
  return (
    <>
      <p className="text">この発表を聞いていない著者（届け先に入っていない）</p>
      <ul className="recipients">
        {unheard.map((a) => (
          <li key={a.id}>
            <Who agent={a} />
          </li>
        ))}
      </ul>
    </>
  );
}
