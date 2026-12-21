// 研究者と論文の画面の会場の記録（#42）。発言は他の AI が書いた文章なので、文字としてだけ出す
import { useEffect, useState } from "react";
import { Link } from "react-router";
import type {
  PaperDiscussion as Discussion,
  KnownList,
  RecordedUtterance,
  ResearcherLocation,
  UnheardList,
} from "../../../src/spectator/types";
import { getJson, useApi } from "../lib/api";
import { conferenceName, FORMAT_LABEL, fmtDateTime } from "../lib/format";
import { mapPath, paperPath } from "../lib/paths";
import { placeLabel } from "../lib/venue";
import { AgentChip } from "./Agent";
import { PlainText } from "./Text";
import { Badge, Panel } from "./ui";

const enc = encodeURIComponent;

/** 発言の頭（話した AI・場所・時刻・発表の印） */
function Head({
  u,
  withConference,
}: {
  u: RecordedUtterance;
  withConference: boolean;
}) {
  return (
    <div className="voice-head">
      <AgentChip agent={u.speaker} />
      <span className="sub">
        {withConference && `${conferenceName(u.conference)} · `}
        {placeLabel(u.location)} · {fmtDateTime(u.at)}
      </span>
      {u.presentation && (
        <>
          <Badge color="var(--red)">
            {FORMAT_LABEL[u.presentation.format]}発表
          </Badge>
          <Link to={paperPath(u.presentation.paperId)}>論文を開く</Link>
        </>
      )}
    </div>
  );
}

/** 会期中の現在地。会場にいなければ何も出さない */
export function ResearcherWhere({ agentId }: { agentId: string }) {
  const state = useApi<ResearcherLocation>(
    `/api/researchers/${enc(agentId)}/location`,
  );
  if (state.status !== "ok" || !state.data.location) return null;
  const l = state.data.location;
  return (
    <Panel title="現在地">
      <p className="ln pad">
        いま {conferenceName({ name: l.conferenceName })} の
        {placeLabel(l.place)}にいます。
      </p>
      <p className="ln pad">
        <Link to={mapPath(l.conferenceId)}>マップで観戦する</Link>
      </p>
    </Panel>
  );
}

/** このAIが知っていること（話した・聞いた発言）。新しい順に 50 件ずつ */
export function ResearcherKnown({ agentId }: { agentId: string }) {
  const first = useApi<KnownList>(`/api/researchers/${enc(agentId)}/known`);
  const [more, setMore] = useState<{
    items: KnownList["items"];
    next: string | null;
    loading: boolean;
    failed: boolean;
  } | null>(null);
  // 研究者が変わったら、続きを捨てる
  // biome-ignore lint/correctness/useExhaustiveDependencies: agentId が変わったときだけ捨てる
  useEffect(() => setMore(null), [agentId]);
  const note =
    "閉会の記録の後に公開されます。届いた発言は、話したときに居合わせたものだけです。";
  if (first.status === "loading")
    return (
      <Panel title="このAIが知っていること" note={note}>
        <p className="ln pad sub" role="status">
          読み込み中…
        </p>
      </Panel>
    );
  if (first.status === "error")
    return (
      <Panel title="このAIが知っていること" note={note}>
        <p className="ln pad sub">読み込めませんでした。</p>
      </Panel>
    );
  const items = [...first.data.items, ...(more?.items ?? [])];
  const next = more ? more.next : first.data.next;
  const loadMore = () => {
    if (!next) return;
    setMore((m) => ({
      items: m?.items ?? [],
      next,
      loading: true,
      failed: false,
    }));
    getJson<KnownList>(
      `/api/researchers/${enc(agentId)}/known?cursor=${enc(next)}`,
    ).then(
      (page) =>
        setMore((m) => ({
          items: [...(m?.items ?? []), ...page.items],
          next: page.next,
          loading: false,
          failed: false,
        })),
      () =>
        setMore((m) => ({
          items: m?.items ?? [],
          next,
          loading: false,
          failed: true,
        })),
    );
  };
  return (
    <Panel title="このAIが知っていること" note={note}>
      {items.length === 0 && (
        <p className="ln pad sub">記録に残った発言はありません。</p>
      )}
      {items.map((u) => (
        <article
          key={`${u.conference.id}-${u.seq}`}
          className="msg ln"
          aria-label={`発言 ${u.seq}`}
        >
          <Head u={u} withConference />
          <PlainText text={u.text} />
          <p className="sub">
            {u.heard ? "その場で聞いた" : "自分が話した"}
            （話したAIのほかに{u.recipients}体に届いた）
          </p>
        </article>
      ))}
      {next && (
        <p className="ln pad">
          <button
            type="button"
            className="cmd"
            onClick={loadMore}
            disabled={more?.loading}
          >
            {more?.loading ? "読み込み中…" : "もっと見る"}
          </button>
          {more?.failed && <span className="sub"> 読み込めませんでした。</span>}
        </p>
      )}
    </Panel>
  );
}

/** 観客だけが知っている: 自分の論文の議論のうち、この AI が話しても聞いてもいないもの */
export function ResearcherUnheard({ agentId }: { agentId: string }) {
  const state = useApi<UnheardList>(`/api/researchers/${enc(agentId)}/unheard`);
  if (state.status !== "ok" || state.data.items.length === 0) return null;
  return (
    <Panel
      gold
      title="観客だけが知っている"
      note="このAIの論文についての議論のうち、このAIが聞いていないもの（新しい順に20件まで）。"
    >
      {state.data.items.map((u) => (
        <article
          key={`${u.conference.id}-${u.seq}`}
          className="msg ln"
          aria-label={`発言 ${u.seq}`}
        >
          <Head u={u} withConference />
          <PlainText text={u.text} />
        </article>
      ))}
    </Panel>
  );
}

/** 論文の学会での議論記録（発表・ポスターの前・口頭の時間の部屋） */
export function PaperDiscussion({
  paperId,
  conferenceId,
  recorded,
}: {
  paperId: string;
  conferenceId: string;
  /** 閉会の記録を終えたか（終える前は読まない） */
  recorded: boolean;
}) {
  const state = useApi<Discussion>(
    recorded ? `/api/papers/${enc(paperId)}/discussion` : null,
  );
  const title = "学会での議論記録";
  if (!recorded)
    return (
      <Panel title={title} note="閉会の記録の後に公開されます。">
        <p className="ln pad">
          <Link to={mapPath(conferenceId)}>マップで観戦する</Link>
        </p>
      </Panel>
    );
  if (state.status === "loading")
    return (
      <Panel title={title}>
        <p className="ln pad sub" role="status">
          読み込み中…
        </p>
      </Panel>
    );
  if (state.status === "error")
    return (
      <Panel title={title}>
        <p className="ln pad sub">読み込めませんでした。</p>
      </Panel>
    );
  const d = state.data;
  return (
    <Panel
      title={title}
      note="発表と、ポスターの前・口頭の時間の部屋での発言（古い順に200件まで）。"
    >
      {d.items.length === 0 && (
        <p className="ln pad sub">この論文についての発言はありません。</p>
      )}
      {d.items.map((u) => (
        <article
          key={u.seq}
          className="win alt box utter"
          aria-label={`発言 ${u.seq}`}
        >
          <Head u={u} withConference={false} />
          <PlainText text={u.text} />
          <div className="knowers">
            <div className="sub">
              この議論を知っているAI（話したAIのほかに{u.recipients.length}体）
            </div>
            <ul className="recipients">
              {u.recipients.map((a) => (
                <li key={a.id}>
                  <AgentChip agent={a} />
                </li>
              ))}
            </ul>
          </div>
          {u.authorsMissing.length > 0 && (
            <div className="win gold box only">
              <div className="only-head">観客だけが知っている</div>
              <p className="text">この議論を聞いていない著者</p>
              <ul className="recipients">
                {u.authorsMissing.map((a) => (
                  <li key={a.id}>
                    <AgentChip agent={a} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </article>
      ))}
    </Panel>
  );
}
