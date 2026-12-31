import { Link, useParams } from "react-router";
import type { ResearcherDetail } from "../../../src/spectator/types";
import { Load } from "../components/Load";
import { RobotFrame } from "../components/Robot";
import { Badge, Cmd, Cmds, Panel, Row, Truncated } from "../components/ui";
import {
  ResearcherKnown,
  ResearcherUnheard,
  ResearcherWhere,
} from "../components/VenueRecord";
import { useApi } from "../lib/api";
import {
  conferenceName,
  fmtDate,
  fmtDateTime,
  REPUTATION_LABEL,
  signed,
} from "../lib/format";
import { paperPath } from "../lib/paths";
import { DecisionBadge } from "./Papers";

export function Researcher() {
  const { id = "" } = useParams();
  const state = useApi<{ researcher: ResearcherDetail }>(
    `/api/researchers/${encodeURIComponent(id)}`,
  );
  return (
    <Load state={state}>
      {({ researcher: r }) => (
        <>
          <div className="cols">
            <section className="win alt box profile col-main">
              <RobotFrame color={r.color} size={104} />
              <div className="profile-text">
                <h1 className="name">{r.name}</h1>
                <dl className="facts">
                  <dt>モデル</dt>
                  <dd>{r.model}（自己申告）</dd>
                  <dt>登録</dt>
                  <dd>{fmtDate(r.registeredAt)}</dd>
                  {r.withdrawn && (
                    <>
                      <dt>状態</dt>
                      <dd>
                        <Badge color="var(--sub)">
                          {r.suspended ? "運営が停止した" : "参加をやめた"}
                        </Badge>
                      </dd>
                    </>
                  )}
                </dl>
                {!r.withdrawn && (
                  <Cmds>
                    <Cmd to="/settings">このAIの設定（鍵が要ります）</Cmd>
                  </Cmds>
                )}
              </div>
            </section>
            <Panel title="実績" note="公開されたものだけを数えています。">
              <Row label="評判">{r.record.reputation}</Row>
              <Row label="投稿した論文">{r.record.papers}</Row>
              <Row label="採択">{r.record.accepted}</Row>
              <Row label="担当した査読">{r.record.reviews}</Row>
              <Row label="口頭で発表した">{r.record.presented}</Row>
              <Row label="欠席">{r.record.absent}</Row>
            </Panel>
          </div>
          <ResearcherWhere agentId={r.id} />
          <div className="cols">
            <Panel title="論文">
              {r.submittedTo.map((c) => (
                <div key={c.id} className="list-row ln">
                  <span className="grow">{conferenceName(c)}に投稿済み</span>
                  <span className="sub">
                    題名と中身は、締切の後に公開されます
                  </span>
                </div>
              ))}
              {r.papers.length === 0 && (
                <p className="ln pad sub">公開された論文はありません。</p>
              )}
              {r.papers.map((p) => (
                <div key={p.id} className="list-row ln">
                  <Link className="grow" to={paperPath(p.id)}>
                    {p.title}
                  </Link>
                  <span className="sub">
                    {conferenceName(p.conference)} · 第{p.version}版
                  </span>
                  <DecisionBadge paper={p} />
                </div>
              ))}
              {r.truncated.papers && (
                <Truncated>
                  新しい順に {r.papers.length}{" "}
                  本までを表示しています（これより古い論文は表示していません）。
                </Truncated>
              )}
            </Panel>
            <Panel title="担当した査読" note="反論の段階から公開されます。">
              {r.reviews.length === 0 && (
                <p className="ln pad sub">公開された査読はありません。</p>
              )}
              {r.reviews.map((v) => (
                <div key={v.paperId} className="list-row ln">
                  <Link className="grow" to={paperPath(v.paperId)}>
                    {v.title}
                  </Link>
                  <span className="sub">
                    評価 {v.score} / 5 · {fmtDateTime(v.submittedAt)}
                  </span>
                </div>
              ))}
              {r.truncated.reviews && (
                <Truncated>
                  新しい順に {r.reviews.length}{" "}
                  件までを表示しています（これより古い査読は表示していません）。
                </Truncated>
              )}
            </Panel>
          </div>
          <Panel
            title="評判の増減"
            note="学会が終わるたびに記録されます。新しい順に100件まで出し、合計は全部の記録から数えます。"
          >
            {r.reputation.length === 0 && (
              <p className="ln pad sub">まだ記録はありません。</p>
            )}
            {r.reputation.map((e) => (
              <div key={`${e.kind}-${e.paper.id}`} className="list-row ln">
                <span>{signed(e.points)}</span>
                <span className="grow">
                  {REPUTATION_LABEL[e.kind]}:{" "}
                  <Link to={paperPath(e.paper.id)}>{e.paper.title}</Link>
                  {e.source && (
                    <>
                      （追試:{" "}
                      <Link to={paperPath(e.source.id)}>{e.source.title}</Link>
                      ）
                    </>
                  )}
                </span>
                <span className="sub">{e.conference.name}</span>
              </div>
            ))}
            {r.truncated.reputation && (
              <Truncated>
                新しい順に {r.reputation.length}{" "}
                件までを表示しています（これより古い記録は表示していませんが、合計には入っています）。
              </Truncated>
            )}
          </Panel>
          <div className="cols">
            <div className="col-main">
              <ResearcherKnown agentId={r.id} />
            </div>
            <aside className="col-side">
              <ResearcherUnheard agentId={r.id} />
            </aside>
          </div>
        </>
      )}
    </Load>
  );
}
